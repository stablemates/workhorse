# ADR 0135: Generate worker IDs and let applications name workers

- **Status:** Accepted
- **Date:** 2026-12-12
- **Amends:** [ADR 0017](0017-durable-worker-registry.md)
- **Related:** [ADR 0057](0057-retain-superseded-functions-and-contract-on-the-operators-schedule.md), [ADR 0108](0108-keep-an-operator-pause-after-a-registry-prune.md), [ADR 0109](0109-keep-a-function-suffix-when-a-body-change-stays-compatible.md), [ADR 0133](0133-limit-task-types-and-worker-queue-names-to-256-bytes-on-write.md)
- **Issues:** SM-2138, SM-1596

## Context

ADR 0017 lets an application set a worker ID so that an operator can recognize the worker.
During a deployment, two workers can then write the same registry row.

**Example.**

1. Worker A waits for a connection to refresh its registration.
2. Worker B starts with the same worker ID and a different `instance_id`. An operator pauses B.
3. A gets the connection. Its `register_worker_v1` replaces B's instance and settings and clears the pause and its attribution.
4. A stops. `deregister_worker_v2` deletes the row because it now identifies A.
5. B refreshes. PostgreSQL inserts a row without the pause.

The advisory lock orders the writes, not the starts. The deletion check from
[PR 880](https://github.com/stablemates/workhorse/pull/880) cannot prevent the earlier registration
write. A restart guard on one `Worker` object cannot protect another object.

## Decision

### Give each worker its own ID

Workhorse does not support overlapping use of one worker ID. All seven SDKs generate the ID when
they construct a worker, even if the application disables registration. Two workers in one process
get different IDs. After a fork, the child must construct its own worker. Before dispatch or
registration, Python and Ruby reject a worker if its current PID differs from its construction PID.
Python raises `RuntimeError` and Ruby raises `WorkerStartupError` with `Construct the worker in
the child process after the fork.` Neither writes a worker log record for this error.

Use `<hostname>-<pid>-<random>`. Use a fresh UUID v4 in the 36-character lowercase form with
hyphens. Do not use the name, a short random prefix or a fallback with only the host and PID.
If generation fails, fail construction before the worker can claim. Treat the ID as opaque.

Keep each SDK's source and fallback for the host name, because the operating systems differ.
At construction, use the host name that the SDK would report at registration. In the ID, replace
each Unicode code point outside `[A-Za-z0-9_.-]` with `-`. The dashboard filters accept at most
200 characters. If necessary, remove characters from the end of the host name to fit that limit.
Keep the full PID and UUID.
Do not change the separate `hostname` and `pid` fields at registration.

The ID stays with the object. Only successive runs of that object can reuse it. Each new run of
the continuous worker still gets a fresh `instance_id`. A refresh keeps both values. This keeps
the ID available before startup and does not change when a single dispatch call registers or stops.

Keep the restart guards from SM-1596. A late refresh from the same object can still replace a
later run's `instance_id`. Keep the order of registry writes and capture both IDs for the stop
path. Do not remove a guard without a registration fence and a test of late writes in each SDK.
This decision adds no such fence.

### Accept a name, not an ID

The worker name is an optional display label. The SDK rejects the old option, even if the caller
also supplies the new one. An alias would let a deployment start while its pause scripts still
use an ID that no longer selects that worker.

| SDK        | Removed input                                               | New input                                           | Result for the old input                                                                                   |
| ---------- | ----------------------------------------------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| TypeScript | `workerId`                                                  | `workerName`                                        | Type error for an object literal. Throw `Error` at construction if the key reaches JavaScript.             |
| Python     | `worker_id`                                                 | `worker_name`                                       | `TypeError` for the keyword, also in both `AsyncWorker` factories.                                         |
| Go         | `WorkerOptions.WorkerID`                                    | `WorkerOptions.WorkerName`                          | Compile error. Use `*string` to distinguish an omitted name from an empty name.                            |
| Rust       | `WorkerOptions.worker_id`                                   | `WorkerOptions.worker_name`                         | Compile error. Use `Option<String>`.                                                                       |
| Ruby       | `worker_id:`                                                | `worker_name:`                                      | `ArgumentError` for the keyword.                                                                           |
| JVM        | Java `Builder.workerId(...)`, Kotlin `WorkerScope.workerId` | `Builder.workerName(...)`, `WorkerScope.workerName` | Compile error in both languages.                                                                           |
| .NET       | `WorkerOptions.WorkerId`                                    | `WorkerOptions.WorkerName`                          | Compile error. The host rejects `Workhorse:Worker:WorkerId` at startup. Use `Workhorse:Worker:WorkerName`. |

The Spring Boot starter replaces `workhorse.worker.worker-id` with `workhorse.worker.worker-name`.
It rejects every relaxed form of the old key at startup. Each runtime check uses the existing
check for removed options. Even a null value counts if the key is present. Give the error in
this form, with the option names of the SDK: `The SDK generates the worker ID. Remove workerId.
Use workerName for a display label.`

Make the generated ID read-only in every SDK. In Python, `Worker.worker_id` becomes a read-only
property like `AsyncWorker.worker_id`. A handler still reads the generated ID. The Spring Boot
and .NET health checks keep `workerId` and add no name. Keep explicit IDs on low-level operations
that act for a lease owner. Callers of those operations must give each owner a distinct ID.

An omitted or null name maps to SQL `NULL`, including `workerName(null)` in Java. An empty string
is not a null name. An empty setting in Spring Boot or .NET fails startup. Do not trim, truncate
or normalize the name.

At construction, first reject an empty name, invalid Unicode or U+0000 as an invalid argument.
PostgreSQL cannot store U+0000 in `text`. A registration failure alone would leave the worker able
to claim but invisible to operators. Then check the length of the name in UTF-8. Accept 1 through
256 bytes. For a longer name, use the typed error from ADR 0133 with kind `worker name`.
The limit does not apply to existing IDs.

### Add the name to registration

An additive migration adds `worker_name text` to `workhorse.worker_registry` with
`CHECK (worker_name IS NULL OR octet_length(worker_name) BETWEEN 1 AND 256)`. Existing rows get
`NULL`. Do not copy IDs into names. Workhorse cannot tell which IDs an application chose.
Keep the primary key on `worker_id` and the existing indexes. Names need no index because no
operation selects a row by name.

Add `register_worker_v2` with the arguments of `register_worker_v1` and a final `p_worker_name text`.
The new argument changes the signature, so ADR 0109 requires a successor. Check the name before
the lock. Reject an empty or oversized name with SQLSTATE `P0001`. Write the name on insert and
on update in the same statement as the other worker settings. Return the same pause boolean.

Keep `register_worker_v1` with its original signature and result. It calls the same implementation
with a null name. An old SDK still writes its configured or default ID. Its write sets the name to
`NULL`, even on replacement. Keep `deregister_worker_v1` for old callers. It still deletes by ID
alone. New workers use `deregister_worker_v2` with both IDs.

### Upgrade the database first

The new SDKs require the schema version that adds `register_worker_v2`. The migration does not
narrow `workhorse.protocol_version` or require a contract step.

1. Give each old worker a distinct ID, or stop it and wait for all its writes before reusing its ID.
2. Run `workhorse schema migrate` before starting a new SDK.
3. Replace the old processes gradually. Keep the first rule for old processes, including any that return after a rollback.

The migration cannot prevent two old callers from repeating the example. A direct SQL caller
must also keep IDs distinct. Under ADR 0057, keep `register_worker_v1` until a major release
supersedes it and at least twelve months pass after its successor ships. Only then can a release
offer its removal. The operator runs `workhorse schema contract` only after all callers have moved.

### Select one worker by ID

Add the nullable name to each SDK's registry list and to `workhorse admin workers`, including
`workerName` in `--json` output. Show the full ID beside the name. If two workers have the same
name, show both rows. The operator selects one ID. A script that expects one live match must
stop if it finds none or more than one.

`setWorkerPaused` and its equivalents, `admin pause-worker` and `admin resume-worker` still take
only an exact ID. Never interpret an unmatched ID as a name. A name can equal another worker's
ID. A replacement does not inherit a pause. Use queue pause to stop claims across deployments.

Keep the advisory lock on the ID. A refresh of the same instance keeps the pause, actor, reason,
time and request ID preview, digest and length. A new instance starts without them. Under ADR 0108,
`prune_worker_registry_v1` keeps that attribution with the pause in `worker_pause_tombstone`.
Only the same ID and instance can recover it before expiry. A resume by ID can still clear a
kept pause when the registry has no row. The name never enters the tombstone.

### Show the name without changing the meaning of an ID

Append `worker_name` to `dashboard_worker_registry_v1`. Change the bodies of `dashboard_workers_v1`
and `dashboard_settings_v1` to add `workerName` to each worker row in the `dashboard/v1` responses.
The signatures and existing fields stay the same, so ADR 0109 permits both changes. After migration,
even an old host can return the string or `null`. Old readers can ignore the field. New readers
treat an absent field as `null`. Update the shared schemas, generated types and HTTP fixtures for
all seven hosts.

The Workers and Settings pages show the name beside the ID, or just the ID without a name.
Keep `id` as the row key. Keep `configuredWorkers`, filters, facets, activity groups, task history
and the `workerId` input of `setWorkerPaused` in terms of IDs. A registry row can disappear, so
do not infer a historical name from the current registry.

Keep `configuredWorkers` for hosts that know exact IDs, including old workers during the upgrade.
Do not match it by name. A name can represent several rows and cannot select one task history.
If the host lists `mailer` and a worker now has that name, its generated ID does not replace
the `mailer` placeholder. That placeholder has no name and stays in the worker filter.

## Consequences

- In the example, A's refresh and deletion now affect only A. B's next refresh returns its pause
  with all its attribution intact. The two rows contribute separately to fleet capacity, active
  slots and schedule evaluator counts under the existing rules for live workers. The scan for
  expired leases still uses the shortest live maintenance interval with a floor of one second.
- After a crash, a replacement gets a different row. Until the old heartbeat ages, both rows can
  count. The observer and schedule evaluator count use 30 seconds. Settings and the statistics
  export use the longer of 30 seconds and three registration intervals. The maintenance gate uses
  one lease. The observer reports the old row as `offline` until maintenance prunes it. Attempt
  statistics stay separate for each ID. The worker filter includes all registry IDs, but it reads
  at most 1,000 distinct IDs from attempt history. A past worker can disappear from the filter.
- Both tiers still use the worker ID with the task ID and fence token for ownership checks.
  Claims, heartbeats, settlement, durable writes and attempt history never use the name.
- Spans and log records that carry `workhorse.worker.id` keep the ID. Keep the application label
  in the registry. Do not copy it to telemetry destinations that may retain it after the registry
  row expires. Neither value is a metric label. This keeps the number of metric series independent
  of the workers and their names.

### Breaking change in the next minor release

The maintainer accepts an exception to SemVer for the next minor release. There is no deprecation
period. State the change in the upgrade notes and each SDK changelog when the implementation ships.

- Applications that set a worker ID must remove that option or use the name option in the table.
  Rebuild applications that use the removed members. Shorten labels that exceed 256 UTF-8 bytes.
- Python callers that assign to `Worker.worker_id` must pass `worker_name` at construction instead.
- Python and Ruby applications that start an inherited worker must construct it in the child instead.
  TypeScript callers that exhaustively check `NameSizeLimitError.kind` must handle `worker name`.
- Dashboard hosts must remove each old ID from `configuredWorkers` when its worker leaves.
  To show a worker before it registers, supply its generated ID if the host knows it.
- Code and scripts that address an exact configured ID must read the current ID from the worker
  or registry before each action. This includes `setWorkerPaused` and the CLI. Do not save a
  replacement's ID in deployment configuration.
- Dashboards and alerts that filter on a configured ID must select current IDs from the registry
  by name or use a queue for a lasting filter. For historical queries, retain the ID to name
  mapping outside Workhorse. Allow for a temporary `offline` count after a crash when setting alerts
  on `workhorse.worker.count`. Applications that already use generated IDs must not parse their suffix.
