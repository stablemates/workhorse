# How does a worker run my tasks?

<!-- scenario-names: mailer-1, email, billing, email.send, invoice.render, worker_pool, deliver, prepare_delivery -->

A worker is a loop in your process that runs your tasks. It claims a task from PostgreSQL, runs the
handler for the task type, and records the result. Then it claims the next task.

The worker controls how many tasks run at the same time and how fast new tasks start. It also
controls what happens to running tasks when the process stops. This guide shows how to start a
worker, size it, stop it, and watch it.

## Register a handler and run the worker

**Example.** A worker named `mailer-1` serves the queues `email` and `billing`.

1. At start, the process registers a handler for the task type `email.send` with `Worker.handle`.
   Then it calls `run`.
2. An app enqueues an `email.send` task, and the worker claims it.
3. The worker calls the handler with the payload and a `HandlerContext`.
4. The handler returns `{ deliveredTo }`. Workhorse stores this JSON value as the result of the
   task, and the task succeeds.

Thus, `Worker.handle` connects one task type to one async function. The call returns the worker, so
you can chain calls and serve many task types with one worker.

```ts
const worker = new Worker(queue, {
  queues: ["email", "billing"],
  concurrency: workerConcurrency,
});
worker.handle("email.send", async (payload: { to: string }, ctx) => {
  await mailer.send(payload.to, { signal: ctx.signal });
  return { deliveredTo: payload.to };
});
await worker.run();
```

`run` claims and runs tasks until you stop the worker. To connect its lifetime to your process,
give an `AbortSignal` to `worker.run(signal)`. `runOnce` runs one claim-and-run pass and returns
whether a handler ran. Use `runOnce` in tests and scripts. If you call `runOnce` in a loop, wait
after it returns `false`.

The `HandlerContext` holds the claimed task, its `AbortSignal`, checkpoints, durable waits, and
progress. Each write through the context carries the current
[fence token](020-leases-and-fences.md), the number that proves which claim owns the task. Thus,
handler code cannot write as an old owner after another worker owns the task.

<details>
<summary>Reference: handlers and run methods</summary>

| Call                 | Behavior                                                                  |
| -------------------- | ------------------------------------------------------------------------- |
| `Worker.handle`      | Binds one task type to a handler. Returns the worker, so calls chain.     |
| `worker.run(signal)` | Claims and runs tasks until the `AbortSignal` aborts or the worker stops. |
| `runOnce`            | Runs one claim-and-run pass and returns whether a handler ran.            |

A handler receives the payload and a `HandlerContext`. Its JSON return value becomes the `result`
of the task. A handler that returns no value stores the result `null`. In TypeScript, a handler
whose result type includes `null`, as the default `Json` does, can return no value. A handler whose
result type excludes `null` must return a value. A thrown error fails the attempt, and the task
retries while attempts remain.

