# Workhorse demo

This is the end-to-end product demo for Workhorse. It lets you create test tasks from the operator dashboard, request cooperative cancellation, watch workers process them, inspect retries and terminal failures, and observe recurring work, retention health, and queue health.

The Hono application uses the Drizzle adapter to create an order and enqueue its task in one
transaction. The TypeScript worker uses a root `pg.Pool` because checkpoint permits require it.

## Try the Chrome extension locally

Use `pnpm demo:devtools` on the same Mac or Linux computer as Chrome. This mode runs the dashboard,
one TypeScript worker and the DevTools server in one process. It uses a temporary PostgreSQL cluster
with a private socket, not the databases in `.env`. It does not load Google Analytics. Both servers
listen only on `127.0.0.1`. The worker log is off so you can read the pairing prompt.
Other users on the computer can reach the dashboard without a password.
Use test data only.

1. Install Node.js 22.9 or later, pnpm, PostgreSQL server tools and `mkcert`. Check that
   `pg_config --bindir` names the directory that contains `initdb` and `pg_ctl`. Do not run as root.
2. If you do not already trust a local `mkcert` certificate authority, review the change first.
   `mkcert -install` adds a local authority to your trust store. Run it only if you accept that change.
   Keep its private key on this computer. Restart Chrome after the change. The launcher does not change trust.
3. From the repository root, run `pnpm install --frozen-lockfile`. In a new linked Git worktree,
   run `pnpm worktree:setup` once. Then run `pnpm build:runtime`.
4. Open `chrome://extensions`, enable **Developer mode**, select **Load unpacked** and choose
   `typescript/devtools-extension/dist/chrome-mv3`. Copy the ID of **Workhorse DevTools**.
5. Run `pnpm demo:devtools` and enter the extension ID. Open the **Open in Chrome** address in Chrome.
   Open DevTools on that tab and select **Workhorse**. Paste the separate **Workhorse DevTools** HTTPS
   address into the panel. Use the addresses from this run, not a network name or a proxy.
6. Select **Review access**. If Chrome asks, allow access to `127.0.0.1`. Check the instance, the tab
   origin, application `demo`, workspace `local` and queue `demo`. Select **Connect**. Check the same
   details in the terminal before you enter the six digits from the panel.
7. Select **Read snapshot** to see the three sample tasks. Select **Record tasks**, then **Tracking**.
   Check the origin and select **Actions and requests**. On the dashboard, select **Enqueue test task** and **Fail once, then retry**.
   In the panel, select **This tab**. Open **All actions** and select the click. Open the task, check the `accepted` outcome and
   select **Read attempts** or **Read events** after the retry.
8. Select **All actions**. Select **Idempotency** twice from the same menu. Open the task. The second request should show `replayed` for
   the same task. Redrive does not report an enqueue. The feature examples need the full demo.
9. Select the application name, then **Disconnect**. Press Ctrl+C in the terminal to stop the worker and servers and remove the
   temporary cluster. Let active tasks finish. A forced exit such as `SIGKILL` can leave PostgreSQL
   running. Use the **Temporary cluster** path from this run to identify it. The next run starts fresh.

See the [extension guide](../devtools-extension/README.md) for the limits of request links and exports.

## Run the full demo

**The full demo runs each worker in a separate process.** The Hono server and TypeScript, Python, Go,
Rust, Ruby, JVM, and .NET workers share nothing but PostgreSQL. Workers announce themselves in
`workhorse.worker_registry`, the dashboard reads the fleet from there, and operator pause travels
through SQL. The browser refreshes on a bounded polling interval.

The demo imports the complete admin application from the publishable packages. Its Hono app mounts
the framework-neutral `@stablemates/workhorse-dashboard` host at `/`, including its oRPC API. The demo owns no
Vite config, no browser entry, and no React dependency: it is a plain consumer, doing nothing a real
application could not copy. It contributes only demo-owned workers, controllers, projections, and
seed data.

