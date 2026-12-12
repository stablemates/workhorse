# `@stablemates/workhorse`

The TypeScript client, worker runtime, schema tools, and operator API for the Workhorse durable task
queue for PostgreSQL.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="https://workhorse.run/diagrams/readme-overview-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="https://workhorse.run/diagrams/readme-overview-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="https://workhorse.run/diagrams/readme-overview-dark.png">
  <img src="https://workhorse.run/diagrams/readme-overview-light.png" width="960" alt="One protocol for your workers and your dashboard">
</picture>

An AI agent should read [the Workhorse documentation index](https://workhorse.run/llms.txt) first.

## Install

```bash
npm install @stablemates/workhorse
npm exec --no -- workhorse schema install
```

Install the schema during deployment. Runtime processes should verify compatibility instead of
attempting schema changes. `npm exec --no` runs the binary this project already depends on, so the
schema tool and the application always agree on a version.

Requires Node.js 22 or 24 and PostgreSQL 15 through 18.

## Run one task

```ts
import { Admin, Pool, Queue, Worker } from "@stablemates/workhorse";

export async function runQuickstart(databaseUrl: string) {
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const queue = new Queue(pool);
    const admin = new Admin(pool);
    const worker = new Worker(queue, { workerName: "quickstart-worker" }).handle<{ name: string }>(
      "welcome.send",
      async (payload) => ({ message: `Welcome, ${payload.name}!` }),
    );
    const taskId = await queue.enqueue("welcome.send", { name: "Ada" });
    await worker.runOnce();
    const task = await admin.getTask(taskId);
    if (task?.state !== "succeeded") throw new Error(`Quickstart task finished in ${task?.state}`);
    return { taskId, result: task.result };
  } finally {
    await pool.end();
  }
}
```

Handlers receive at-least-once delivery. Use stable provider idempotency keys around external effects;
named checkpoints prevent completed application stages from running after a later restart.

## Task groups, checkpoint inputs, and single passes

- A [task group](https://workhorse.run/docs/task-groups) tracks many tasks as one unit. After the
  group is sealed and every member task is finished, Workhorse enqueues the callback tasks of the
  group. `queue.taskGroup` creates a group, adds its tasks, and seals it in one transaction.
- A handler can give the [input of a
  checkpoint](https://workhorse.run/docs/durable-execution#check-the-input-of-a-checkpoint). Give it
  as `ctx.checkpoint(name, operation, { input })`. If a later run gives a different input, the call
  raises `CheckpointInputConflictError`, the task fails, and the operation does not run again. If
  the stored checkpoint or the call has no input, Workhorse compares nothing.
- `worker.runOnce()` returns true only when a handler ran. It returns false after a pass that only
  [released the tasks that it
  claimed](https://workhorse.run/docs/workers#return-a-task-that-the-worker-cannot-run). If you call
  it in a loop, wait after false.

## Package boundary

This package owns the PostgreSQL schema, protocol client, worker runtime, CLI, and operator API. Run
schema changes as a deployment step; application and worker processes should only check compatibility.
ORM applications can add a provider package to enqueue through an existing application transaction.
Core has no telemetry vendor dependency. Applications that use OpenTelemetry install
`@stablemates/workhorse-otel`, configure their global SDK providers, and call
`registerOpenTelemetry()` during process startup.

## Worker log records

A worker writes its log records to standard output, one JSON object on each line. These are the
records of its runs, claims, heartbeats, settlements, maintenance, and handler contexts. The format
is the same in each Workhorse SDK
([ADR 0131](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md)).

- `WORKHORSE_LOG_LEVEL` sets the threshold of standard output: `debug`, `info`, `warn`, or `off`.
  Without a value, the worker writes its `INFO` and `WARN` records. The `Worker` constructor throws
  for another value. The variable does not filter the records that go to a registered provider.
- If the application registers a telemetry provider, for example with `registerOpenTelemetry()`,
  each record goes to that provider and not to standard output. The worker checks this for each
  record, so a provider that the application registers later gets the next record.
- To write no record to standard output, set `WORKHORSE_LOG_LEVEL=off`, or register a provider
  without a log exporter. A process that writes data to standard output and also runs a worker
  must do one of these.
- If the application overrides a `Queue` method, the worker calls the override, and the records of
  that method go to the registered provider or nowhere. A `super` call in the override does the
  same. The records that the worker code writes stay on standard output.
- A completion has two paths. A task from a full-tier queue uses the ordinary path, which calls
  `complete`. A task that the worker claimed from a fast-tier queue uses the fused path, which
  calls `completeAndClaim`. If
  the queue left the fast tier, the fused path falls back to the ordinary path. The worker calls an
  override only on its own path: an override of `complete` does not run for a fast-tier
  completion, except after that fallback. A path without an override writes
  `workhorse.task.completed` to standard output.
- A completion override gets a deeply frozen plain JSON copy of the result that the worker already
  checked, not the object that the handler returned. An `instanceof` check or a method of that
  object does not work on the copy. If the override gives the copy to `super`, the queue stores the
  checked text without a second encoding. To store another result, give `super` a new value. An
  assignment to the copy throws a `TypeError` in strict code, and that error fails the completion
  write, so the attempt waits for lease recovery.
- After the shutdown abort, the worker settles a completion with `complete`, also for a task from a
  fast-tier queue. Then an override of `complete` runs, and an override of `completeAndClaim` does
  not.
- A `Queue` or `Admin` object that the application calls, also from a handler, writes no record to
  standard output.
- On POSIX, Node.js writes to a pipe or a socket asynchronously. A file, a POSIX terminal, and a
  Windows pipe get synchronous writes, which block the event loop until the write completes.
- If the reader of an asynchronous output does not keep up, Node.js keeps the bytes in memory. When
  the buffer of `process.stdout` holds more than 1 MiB (1,048,576 bytes), the worker drops each
  line. The buffer can hold 1 MiB, one accepted line, and one drop record. Before the next line that
  it writes, the worker writes one `workhorse.log.records_dropped` record. Lines that are still in
  memory when the process calls `process.exit` are lost.

## Next

- Follow the [quickstart](https://workhorse.run/docs/quickstart) and deploy
  [worker processes](https://workhorse.run/docs/worker-processes).
- Read the [API reference](https://workhorse.run/docs/api), [CLI guide](https://workhorse.run/docs/operations),
  and [compatibility policy](https://workhorse.run/docs/compatibility).
- Use the [operations guide](https://workhorse.run/docs/operations) for health, retention, and maintenance.
- Browse the [repository](https://github.com/stablemates/workhorse) or report a problem in
  [GitHub issues](https://github.com/stablemates/workhorse/issues).

## License

Apache-2.0. See `LICENSE` and `NOTICE` in the package.