More detail: [Task lifecycle: Worker concurrency and lifecycle](../architecture/lifecycle.md#worker-concurrency-and-lifecycle) and [Data model: Value size limits](../architecture/data-model.md#value-size-limits).

</details>

## Fill the worker slots

The `concurrency` option sets the number of slots of a worker. One slot runs one task. The worker
keeps its slots full with as few claims as possible.

**Example.** `mailer-1` has a `concurrency` of 8, so it has eight slots.

1. At start, all eight slots are free. The worker sends one claim to `email` for eight tasks, and
   PostgreSQL returns eight. Each task holds its own [lease](020-leases-and-fences.md).
2. One `email` task finishes. No claim is in flight, so the worker sends a claim for one task. The
   worker rotates across its queues, so this claim goes to `billing`.
3. Two more `email` tasks finish while that claim is in flight. Now enough slots are free for a
   second claim, so the worker sends a claim to `email` for two tasks.
4. During all of these steps, one heartbeat timer renews all leases of the worker in one batch.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/workers-slots-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/workers-slots-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/workers-slots-dark.png">
  <img src="../../site/public/diagrams/workers-slots-light.png" width="960" alt="A worker fills its free slots with as few claims as possible">
</picture>

Thus, a busy worker does not wait for one claim to return before it sends the next claim. It sends
another claim when enough slots are free. This keeps the slots full without one round trip for each
task.

The worker never claims more tasks than it has free slots, because each claimed task holds a lease.
It stops claiming when its slots are full or its queues are empty. PostgreSQL checks each task in a
claim separately, so ordering and admission policies apply to each task.

In TypeScript, Python, and Go, a task stays in the heartbeat batch after its handler returns, until
its final write is done. In Rust, a task leaves the batch when its handler returns. In Ruby, the
JVM, and .NET, a task leaves the batch after the result checks, before its final write. Each task has its own
abort signal and its own final write. Thus, the cancellation and the result of one task do not
depend on another task.

A handler that runs a statement on the pool of the worker borrows a connection for that statement.
Thus a worker with more slots needs a larger pool.
[The connection budget](390-connection-pooling.md#budget-the-connections-that-each-worker-holds)
gives a starting size and the exceptions.

`concurrency` applies to one worker. Each added worker adds slots. If the fleet must share one budget
of running tasks, use a [concurrency policy](240-concurrency-policies.md). If the fleet must share
one start rate, use a [rate limit](250-rate-limits.md).

<details>
<summary>Reference: slots and claims</summary>

**`concurrency`**

| SDK        | Option                       | Range    | Default |
| ---------- | ---------------------------- | -------- | ------- |
| TypeScript | `WorkerOptions.concurrency`  | 1 to 100 | 1       |
| Python     | `concurrency`                | 1 to 100 | 1       |
| Go         | `WorkerOptions.Concurrency`  | 1 to 100 | 1       |
| Rust       | `WorkerOptions::concurrency` | 1 to 100 | 1       |
| Ruby       | `concurrency:`               | 1 to 100 | 1       |
| Java       | `Worker.Builder.concurrency` | 1 to 100 | 1       |
| Kotlin     | `WorkerScope.concurrency`    | 1 to 100 | 1       |
| .NET       | `WorkerOptions.Concurrency`  | 1 to 100 | 1       |

**Claim rules.** Each claim calls `claim_many_v2` for a number of slots. A claim in flight reserves
its limit, so the free slots are `concurrency` minus the running handlers minus the reserved slots.

1. With no claim in flight, any free slot starts a claim for all free slots.
2. With a claim in flight, another claim starts only when the free slots reach
   `ceil(concurrency / 4)`. Thus, at most four claims are in flight.
3. The queue cursor advances after every claim attempt.
4. Tasks that a claim returns after `stop`, `pause`, or an error still run, because each task holds
   a lease.

The shared runtime fixture pins, at concurrency 8, the claim limits 8, 1, and 2 with two claims in
flight.

**Heartbeats.** One round for each worker sends every active lease through `heartbeat_many_v2`.
Rounds never overlap. A busy retry sends only the busy leases between two rounds. On the dedicated
heartbeat connection, the rounds of the workers on one pool share one transaction and one
`heartbeat_pool_v1` statement, in every SDK except .NET. A .NET round sends one transaction for each
worker and each 100 leases.

`claim_v1` is the same call as `claim_many_v2` with a limit of 1.

More detail: [Task lifecycle: Dispatch loop](../architecture/lifecycle.md#dispatch-loop), [Task lifecycle: Claim errors](../architecture/lifecycle.md#claim-errors), [Task lifecycle: Worker options](../architecture/lifecycle.md#worker-options), [Task lifecycle: Claim](../architecture/lifecycle.md#claim), [Task lifecycle: Busy retry](../architecture/lifecycle.md#busy-retry), and [Task lifecycle: Pool renewal](../architecture/lifecycle.md#pool-renewal).

</details>

## Serve several queues from one worker

One worker can serve several queues with one identity and one budget of slots. The worker rotates
across its queues, so a busy queue cannot hide the tasks of another queue.

**Example.** `mailer-1` serves `email` and `billing`. The `email` queue always has ready tasks. One
`billing` task arrives.

1. The worker claims from `email`. Then it moves its queue cursor to the next queue.
2. The next claim goes to `billing`. The `billing` task gets a slot, although `email` is never
   empty.

Thus, each queue of the worker gets claims in turn.

On the fast tier, a completion can claim the next task of its own queue in the same statement. Thus,
a busy fast-tier queue can keep every slot of the worker. If another queue of the worker had no claim
for one fairness interval, a time that follows the poll interval, the next completion claims no task. Its slot becomes free, and the next
claim continues the queue rotation. If that claim asks the busy queue first, a second completion gives
up its claim, and the claim after it asks the other queue. Then the completions refill their slots
again.

Give `queue` for one queue name or `queues` for several names. If you give neither option, the
worker uses the default queue of the queue client. A [batch handler](315-batch-handlers.md) receives
tasks from one queue at a time.

Put queues that share handlers and operational policy in one worker with several slots. Add a second
worker if the tasks need a different lease, retry override, schedule namespace, or set of handlers.

A worker finds the [tier](305-fast-tier.md) of each queue itself. Thus, a fast-tier queue needs no
worker option. On the fast tier, a busy worker in each language divides its slots into
[cohorts](305-fast-tier.md#run-workers-with-no-tier-configuration), which complete separately.

<details>
<summary>Reference: queue set</summary>

- `WorkerOptions.queues` takes one or more non-empty queue names. Duplicate names collapse to one
  entry, in first-occurrence order.
- `WorkerOptions.queue` takes a single name.
- If you supply both options, the constructor throws. Python raises `ValueError`.
- If you supply neither option, the worker uses `WorkerQueueApi.defaultQueue`.

One worker identity, one pause state, and one `concurrency` budget cover the whole queue set.

More detail: [Task lifecycle: Queue set](../architecture/lifecycle.md#queue-set).

</details>

<details>
<summary>Reference: queue fairness on the fast tier</summary>

- The worker records when a claim last asked each queue. The rule applies only to a worker with
  more than one queue.
- The fairness interval is the poll interval, but at least 250 ms. Without an explicit poll
  interval, it is 250 ms, also while the worker listens for notifications.
- If another queue had no claim for one fairness interval, the next fast-tier completion claims with
  limit 0. Only one completion at a time gives up its claim, until the next plain claim starts.
- Until that plain claim starts, a fused claim asks only for the slot of its own task.
- While a plain claim is in flight, a fused claim below the refill batch still asks for the slot of
  its own task.

More detail: [Fast tier: Queue fairness](../architecture/fast-tier.md#queue-fairness) and [Fast tier: Fused completion](../architecture/fast-tier.md#fused-completion).

</details>

## Wait for work without constant polling

An idle worker must find new tasks quickly, but it must not query the database all the time.
PostgreSQL notifications wake the worker, and a slow poll is the fallback.

**Example.** `mailer-1` finished all its tasks, and both of its queues are empty.

1. The worker becomes idle and listens for `workhorse_tasks` notifications.
2. An app commits an enqueue to `email`. PostgreSQL sends a notification that names `email`.
3. The worker wakes. Its last claim found no task, so it waits a short random delay. Then it claims
   the task.

Thus, one enqueue does not make all idle workers query at the same time. A busy worker does not wait
the random delay, and it claims at once. A dependency release sends a notification for each
completion, so a delay on each claim slows a busy worker.

A notification is only a hint. The state in the database is the authority. If the listener
connection fails, the worker can lose a notification. Then the worker finds the task at its next
fallback poll. Thus, a lost notification can delay a claim, but the task does not stay unclaimed.
After a listener failure, the worker connects the listener again.

If the worker has no listener, each empty check makes the next wait longer, up to a limit. The wait
returns to its start value when a claim finds a task. In TypeScript, `pollMs` sets the fallback
poll.

Each worker gets wake hints only for its own queues. Promotion, a regular background pass that moves
due tasks to `ready`, notifies each affected queue separately. [Recovery](020-leases-and-fences.md)
does the same. Thus, tasks on one queue do not wake the workers of another queue. A notification
wakes the claim loop only. It does not change the timing of maintenance or registration.

In every SDK, the workers that share one pool identity also share one listener connection. The
pool identity is the object or address that each language uses as the key, such as a TypeScript
pool or a JVM `DataSource`. [Connection pooling](390-connection-pooling.md) gives the key for each
language.

<details>
<summary>Reference: polling cadence</summary>

| Case                                          | Wait                                       |
| --------------------------------------------- | ------------------------------------------ |
| Listener connected (`run()`)                  | 5,000 ms fallback poll, ±10% jitter        |
| Notification after an empty claim             | Random delay of 0 to 50 ms before claiming |
| Notification after a claim that found work    | No delay                                   |
| Explicit `pollMs` (`poll_ms`, `PollInterval`) | Replaces the base; no cap with a listener  |
| No listener, consecutive empty waits          | Doubles up to a 5,000 ms cap, ±10% jitter  |
| No listener, starting wait                    | 250 ms                                     |
| TypeScript `runOnce()`                        | No wait; never opens a listener            |

- A payload that names a configured queue, or `*`, wakes the worker.
- `promote_v1`, `run_task_now_v1`, `recover_expired_v1`, `sync_concurrency_policies_v1`, and
  `sync_rate_limit_policies_v1` notify once for each affected queue.
- A failed listener reconnects after exponential delays from 100 ms to 5,000 ms, with ±10% jitter.
  Every reconnect wakes its subscribers.
- A listener that has not run `LISTEN` yet, or that reconnects, counts as no listener. The worker
  uses the 250 ms starting wait until `LISTEN` succeeds.
- A lost listener wakes the worker. The backoff then restarts at 250 ms, because the empty claims
  of the live period do not count.
- While the listener is connected, an explicit poll interval keeps its value: no backoff and no
  cap. Without a listener, the 5,000 ms cap also applies to it.
- The jitter applies after the cap. Python, Ruby, the JVM, and .NET then cut each wait to the
  registry interval.
- A worker never polls because its pool is small. A pool below the minimum size fails at
  construction. If the worker cannot know the size, the startup check refuses a pool that has no room
  for the startup connections. Go `WorkerOptions.PollingOnly` disables the listener for a transaction-mode pooler.

More detail: [Operations and CLI: Polling cadence](../architecture/operations.md#polling-cadence) and [Operations and CLI: Task notifications](../architecture/operations.md#task-notifications).

</details>

## Run workers in their own process

Queue depth and HTTP traffic seldom need the same number of processes. Thus, run your workers in
their own process, separate from your web app.

**Example.** `mailer-1` runs in its own process, separate from the web app.

1. At 09:00, HTTP traffic increases to three times its usual level. The operator scales the web app
   to six processes. The worker process does not change.
2. At 09:30, many tasks wait in the `email` queue. The operator starts a second worker process. The
   web app does not change.
3. At 10:00, a deploy restarts the worker process. The web app continues to serve requests while the
   new worker process starts.

Thus, each side scales and restarts alone, and web requests continue during a worker restart. The
worker process owns its database connections, its workers, optional probes, signal handling, and
shutdown.

In TypeScript, `defineWorkerProcess` describes the adapter and the workers. The `workhorse worker`
CLI loads the compiled definition and adds signal handling and supervision.

```ts
export default defineWorkerProcess({
  adapter: () => createWorkhorseAdapter(adapterOptions),
  workers: [
    {
      options: { queues: ["email", "billing"], concurrency: workerConcurrency },
      configure(worker) {
        worker.handle("email.send", sendEmail);
      },
    },
  ],
});
```

Compile the definition before the CLI imports it. The CLI does not install a TypeScript loader.

The other SDKs give the same process boundary:

- A Go app creates the boundary with `signal.NotifyContext`. Then it gives that context to
  `Worker.Run`.
- A Rust app calls `run_worker_process`, which drains the worker on `SIGINT` or `SIGTERM`. To
  control the boundary yourself, give a shutdown future to `Worker::run`.
- A Ruby app calls `Stablemates::Workhorse.run_worker_process`. It drains the worker on `SIGINT` or
  `SIGTERM` within `shutdown_grace`. To control the boundary yourself, call `Worker#run` on a
  thread, and call `Worker#stop` from your own signal handling.
- A Java or Kotlin program without Spring calls `WorkerProcess.runWorkerProcess(worker)`. It drains
  the worker on `SIGINT` or `SIGTERM` within `shutdownGrace` and a short cleanup. To control the
  boundary yourself, call `Worker.run` and call `Worker.stop` from your own code.
- A Spring Boot worker process sets `workhorse.worker.enabled=true`. Spring stops the worker before
  the `DataSource` closes. Keep `spring.lifecycle.timeout-per-shutdown-phase` above
  `workhorse.worker.shutdown-grace` and the cleanup after it. If the Spring timeout is shorter,
  Spring continues its shutdown before the drain ends.
- A .NET app uses the Generic Host and the `Workhorse.Hosting` package.
  `services.AddWorkhorse(configuration)` registers `Queue` and `Admin`, and `AddWorkhorseWorker`
  registers the hosted worker. Then `host.RunAsync()` runs the worker until the host stops. The
  core package has no process helper. The `ConsoleLifetime` of the host handles `SIGINT`,
  `SIGQUIT`, and `SIGTERM`, and the worker drains. A program without a host calls
  `worker.RunAsync(token)` with a token that it cancels itself.

A .NET handler can also be a service of the host. Implement `ITaskHandler<TPayload>`, and register
the type with `AddWorkhorseHandler<THandler, TPayload>()`. For each attempt, the worker resolves the
handler in a new service scope. Thus, the handler can take a scoped service, such as a `DbContext`.
The scope ends when the handler task completes.

Write each .NET handler so that it awaits its I/O. The worker starts each handler with `Task.Run`,
so a synchronous start of a handler does not block dispatch. But a handler that blocks thread-pool
threads can starve the pool. Then dispatch and the other handlers slow down. The heartbeat runs on
a dedicated thread, so the lease renewals continue.

Keep `HostOptions.ShutdownTimeout` above the `ShutdownGrace` of the worker plus the unwind window.
If the timeout is shorter, the host can stop before the worker drains. The hosted worker then logs
one warning at startup.

In Go and Rust, a handler panic becomes a recorded failure of the attempt. In Ruby, Java, Kotlin,
and C#, an exception from a handler does the same. In each case, the worker process continues to
run later tasks. A fatal JVM error from an ordinary Java or Kotlin handler, such as an
out-of-memory error, is different. It ends the run of the worker. A C# handler exception never
ends the run or stops the host. The worker records each exception as the error of the attempt.

<details>
<summary>Reference: process entry points</summary>

| SDK         | Entry point                                                                                    |
| ----------- | ---------------------------------------------------------------------------------------------- |
| TypeScript  | `defineWorkerProcess()`, then `runWorkerProcess()` or `workhorse worker --config`              |
| TypeScript  | `startWorkerProcess()`, without global signal handling                                         |
| Python      | `run_worker_process(worker, *, shutdown_timeout_ms, force_exit)`                               |
| Go          | A context from `signal.NotifyContext`, passed to `Worker.Run`                                  |
| Rust        | `run_worker_process(&worker)`                                                                  |
| Ruby        | `Stablemates::Workhorse.run_worker_process(worker)`, bounded by `shutdown_grace`               |
| Java        | `WorkerProcess.runWorkerProcess(worker)`, bounded by `shutdownGrace` plus about 2 s of cleanup |
| Kotlin      | The same Java call, on a `Worker` from `workhorseWorker`                                       |
| Spring Boot | `workhorse.worker.enabled=true`; `WorkerLifecycle` drains the worker                           |
| .NET        | The Generic Host: `AddWorkhorse`, `AddWorkhorseWorker`, then `host.RunAsync()`                 |
| .NET        | `Worker.RunAsync(stoppingToken)`, without a host                                               |

- A Spring Boot application keeps `spring.lifecycle.timeout-per-shutdown-phase` above
  `workhorse.worker.shutdown-grace` plus 2 s.
- A `java.lang.Error` from an ordinary Java handler ends the run, and `run` throws it after the
  drain. A batch handler `Error` fails each task in the batch instead.
- A .NET host keeps `HostOptions.ShutdownTimeout`, default 30 s, above `ShutdownGrace`, default
  25 s, plus the unwind window of 250 ms. Otherwise the hosted worker logs one warning at startup.
- The .NET hosted worker is a `BackgroundService`. If `Worker.RunAsync` throws, the service logs
  the error, sets `Environment.ExitCode` to 1, and throws again, so the host stops.
- A .NET handler exception fails the attempt. The error `name` is the type name of the exception
  without a generic arity suffix, and the `stack` is `exception.ToString()`.

The optional TypeScript probe listener reports liveness while the process runs or drains. It
reports readiness only while the process accepts claims.

More detail: [Operations and CLI: Worker process lifecycle](../architecture/operations.md#worker-process-lifecycle), [Schema and SQL protocol: JVM worker processes](../architecture/schema-and-protocol.md#jvm-worker-processes), [Schema and SQL protocol: Spring Boot starter](../architecture/schema-and-protocol.md#spring-boot-starter), [Schema and SQL protocol: JVM failure settlement](../architecture/schema-and-protocol.md#jvm-failure-settlement), [Schema and SQL protocol: .NET hosting](../architecture/schema-and-protocol.md#net-hosting), [Schema and SQL protocol: .NET handler threads](../architecture/schema-and-protocol.md#net-handler-threads), and [Schema and SQL protocol: .NET failure settlement](../architecture/schema-and-protocol.md#net-failure-settlement).

</details>

## Shut down a worker cleanly

A deploy stops worker processes. A clean shutdown lets running tasks finish, and it loses no task.

**Example.** A deploy sends `SIGTERM` to the TypeScript process of `mailer-1`. The process runs
three `email.send` tasks.

1. At 0 s, the process stops claiming new tasks. The three tasks continue to run, and their leases
   continue to renew.
2. At 4 s, two tasks finish and write their results.
3. At the drain deadline, the process aborts the signal of the third handler.
4. The third handler ignores its abort signal and continues to run.
5. After a short unwind window, the process exits. The third task is still active, so its lease
   expires. Then [recovery](020-leases-and-fences.md) gives the task to another worker.

If the third handler stops at its abort signal and throws, the worker releases the task to its
queue before the process exits. The task keeps its attempt, so the deploy does not use one of its
retries. If the handler returns a value in the window, the worker completes the task.

The abort decides this, not the error. In all seven SDKs, any error that the handler throws after
the abort releases the task. A result that the task cannot store, such as a result above its size
limit, also releases it. Only a handler panic in Go or Rust fails the attempt. A handler that fails
before the abort keeps the usual retry of a failure.

If all three tasks finish before the deadline, the process closes its connections after the last
final write. A second signal makes the process exit at once, without the drain.

Thus, these rules apply to a shutdown:

- A claim that is in flight can return after the shutdown starts. The worker drains that task and
  does not abandon it. A TypeScript worker has no limit of its own for that wait, but the process
  deadline still ends it. Each other SDK ends or cancels the wait at its stop deadline or its
  grace. If a claim leases a task after that limit, the task can stay active until recovery makes
  it available again.
- A maintenance pass or a claim can wait for a lock that another session holds. The stop budget is
  the time that the SDK gives one step of a stop, for example its shutdown grace. If the statement
  waits longer, the worker logs one `workhorse.worker.statement_slow` warning that names the
  statement. The statement continues to wait, and the warning does not change it.
- You can configure the drain deadline. Thus, a handler that ignores its abort signal cannot block
  a deploy indefinitely.
- A hard kill leaves tasks active. Their leases expire, and recovery makes the tasks available again.
  No task is lost, but recovery takes more time.
- A shutdown does not cancel tasks. The process stops running them, so another worker can run them.

A Python process gets the same boundary when it gives its configured `Worker` to
`run_worker_process`. Keep the connection context outside that call, so the connections close
after the drain.

<details>
<summary>Reference: shutdown deadline</summary>

| SDK        | Option                                 | Default   | Range                        | Zero                |
| ---------- | -------------------------------------- | --------- | ---------------------------- | ------------------- |
| TypeScript | `shutdownTimeoutMs`                    | 25,000 ms | 1 to 3,600,000 ms            | Refused             |
| Python     | `shutdown_timeout_ms`                  | 25,000 ms | 1 to 3,600,000 ms            | Refused             |
| Go         | `WorkerOptions.ShutdownGracePeriod`    | 25,000 ms | 1 to 86,400,000 ms, whole ms | Selects the default |
| Rust       | `WorkerOptions::shutdown_grace_period` | 25 s      | 1 to 86,400,000 ms, whole ms | Refused             |
| Ruby       | `shutdown_grace`                       | 25 s      | 0 to 86,400 s                | No handler wait     |
| JVM        | `Worker.Builder.shutdownGrace`         | 25 s      | 0 to 1 day                   | No handler wait     |
| .NET       | `WorkerOptions.ShutdownGrace`          | 25 s      | 0 to 1 day                   | No handler wait     |

With a zero grace, a Ruby, JVM, or .NET worker cancels its handlers, and the stop ends within the
250 ms unwind window.

**Claims in flight after a stop**

| SDK           | Wait for a claim in flight                                                                                               |
| ------------- | ------------------------------------------------------------------------------------------------------------------------ |
| TypeScript    | No limit in the worker. The process deadline ends the wait.                                                              |
| Python        | Until the stop deadline, max(`heartbeat_ms`, 5 s) after `stop()`                                                         |
| Go            | Until the grace ends. Then the worker cancels the claim and waits for it to return.                                      |
| Rust and Ruby | Until the grace ends                                                                                                     |
| JVM and .NET  | Until the grace ends, but not earlier than 250 ms after the dispatch loop ends and not later than 250 ms after the grace |

**Warning for a long maintenance pass or claim**

`workhorse.worker.statement_slow` fires once when a maintenance pass or a claim waits longer than
the stop budget. `workhorse.worker.elapsed_ms` is the wait at the moment of the warning.

| Value                 | Key                           |
| --------------------- | ----------------------------- |
| Worker                | `workhorse.worker.id`         |
| `maintenance`/`claim` | `workhorse.worker.statement`  |
| Wait in milliseconds  | `workhorse.worker.elapsed_ms` |

Each of the seven SDKs writes the values under these keys.

| SDK        | Stop budget                                       |
| ---------- | ------------------------------------------------- |
| TypeScript | max(`heartbeatMs`, 5 s)                           |
| Python     | max(`heartbeat_ms`, 5 s)                          |
| Go         | `ShutdownGracePeriod`, 25 s by default            |
| Rust       | `shutdown_grace_period`, 25 s by default          |
| Ruby       | `shutdown_grace`, 25 s by default. 0 turns it off |
| JVM        | `shutdownGrace`, 25 s by default. 0 turns it off  |
| .NET       | `ShutdownGrace`, 25 s by default. 0 turns it off  |

**TypeScript process exits**

| Event                          | Exit                                                             |
| ------------------------------ | ---------------------------------------------------------------- |
| Second signal                  | Conventional signal code                                         |
| Missed deadline, clean unwind  | Code 0, after the handler abort and a 250 ms unwind window       |
| Missed deadline, stuck handler | Code 1, after the handler abort and a 250 ms unwind window       |
| Unexpected worker-loop failure | Stops sibling workers, applies the same drain, fails the process |

The second signal to a Python process calls `force_exit` with 128 plus the signal number: 130 for
`SIGINT`, 143 for `SIGTERM`. A missed deadline cancels the token of each running handler, waits
0.25 s, and calls `force_exit`: with 0 if every handler stopped in that window and the worker run
ended without an error, and with 1 otherwise. In that window, a handler that raises releases its
task through
`release_owned_v1`, and a handler that returns a value completes it.

The first signal marks readiness false and calls `stop()` on every worker. Active handlers and their
heartbeat batch continue. Process termination never writes a durable task cancellation.

More detail: [Operations and CLI: Shutdown deadline and failure](../architecture/operations.md#shutdown-deadline-and-failure), [Schema and SQL protocol: Python worker processes](../architecture/schema-and-protocol.md#python-worker-processes), [Go shutdown grace period](../architecture/schema-and-protocol.md#shutdown-grace-period), [Rust worker](../architecture/schema-and-protocol.md#rust-worker), [Ruby worker construction](../architecture/schema-and-protocol.md#worker-construction), [JVM worker](../architecture/schema-and-protocol.md#jvm-worker), [.NET worker](../architecture/schema-and-protocol.md#net-worker), and [Task lifecycle: Statement bounds](../architecture/lifecycle.md#statement-bounds).

</details>

## Shut down a Go or Rust worker

A Go or Rust worker stops when its caller tells it to stop. A grace period limits the time that the
worker waits for running handlers.

**Example.** `mailer-1` is a Go worker. It runs two tasks when its `Run` context ends, and one claim
is in flight.

1. The grace period starts at once. It starts when `Run` stops, before `Run` waits for the claim.
2. The claim returns in time, and its task runs.
3. One handler ignores its cancellation. At the deadline, `Run` cancels the handler and gives it a
   short time to unwind.
4. `Run` returns `ErrShutdownIncomplete`. The handler continues to run in the process, but its lease
   does not renew. Recovery can run the task again on another worker.

Thus, when `Run` returns, the process does not exit. A Go app gives a context from
`signal.NotifyContext` to `Worker.Run`, and `WorkerOptions.ShutdownGracePeriod` sets the grace
period.

The grace period also starts when a lifecycle error stops the run. The deadline applies to each
shutdown step. This includes a claim in flight and the registry update that marks the worker as
draining. If the deadline stops a claim, that claim can hold a lease that it did not return.
Recovery takes that task after the lease expires.

A handler that the deadline cancels does not make a clean shutdown an error:

- If the handler returns an error, the worker returns its task to the queue and charges no attempt.
- If the handler returns a value that the task cannot store, the worker also returns its task.
- If the handler returns a value, the worker completes its task.
- If the handler panics, the panic fails that attempt. The worker continues to serve later tasks.

A Rust worker starts its grace period, `shutdown_grace_period`, when `Worker::run` sees its shutdown
future. The same deadline applies to a claim in flight and to the registry update that marks the
worker as draining. After the deadline, a short cleanup window applies to deregistration and to the
release of the heartbeat connection. Thus, a locked registry row or a stalled heartbeat cannot keep
`run` from returning.

<details>
<summary>Reference: Go shutdown grace period</summary>

When `ShutdownGracePeriod` expires, `Run` acts in this order:

1. It cancels every handler that still runs.
2. It allows 250 ms for those handlers to unwind.
3. It stops renewing the leases of the handlers that still run.
4. It returns an error that matches `ErrShutdownIncomplete` and names how many handlers it
   abandoned.

- The deadline cancels an in-flight claim, a fused completion claim, and the draining registration
  refresh.
- `deregister_worker_v2` then gets at most 1,000 ms.
- After the deadline, the drain does not report an execution error that matches `context.Canceled`.
- A handler that returns an error after its cancellation charges no attempt. `release_owned_v1`
  returns its task to the queue, and a failed release leaves the task to lease recovery. A value
  that the task cannot store also goes to `release_owned_v1`.
- A handler that returns a value after its cancellation completes its task through `complete_v1`,
  and a failed completion leaves the task to lease recovery.
- A handler panic becomes a `HandlerPanicError` and fails that attempt. `failAfterShutdown` writes
  that failure in the same unwind period.

More detail: [Schema and SQL protocol: Shutdown grace period](../architecture/schema-and-protocol.md#shutdown-grace-period).

</details>

<details>
<summary>Reference: Rust shutdown</summary>

- The deadline is fixed when the dispatcher observes `shutdown`. Claims in flight, the draining
  `register_worker_v2` refresh, and running handlers all spend from it.
- A claim that is still pending at the deadline is dropped. Any task it claimed stays leased until
  recovery.
- Handlers that still run when grace ends see `CancelReason::Shutdown` and get 250 ms to unwind.
- A handler that returns an error after that cancellation charges no attempt. `release_owned_v1`
  returns its task to the queue. A value that the task cannot store, such as a value above
  `result_max_bytes`, also goes to `release_owned_v1`. A panic still fails the attempt.
- `run` abandons the handlers that outlive that window and returns `Error::ShutdownIncomplete`.
- The cleanup window covers the stop of the registry loop and the listener, `deregister_worker_v2`,
  and the release of the heartbeat connection. It ends 1 s after the later of the deadline and the
  end of the drain.

More detail: [Schema and SQL protocol: Shutdown](../architecture/schema-and-protocol.md#shutdown) and [Schema and SQL protocol: Cleanup window](../architecture/schema-and-protocol.md#cleanup-window).

</details>

## Shut down a .NET worker

A .NET worker stops when its stopping token is cancelled. In a Generic Host, the `ConsoleLifetime`
cancels that token when the process gets a stop signal. A grace period limits the time that the
worker waits for running handlers.

**Example.** `mailer-1` is a .NET worker in a Generic Host. A deploy sends `SIGTERM` while two
handlers run.

1. The host cancels the stopping token of `Worker.RunAsync`. The worker stops claiming, and the
   leases of the two tasks continue to renew.
2. One handler finishes within the `ShutdownGrace` of the worker, and the worker completes its task.
3. The other handler ignores its cancellation token. At the end of the grace period, the worker
   sets `CancelReason.Shutdown` and cancels the token of that handler.
4. The handler does not finish in the unwind window. The worker stops renewing its lease, and
   `RunAsync` throws `ShutdownIncompleteException`.
5. The lease expires. Then [recovery](020-leases-and-fences.md) gives the task to another worker.

Thus, the stop takes at most the grace period plus the unwind window. With the defaults, this time
fits inside the shutdown timeout of the host. The worker cannot stop a handler that ignores its
token, because .NET has no safe way to abort a thread. The worker abandons that handler.

A handler that stops for the shutdown does not use an attempt. If it throws any exception after the
cancellation, or returns a result that the task cannot store, the worker returns its task to the
queue. In a host, a `ShutdownIncompleteException` makes
the hosted worker set a failure exit code for the process.

<details>
<summary>Reference: .NET shutdown</summary>

When the stopping token of `Worker.RunAsync` is cancelled, the worker acts in this order:

1. It stops claiming.
2. It lets the running handlers finish within `WorkerOptions.ShutdownGrace`, default 25 s.
3. It sets `CancelReason.Shutdown` on each `HandlerContext` that still runs. Then it cancels the
   `CancellationToken` of that context.
4. It allows 250 ms for those handlers to unwind.
5. It stops renewing the leases of the handlers that still run. `RunAsync` throws
   `ShutdownIncompleteException`, and `Abandoned` holds the number of those handlers.

- A handler that throws any exception after `CancelReason.Shutdown` charges no attempt.
  `release_owned_v1` returns its task to the queue. A result that the task cannot store goes there
  too.
- The total stop time is `ShutdownGrace` plus 250 ms. With the defaults, it fits inside the
  `HostOptions.ShutdownTimeout` default of 30 s.
- `Worker` installs no signal handler. The `ConsoleLifetime` of the Generic Host handles `SIGINT`,
  `SIGQUIT`, and `SIGTERM`.
- `Worker.DisposeAsync` stops the worker and waits for the drain.
- If `RunAsync` throws in a host, the hosted worker logs the error and sets `Environment.ExitCode`
  to 1.

More detail: [Schema and SQL protocol: .NET running and stopping](../architecture/schema-and-protocol.md#net-running-and-stopping), [Schema and SQL protocol: .NET hosting](../architecture/schema-and-protocol.md#net-hosting), and [Schema and SQL protocol: Shutdown grace period](../architecture/schema-and-protocol.md#shutdown-grace-period).

</details>

## Pause, stop, and drain a worker

A pause stops new claims for a time, and the running tasks finish. Your code can pause a worker, and
an operator can pause it from outside the process. The two pauses are separate.

**Example.** An operator pauses `mailer-1` from the dashboard while a downstream service is under
repair.

1. Workhorse stores the pause in the database, on the row of the worker in `worker_registry`.
2. At its next registry refresh, the worker reads the pause and stops claiming. Its running tasks
   finish.
3. The code of the worker calls `Worker.resume`. The operator pause stays in effect.
4. After a deploy, the process restarts. The new process starts without a pause.

Thus, two different controls use the word "pause":

- **Local.** In TypeScript and Python, `Worker.pause` stops this worker from claiming, and active
  handlers finish. `Worker.resume` lets the worker claim again, and `Worker.isPaused` reads the
  effective state. A Ruby worker has the same `pause` and `resume` methods. A Java worker has
  `pause`, `resume`, and `isPaused`. A .NET worker has `Pause`, `Resume`, and `IsPaused`.
- **Operator.** `Admin.setWorkerPaused` stores the pause in `worker_registry`. A dashboard, or
  `workhorse admin pause-worker` in the [terminal](380-admin-cli-and-tui.md), can then pause a
  process that it does not host. TypeScript, Python, Go, Rust, Ruby, Java, and .NET workers read
  the pause at their next registry refresh.

A local resume cannot clear an operator pause. If it could, the fleet could undo a pause that an
operator sets from a dashboard. But an operator pause applies only to the process that it names. A
restarted process starts without it.

A short connection loss does not end an operator pause. If a process stops its refreshes for a time,
maintenance removes its stale row but keeps its pause for a limited time. If the same process
registers again before the kept pause expires, it is still paused. An operator resume ends the kept
pause.

`Worker.stop` drains the worker. The worker takes no new claims, and active handlers run to
completion. Then `run` returns. On `SIGTERM`, the worker process stops its workers for you.

A pause is cooperative, as [cancellation](120-cancellation.md) is. Tasks that already run continue
to completion. If work must stop durably and stay stopped after worker restarts, pause the queue
with `Admin.pauseQueue`, not the worker.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/worker-identity-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/worker-identity-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/worker-identity-dark.png">
  <img src="../../site/public/diagrams/worker-identity-light.png" width="800" alt="Two workers named mailer have different generated IDs. Pausing one instance leaves the other free to claim.">
</picture>

The SDK generates the worker ID. A worker name is an optional display label, not a selector.
`workhorse admin workers` shows the full ID and name. Read the current ID before each pause or
resume. If a script needs one live worker with a name, stop on zero or multiple matches. Never
use the name in place of the ID. A replacement does not inherit a pause. Pause the queue to stop
claims across deployments.

<details>
<summary>Reference: operator pause</summary>

- `admin pause-worker` and `admin resume-worker` write `worker_registry.paused` through
  `Admin.setWorkerPaused`. An unregistered worker ID exits 1 with `is not registered`.
- `set_worker_paused_v1` validates `paused_by` (1 to 200 characters), `paused_reason` (1 to 2,000
  characters), and the request ID (1 to 512 UTF-8 bytes).
- Each worker start announces a new `instance_id`. `register_worker_v2` keeps the pause only while
  that instance continues to refresh. A new instance of the same worker ID clears the pause.
- `prune_worker_registry_v1` keeps a row for at least three of its `registry_interval_ms`. When it
  removes a paused row, `worker_pause_tombstone` keeps the pause of that `instance_id` for one day
  or three registration intervals, whichever is longer. A registration of the same instance in that
  time restores the pause. A resume or a deregistration of the instance ends it.
- A worker cannot write `paused`, and an operator cannot write the runtime columns.

More detail: [Data model: Pause scope](../architecture/data-model.md#pause-scope), [Data model: Pause after a prune](../architecture/data-model.md#pause-after-a-prune), [Data model: Pause ownership](../architecture/data-model.md#pause-ownership), and [Operations and CLI: Worker pause](../architecture/operations.md#worker-pause).

</details>

## Read fleet state carefully

Each worker writes a registry row in PostgreSQL. Operator views read these rows, so they can show a
fleet of workers in other processes. The rows show recent state, not live state.

**Example.** A deploy replaces workers one at a time, so two builds run at the same time for a
period. One worker behaves differently, and an operator wants to know why.

1. By default, each worker writes its registry row every few seconds. The row holds the ID, queues,
   schedule namespaces, `concurrency`, and number of busy slots of the worker.
2. The row also identifies the client library of the worker, its version, and its protocol version.
3. The operator opens the Workers page. The odd worker still reports the old version.

Thus, a dashboard can show a fleet that it does not host. Process memory cannot tell which workers
are alive when workers run in separate deployments. `Worker.runtimeState` reads only the local
process state of a TypeScript worker. The dashboard and `Admin.listWorkers` read the registry that
each worker refreshes. The slot counts in the registry are recent observations, not live reads.

TypeScript, Python, Go, Rust, Ruby, Java, and .NET workers all write this row by default. A worker on an
older SDK can report none of the three identity fields. Then the registry records that the worker
reported nothing. It does not guess. `workhorse schema status --json` counts the live workers by
their reported protocol. Producers never register, so these counts describe only workers.

Each SDK lets a worker opt out of the registry. An opted-out worker writes no row, so operator views
cannot see it. Its maintenance interval also never makes the expired-lease scan more frequent. That
scan starts [recovery](020-leases-and-fences.md). While registered workers continue their
maintenance, an expired lease waits for a scan for a bounded time. The maintenance interval of the
fastest registered worker and the spacing of the scan set that bound. Other recovery work can delay
it more.

Queues control which tasks a worker can claim. Schedule namespaces control which recurring
definitions the worker can evaluate. The Workers page shows both. Claims never read the registry, so
the registry cannot slow dispatch.

If a worker dies, it stops its refresh. The dashboard reports it as offline when its row becomes
stale, and automatic maintenance removes the row later. The tasks of that worker are not lost. Their
leases expire, and recovery makes the tasks available again.

A registration error does not stop dispatch. The worker keeps the last operator pause that it read
until a later refresh succeeds. Thus, a temporary database error cannot restart claims that an
operator stopped.

<details>
<summary>Reference: registration</summary>

`register_worker_v2` publishes these values in one round trip and returns the `paused` flag:

- `queue_names`, `schedule_namespaces`, `concurrency`, and `lease_ms`;
- `heartbeat_ms`, `poll_ms`, `maintenance_interval_ms`, and `maintenance_routine_poll_ms`;
- `registry_interval_ms`, `active_slots`, and `draining`;
- `client_protocol_version`, `sdk_language`, `sdk_version`, and `worker_name`.

| SDK        | Refresh interval                   | Default | Opt-out                           |
| ---------- | ---------------------------------- | ------- | --------------------------------- |
| TypeScript | `WorkerOptions.registryIntervalMs` | 5 s     | `0`                               |
| Python     | `registry_interval_ms`             | 5 s     | `0`                               |
| Go         | `WorkerOptions.RegistryInterval`   | 5 s     | `WorkerOptions.DisableRegistry`   |
| Rust       | `WorkerOptions::registry_interval` | 5 s     | `WorkerOptions::disable_registry` |
| Ruby       | `registry_interval:` in seconds    | 5 s     | `disable_registry: true`          |
| Java       | `Worker.Builder.registryInterval`  | 5 s     | `disableRegistry(true)`           |
| Kotlin     | `WorkerScope.registryInterval`     | 5 s     | `disableRegistry = true`          |
| .NET       | `WorkerOptions.RegistryInterval`   | 5 s     | `WorkerOptions.DisableRegistry`   |

**Client identity.** All three fields are nullable. Each SDK stamps its own `sdk_language`
(`typescript`, `python`, `go`, `rust`, `ruby`, `java`, `csharp`) and package version. A Kotlin
worker stamps `java`. A refresh overwrites all three.

**Claims.** `claim_v1` and the other claim functions never read `worker_registry`.

**Removal.** Graceful shutdown calls `deregister_worker_v2`. It deletes the row only while the row
names the instance of the run that stops, so a late call cannot delete the row of a later run.
`run_maintenance_v1` calls `prune_worker_registry_v1` with a one-minute maximum age.

**Opt-out.** An opted-out worker writes no `worker_registry` row. `tick_v1` spaces the expired-lease
scan by half the gate interval, which the shortest maintenance interval among live registered
workers sets. Thus, an opted-out worker never shortens that spacing. A tick of an opted-out worker
can still reset it, because each tick records its scan. While registered workers continue to tick, a
tick reaches the scan within a bound after a lease expires. The gate interval and the interval of
the fastest registered worker set that bound. That bound holds only while recovery reaches the scan.
If other recovery work fills the limit, the scan waits for a later tick. With no live registered
worker, every tick runs the scan.

A scan is complete only when it returns fewer rows than its share of the recovery limit. A scan that
fills its share leaves a backlog, so the next tick scans again.

More detail: [Data model: `worker_registry`](../architecture/data-model.md#worker_registry), [Task lifecycle: Maintenance cadence](../architecture/lifecycle.md#maintenance-cadence), [Schema and SQL protocol: JVM running and stopping](../architecture/schema-and-protocol.md#jvm-running-and-stopping), and [Schema and SQL protocol: .NET worker](../architecture/schema-and-protocol.md#net-worker).

</details>

## Return a task that the worker cannot run

Each claim of a worker names the task types that the worker has handlers for. Thus, a worker does
not claim a task of another type. A task can still reach a worker without its handler: a claim of a
Workhorse release before 1.1.0 does not name the types. This is normal during a deploy that replaces
workers one at a time.

**Example.** A deploy replaces the workers that serve `billing`. The old workers run Workhorse 1.0.

1. Release 2 starts on one new worker. The new release enqueues a task of the new type
   `invoice.render`.
2. An old worker claims that task. Its release 1 has no handler for `invoice.render`.
3. The old worker returns the task at once. Workhorse puts the task back in its queue as `ready`,
   and the attempt number does not change.
4. The new worker claims the task and runs it as attempt 1.

A worker of Workhorse 1.1 or later in step 2 does not claim the `invoice.render` task, so it has
nothing to return. Thus, a return uses no attempt. If the old worker failed the task, it used an attempt with no
handler run. A task with one attempt then fails, and its handler never runs.

The return is fenced, as every owned write is. A worker whose lease PostgreSQL no longer accepts
cannot return a task that another worker runs.

A pass that only returned tasks counts as an empty pass. The `run` loop then waits before it claims
again. Thus, if no deployed worker handles a type, the workers check the task again at the poll
interval, not in a tight loop. `runOnce` returns `false` for that pass and does not wait. If you call
`runOnce` in a loop, wait after `false`.

<details>
<summary>Reference: owned release</summary>

`release_owned_v1(task, worker, fence)` locks the matching unexpired active row. Then:

- it answers `cancel_requested` when a cancellation is pending;
- it delegates to `expire_owned_v1` when `deadline_at` or `attempt_timeout_at` has passed;
- it answers `stale` when PostgreSQL no longer recognizes the fence.

Otherwise it:

1. Sets the row to `ready` with a new `sequence`. `current_attempt` does not change.
2. Clears `worker_id`, `fence_token`, `acquired_at`, `heartbeat_at`, `expires_at`, `wait_name`,
   `attempt_timeout_at`, and `error`.
3. Adds the time that the worker held the lease to `execution_used_ms`.
4. Notifies `workhorse_tasks`.
5. Appends a `released` event with `worker_id` and `fence_token`.

It writes no `attempt_history` row, because the attempt is not closed. A claim counts as empty when
it returns no row, or only rows that it released.

A worker claims through `claim_many_v2` and `complete_many_and_claim_v2`. Each call passes the types
of the handlers of the worker in `p_task_types`, so the release above happens only for a claim
without that list.

More detail: [Task lifecycle: Owned release](../architecture/lifecycle.md#owned-release) and [Task lifecycle: Task-type filter](../architecture/lifecycle.md#task-type-filter).

</details>

## Stop a TypeScript worker before its run starts

A process can call `stop()` before it calls `run`. For example, a termination signal can arrive
while the process still prepares its work.

**Example.** A TypeScript process builds the worker `mailer-1` and calls
`process.once("SIGTERM", () => worker.stop())`. Then it waits for a setup step.

1. `SIGTERM` arrives during the setup step, and `stop()` runs. No call of the worker is active.
2. The setup step ends, and the process calls `await worker.run()`.
3. The run resolves at once. It claims no task, so no task is in flight when the process exits.

Thus, a stop when no call is active ends the next `run` or `runOnce` call at once. That call uses
the stop, so the call after it starts normally. A stop during a call ends that call, also when the
call still waits for an earlier call to end. The stop does not reach a call that starts later.

<details>
<summary>Reference: a stop and the next call</summary>

| When `stop()` comes                               | Result                                                                                            |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| No `run()` or `runOnce()` call is active          | The next call settles at once: no registration, no maintenance offer, no claim. The stop is used. |
| A call is active, or it waits for an earlier call | Each active call ends. A later call starts normally.                                              |

`run()` that a stop ends resolves. `runOnce()` that a stop ends before its claim resolves `false`.

More detail: [Task lifecycle: Pause, resume, and stop](../architecture/lifecycle.md#pause-resume-and-stop).

</details>

## Give a Python worker its connection pool

A Python worker uses a connection pool that your code creates. Your code owns the pool, so it must
size the pool and close it.

**Example.** The app opens `worker_pool` with asyncpg and gives it to `AsyncWorker.from_asyncpg`.
The handler `deliver` serves `email.send`.

```python
async def deliver(payload, context):
    prepared = await context.checkpoint("prepare", prepare_delivery)
    return await send_email(payload, prepared)

async with asyncpg.create_pool(database_url) as worker_pool:
    worker = AsyncWorker.from_asyncpg(worker_pool, queues=("email", "billing"))
    worker.handle("email.send", deliver)
    await worker.run()
```

1. During the run, the worker borrows a pool connection for each claim and lifecycle statement and
   returns it afterwards.
2. For the whole run, the worker also
   [shares one heartbeat connection and one listener connection](390-connection-pooling.md#budget-the-connections-that-each-worker-holds)
   with every other worker on that pool. Size the pool for them.
3. When `run` returns, the worker leaves the pool open. Then the `async with` block closes it.

Thus, close the pool only after `run` returns. The worker never closes the pool it was given.

Python has the same core loop in the synchronous `Worker` and the asynchronous `AsyncWorker`. Both
rotate across queues, limit the number of slots, and drain active handlers after `stop`. Both use
the same core for claims, heartbeats, batches, final writes, telemetry, and drain. Each claimed task
renews its lease and gets ownership signals through the cancellation token of its context. Both
workers can listen for notifications and offer recurring schedule namespaces for PostgreSQL to
evaluate. `handle_batch` follows the grouping rules in [batch handlers](315-batch-handlers.md).

`Worker` takes a Psycopg `ConnectionPool`. `AsyncWorker.from_psycopg` takes a Psycopg
`AsyncConnectionPool`, and `AsyncWorker.from_asyncpg` takes an asyncpg `Pool`. The handlers and
context methods of `AsyncWorker` are awaitable.

<details>
<summary>Reference: async worker pool</summary>

| Factory                    | Pool                          |
| -------------------------- | ----------------------------- |
| `AsyncWorker.from_psycopg` | Psycopg `AsyncConnectionPool` |
| `AsyncWorker.from_asyncpg` | asyncpg `Pool`                |

- The worker borrows one connection for each statement and returns it afterwards.
- The worker reserves one pool connection for heartbeat rounds for the whole run.
- The listener holds another pool connection while it listens.
- Psycopg connections must use `autocommit=True`. Otherwise the worker raises `ValueError`.
- `AsyncWorker` never closes the pool it was given.

More detail: [Schema and SQL protocol: Pool connections](../architecture/schema-and-protocol.md#pool-connections).

</details>

## Cancel a Python async handler

An asyncio cancellation can reach a handler while a checkpoint runs or saves. The result depends on
the time at which the cancellation arrives.

**Example.** The handler `deliver` calls `context.checkpoint("prepare", prepare_delivery)`. Then an
asyncio cancellation reaches the task that awaits the checkpoint.

- If the cancellation arrives while `prepare_delivery` runs, the checkpoint cancels the operation
  and waits for its cleanup. Workhorse saves nothing, so a later attempt runs `prepare_delivery`
  again. This is also true if the operation catches the cancellation and returns a value.
- If the cancellation arrives after `prepare_delivery` returns, its save may already be under way.
  The worker waits for that save and does not undo it. The handler gets `CancelledError`. A later
  attempt replays the saved value and does not call `prepare_delivery`.

Thus, a cancelled await never proves that no checkpoint exists. It also does not undo the
operation's effects on other systems.

Each awaitable context method runs its call on a separate thread. A cancelled handler waits for
that call to return before the cancellation reaches the handler. The operation runs in a copy of
the context of the handler. It sees the context variables and the current OpenTelemetry span of the
handler.

If you cancel the task that awaits `AsyncWorker.run()` or `run_once()`, the worker starts to drain.
A second cancellation does not stop that drain early. The call raises `CancelledError` again only
after active handlers finish and the worker releases its notification connection. Keep the pool and
the event loop open until then. This task cancellation is different from the second signal to the
process runner, which exits without a wait.

<details>
<summary>Reference: checkpoint cancellation</summary>

**Before the operation returns**

- `checkpoint` stops the tracked task before `operation` is called, or cancels it while it runs.
- It waits for the cleanup of the task.
- If `operation` absorbs the cancellation and returns a value, the tracked task raises
  `asyncio.CancelledError` instead.
- No row is stored in `workhorse.task_checkpoint`.

**After the operation returns**

- The core sends `save_checkpoint_v2`, and `_await_bridge_call` waits for that call before it
  re-raises.
- The row may commit. A later attempt replays its value.
- `save_checkpoint_v2` checks the worker, fence, lease expiry, deadline, attempt timeout, and
  `cancel_requested_at`. Asyncio cancellation is not one of its conditions.

**Bridge threads.** Each awaitable context method runs its synchronous call on a bridge thread. The
thread cannot be interrupted, so a cancelled caller waits for the call to return before it
re-raises `asyncio.CancelledError`.

**Context.** `checkpoint` copies the `contextvars` context of the caller, and the tracked task runs
in that copy. Changes inside `operation` stay inside it.

More detail: [Schema and SQL protocol: Cancelling a checkpoint](../architecture/schema-and-protocol.md#cancelling-a-checkpoint) and [Schema and SQL protocol: Cancelling an awaitable call](../architecture/schema-and-protocol.md#cancelling-an-awaitable-call).

</details>

## Next

- [020-leases-and-fences.md](020-leases-and-fences.md) — what happens when a worker dies
- [120-cancellation.md](120-cancellation.md) — the other cooperative stop
- [240-concurrency-policies.md](240-concurrency-policies.md) — limit dispatch across workers

---

Exact registry columns, options, and lifecycle:
[`architecture/data-model.md`](../architecture/data-model.md#worker_registry).