Editing the dashboard UI still works out of the box. In development the demo mounts
`@stablemates/workhorse-dashboard`'s own Vite middleware, so the single demo URL serves the live-compiled UI
with hot reload while the page itself is assembled by the same packaged host a production consumer
runs. There is no second server, no second port, and no separate command. Production serves the
packaged bundle through that same host, so the two differ only in where modules come from.

`pnpm dashboard:dev` remains available for working on the UI against some other backend, such as a
`workhorse dashboard` console pointed at a different database.

The implementation findings and remaining product gaps are recorded in
[`docs/demo-findings.md`](../../docs/demo-findings.md).

The demo installs the current schema, including daily retained history, split scheduled maintenance,
a dedicated operator query projection with bounded payload controls and merged timelines,
scoped enqueue idempotency, cooperative cancellation, absolute deadlines, and per-attempt execution
timeouts. The seeded long-running tasks on `report-exports` and catalog tasks on `partner-api`
share the `vendor-api` budget. The [four budget examples](#inspect-the-four-budget-examples) use
separate budgets.
One deterministic keyed seed exposes deduplication evidence without persisting or displaying the raw
key. The operator menu also retains an explicit idempotent enqueue path.

The demo needs these prerequisites:

- Node.js 22+, pnpm 10+, Go 1.26+, `uv`, Cargo, and Ruby 3.3+ with Bundler.
- The JDK, Gradle, and .NET SDK versions that `mise.toml` pins.
- The workspace dependencies, installed with `pnpm install`.
- The Ruby gems, installed with `pnpm ruby:install`.
- PostgreSQL 15+ with the local `workhorse` role described in the root README.

No PostgreSQL extensions are required; recurring work runs through the workers themselves.

Each demo worker gives Workhorse no logger, so it writes each worker record to standard output as
one JSON line. The record format is the same in all languages, and the `resource` of each record
names its process.
If you set `OTEL_PYTHON_LOGGER_PROVIDER` for a development Python worker, that provider can get its
worker records, and standard output then gets none (ADR 0131, section 3). This occurs only if the
OpenTelemetry API is installed and the provider loads. If the provider fails to load, the worker
records go to standard output.

The console writes each worker record unchanged, as the worker writes it in production. It puts the
short name of the process in front of each other line, such as `go | ...`. To read the records
more easily, pipe the console through `jq -R 'fromjson? // .'`, or set `WORKHORSE_LOG_LEVEL=info`
for fewer records. The launcher also keeps the console output of each process in
`logs/<environment>/<service>.console.log`, with a timestamp and the stream name in front of each
line. The file holds compiler output and crashes too. `WORKHORSE_DEMO_ENV` supplies the dashboard
and telemetry label and the `<environment>` directory. It defaults to `development`. Each file
rotates at 10 MiB and keeps five archives. This command shows the worker records of all languages
in time order:

```bash
cut -d' ' -f3- logs/development/*.console.log | jq -cnR '[inputs | fromjson? | objects | select(.scope.name? == "workhorse")] | sort_by(.timestamp)[] | {timestamp, service: .resource["service.name"], severityText, eventName, body}'
```

In the demo container, a worker record goes to the container log without the name of the process,
so `docker logs` gives one JSON object on each such line:

```bash
docker logs <container> | jq -cR 'fromjson? | objects | select(.scope.name? == "workhorse") | {timestamp, service: .resource["service.name"], severityText, eventName, body}'
```

[Demo log output](../../docs/architecture/telemetry.md#demo-log-output) describes both launchers.

The observability demo additionally exports logs, traces, and metrics to a local SigNoz collector. Install the
supported SigNoz Foundry CLI, then start SigNoz and the instrumented demo from the repository root:

```bash
curl -fsSL https://signoz.io/foundry.sh | bash
pnpm demo:otel
```

Open SigNoz at `http://signoz.localhost:43155`. The server and worker appear as separate services, while HTTP,
PostgreSQL, Node.js runtime, and Workhorse queue, execution, schedule, maintenance, and fleet telemetry share
the same local OTLP endpoint. Structured logs retain their active trace context, so SigNoz can correlate
handler activity with its trace. The server owns the database-wide metric observations, so queue and worker
gauges are not duplicated by the worker process. `signoz:up` also reconciles the version-controlled
**Workhorse Operations**, **Workhorse Reliability**, and **Workhorse tasks** dashboards. Run
`pnpm signoz:dashboards` to apply dashboard changes without restarting SigNoz. Run
`pnpm signoz:down` to stop the containers without deleting their volumes. In this mode, the TypeScript
workers send their worker records to SigNoz and not to standard output. Plain `pnpm demo` exports nothing
and does not require SigNoz. The loopback-only local stack uses SigNoz impersonation
mode, so any process on this machine has administrator access to it.

From the repository root, run the complete demo with one command:

```bash
pnpm demo
```

The command uses the purpose-guarded development primary and secondary databases, compiles the
server-side runtime packages, then starts a watched Hono server and dedicated TypeScript, Python,
Go, Rust, and Ruby worker processes. Run `pnpm dev:reset` first when every repository database needs a clean
schema. Everything is served from `http://workhorse.localhost:43155/`, mounted at `/`; the demo
intentionally exposes no ad hoc public task API. Set `WORKHORSE_WORKER_POLL_MS` to override the
workers' 15-second idle polling delay.
Startup also creates a living feature showcase: seventeen feature families, each with three one-off
scenarios and one staggered recurring definition, covering ingress, retries, checkpoints, relative and
absolute durable waits, progress, timing, cancellation, dead letters and redrive, task dependencies,
child workflows, signals, human decisions, keyed debounce and throttle, priority lanes, batch handlers,
and payload contracts. Each recurring occurrence deterministically selects a stable variant, so the
dashboard continues changing while it is open. The seeded operator-handoff signal and the two pending
human decisions stay answerable from the dashboard for a day, and the operator menu can redrive the
newest unredriven dead letter on demand. See
[`docs/demo-feature-coverage.md`](../../docs/demo-feature-coverage.md) for the complete mapping and the
operational features intentionally represented outside task rows.

The primary workspace also has [fourteen workflow examples](WORKFLOWS.md). In **All tasks**, select a **Task type** to find seeded and scheduled tasks.
Open a [customs task](https://demo.workhorse.run/production/tasks?type=demo.workflow.customs) to check the clearance deadline.
The seeded task waits up to one day. A new shipment starts at minute 19 of each hour and waits up to 10 minutes.
Follow **Parent** to see which tasks wait for clearance.
Open a [delivery](https://demo.workhorse.run/production/tasks?type=demo.workflow.delivery) to compare quotes and check the booking under the same handler version.
In a [canceled delivery](https://demo.workhorse.run/production/tasks?type=demo.workflow.canceled-delivery), compare the receipt and the shipping label.
In a [payment inbox](https://demo.workhorse.run/production/tasks?type=demo.workflow.payment-inbox), compare the early send statuses with the two updates in the result.
The TypeScript worker runs these examples. The enqueue menu does not list them.

Four examples show the task operations in Workhorse 1.5. Each has a separate seed marker and repeats hourly.

- [Checkpoint retry](https://demo.workhorse.run/production/tasks?type=demo.workflow.checkpoint-retry): the second quote request succeeds on task attempt 1.
- [Compensation](https://demo.workhorse.run/production/tasks?type=demo.workflow.compensation): a separate task releases stock after payment fails.
- [Task update](https://demo.workhorse.run/production/tasks?type=demo.workflow.task-update): compare the quantity before and after the handler applies the request.
- [Termination](https://demo.workhorse.run/production/tasks?type=demo.workflow.termination): compare the first audit request with its replay for the same export.

The dashboard is served without authentication by default. Set `WORKHORSE_DEMO_ADMIN_USERNAME` and
`WORKHORSE_DEMO_ADMIN_PASSWORD_HASH` (an `scrypt-v1$<base64url-salt>$<base64url-digest>` hash, as
accepted by the standalone `workhorse dashboard` command) to switch the demo host to the packaged
single-administrator login and demonstrate the authentication flow.

The earlier representative layer still seeds one successful transactional order, one named durable timer, fixed, exponential, and
decorrelated-jitter retry examples, one checkpointed recoverable retry, three recoverable multi-step
durable pipelines, three intentionally persistent durable pipelines, one terminal failure, one future
scheduled task, three timing examples, and three long-running concurrency examples on `report-exports`.
Two long-running tasks share one customer key and serialize. The third uses another key and can overlap
within the queue cap. The timing examples include a materialized expired deadline,
an active handler that cooperatively reaches a one-second execution timeout, and a future scheduled task
with a later absolute deadline plus a 90-second per-attempt budget. The durable pipelines cover order
fulfillment, customer onboarding, and report publication.
Recoverable examples crash after different checkpoints on attempt 1, then continue without repeating
completed operations. Three representative persistent-failure seeds stop at their configured boundary on
every attempt and never execute a later stage:

- order fulfillment preserves its completed boundary evidence and schedules the next retry from its
  configured fixed policy at about 5 minutes;
- customer onboarding preserves its completed boundary evidence and schedules its next configured
  exponential retry at about 7 minutes;
- report publication preserves its completed boundary evidence and schedules its next configured
  decorrelated-jitter retry at about 10 minutes.

Their immutable checkpoint artifacts and per-attempt failure evidence remain visible between retries in the
existing task drawer. Timing seeds expose deadline and timeout policy in the same drawer, while the
System page shows current deadline pressure. Use the dashboard's **enqueue test task** menu to create fresh success, retry,
durable pipeline, durable timer, failure, and 20-second long-running paths, plus one live example of every showcased
feature family — from durable waits and signals to keyed throttles and payload contracts. The dedicated Steps column shows
**N/M** for durable rows, and their task drawer uses a Mantine Stepper to show saved, running, and pending
restart boundaries. Each new operation in these pipelines takes two seconds so progress remains visible.
Set `SEED_DEMO_DATA=false` to skip all startup seeds and remove the fourteen `workflow.*` schedules.
This keeps existing tasks and all other schedules, including `budget-examples`.

A separate seed step, marked `fast-tier-dashboard-v1`, moves `demo-fast`, `demo-python-fast`, and
`demo-go-fast` to the fast tier before it enqueues their first tasks. The TypeScript queue records attempts
and claims, the Python queue records claims only, and the Go queue records neither. The step enqueues a
small batch on each queue, and schedules in the `workhorse-demo-fast-tier` namespace add one task per queue
every five minutes. A database that already carries every earlier marker gains this step on its next
start. Staging keeps its own seed and has no fast-tier queue.

A later seed step, marked `fast-tier-rust-dashboard-v1`, brings the Rust worker into a database that
already ran every earlier step. It moves `demo-rust-fast` to the fast tier, recording attempts but not
claims, and enqueues a small batch there and on `demo-rust`. It then adds the Rust queue to the
`workhorse-demo-fast-tier` schedules. The ordinary schedule sync gives `demo-rust` its own recurring task.

The Ruby worker joined after that, so a step marked `fast-tier-ruby-dashboard-v1` follows the Rust step.
It moves `demo-ruby-fast` to the fast tier, recording attempts and claims, and enqueues a small batch
there and on `demo-ruby`. It then adds the Ruby queue to the `workhorse-demo-fast-tier` schedules. Each
of these late steps syncs the schedules of its own language and every earlier one, never a later one.
A later language's schedule could otherwise fire into its fast-tier queue before that queue's tier
changes. The ordinary schedule sync gives `demo-ruby` its own recurring task.

A seed step marked `task-groups-dashboard-v2` fills the task groups page. A task group is a set of
member tasks that Workhorse tracks as one unit, with callbacks that run when every member is finished
(ADR 0095). The step creates five groups. The open group has member tasks on `demo-python` and
`demo-go`. Each other group has member tasks on `demo-python`, `demo-go`, `demo-rust`, and
`demo-ruby`, so four SDKs run them. Each group requests its `onFinish`, `onSuccess`,
and `onFailure` callbacks on `demo-shared`.

1. A sealed group whose members all succeed. It finishes with the result `succeeded`.
2. A sealed group whose Ruby member carries another language. The Ruby worker fails that member, so
   the group finishes with the result `failed`.
3. A sealed group whose Ruby member has a run time that never arrives. The group stays sealed.
4. An open group with two members. Nothing seals it, so it stays open.
5. A group that the step cancels at once. Its members become canceled, and the group finishes with
   the result `failed`.

Each group except the open group has a name: `nightly customer import`, `nightly invoice import`,
a long name of 144 characters, and `weekly report export`. A search for `nightly` thus finds two
groups, and the open group shows a group without a name. Version 1 of the step created the same
five groups with no names, so a demo that ran version 1 runs version 2 once and adds five groups.
Retention can already have deleted the finished groups of version 1.

The step does not change the earlier markers, and a second run does nothing.

Open `http://workhorse.localhost:43155/tasks` for the Mantine operator dashboard. Its full-width
application shell keeps the header and responsive sidebar in place while browser URLs switch between
`/tasks`, `/cron`, `/system`, and `/workers`. Task filters are nested under Current Tasks and persist as
the `filter` query parameter, with pagination persisted as `page`.

The demo runs **seven** named worker processes with six execution slots each. The TypeScript
worker claims application tasks from `demo`, report exports from `report-exports`, and rate-limited
work from `partner-api`. Python, Go, Rust, Ruby, JVM, and .NET claim their runtime-specific tasks from
`demo-python`, `demo-go`, `demo-rust`, `demo-ruby`, `demo-jvm`, and `demo-dotnet`. Each runtime also
claims its own fast-tier queue: `demo-fast`, `demo-python-fast`, `demo-go-fast`, `demo-rust-fast`,
`demo-ruby-fast`, `demo-jvm-fast`, and `demo-dotnet-fast`. All seven workers also compete for
`demo-shared`, whose single handler has the same contract in every SDK.

The concurrency policy showcase is the `report-exports` queue. Its policy in the `workhorse-demo`
namespace admits three exports at a time and one for each customer, because the customer is the
concurrency key. Every two minutes, `customer-acme`, `customer-globex`, and `customer-initech` each
enqueue one ten-second export. At minutes 13 and 43, a `demo.report-export-burst` driver on `demo`
enqueues 20 exports for the noisy tenant `customer-northwind`. Its key is full, so the other exports of
the burst stay ready as `blockedReady`, and the exports of the other customers still run. At the even
minutes during the burst, the queue cap also holds one steady export. The `demo` queue has no
concurrency policy, so only the worker slots limit it.

The slot count comes from the demo's own load. The TypeScript worker alone serves `demo` and
`report-exports`. When `report-exports` is at its cap, the worker keeps three slots for `demo`, and
the steady `demo` load uses less than one slot. SM-1818 records the calculation.

The production identities begin with `demo-typescript-`, `demo-python-`, `demo-go-`, `demo-rust-`,
`demo-ruby-`, `demo-jvm-`, and `demo-dotnet-`, so the
Workers page makes the runtime topology explicit while every overlapping deployment process keeps a
unique lease owner. The dashboard still discovers them entirely through
PostgreSQL; the mount passes no declared worker list. Worker status is explicit: `busy` owns an active lease,
`idle` is a registered worker refreshing its registration with no current work, `recent` completed an
attempt during the bounded five-minute observation window without a live registration, and `offline` is
a declared worker that has stopped refreshing. The global header shows connection state and supports an
explicit refresh. All workers use a 15-second idle polling delay by default; set
`WORKHORSE_WORKER_POLL_MS` to override it. Mantine follows the browser's preferred light or dark
color scheme.

Pausing a worker from the dashboard writes to `workhorse.worker_registry` rather than calling a method
on a local object, so it reaches the worker process. Like cancellation it is cooperative: claiming stops
at the worker's next registration refresh and any handler already running finishes.

The demo declares six slots for each worker. Each worker shares those slots between its owned
queue or queues and `demo-shared`.
Core workers may configure an integer from 1 through 100 and publish
`{ concurrency, activeSlots, draining }` to the registry, but the demo's seven-worker shape is for
lifecycle and queue visibility, not a measured throughput comparison. Use the
`worker-concurrency` lifecycle benchmark against a `_bench` database for invariant-gated concurrency
evidence, and do not infer performance from the dashboard.

The browser refreshes only the active page through its dedicated oRPC reader on a bounded polling cadence.
The default is 15 seconds, with 5-second, 30-second, 1-minute, 5-minute, and manual-only options. It does
not reload on every worker or PostgreSQL notification, so concurrent task volume cannot directly create a
browser request storm. Task filtering and pagination happen in PostgreSQL, so the client never downloads
the full task list.

The System Health integrity panel shows future daily partition coverage, persisted retention lag,
oldest retained data, fully expired days awaiting bounded cleanup, and cumulative rows in the default
history partitions. Retention backlog is shown as degraded because it consumes storage without stopping
dispatch; expired leases, stalled promotion, or missing future partitions remain critical. Demo seeds
intentionally represent a healthy retention state rather than manufacturing time-dependent cleanup
failures.

The reusable `createDemoApplication` boundary remains read-only by default. The one-command local demo
injects a deliberately narrow writable operator that can enqueue test tasks, request cancellation, and
enable or disable its heartbeat schedule. Every action records actor, reason, request ID, timestamp,
target, before/after state, and status in `public.workhorse_demo_audit`. Redrive and arbitrary schedule
editing remain unavailable.

Cancellation is shown as **Cancellation requested** while an active handler still owns the lease and as
**Canceled** only after exact-fence acknowledgement or requested-lease expiry. Ready, future-scheduled,
and durable-wait tasks cancel immediately. The handler receives `CancellationRequestedError` through its
`AbortSignal`; this is cooperative and does not forcibly interrupt JavaScript. The operator attribution is
not authorization, and the demo does not claim exactly-once external effects. Canceling a recurring task
changes only that occurrence, not the schedule or its next fire.

Startup synchronizes a namespaced one-minute heartbeat, a five-minute report, a one-minute lightweight
long-running schedule, the staggered feature-family definitions, and three traffic tiers through
`Queue.syncSchedules`. Each traffic occurrence runs a `demo.traffic-burst` driver that enqueues a burst
of `demo.shared-worker` tasks on `demo-shared`, so all seven workers drain it. A trickle of 2 to 6 tasks
runs every minute, spikes of 40 to 120 tasks land three times an hour, and surges of 200 to 400 tasks
land six times a day. Twice an hour, the `task-group` schedule runs a `demo.task-group-driver`. The
driver creates one sealed task group with one member on each of `demo-python`, `demo-go`,
`demo-rust`, and `demo-ruby`. It names the group `scheduled import` with the UTC date and minute of
its run, for example `scheduled import 2026-12-10 14:17 UTC`. One group in three has a misrouted Ruby member, so that group finishes
with the result `failed`. Each group finishes when its members finish, and it enqueues two of its
three callbacks on `demo-shared`. The driver adds about 340 tasks a day.
All seven workers evaluate due schedules in-process with advisory-lock coordination and SQL-level
occurrence deduplication. The Schedules view reports the live evaluator count for each namespace.
Its maintenance rows use `Maintenance` as the destination because workers call those PostgreSQL
functions directly; they are not tasks sent to a queue. The view distinguishes the application heartbeat from four worker-owned maintenance entries: the fast tick, partition preparation, daily history retention at the configured local time, and terminal/idempotency cleanup. PostgreSQL stores the global IANA maintenance timezone, local retention time, and routine due state. The heartbeat's
audited control updates the durable schedule definition, and Tasks and Workers show each resulting
execution.

Dashboard mounting is optional at the application boundary. Pass `{ dashboard: false }` to
`createDemoApplication` to omit the browser application and oRPC endpoint. React Grab lives only in the demo development frontend; it is not a dependency or asset
of `@stablemates/workhorse-dashboard` and is not included in production.

For the deployable production shape, build and start the compiled demo explicitly:

```bash
pnpm demo:production
```

That path creates the optimized dashboard bundle, then starts the Hono process and all seven worker
processes without Vite, HMR, or React Grab. It does not reset the database, which makes it suitable
as the basis for future public deployment work.

Set `DATABASE_URL_PRIMARY`, `DATABASE_URL_SECONDARY`, and `PORT` to override the local
defaults. The application installs the current Workhorse schema and its idempotent demo table at
startup. Maintenance runs through the workers themselves, so no external scheduler or PostgreSQL
extension is required.

For what a deployment of the site and demo must do, see [DEPLOYMENT.md](DEPLOYMENT.md).

## Inspect the four budget examples

The TypeScript worker runs these examples in the primary workspace only. The examples make no
external requests. The `budget-examples-dashboard-v1` seed step adds seven tasks once, even on a
database with all earlier markers. No reset is necessary. Separately, the `budget-examples`
schedule enqueues `demo.budget-examples` every five minutes, starting at minute 3 of each hour.
This task enqueues another set. After a gap, the schedule keeps only the latest missed occurrence.

1. In **All tasks**, select `budget-demo` in **Any tag**.
2. To isolate one example, select its **Task type** or use its specific tag instead.
3. Open a task to see **Input**, **Task history** and, after success, the result in **Outcome**.
4. On **Queues**, find the budget in **Budgets**. **Start rate** shows tokens. **Blocked** counts
   sampled ready tasks, not suspended checkpoints.

The rates limit when work can start. They do not guarantee exact start times.

- **Claim spacing** (`claim-spacing`). In **Tasks**, open the three `demo.spaced-catalog-page`
  tasks with the same `run` in **Input**. **Claim budget** shows `catalog-pages` and a cost of
  one token. In **Task history**, expand **Budget details** to see a burst of one token and a
  refill rate of one token every 15 seconds.

  Compare the **Claimed** times. With a full bucket and a worker available, expect claims at
  about 0, 15 and 30 seconds. The third task can spend about 30 seconds ready. The last refill
  can confirm that the budget lacked tokens for at least 15 seconds of that wait. The timeline
  shows the wait before **Claimed** and execution time before **Succeeded**. It does not list
  earlier requests that found no tokens. If older events lack budget data, compare the
  timestamps alone. The gaps do not prove why a task waited.

- **Weighted claims** (`weighted-cost`). `contact-imports` holds four tokens and refills four per
  minute. The two `demo.weighted-import` tasks import 200 and 400 contacts. Their `budgetCost`
  values are 2 and 4. After the first claim spends two tokens, the larger import must wait for
  all four, even when three are available.
- **Shared cooldown** (`shared-cooldown`). `demo.provider-429` simulates HTTP 429 and stops refill
  of `provider-429` for 45 seconds. It enqueues one `demo.provider-follow-up` on `demo` and one on
  `report-exports`. Both wait. Refill starts from zero at `cooldownUntil`, then takes 15 seconds
  per token. The caller succeeds without a retry. Its result gives the deadline and both task IDs.
- **Checkpoint permits** (`checkpoint-permit`). `demo.paginated-inventory` reads five items from
  a simulated inventory API, two items per page. The handler needs the `nextCursor` from each
  response to request the next page. It stops when `nextCursor` is `null`.

  Each new page needs a permit from `inventory-calls`. The budget holds one token and refills
  every 45 seconds. Expect a wait before pages 2 and 3. Workhorse adds a random delay of up to
  30 seconds before it checks again. If sets overlap, even page 1 can wait. Workhorse releases
  the lease during each wait. **Suspension** shows the budget and wake time.

  In **Task history**, **Waiting for permit** shows the time from **Permit pending** to
  **Permit check due**. The check does not guarantee a permit. The claims stay on attempt 1.
  **Execution since final claim** excludes the waits. **Attempt history** includes them in the
  elapsed time.

  In **Saved checkpoints**, look for `fetch-page-1`, `fetch-page-2` and `fetch-page-3`. On each
  new claim, the handler reuses saved pages without another charge. In **Outcome**, compare
  `fetchedAt` and `fence` in `pages`. Each saved page keeps the time and fence of its first fetch.

  The worker can still finish older `demo.permitted-sync` tasks. If the seed marker already
  exists, the next scheduled set adds the paginated example.
