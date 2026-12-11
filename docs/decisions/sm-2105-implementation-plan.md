# SM-2105 implementation plan

This plan tells seven implementers how to apply
[ADR 0131](0131-write-worker-log-records-to-standard-output-as-json-lines.md). Each SDK has its own
section. Read the ADR first. The ADR is the authority. If this plan and the ADR disagree, follow
the ADR and report the difference.

The line numbers are from commit `b4c10a78f`. Find the symbol if a line moved.

## Order of work

1. **TypeScript and the gate.** One change adds the TypeScript parts, the gate harness
   `scripts/log-format-gate.ts`, the TypeScript probe, and `protocol/log-format/gate-expected.json`.
   A person writes the expected file from the ADR (ADR section 8). The TypeScript probe must
   match it. The list of landed probes in the harness holds only `typescript`. The fixtures in
   `protocol/log-format/` already exist.
2. **One change for each other SDK.** Each change adds the parts of its SDK, the catalogue
   changes, its probe, its entry in the list of landed probes, and its documentation. The Rust
   change also adds the pinned Rust toolchain to the `demo` lane. The six changes can run at the
   same time. A change that must land with a known mismatch adds an entry to
   `protocol/log-format/gate-pending.json` (see "The gate test").
3. **The last SDK change** deletes `gate-pending.json` and the code that reads it, and adds the
   test that requires all seven probes in the list.
4. **Documentation.** Each SDK change updates its own README and changelog. The last change updates
   the shared pages that the "Documentation" section lists.

The demo converters stay. A separate issue removes them (ADR section 7). In SM-2105,
`scripts/dev.ts` sets `WORKHORSE_LOG_LEVEL=debug` in the environment of each worker, and the JVM
change makes the JVM demo worker call `Worker.Builder.logger`.

## Parts that each SDK builds

Each SDK adds these internal parts. Keep them internal. No public API changes, apart from the new
member of the TypeScript `WorkhorseLogEvent` union (ADR 9.1).

1. **Encoder.** A pure function: record and resource in, bytes of one line out. It implements ADR
   section 4. Its unit test reads `protocol/log-format/records.json` as
   `protocol/log-format/README.md` states.
2. **Environment reader.** It reads `WORKHORSE_LOG_LEVEL` and `OTEL_SERVICE_NAME`. It takes the
   values as arguments, so a test does not change the process environment. Its unit test reads
   `protocol/log-format/environment.json`.
3. **Writer.** One for each process, created at the first worker that needs it. It implements ADR
   section 5: the plain write path of the language (ADR 5.6), under one lock of the process, with
   no deadline, no wait budget, no writer thread, and no queue. Its constructor takes the output as
   an argument, so a test can give a fake output.
4. **Worker log sink.** The worker creates it in its constructor, with the threshold and the
   resource. It selects the destination of each record (ADR section 3). It maps the severity before
   it checks the threshold (ADR 4.3).
5. **Probe.** A small program that runs the gate scenario and exits 0. It is not a test of the test
   framework, because a test framework writes its own lines to standard output.

### Writer tests in each SDK

Each SDK has these writer tests. The SDK sections name the test file. The name in brackets is the
name of the test case, in the style of the SDK.

| Case                                  | The output                                                                                         | The test checks                                                                                                                  |
| ------------------------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `[short write]`                       | A fake output that accepts at most 3 bytes for each call. (Python, Go.)                            | Each line arrives complete and in order. The call returns only after the last byte.                                              |
| `[closed output]`                     | A fake output that fails with `EPIPE` at the second line.                                          | The writer calls the output no more. Later records cost no encode. One report goes to standard error. Workers continue.          |
| `[other error]`                       | A fake output that fails one time with `EIO`.                                                      | The writer drops that line, writes the next line, and reports once.                                                              |
| `[no mixed lines]`                    | A fake output that records each call. (Not TypeScript.)                                            | 2 threads with 10,000 lines each give 20,000 complete lines.                                                                     |
| `[no throw]`                          | A fake output that throws an unexpected error.                                                     | The call that writes the record returns normally. The operation result does not change.                                          |
| `[fork held lock]` (Python, Ruby)     | A real pipe. A second thread holds the lock of the writer while the parent forks.                  | The child writes its own record. It does not wait for the lock of the parent.                                                    |
| `[fork closed parent]` (Python, Ruby) | The parent has turned off its route after `EPIPE`. The child gets a new open pipe on descriptor 1. | The child writes its record to its new pipe. A Ruby `Process.daemon` child, which skips the hook, gives the same result.         |
| `[real pipe]`                         | A child process of the test, with a real pipe on standard output.                                  | With a slow reader, each line arrives complete and in order. When the parent closes the read end, the child exits with status 0. |
| `[one-shot exit]`                     | A child process that runs one public run path on one task, then ends as that path ends.            | See below.                                                                                                                       |

`[fork closed parent]` checks the order of ADR 5.8: the process ID check runs before the writer
reads the closed flag or takes the lock. Python supports only a fork that runs the hooks of
`os.register_at_fork` (ADR 5.8), so its case uses `os.fork()` only. Ruby does not support Ruby code
in a child of a fork of the C library (ADR 5.8). In Ruby, `Process.daemon` does not call the hook,
so its child tests the process ID check alone. `[fork held lock]` and `[fork closed parent]` are
separate cases, because each checks one item of state.

`[one-shot exit]` checks that the last eligible record of a path arrives, without a fixed event
name. The child wraps the real output in a recording output. The recording output writes a copy of
each line that it gets to a file, and then gives the line to the real output. After the child
exits, the test checks these items:

1. The child exited with status 0.
2. Standard output ends with `\n`, and its lines are equal to the lines of the copy file, in order.
   Thus the last line that the writer got is complete, also when cleanup wrote a record after the
   path ended.
3. The copy file holds the expected events of the path and threshold, in this order:

| Path                                         | Threshold | Expected events                                                                                              |
| -------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------ |
| One-shot method on one successful task       | Default   | `workhorse.task.execution_finished` with `succeeded`. No `DEBUG` record.                                     |
| One-shot method on one successful task       | `debug`   | `workhorse.task.execution_finished`, then `workhorse.handler.finished`. Other debug records can follow them. |
| A long run, or the process runner of the SDK | Each      | `workhorse.worker.stopped`                                                                                   |
| JVM `start()` with a run that fails          | Each      | `workhorse.worker.run_failed` at `WARN`                                                                      |

The test does not require a fixed last event, because the debug record `workhorse.handler.finished`
follows `workhorse.task.execution_finished`, and cleanup can write after it (`go/worker.go:4298`).

`[real pipe]` repeats in a test the bounded checks that this design ran (see "Evidence").

### Sink tests in each SDK

| Case                  | The test checks                                                                                                            |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `[no logger]`         | A worker record goes to the writer only.                                                                                   |
| `[logger wins]`       | A worker record goes to the application logger only. The writer gets nothing.                                              |
| `[late registration]` | (TypeScript, Python, Rust, JVM) A logger that the application registers after the worker constructor gets the next record. |
| `[application queue]` | A `Queue` call from a handler writes nothing to the writer.                                                                |
| `[reporter severity]` | With `WORKHORSE_LOG_LEVEL=warn`, `workhorse.worker.reporter_failed` goes to the writer at `WARN` (ADR 4.3).                |
| `[invalid level]`     | Each invalid case of `environment.json` stops the constructor, also with a logger.                                         |
| `[body variants]`     | Each event of ADR 6.3 that the SDK writes gives the body of its call site. The test causes each variant of each event.     |
| `[task queue name]`   | Each task record of the checklist below carries `workhorse.queue.name` with the queue of the claimed task.                 |

### Heartbeat tests in each SDK

The gate cannot force a failed heartbeat round. Each SDK adds a test case
`[heartbeat round failed record]` to the test file that its section names. The test forces a failed
round with the means that the existing round failure test uses, with the metric disabled. It checks:

1. One `workhorse.worker.heartbeat_round_failed` record at warn, with `workhorse.worker.id`,
   `workhorse.heartbeat.failure_reason`, and `error.type`.
2. For a round that reaches its deadline before a statement, `error.type` is `timeout`.
3. For Python, Ruby, the JVM, and .NET: a shared round of two workers gives one record for each
   worker, through the sink of that worker. In Python, two workers on one heartbeat reservation
   join one transaction, and the transaction fails.
4. `[split batches]` (Ruby, .NET, TypeScript, Python): one worker with more leases than one batch
   holds (101 or more) gets one record for a failed round, not one for each batch.
5. `[failure after a successful batch]` (.NET): the first position of the send order holds worker
   A and succeeds, and the second position holds worker B and fails. Worker B gets one record.
   Worker A gets no record. A third case gives worker A a lease in each position: then worker A
   gets one record.
6. `[rotated send order]` (.NET): a round of three batches starts at `first` = 2, so the order is
   batch 2, batch 0, batch 1. Batch 0 fails. The workers of batches 0 and 1 get one record each.
   The worker of batch 2 gets no record. A test that uses the list order instead of the send order
   fails this case.

## TypeScript

**Hook points**

- New module `typescript/core/src/stdout-log.ts`: the encoder, the environment reader, the writer,
  the `WorkerLogSink` class, and the internal symbol `workerLogSink`.
- `Worker` constructor in `typescript/core/src/worker.ts:1133`: read the level and the service
  name, and create the sink. Throw `Error` with the message for an invalid level, as the other
  option checks do.
- The internal path (ADR section 1). Add the symbol `workerOperation` to
  `typescript/core/src/worker-internal.ts`, and a method `[workerOperation](sink, name, args)` to
  `Queue`. For each operation below, move the body of the public method to a private function
  that takes an optional sink. The public method calls it without a sink. `[workerOperation]`
  calls it with the sink, and with `this` set to the `Queue` object. Do not export the symbol from
  the package index.
- These operations write worker records: `complete`, `fail`, `heartbeatStatus`, `heartbeatMany`,
  `expireOwned`, `releaseOwned`, `acknowledgeCancel`, `saveCheckpoint`, `updateProgress`,
  `scheduleWait`, `createChild`, `createChildren`, `claim`, `claimMany`, `recoverExpired`, `tick`,
  `runMaintenance`, `fireDueSchedules`, `deregisterWorker`, and `pruneWorkerRegistry`. The private
  function gives the sink to its module. A module writes through a function
  `log(sink, severity, event, body, attributes)`: with a sink it calls the sink, else `emitLog` as
  today. No `Queue` method calls another public method through `this` today. Keep that true.
- The worker also writes records through internal queue paths that do not go through a public
  method. The sink must reach each of them, or the gate misses records such as
  `workhorse.task.completed`:
  - `Worker.prepareCompletion` (`worker.ts:1999`) calls `workerCompletionPrepare`
    (`queue.ts:1116`) for both an ordinary and a fused completion. Give the sink to
    `workerCompletionPrepare`. Store the sink on each fused completion entry, so that one fused
    batch writes each entry's records through the sink of that entry.
  - The reserved heartbeat path (the dedicated heartbeat connection), `claimFast`, and
    `createChildrenAll` also take the sink.
  - Search `worker.ts` and `handler-context.ts` for each call into a queue module that does not go
    through `queueAsWorkerApi`, and give the sink to each one that writes a record. List them in the
    pull request.
  - Test: the gate's success task writes `workhorse.task.completed` (DEBUG) and
    `workhorse.task.execution_finished` through the sink, with and without fused completion.
- `queueAsWorkerApi` (`worker.ts:687`) takes the sink. Its `get` trap keeps `target` as the receiver
  of each method, as today. For a name in the operation list, it compares
  `Reflect.get(target, name, target)` with `Queue.prototype[name]`. If they are the same function,
  it returns `(...args) => target[workerOperation](sink, name, args)`. Else it returns the method
  bound to `target`, as today. The trap runs at each property read, so an instance write after the
  constructor counts. The handler context gets the same wrapped API (`handler-context.ts:81` and
  `:150`).
- An override's `super` call runs the public method of `Queue.prototype` without a sink. Its
  records go to `emitLog`. Write this in the TypeScript README next to the default.
- `emitLog` in `typescript/core/src/telemetry.ts:203` does not change. The sink reads
  `telemetryProvider` for each record: if it is not `noOpTelemetryProvider` (line 92), it calls
  `emitLog`. Else it gives the record to the writer.
- Worker code in `worker.ts` that calls `logDebug`, `logInfo`, or `logWarn` calls `this.logSink`
  instead. Examples: `handle` and `handleBatch` (line 1228), `worker.started` (line 2517), and
  `reporterFailed`. Thus registration before `run` writes through the sink. `task-attempt.ts:418`
  and `:431` use the sink of the worker.
- `reporterFailed` in `typescript/core/src/worker.ts:2455-2491`: give the record to the sink only.
  Remove the `console.error` call (line 2488) on both routes.
- `defaultLogger` in `typescript/core/src/worker-process.ts:366-374`: write `info` with
  `console.error`, so standard output holds only JSON lines.
- The writer (ADR 5.6): `process.stdout.write(buffer)` with a `Buffer`. Before each write, if
  `process.stdout.writableLength` is above `STDOUT_PENDING_LIMIT_BYTES = 1_048_576`, drop the line
  and add one to the drop count. Else, if the drop count is above 0, first write one
  `workhorse.log.records_dropped` record with the resource of the line, and set the count to 0.
  At the first write, add one `'error'` listener to `process.stdout`. The listener turns off the
  route on `EPIPE`, `EBADF`, and `ERR_STREAM_DESTROYED`, reports once to standard error, and never
  throws. Do not use `fs.writeSync` or `Atomics.wait`, and do not add `process.on("exit")`.
- The report to standard error (ADR 5.6): `process.stderr.write(line, callback)` with no wait.
  Before the first report, add one `'error'` listener to `process.stderr`. Skip the report when
  `process.stderr` is destroyed or `writableLength` is above `STDERR_PENDING_LIMIT_BYTES = 65_536`.
  Do not write to descriptor 2 with `fs.writeSync`: a full blocking pipe stops the event loop.
- The completion of a `Queue` subclass or a `Queue` with a replaced method: the ordinary write and
  the fused write select their method independently. A replaced `complete` runs only on the
  ordinary write, and a replaced `completeAndClaim` runs only on the fused write. Each one runs on
  the `Queue` object, without the sink. The other path uses the built-in write with the sink. A
  `batched completion` rejection falls back to the ordinary write, also after a replaced
  `completeAndClaim`. A replaced `completeAndClaim` gets a copy of the claim without the statement
  watch, and the worker watches the call itself, so the statement has one watch.
- A fused statement can hold completions of a worker and of a direct `Queue.completeAndClaim` call.
  The claim metrics and the span stay at the scope of the statement. Each entry writes its
  completion record and the `workhorse.task.claimed` records of its own slice through its own sink.

**Catalogue changes**

- `typescript/core/src/queue/claim-lease-fence.ts:887-895`: `workhorse.task.completed` with
  `logDebug`, `workhorse.task.completion_rejected` with `logInfo`. Add `workhorse.queue.name`.
- Add `"workhorse.worker.heartbeat_round_failed"` to `WorkhorseLogEvent` in
  `typescript/core/src/telemetry.ts:141-201`. It ships in a minor release (ADR 9.1). Write it in
  `typescript/core/src/worker.ts:1090` next to `recordHeartbeatRoundFailure`, through the sink.
  Update `api/typescript.txt` with `pnpm build:runtime:dev` and `pnpm typescript-api:generate`.
- Add a sentence to the documentation comment of `WorkhorseLogEvent`: a minor release can add a
  member, so caller code must not map the union exhaustively.
- Add `workhorse.queue.name` to each task record in the checklist below.
- Reporter body: `REPORTER_ATTRIBUTE_VALUES[name]` instead of `name` in
  `typescript/core/src/worker.ts:2465`.

**Tests**

- New `typescript/core/test/stdout-log.test.ts`: the encoder against `records.json`, the reader
  against `environment.json`, and the writer cases with a fake stream. Add `[pending limit]`: a
  fake stream with `writableLength` above 1,048,576 gets no write, and the next write after it
  drops below the limit comes after one `workhorse.log.records_dropped` record with the count and
  the resource of that line.
- New `typescript/core/test/stdout-log-process.test.ts`, each case with a child process and a
  timeout of 30 s:
  - `[closed reader]`: the parent closes the read end after the first line. The child writes on a
    timer for 400 ms, then writes one `console.log` line. It exits 0, with one report on standard
    error.
  - `[stalled reader]`: the parent reads nothing for 3 s, and then reads to the end. The child
    writes 5 lines of 520 bytes every 5 ms for 5 s. The child reports `writableLength` at most
    1,048,576 bytes plus one line and one drop record, and at least 80 % of its timer ticks. The
    lines that arrive are complete and in order. The sum of `workhorse.log.dropped_records` is equal
    to the lines written minus the lines that arrived, apart from a count with no later line.
  - `[slow exit]`: the child writes 1,500 lines of 520 bytes and returns. The parent reads 16 KiB
    every 10 ms. All 1,500 lines arrive, and the child exits 0.
  - `[stalled stderr]`: descriptor 2 of the child is a FIFO that the parent does not read for 3 s.
    A thread of the child fills it with blocking writes. Then the writer reports a closed standard
    output. The report returns in less than 250 ms, and a 50 ms timer runs in less than 1 s. The
    child runs on plain Node.js with the built writer, because tsx makes descriptor 2
    non-blocking.
  - `[closed stderr]`: the parent closes standard error at the start. The writer reports, and the
    application writes with `console.error`. The child exits 0.
  - `[one-shot exit]` for `runOnce`, and for `runWorkerProcess` after `SIGTERM`.
- `typescript/core/test/logging.test.ts`: the sink cases. Add these cases:
  - `[built-in queue operation]`: a plain `Queue`. The writer gets `workhorse.task.completed` and
    the other records of the operations.
  - `[private fields]`: a `Queue` subclass with a `#private` field reads that field in an override
    of `complete` and in a method that the worker does not call. The run completes the task with no
    `TypeError`.
  - `[instance writes]`: an override of `complete` increments `this.calls`. After the run,
    `queue.calls` is 1, and the `Queue` object is the `this` of each call.
  - `[queue override after await]`: a `Queue` subclass overrides `complete`. The override awaits a
    timer, calls `cancel` on a second, unrelated `Queue`, and then calls `super.complete`. The
    writer gets no `workhorse.task.cancellation_processed` and no `workhorse.task.completed`. A
    registered test provider gets both. The writer still gets `workhorse.task.execution_finished`.
  - `[unrelated queue after await]`: a handler awaits a timer and then calls `cancel` on an
    unrelated `Queue`. The writer gets no record of that call.
  - `[custom adapter after await]`: a custom `WorkerQueueApi` wraps a `Queue`. In `complete`, it
    awaits, and calls an application callback that calls an unrelated `Queue`. The writer gets no
    record of the wrapped or the unrelated `Queue`. The worker records of worker code still go to
    the writer.
  - `[batch handler queue]`: a batch handler that calls a `Queue` of the application writes nothing.
  - `[reporter queue]`: an `onRegistrationError` reporter that calls a `Queue` writes nothing.
  - `[late registration]`: a provider registered after `new Worker` gets the next record, and the
    writer gets nothing from that point.
  - `[reporter one route]`: with a provider, a failing reporter gives one provider record, no
    `console.error` call, and no line on the writer. Without a provider, it gives one line on the
    writer and no `console.error` call.
  - `[override paths]`: a `Queue` subclass whose `complete`, `completeAndClaim`, or both only call
    `super`, on a full-tier queue, a fast-tier queue, and a fast-tier queue whose fused completion
    gets the `batched completion` rejection. Each override runs only on its own path, with the
    `Queue` object as its `this`. `runOnce()` resolves `true`, and the settlement statements are
    the expected ones.
  - `[mixed fused batch]`: a worker completion and a direct `Queue.completeAndClaim` share one fused
    statement. Each caller gets one task. The writer gets the completion record and the claim
    record of the worker only.
  - `[heartbeat connection]`: a worker on a pool that lends a dedicated heartbeat connection. An
    accepted renewal on that connection writes `workhorse.task.heartbeat_accepted` through the sink.
  - `[handler children]`: a handler calls `createChildrenAll` on its context. The writer gets
    `workhorse.task.child_processed`.
- `typescript/core/test/heartbeat-round.test.ts`: `[heartbeat round failed record]` and
  `[split batches]`.
- The probe: `typescript/core/test/log-probe.ts`, run with `tsx`. It imports the built
  `@stablemates/workhorse` package, so the gate checks the packaged worker. Run `pnpm build:runtime`
  before the gate.

**Commands**

```sh
mise exec -- pnpm build:runtime:dev
timeout 600 mise exec -- pnpm exec tsx scripts/with-env.ts node node_modules/vitest/vitest.mjs run \
  --config vitest.unit.config.ts --maxWorkers=4 \
  typescript/core/test/stdout-log.test.ts typescript/core/test/stdout-log-process.test.ts \
  typescript/core/test/logging.test.ts
timeout 900 mise exec -- pnpm exec tsx scripts/with-env.ts node node_modules/vitest/vitest.mjs run \
  --config vitest.database.config.ts --maxWorkers=4 typescript/core/test/telemetry.test.ts \
  typescript/core/test/heartbeat-round.test.ts
```

## Python

**Hook points**

- `emit_log` in `python/src/workhorse/_telemetry.py` stays for `Queue`, `Admin`, and the
  dashboard. The new module `python/src/workhorse/_stdout_log.py` has `WorkerLogSink`. Its only
  record method is `emit(severity, event_name, body, attributes)`. It has no `enabled` method: the
  sink compares the severity with its `threshold` inside `emit`.
- Lazy OpenTelemetry logger (ADR 3.1). `_telemetry.py` no longer calls
  `get_logger(INSTRUMENTATION_NAME)` at import. The lookup object `_LOOKUP` (class
  `_ProviderLookup`) has three fields: `lock`, `state`, and `logger`. The lookup function
  `lookup_logger_provider()` returns one of `LOOKUP_NOT_STARTED`, `LOOKUP_LOADING`, `LOOKUP_DONE`,
  `LOOKUP_FAILED`, or `LOOKUP_BUSY` (the lock was not free; the state never has this value).
  `_otel_logger()` returns `_LOOKUP.logger` only when the lookup returns `LOOKUP_DONE`. `emit_log`
  and `log_enabled` call it.
- The lookup gets the logger in the loading state: after `get_logger_provider()` returns a
  provider that is not a proxy, it calls `get_logger(INSTRUMENTATION_NAME, logger_provider=...)`,
  without the lock. Then it takes `_LOOKUP.lock`, sets `_LOOKUP.logger`, and sets the done state,
  in that order. The SDK runs a logger configurator under its logger cache lock, so a record that
  the configurator or a signal handler writes in that time finds the loading state and goes to
  standard output. A raise of either call sets the failed state.
- The sink decides for each record, inside its failure guard (ADR 3.1). If the lookup returns
  `LOOKUP_DONE`, it calls `emit_log`. Else it gives the record to the writer. `ProxyLoggerProvider`
  is in `opentelemetry._logs._internal` and not in `__all__`. Import it in `try`, and compare
  `type(provider).__name__` if the import fails. In `opentelemetry-api` 1.45.2,
  `get_logger_provider()` returns the module object `_PROXY_LOGGER_PROVIDER` of that class while
  `_LOGGER_PROVIDER` is `None` and `OTEL_PYTHON_LOGGER_PROVIDER` is not in `os.environ`.
- Fork (ADR 3.1 and 5.8). `os.register_at_fork(after_in_child=_LOOKUP.reset_after_fork)` is a
  hook of its own, apart from the hook of the writer. It always gives the child a new lock. If the
  state is done, the child keeps the state and the logger of the parent: OpenTelemetry sets one
  global logger provider for each process, and a new `get_logger()` call can wait for the logger
  cache lock of the SDK before the at-fork hook of the SDK gives the child a new one. In each other
  state, the child gets the not started state and no logger. That reset sets the loading state
  first and the not started state last, so a signal handler that writes a record during the reset
  goes to standard output and never reads the lock of the parent. A failed attempt is thus final
  only in the process that made it, and a provider that the child registers wins. The lookup has
  no PID check. Workhorse supports a fork that runs the hooks of Python (`os.fork`,
  `multiprocessing` with `fork`). A `fork` call of the C library whose child runs Python code is
  not supported. Do not clear the logger for that case: a new `get_logger()` call can wait for the
  logger cache lock of the parent.
- One fork case stays without a guard (ADR 5.8). At the fork, Workhorse has no logger that it
  keeps: no provider is set, or the first `get_logger()` call of the parent has not returned. An
  at-fork child
  hook of another library runs after the hook of Workhorse and before the hook of the SDK, and it
  writes a worker record. A thread of the parent held the logger cache lock of the SDK at the
  fork. Then the lookup of that record can wait for that lock.
- `Worker.__init__` (class at `python/src/workhorse/worker.py:1593`): read the level and the service
  name, and create the sink. Raise `ValueError` with the message, as the other option checks do
  (`worker.py:1656`). `AsyncWorker` builds a `Worker` (`python/src/workhorse/async_worker.py:486`),
  so it reads nothing itself.
- Replace each `_emit_log(` call in `python/src/workhorse/worker.py` (41 calls) with the sink of the
  worker. Give the sink to each helper class that writes a record (`_HandlerDurability` and
  others). The helpers already get `worker_id`.
- `context.task_group.add()` runs `Queue._add_to_task_group` of the internal `Queue` of the worker.
  `_HandlerDurability.add_to_task_group` gives its sink as the last argument. The internal method
  gives it to `_submit_requests` and `_log_enqueue_outcomes`, which write each enqueue record to
  that sink. The public `Queue.add_to_task_group` gives no sink and keeps `emit_log`.
- `ReporterFailures` in `python/src/workhorse/_reporters.py:33-76`: take the sink, and give the
  record to it only. Remove the `_LOGGER.error` call (line 74) and the direct `emit_log` call
  (line 76).
- `python/src/workhorse/_django_tasks.py:168`: use the sink of its worker, and add
  `workhorse.queue.name`.
- The provider lookup (ADR 3.1): the state machine with loading, done, and failed. Hold the
  lookup lock only to change the state, never while `get_logger_provider()` or `get_logger()`
  runs. A record during loading goes to standard output. The lookup of a record takes the lock
  only with `_LOOKUP.lock.acquire(blocking=False)`. If the lock is not free, send that worker
  record to standard output, and drop a `Queue` or `Admin` record. Do not wait. After
  `get_logger_provider()` and `get_logger()` return, or one of them raises, the loading thread
  takes the lock with a blocking `acquire` to keep the logger and set the next state. It holds no
  lock while it waits. A raise of either call sets failed. A provider that is not a
  `ProxyLoggerProvider` sets done only after `get_logger()` gave its logger, and the logger is
  kept before the state changes. The proxy sets not started and keeps no logger, so the next
  record does the guarded lookup again. Never set done for the proxy: a later unguarded
  `get_logger_provider()` can load `OTEL_PYTHON_LOGGER_PROVIDER`.
  Thus a signal handler that writes a record while its thread holds the lock cannot deadlock.
  Tests: `[provider calls back during load]` (a provider entry point that writes a worker record
  from its constructor ends without deadlock, within a timeout), `[lookup state after fork]`,
  `[signal during lookup transition]`, `[configurator calls back]` (a logger configurator calls
  `worker.pause()`), `[signal in logger cache]` (a `SIGUSR1` handler writes a record while the SDK
  holds its logger cache lock), `[failed lookup then fork]` (the parent lookup fails, and the
  child registers a provider after `os.fork()`), and `[hook before SDK fork hook]` (the parent has
  its logger, a thread of the parent holds the logger cache lock of the SDK at the fork, and an
  at-fork child hook between the hook of Workhorse and the hook of the SDK writes a worker record
  that reaches the provider). Each fork case uses `os.fork()`. No test uses a `fork` call of the C
  library, because Workhorse does not support that fork.
- `[signal during lookup transition]`: a subprocess with a timeout of 30 s. The test replaces
  `_LOOKUP.lock` with a wrapper. After the wrapper takes the real lock for the change to loading,
  it calls `signal.raise_signal(signal.SIGUSR1)`. The handler writes a worker record. The handler
  returns, the record arrives on standard output as one whole line, the lookup runs one time, and
  the process ends with status 0. A second case raises the signal in the change to done.
- Re-entry of the writer: a signal handler, or code that the write runs, can write a record on the
  same thread while the thread holds the writer lock. Keep a thread-local flag. Set it before the
  writer takes the lock, and clear it after the release. If the flag is set when a record arrives,
  drop that record and count it in the once-only report. Do not take the lock again. Thus a nested
  record cannot deadlock or split a line. Test: `[signal handler during write]` (a stalled reader,
  a `signal.SIGALRM` handler that writes a record, then the reader drains; the process ends and
  each line is whole).
- The writer (ADR 5.6): a `threading.Lock`, and `os.write(1, view[offset:])` in a loop until the
  full line is written. Write to descriptor 1, not to `sys.stdout`. On `BrokenPipeError` or `EBADF`,
  turn off the route. Each other `OSError`, also `BlockingIOError`, drops the rest of the line and
  reports once. Do not wait after `BlockingIOError`. The module makes the writer of the process,
  `_PROCESS.writer`, at import, so the first record takes no lock to make it. Fork (ADR 5.8):
  `os.register_at_fork(after_in_child=_PROCESS.after_fork)` resets the state. The writer also
  keeps the creator PID and compares it before it reads the closed flag or takes the lock, so a
  record that the child writes before that hook runs (a signal handler, or an earlier hook of
  another library) also gets a new lock. `reset` makes the new lock and clears the flags before it
  sets the PID. Do not add `atexit`. Tests: `[fork during first use]` (a thread writes the first
  record of the process at an `os.fork()`) and `[signal at first use]`.
- The encoder joins a high surrogate and the low surrogate after it into one code point, in each
  string and in each key before the keys are compared and sorted (ADR 4.5 and 4.6). A lone
  surrogate stays an escape. The vector test gives each UTF-16 unit of `bodyUtf16` as one code
  point, so the encoder does the join. Direct tests put a pair in a value and in a key.

**Catalogue changes**

- `worker.py:4560-4571`: `workhorse.task.completed` at `DEBUG`, `completion_rejected` at `INFO`.
- Write `workhorse.worker.heartbeat_round_failed` at `worker.py:1956`, next to
  `_record_heartbeat_round_failure`, through the sink. A failed round gives one record, also when
  it holds more than one batch.
- Reporter body: `_REPORTER_VALUES[name]` in `_reporters.py:64`.
- Add `workhorse.queue.name` to each task record in the checklist below.

**Tests**

- New `python/tests/test_stdout_log.py` (unit, no database mark): the encoder, the reader, and the
  writer cases. `[fork held lock]` and `[fork closed parent]` use `os.fork`. `[real pipe]` and `[one-shot exit]` use `subprocess` with a
  timeout of 30 s.
- `python/tests/test_worker_telemetry.py`: the sink cases. Add these cases:
  - `[late registration]`: `set_logger_provider` after `Worker(...)`.
  - `[environment provider]`: `OTEL_PYTHON_LOGGER_PROVIDER` names an entry point that loads. Run it
    in a subprocess, because the provider is set one time for each process.
  - `[raising provider]`: the entry point raises. The record goes to the writer, the operation
    continues, and the lookup runs one time.
  - `[concurrent first lookup]`: a subprocess sets `OTEL_PYTHON_LOGGER_PROVIDER` to an entry point
    that adds one to a counter in a file and raises. Eight threads wait at a `threading.Barrier`
    and then write their first worker record. The counter is 1, and the writer gets eight lines.
  - `[proxy then environment provider]`: a subprocess with a timeout of 30 s starts without
    `OTEL_PYTHON_LOGGER_PROVIDER`. A worker record goes to the writer, because the lookup returns
    the proxy. Then the subprocess sets the variable to an entry point. The provider constructor
    adds one to a counter in a file and writes a worker record. The next two worker records go to
    the provider. The record of the constructor goes to the writer. The counter is 1, and the
    process ends with status 0.
  - `[raising provider at import]`: a subprocess sets `OTEL_PYTHON_LOGGER_PROVIDER` to an entry
    point that raises, before `import workhorse`. The import succeeds. A worker record then goes to
    the writer, and a `Queue` record goes nowhere.
- `python/tests/test_worker_reporters.py`: `[one route]`. The reporter writes to one destination
  and never to `logging`.
- `python/tests/test_heartbeat_round_failure.py`: `[heartbeat round failed record]`, the shared
  round of two workers whose transaction fails, and `[split batches]`.
- `python/tests/test_worker_process.py`: `[one-shot exit]` for `worker_process`. The child process
  ends through `_run_continuously` (`worker_process.py:129`). The copy file holds
  `workhorse.worker.stopped`.
- The probe: `python/tests/log_probe.py`, run with `uv run --project python python`.

**Commands**

```sh
timeout 600 mise exec -- pnpm exec tsx scripts/with-env.ts uv run --project python pytest -q \
  python/tests/test_stdout_log.py python/tests/test_worker_reporters.py
timeout 900 mise exec -- pnpm exec tsx scripts/with-env.ts uv run --project python pytest -q \
  --numprocesses 2 python/tests/test_worker_telemetry.py \
  python/tests/test_heartbeat_round_failure.py python/tests/test_worker_process.py
```

## Go

**Hook points**

- `NewWorker` in `go/worker.go:510`, logger choice at lines 645-649. New rule: if `options.Logger`
  is nil, use `slog.New(newStdoutHandler(level, resource))`. Else use `options.Logger`.
  `newRecoveringLogger` still wraps the result. Do not read `slog.Default()`.
- `newStdoutHandler` in a new file `go/stdout_log.go`. It implements `slog.Handler`. `Handle` reads
  the `event.name` attribute as `eventName` and drops it from the attributes, uses `Message` as the
  body, and maps the level. `WithAttrs` keeps the attributes. `WithGroup` joins the keys with `.`.
- The encoder replaces bad UTF-8 by maximal subparts (ADR 4.6), in values and in keys before the
  comparison of keys (ADR 4.5). Use a loop over the bytes, not `strings.ToValidUTF8` and not
  `utf8.DecodeRuneInString` alone. A list attribute can be `[]any` with `nil` items.
- Read the level in `NewWorker` and return `errors.New` with the message.
- `queue.go:253` (`WithLogger`) and `sdkLogger` (`go/telemetry.go:564`) do not change.
- The writer in `go/stdout_log_unix.go` (an explicit list of Unix platforms, as the file states), at
  the first line:
  1. Call `unix.FcntlInt(1, unix.F_DUPFD_CLOEXEC, 3)` of `golang.org/x/sys/unix`. On AIX,
     `golang.org/x/sys/unix` has no `F_DUPFD_CLOEXEC`. There, call `F_DUPFD` with a minimum of 3
     and then set `FD_CLOEXEC`, both under the read lock of `syscall.ForkLock`
     (`go/stdout_log_aix.go`). If it fails, turn off the route, and report once.
  2. Write to `os.NewFile(uintptr(fd), "workhorse-stdout")` under a `sync.Mutex`, in a loop on the
     count that `Write` returns. `EPIPE` and `EBADF` turn off the route. Each other error drops the
     rest of the line and reports once. Do not poll after `EAGAIN` (ADR 5.4).
  3. Make each standard error report through a duplicate of descriptor 2, made in the same way. If
     that fails, make no report.
- `go/stdout_log_windows.go`: use `os.Stdout` and `os.Stderr`. `ERROR_INVALID_HANDLE`,
  `ERROR_BROKEN_PIPE`, `ERROR_NO_DATA`, and `ERROR_PIPE_NOT_CONNECTED` turn off the route.
- `go/stdout_log_other.go` (js/wasm and wasip1 only): use `os.Stdout` and `os.Stderr`. Do not call
  `signal.Notify` or `signal.Ignore`. Do not call `syscall.Dup`.
- Tests of the duplicate: `TestDuplicateWithSeparateCloseOnExec`, and
  `TestDuplicateWithSeparateCloseOnExecSkipsFreeLowDescriptors`, which closes descriptor 0 in a
  child and requires a duplicate of 3 or more.
- `go/go.mod`: `golang.org/x/sys` moves from indirect to direct, at v0.48.0.

**Catalogue changes**

- `go/worker.go:4182`: `slog.LevelDebug` for `taskCompletedEvent`, `slog.LevelInfo` for
  `completionRejectedEvent`.
- `go/worker.go:3694`: replace the warning `heartbeatRoundFailedLogMessage` with `logWorkerEvent`
  of `workhorse.worker.heartbeat_round_failed`, with the reason of
  `go/heartbeat_round_failure.go:92`. Change `go/worker_heartbeat_test.go` and
  `go/worker_log_events_internal_test.go` to find the event name.
- `go/reporter.go:86`: keep `slog.LevelError` for the application logger. The stdout handler maps
  this one event to `WARN` (ADR 4.3). Reporter body: `go/statements.go:663` with the shared value,
  not `callback.name` (`OnRegistrationError`, line 673).
- `go/worker.go:1991-2000` (ADR 6.2): replace `fmt.Sprintf(maintenancePhaseErrorFormat, …)` with
  the fixed body. Add `db.response.status_code` from the `code` key of the error object, only when
  it matches `^[0-9A-Z]{5}$`. Remove `maintenancePhaseErrorFormat` from `go/statements.go:487`.
- `go/child_tasks.go:314` (`logChildEvent`): add `workhorse.queue.name`.
- The record without an event name at `go/worker.go:1686` (claims at the end of the grace) stays.

**Tests**

- New `go/stdout_log_internal_test.go`: the encoder, the reader, and the writer cases.
- New `go/stdout_log_pipe_test.go`. Each test starts the test binary again as a child, with an
  environment variable that selects a helper:
  - `TestStdoutLogClosedPipeKeepsWorkerAlive`: the helper runs a worker without a logger at
    `WORKHORSE_LOG_LEVEL=debug` on the test database, with a lease of 2 s. The parent closes the
    read end of the standard output pipe of the child after the first line. The child claims a task
    whose handler runs for 6 s, and then exits 0. The parent checks: the child exit status is 0 and
    not `SIGPIPE`, the task is `succeeded`, and the lease of the task was renewed after the pipe
    closed.
  - `TestStdoutLogClosedStderr`: the child starts with descriptor 2 closed. The parent closes the
    read end of standard output. The child writes 10 records and exits 0. The parent checks the exit
    status 0. With `syscall.Dup`, this test fails with `SIGPIPE`.
  - `[one-shot exit]` with `RunOnce`.
- `go/worker_log_events_test.go`: the sink cases. A nil `Logger` after `slog.SetDefault` still
  writes to the stdout handler. Use an injected writer, not the real descriptor.
- `go/worker_log_events_internal_test.go`: `TestMaintenancePhaseErrorOmitsMessage`. A `tick_v1` row
  with the error `{"code":"55P03","message":"tick-secret-7f3a"}` gives a record whose bytes do not
  hold `tick-secret-7f3a`, in the stdout handler and in a `slog.NewJSONHandler` logger.
- `go/heartbeat_round_failure_internal_test.go`: `[heartbeat round failed record]`.
- The probe: `go/internal/logprobe/main.go`. `scripts/log-event-parity.test.ts` skips `internal`.

**Commands**

```sh
timeout 900 mise exec -- pnpm exec tsx scripts/with-env.ts pnpm exec tsx scripts/run-go-check.ts \
  test -p 4 -count=1 \
  -run 'TestStdoutLog|TestWorkerLog|TestMaintenancePhaseError|TestHeartbeatRound' .
```

## Rust

**Hook points**

- `log_event!` in `rust/src/telemetry.rs:13` stays for `Queue`, `Admin`, and the dashboard.
- New module `rust/src/stdout_log.rs`:
  - `WorkerLog`, the sink. It holds the threshold and the resource. It holds no `tracing`
    subscriber.
  - The macro `worker_log!(sink, level, event, body, [attributes…])`. It calls
    `tracing::dispatcher::get_default(|d| !d.is::<tracing::subscriber::NoSubscriber>())`. If that
    is true, it emits the `tracing` event as `log_event!` does. Else, if the threshold allows the
    level, it builds a `WorkerRecord` (event name, severity, body, typed attributes) and gives it
    to the encoder of the stdout route directly. The stdout route makes no `tracing` event, so the
    `tracing` features `max_level_*`, `release_max_level_*`, and `log-always` of the application's
    build cannot remove or copy a record (ADR 3.1). Both paths use `crate::telemetry::contain`.
  - The macro takes typed attributes: integers, booleans, floats (truncation rule), strings, and
    lists. `workhorse.worker.queues` is a list value on the stdout route. On the `tracing` route it
    stays the JSON text, as today.
  - Tests: `[static max level off]` (build a test crate with `tracing/max_level_off`; the stdout
    route still writes the record) and `[log always]` (with `tracing/log-always` and a `log`
    logger installed, the stdout route writes the record one time and the `log` logger gets
    nothing). Each test builds in its own small crate under `rust/tests/` so that the features do
    not reach the main test build.
  - The internal value type has `Value::Null`, for a null attribute and a null list item (see
    `protocol/log-format/README.md`).
- Do not call `tracing::dispatcher::has_been_set()`. Do not use `WithSubscriber` or
  `with_current_subscriber` for the sink.
- Each worker record uses `worker_log!` with the sink of the worker: `rust/src/worker/mod.rs`,
  `execute.rs`, `heartbeat.rs`, `batch.rs`, `dispatch.rs`, `notifications.rs`, `process.rs`, and
  `shared.rs`. `HandlerContext` holds a clone of the sink for `rust/src/context.rs`,
  `rust/src/waits.rs`, and `rust/src/children.rs`. Registration (`mod.rs:851`) and the spawned
  execution (`mod.rs:1339`) use the sink of the worker directly, so neither needs a scope.
- The shared heartbeat connection and the shared listener of a pool keep the sink of the worker
  that opened them (`shared::Request::log`). They write only diagnostics about the connection of
  the pool, also after that worker stops (ADR 1, Rust shared connections). Each task record and
  each heartbeat round record uses the sink of the worker that owns the task.
- A round that joins the heartbeat transaction of another worker gets the text copy of
  `Error::share`. `RoundFailure` keeps the `error.type` of the original error for its record.
- `Worker::new` in `rust/src/worker/mod.rs:728`: read the level and return `Error::invalid` with
  the message.
- The writer (ADR 5.6): `std::io::stdout().lock().write_all(&line)` on each platform. The lock of
  `Stdout` is the lock of the process, and `println!` takes the same lock. A test output takes a
  `Mutex` of its own. Do not call `libc::write`, `libc::poll`, or `tokio::task::spawn_blocking`.
  `ErrorKind::BrokenPipe` turns off the route, and the raw error `EBADF` also does. Each other
  error, also `ErrorKind::WouldBlock`, drops the line and reports once.

**Catalogue changes**

- `rust/src/worker/execute.rs:742-751`: `debug` for `workhorse.task.completed`. Add
  `workhorse.queue.name = %task.queue`.
- `rust/src/worker/heartbeat.rs:655`: add `event.name = "workhorse.worker.heartbeat_round_failed"`
  and `workhorse.heartbeat.failure_reason`. Change the body.
- `rust/src/worker/mod.rs:486-492`: reporter body with the shared value.
- Add `workhorse.queue.name` to each task record in the checklist below.

**Tests**

- New unit tests in `rust/src/stdout_log.rs`: the encoder against `records.json`, the reader
  against `environment.json`, and the writer cases. A `worker_log!` case checks that the typed
  attributes reach the encoder, and that `workhorse.worker.queues` is a list.
- New `rust/tests/crate_private/stdout_log_process.rs`: `[real pipe]` and `[one-shot exit]` with
  `run_once`. The child keeps a copy of each line through the writer of the crate, so the file is a
  test of the crate (`rust/tests/crate_private/`), not a separate test crate.
- New `rust/tests/crate_private/worker_log_sink.rs`, without a global subscriber. The tests give
  the worker a sink with a fake output, which only a test of the crate can do:
  - `[consecutive runs]`: two runs of one worker and one run of a second worker write to the
    writer. A scoped subscriber that a test sets and drops between them does not change the result.
  - `[registration]`: `register` before `run` writes `workhorse.handler.registered` to the writer.
  - `[spawned execution]`: the task records of an execution go to the writer.
  - `[application queue]`: a handler that calls a `Queue` of the application writes no record of
    that call to the writer.
  - `[scoped subscriber]`: while a scoped subscriber is current on the thread, a record on that
    thread goes to it only.
- New `rust/tests/stdout_log_global_subscriber.rs`. It is a separate test binary, because a process
  can set the global default one time only. With a global subscriber, each worker record goes to it,
  and the writer gets nothing.
- `rust/src/worker/heartbeat.rs` unit tests: `[heartbeat round failed record]`, and
  `[shared round failure type]`: two workers share one failed transaction, and each writes one
  record through its own sink with the `error.type` of the original error.
- `rust/tests/crate_private/worker_log_sink.rs` also has `[own sink on a shared pool]`: two workers
  with different sink settings on one pool each write their task and heartbeat round records
  through their own sink. `[registration count]` checks the exact count of
  `workhorse.worker.registered` for one transition, because the gate accepts any count.
- The probe: `rust/tests/support/log_probe.rs`, which `rust/Cargo.toml` names as the example
  `log_probe`. It is a test program, so it is not in `rust/examples/`, the directory of the user
  examples that `docs/examples-coverage.json` lists.
- New `rust/tests/stdout_log_features.rs` builds and runs the two crates of
  `rust/tests/stdout_log_features/` offline.

**Commands**

```sh
WORKHORSE_NO_DATABASE=1 mise exec -- pnpm exec tsx scripts/with-env.ts rust-test-limited \
  --package workhorse --all-features --lib stdout_log
mise exec -- pnpm exec tsx scripts/with-env.ts rust-test-limited --package workhorse \
  --all-features --lib --test worker_log_events_postgres --test stdout_log_global_subscriber \
  --test stdout_log_features
```

## Ruby

**Hook points**

- New `ruby/lib/stablemates/workhorse/stdout_log.rb`: the encoder, the reader, the writer, and
  `Telemetry::LogRoute`. A route holds a target: the stdout target or a `Logger`.
- `Worker#initialize` in `ruby/lib/stablemates/workhorse/worker.rb:281`. Read the level and raise
  `ArgumentError` with the message. Create `@log_route`. Its target is the logger when `logger:` is
  not nil, else the stdout target.
- `Worker#log` (`worker.rb:559`) and every `Telemetry.log(@logger, …)` of the worker give
  `@log_route`. The internal queue (`worker.rb:328`), the heartbeat (`worker.rb:2160`), and the
  handler context (`worker.rb:1942`) get `@log_route` in place of `@logger`.
- `Telemetry.log` and `Telemetry.log?` (`ruby/lib/stablemates/workhorse/telemetry.rb:340-362`): if
  the target is the stdout target, give the event, the severity, the body, and the attribute
  `Hash` to it. Do not format text.
- `ActiveJob.handle` (`ruby/lib/stablemates/workhorse/active_job.rb:62`): if the route of the worker
  has the stdout target, `defined?(::Rails)`, and `::Rails.logger` is not nil, set the target to
  `::Rails.logger`. Raise `ArgumentError` if the worker has started a run.
- `reporter_failed` (`worker.rb:548-552`) and `warn_small_active_record_pool`
  (`worker.rb:2029-2034`): with the stdout target, write a record, not `Kernel.warn`.
- Pooled heartbeat (`ruby/lib/stablemates/workhorse/worker/heartbeat.rb:672-692`): each member
  carries the route of its worker. A failed round writes one record for each distinct
  `worker_id` among the batches, through the route of that worker. `batches` (line 774) can give
  one worker several batches, so collect the distinct workers first.
- The writer (ADR 5.6): a `Thread::Mutex`. Inside it, call `STDOUT.flush` for the bytes of the
  application, and then give the line to `STDOUT.syswrite` in a loop. Write the rest after a short
  write, write again after `Errno::EINTR`, and call `STDOUT.wait_writable` after `EAGAIN`. Use the
  constant `STDOUT`, not `$stdout`. On `Errno::EPIPE`, `Errno::EBADF`, or an `IOError` for a closed
  stream, turn off the route. Each other error drops the line and reports once. Do not use
  `STDOUT.write` or `write_nonblock`. On Ruby 3.4.11, a failed `STDOUT.write` keeps the line in the
  buffer of `STDOUT`. The flush of Ruby before the next fork then stops the process with `SIGPIPE`.
  A child of a fork of the C library also stopped in `STDOUT.reopen`. If the application has bytes
  in the buffer of `STDOUT` when the pipe closes, that flush can still stop the process. This also
  occurs without Workhorse.
- The sink gives the writer a block that encodes the line. The writer reads `Process.pid` one
  time, checks the closed flag, and only then calls the block. Thus a record after the route
  turned off costs no encode.
- Fork (ADR 5.8): the writer keeps the `Process.pid` value of the creator. It compares the value
  before it reads the closed flag or takes the lock. Ruby clears its cache of the process ID in each
  child of its own forks, also of `Process.daemon`. Do not compare `Process.ppid`: the parent
  process ID changes when the parent of a worker ends, and a reset at that time can mix two lines.
  Do not read `/proc/self`: a system can run without procfs. Do not add Fiddle: it is a native
  extension. A module that `Process.singleton_class` prepends defines `_fork`, and resets the state
  in the child when `super` returns 0. Do not add `at_exit`. Make the new state under a refresh
  mutex that the writer makes one time, and read the state again inside it, so that two threads
  of a child do not write under different locks. Test: `[concurrent first writes after a fork]`.
- Supported forks are the forks of Ruby: `Kernel#fork`, `Process.fork`, `Process.daemon`, and each
  server or supervisor that forks through Ruby. A child of a fork of the C library, for example
  through Fiddle or a native extension, keeps the state of its parent if it runs Ruby code. It can
  wait for a held lock or write no record. Workhorse does not support Ruby code in such a child.

**Catalogue changes**

- `worker.rb:2050-2054`: `:debug` for `workhorse.task.completed`. Add `workhorse.queue.name`.
- `ruby/lib/stablemates/workhorse/context.rb:667` (`log` of the handler context): add
  `"workhorse.queue.name" => @task.queue`. This one change covers `checkpoint_saved`,
  `child_processed`, `progress_updated`, and `wait_processed`.
- Write `workhorse.worker.heartbeat_round_failed` in
  `ruby/lib/stablemates/workhorse/worker/heartbeat.rb:678-692`, next to
  `Telemetry.record_heartbeat_round_failure`.
- Reporter body with `REPORTER_VALUES.fetch(name)` at `worker.rb:545`.
- Add `workhorse.queue.name` to each task record in the checklist below.

**Tests**

- New `ruby/spec/unit/stdout_log_spec.rb`: the encoder (with the `rawUtf8Only` vectors), the
  reader, and the writer cases. `[fork held lock]` uses `Process.fork` from the main thread and
  from another thread. `[fork closed parent]` uses `Process.fork`, and also `Process.daemon` while
  another thread holds the lock. A third fork case runs `Worker::Supervisor` with one child.
  `[reparent keeps state]` has a unit case, and a worker process whose parent ends while two
  threads write lines with short writes. Each line is complete JSON, and the lock stays the same. `[real pipe]` and `[one-shot exit]` use
  `Open3` in a new process group. After 30 s, a watchdog stops the group, so each read of a pipe
  ends.
- `ruby/spec/unit/telemetry_spec.rb`: a stdout target gets a `Hash`, not text.
- `ruby/spec/integration/active_job_spec.rb`: `[rails logger]`. A worker without `logger:` writes
  to `Rails.logger` after `ActiveJob.handle`, and nothing to the writer. A worker with `logger:`
  keeps its logger.
- `ruby/spec/unit/heartbeat_round_failure_spec.rb`: `[heartbeat round failed record]` with a pooled
  round of two workers, and `[split batches]` with one worker of 101 leases.
- The probe: `ruby/spec/support/log_probe.rb`, run with `bundle exec ruby`.

**Commands**

```sh
timeout 600 mise exec -- pnpm exec tsx scripts/with-env.ts sh -c \
  'cd ruby && bundle exec rspec spec/unit/stdout_log_spec.rb spec/unit/telemetry_spec.rb \
  spec/unit/heartbeat_round_failure_spec.rb'
```

## JVM

**Hook points**

- `Worker.Builder` (`jvm/workhorse/src/main/java/run/workhorse/Worker.java:5343`): add an internal
  flag `loggerSet` that `logger(…)` (line 5526) sets.
- `Builder.build()` (line 5615): read the level, and throw `IllegalStateException` with the
  message.
- `Telemetry` (`internal/telemetry/Telemetry.java`): add `boolean logsConfigured()`. `NOOP` returns
  `false`. `OpenTelemetryTelemetry` returns
  `bound().openTelemetry.getLogsBridge() != LoggerProvider.noop()`. It reads `bound()` for each
  call, so `GlobalSource` (`GlobalSource.java:9`) resolves the instance at each use. It returns
  `false` on a `RuntimeException` or a `LinkageError`.
- A private method `route()` in `Worker` returns `SYSTEM_LOGGER`, `OPEN_TELEMETRY`, or `STDOUT`
  with the order of ADR 3.1. `Worker.log` (line 5067), `reporterFailed` (line 5111), and
  `logFailure` (line 5182) call it for each record, and write to that destination only.
  `logFailure` writes `workhorse.worker.run_failed` with its attributes as data on each route. On
  the `STDOUT` route, the sink writes it at `WARN` (ADR 4.3). The `System.Logger` route keeps
  `ERROR`.
- `Names.LOG_EVENTS` (`internal/telemetry/Names.java:117`): add `workhorse.task.release_failed`,
  `workhorse.worker.claim_isolation`, `workhorse.worker.claims_abandoned`,
  `workhorse.worker.run_failed`, and `workhorse.worker.stop_step_abandoned`.
- The writer (ADR 5.6): a `ReentrantLock`, and one `static final FileOutputStream` of
  `FileDescriptor.out` that the writer never closes. The calling thread calls `write(line)` under
  the lock. Do not use `System.out`, a `PrintStream`, `getChannel()`, or a writer thread. Do not add
  a shutdown hook.
- The `IOException` rule (ADR 5.2 and 5.6): if the message is `Broken pipe` or
  `Bad file descriptor`, turn off the route. Each other `IOException` drops the line and reports
  once. Do not turn off the route for another message.
- `jvm/examples/programs/src/main/java/run/workhorse/examples/programs/DemoWorkerProgram.java:366`:
  with a demo log file, give the OpenTelemetry bridge of the file as the telemetry and call no
  `Worker.Builder.logger`. Without a log file, call
  `.logger(System.getLogger("run.workhorse.Worker"))` (ADR 7).
- The Spring Boot starter (`WorkhorseAutoConfiguration.java`): without an `OpenTelemetry` bean and
  without a `WorkhorseTelemetry` bean, call `Worker.Builder.logger` with an adapter on the SLF4J
  logger `run.workhorse.Worker`, before the `WorkerCustomizer` beans run (ADR 3.1).

**Catalogue changes**

- `Worker.java:3411`: `System.Logger.Level.DEBUG` for `workhorse.task.completed`. Move the event
  in `Names.LOG_EVENTS` only if that list holds severities.
- Write `workhorse.worker.heartbeat_round_failed` from `Heartbeat.roundFailed`
  (`jvm/workhorse/src/main/java/run/workhorse/internal/Heartbeat.java:1087`). It writes one record
  for each distinct worker among the members, through `Member` to the `Worker.log` of that worker.
  The metric keeps its count for each distinct `Telemetry`. Add the event to `Names.LOG_EVENTS`.
- Reporter body with `reporterValue(name)` at line 5121.
- `workhorse.queue.name` is already in `taskAttributes` (line 5053).

**Tests**

- New `jvm/workhorse/src/test/java/run/workhorse/internal/telemetry/StdoutLogTest.java`: the
  encoder, the reader, and the writer cases. Add `[io exception message]`: an `IOException` with the
  message `Broken pipe` turns off the route, and one with the message `Input/output error` drops
  only that line.
- New `jvm/workhorse/src/test/java/run/workhorse/StdoutLogProcessTest.java`. Each case starts a
  child JVM with a timeout of 60 s:
  - `[real pipe]`, with a blocking pipe and a slow reader.
  - `[interrupt keeps standard output]`: a platform thread and then a virtual thread write a line
    of 1 MiB to a full pipe, and the test interrupts each while it waits. After the reader resumes,
    the line arrives complete, `/proc/self/fd/1` still names the pipe, the thread keeps its
    interrupt status, and a later line and a `System.out` line arrive.
  - `[background run failure]`: the child calls `start()` on a worker whose run fails, for example
    with a database that refuses the connection. `main` returns without `close()`. The copy file of
    `[one-shot exit]` holds `workhorse.worker.run_failed` at `WARN`, and standard output ends with
    the same line.
  - `[background run failure, stalled reader]`: the parent sets the pipe capacity to 4,096 bytes
    with `F_SETPIPE_SZ`, and the child writes 8 KiB of filler lines with `System.out` before
    `start()`. The parent reads nothing for 3 s. While it stalls, the child is still alive. After
    the parent reads to the end, the last line is the complete `run_failed` record, and the exit
    status is 0. This case shows the trade-off of ADR 5.5: the JVM waits for the reader.
  - `[one-shot exit]`.
- `WorkerLogsDatabaseTest.java`: the sink cases, and these:
  - `[logger and OpenTelemetry]`: with `Builder.logger` and a global OpenTelemetry, a record goes to
    the `System.Logger` only.
  - `[late registration]`: `GlobalOpenTelemetry.set` after `build()` sends the next record to
    OpenTelemetry only.
  - `[run failed route]`: a failed run of `start()` writes `workhorse.worker.run_failed` to standard
    output in `STDOUT` mode. With OpenTelemetry and no `Builder.logger`, it goes to OpenTelemetry
    only, and the default `System.Logger` gets nothing. With `Builder.logger`, it goes to that
    `System.Logger` only.
- `WithoutOpenTelemetryTest.java`: `STDOUT` mode without the OpenTelemetry jar.
- `jvm/workhorse/src/test/java/run/workhorse/internal/HeartbeatTest.java`:
  `[heartbeat round failed record]` with two workers that share one telemetry.
- `DemoWorkerProgramTest.java`: without a log file, the demo worker writes to its
  `java.util.logging` logger. With a log file, the file gets a debug registration record and the
  structured attributes of each record, and standard output gets nothing.
- `WorkerLoggerTest.java` of the starter: without an `OpenTelemetry` bean, the records go to SLF4J
  at their levels with key-value pairs. With the bean, they go to OpenTelemetry only. A
  `WorkerCustomizer` logger wins.
- The probe: `jvm/examples/programs/…/LogProbeProgram.java` with a Gradle task
  `:examples:programs:logProbeClassPath`, as the demo worker has. The probe calls
  `.poolMaxSize(4)` on `Worker.Builder` (`Worker.java:5477`), because the JVM worker reads the size
  only from that call (`Worker.java:1613`). Without it, `workhorse.worker.pool_max_size` is
  `unknown`.

**Commands**

```sh
timeout 900 mise exec -- pnpm exec tsx scripts/with-env.ts gradle -p jvm :workhorse:test \
  --tests 'run.workhorse.internal.telemetry.StdoutLogTest' \
  --tests 'run.workhorse.StdoutLogProcessTest' \
  --tests 'run.workhorse.WorkerLogsDatabaseTest' --tests 'run.workhorse.internal.HeartbeatTest'
timeout 900 mise exec -- pnpm exec tsx scripts/with-env.ts gradle -p jvm \
  :workhorse:testWithoutOpenTelemetry
```

Do not pass `--parallel` on the shared machine.

## .NET

**Hook points**

- `Worker` constructor (`dotnet/src/Workhorse/Worker.cs:84`), logger at line 135. Read the level
  and throw `InvalidOperationException` with the message. If `options.LoggerFactory` is null, use
  the internal `StdoutLogger`. Else use `ContainedLogger.Create<Worker>`, as today.
- `SdkLog` (`dotnet/src/Workhorse/Internal/Telemetry/SdkLog.cs:28`): add a `body` argument to
  `Write` (line 48), not to the constructor, because the body of some events depends on the call
  site (ADR 6.3). Each call site gives its TypeScript body. If the logger is a `StdoutLogger`,
  `Write` does these steps:
  1. Map the level (ADR 4.3).
  2. Compare the mapped level with the threshold.
  3. Give the event name, the level, the body, and the key and value pairs to the logger. Do not
     render the template.

  The `IsEnabled` check at line 43 must use the mapped level for a `StdoutLogger`.

- Give each `SdkLog.Write` call in `WorkerLog.cs`, `DurableLog.cs`, `ClientLog.cs`, and
  `BatchLog.cs` its TypeScript body. The `ILogger` template does not change. Variants:
  `DurableLog.ChildProcessed` gives `Child task processed`, and `DurableLog.ChildSetProcessed`
  gives `Child set processed` (`DurableLog.cs:36` and `:49`). `WorkerLog.Paused`
  (`WorkerLog.cs:82`) gives `Worker paused locally` or `Worker paused remotely`, and
  `WorkerLog.Resumed` (`WorkerLog.cs:92`) gives `Worker resumed locally` or
  `Worker resumed remotely`, from their `where` argument. The callers are `Worker.cs:271` and
  `:279` (local), and `Worker.Run.cs:960` and `:964` (remote).
- Queue name. These methods get a `string queue` argument, and their callers give the queue of
  the claimed task:
  - `WorkerLog.HeartbeatRejected` (`WorkerLog.cs:238`) and `WorkerLog.HeartbeatAccepted`
    (`:328`), called from `Worker.Execution.cs:878` and `:888` with `task.Task.Queue`.
  - `WorkerLog.ReleaseFailed` (`WorkerLog.cs:220`), called from `Worker.Run.cs:1046` with
    `task.Task.Queue`.
  - `DurableLog.CheckpointSaved`, `WaitProcessed`, `ChildProcessed`, `ChildSetProcessed`, and
    `ProgressUpdated` (`DurableLog.cs:18-65`), called from `Worker.Durable.cs:144`, `:253`, `:368`,
    `:459`, and `:657` with `Task.Queue`.
- Value conversion: `Guid` with format `D`, `IReadOnlyList<string>` as a list, `int` and `long` as
  integers, `double` with the truncation rule, `bool`.
- Key sort: `string.CompareOrdinal` sorts by UTF-16 code unit, which is wrong (ADR 4.5). Compare by
  `Rune`.
- `Workhorse.Hosting` (`dotnet/src/Workhorse.Hosting/WorkhorseServiceCollectionExtensions.cs:66`)
  gives the container factory, so a hosted worker keeps its logger. No change.
- The writer: `lock` on a private object, and `Stream.Write` of one
  `Console.OpenStandardOutput()` stream. The stream writes the full span, waits after `EAGAIN`, and
  hides `EPIPE` (ADR 5.3). On an `IOException`, drop the line and report once. Do not add a
  `ProcessExit` handler.
- Open standard output at the first record, under the lock. A closed or invalid handle turns off
  the route: `UnauthorizedAccessException` (`EBADF`), `ObjectDisposedException`, or `Stream.Null`
  on Windows. Another error of the open, such as `EMFILE`, drops that record and reports once, and
  the next record opens again (ADR 5.6).
- The report goes to `Console.OpenStandardError()` with a synchronous write, after the lock. A full
  standard error with a stalled reader makes that write wait, also in `DisposeAsync`. This is the
  accepted behavior of ADR 5.6. Do not add a deadline or a thread for the report.
- `DisposeAsync` stops a run in progress, writes `workhorse.worker.stop_requested`, and waits for
  the run. After a completed run, it writes no record, so `workhorse.worker.stopped` stays the last
  record of `await using`.

**Catalogue changes**

- `dotnet/src/Workhorse/Internal/Runtime/WorkerLog.cs:31`: `LogLevel.Debug` for
  `workhorse.task.completed`.
- `WorkerLog.cs:28`: keep `LogLevel.Error` for `ILogger`. The `StdoutLogger` maps this one event to
  `WARN` (ADR 4.3).
- Heartbeat (ADR 6.1): `WorkerTelemetry.HeartbeatRoundFailed` and `HeartbeatRoundReachedDeadline`
  (`dotnet/src/Workhorse/Internal/Telemetry/WorkerTelemetry.cs:276` and `:288`) keep the metric
  inside `HeartbeatRoundFailure.Enabled`. The log record moves to a new callback that the worker
  owns. `Heartbeat.SendBatches` (`dotnet/src/Workhorse/Internal/Runtime/Heartbeat.cs:827`) sends
  position `index` of the round as `batches[(first + index) % batches.Count]`. When position
  `index` fails, or the round reaches its deadline before it, collect the distinct workers of
  `batches[(first + j) % batches.Count]` for each `j` from `index` to `batches.Count - 1`. Use the
  same expression as the send loop, not the list order. Call the callback one time for each of
  them, outside the `Enabled` check. A round that got a fresh connection during its wait
  (`_freshConnection`) did not fail, and writes no record. For `HeartbeatRoundReachedDeadline`,
  `error.type` is `timeout`. `RoundExpiredException`, `RoundDeadlineException`, and
  `RoundLostException` also give `timeout` (ADR 6.1).
- In each position whose statement did not go out, count only the members that are still
  registered and whose local lease window has not ended. This applies to each later position, and
  to the failed position when its statement did not go out. If the statement of the failed
  position went out, count the members that it carried. The send path marks a `RoundSend` just
  before the heartbeat statement goes out, and the report reads that mark, not the type of the
  error. A `RoundDeadlineException` comes before the statement when the round gets no connection,
  and after it when its `COMMIT` ends after the deadline.
- Reporter: `WorkerLog.ReporterFailed` (`WorkerLog.cs:165-173`, called from `Worker.cs:407`)
  gives the stdout writer the body
  `Workhorse worker <reporter> reporter failed[ after <n> unreported failures]`. The `ILogger`
  template does not change.

**Tests**

- New `dotnet/tests/Workhorse.Tests/Telemetry/StdoutLogTests.cs`: the encoder, the reader, and the
  writer cases. `[closed output]` checks the .NET rule: the writer keeps the route on, and each
  record costs one failed write.
- `dotnet/tests/Workhorse.Tests/Telemetry/LogEventTests.cs`: each `SdkLog.Write` call gives a body,
  and the body of each event of the gate scenario is the TypeScript body. `[body variants]` causes
  `Child task processed` and `Child set processed`, a local and a remote pause, and a local and a
  remote resume. It checks the four bodies `Worker paused locally`, `Worker paused remotely`,
  `Worker resumed locally`, and `Worker resumed remotely`.
- Heartbeat and durable log tests: assert `workhorse.queue.name` in `heartbeat_accepted`,
  `heartbeat_rejected`, `checkpoint_saved`, `wait_processed`, `child_processed` (both bodies), and
  `progress_updated`.
- `dotnet/tests/Workhorse.Tests/Telemetry/HeartbeatRoundFailureTelemetryTests.cs`:
  `[heartbeat round failed record]`, with no `MeterListener`, so `Enabled` is `false`. Add
  `[split batches]`, `[failure after a successful batch]`, and `[rotated send order]`. Add
  `[unsent batch]`, `[sent batch]`, and `[later unsent batch]`: the last member of a worker leaves
  before the failure, and only a statement that went out reports that worker. Add
  `[late commit]`: the statement goes out, its `COMMIT` ends after the deadline, and the last
  member of the worker leaves during the `COMMIT`. That worker gets one report. A PostgreSQL case
  checks that `HeldConnection` marks the statement as sent when its `COMMIT` fails.
- `StdoutLogTests`: `[open failure]` for a transient open error and for a closed or invalid handle.
- `StdoutLogWorkerTests`: `[dispose after a run]`, `[dispose during a run]`, and `[failed output]`.
  The last case makes standard output and the report throw, and checks that `DisposeAsync` returns
  in 30 s.
- The probe disposes its worker with `await using`.
- The probe: `dotnet/tests/Workhorse.LogProbe/` (a console project). Add it to the solution, not to
  `DOTNET_TEST_PROJECTS`.

**Commands**

```sh
timeout 900 mise exec -- pnpm exec tsx scripts/with-env.ts dotnet run --project \
  dotnet/tests/Workhorse.Tests -- \
  -class Workhorse.Tests.Telemetry.StdoutLogTests \
  -class Workhorse.Tests.Telemetry.LogEventTests \
  -class Workhorse.Tests.Telemetry.HeartbeatRoundFailureTelemetryTests -maxThreads 4
```

## The gate test

**What runs**

`scripts/log-format-gate.ts`, started with `pnpm test:log-format` (`tsx scripts/with-env.ts tsx
scripts/log-format-gate.ts`). It follows `scripts/cross-sdk-replay.ts`: it runs each probe in its
own process group, and drops its scratch database when it ends. It has two modes:
`--prepare`, which fetches dependencies, and the default mode, which runs offline.

**The list of landed probes.** The harness exports one constant, `LANDED_PROBES`. Each entry names
the SDK, its tool keys, its target file, its prepare command, its build command, and its run
command. The first change has one entry, `typescript`. Each SDK change adds its own entry. Each
mode reads only this list:

| SDK        | Tool keys        | Target file                                                 | Prepare                                              | Build, offline                                                 |
| ---------- | ---------------- | ----------------------------------------------------------- | ---------------------------------------------------- | -------------------------------------------------------------- |
| TypeScript | `node`           | `typescript/core/test/log-probe.ts`                         | None                                                 | None. `pnpm build:runtime` before the gate builds the runtime. |
| Python     | `uv`             | `python/tests/log_probe.py`                                 | `uv sync --project python --frozen`                  | None. It runs with `uv run --offline --frozen`.                |
| Go         | `go`             | `go/internal/logprobe/main.go`                              | `go -C go mod download`                              | `go build -o` with `GOFLAGS=-mod=readonly` and `GOPROXY=off`   |
| Rust       | `rust`           | `rust/tests/support/log_probe.rs`                           | `cargo fetch --locked`                               | `cargo build --offline --locked --example log_probe`           |
| Ruby       | `ruby`           | `ruby/spec/support/log_probe.rb`                            | `bundle check` in `ruby/`                            | None. It runs with `bundle exec` and `BUNDLE_FROZEN=true`.     |
| JVM        | `java`, `gradle` | `jvm/examples/programs/…/LogProbeProgram.java`              | `gradle -p jvm :examples:programs:logProbeClassPath` | `gradle --offline -p jvm :examples:programs:logProbeClassPath` |
| .NET       | `dotnet`         | `dotnet/tests/Workhorse.LogProbe/Workhorse.LogProbe.csproj` | `dotnet restore dotnet/tests/Workhorse.LogProbe`     | `dotnet build --no-restore`                                    |

1. **Pins.** Call `verifyTools` of `scripts/verify-toolchain.ts` in the `pinned` mode, not the
   `identity` mode, for `node` and the tool keys of each listed probe. The key `rust` checks
   `rustc` (`defaultExecutable`). If a check fails, print each failure and exit 2.
   `scripts/log-format-gate.test.ts` checks that each tool key of the table has a version probe in
   `verify-toolchain.ts`, because `verifyVersioned` accepts a key without a probe.
2. **Targets.** In each mode, check that the target file of each listed probe exists. A missing
   target fails the gate with exit 1, also with `--prepare`. The harness never skips a listed probe.
3. **Prepare** (only with `--prepare`). Run the prepare command of each listed probe. Then exit 0.
4. **Database.** Use `createDatabaseTestHarness` of `typescript/core/test/support/db.ts`. It reads
   `DATABASE_URL_TEST` and refuses a URL that is not a test database.
5. **Build, offline.** Run the build command of each listed probe first, so the run step writes no
   build output. A build that needs the network fails the gate.
6. **Run.** For each listed probe, one at a time:
   1. Reset the database.
   2. Run the probe with `WORKHORSE_LOG_LEVEL=debug`, a timeout of 120 s, and the URL in
      `WORKHORSE_LOG_PROBE_DATABASE_URL`. Remove `OTEL_SERVICE_NAME` and each `OTEL_` variable.
   3. Reset the database again. Run the probe without `WORKHORSE_LOG_LEVEL`.
7. Read the standard output of each run. Ignore standard error.

**The scenario of each probe**

1. Create a pool with a maximum size of 4 connections, and a `Queue` on it without a logger. The
   worker must report the size 4:

   | SDK        | Pool                                                                          |
   | ---------- | ----------------------------------------------------------------------------- |
   | TypeScript | `new Pool({ max: 4 })` of `pg`                                                |
   | Python     | `ConnectionPool(max_size=4)` of `psycopg_pool`                                |
   | Go         | `pgxpool` with `MaxConns` 4                                                   |
   | Rust       | A `deadpool-postgres` pool with a maximum size of 4                           |
   | Ruby       | The pool of the SDK with a size of 4, so `@pool.size` is 4                    |
   | JVM        | A `DataSource` with a maximum of 4, and `.poolMaxSize(4)` on `Worker.Builder` |
   | .NET       | `NpgsqlDataSource` with `Maximum Pool Size=4` and pooling on                  |

   Enqueue task `A` of type `log-probe.succeed`, and then task `B` of type `log-probe.fail` with a
   retry policy of no retry. Both go to the queue `log-probe`.

2. Create a worker without a logger on the same pool: queue `log-probe`, concurrency 1, the
   polling-only option, worker ID `log-probe-worker`, and the default lease and heartbeat.
3. Register the handler of `log-probe.succeed`, which returns an empty object. Then register the
   handler of `log-probe.fail`, which throws an application error.
4. Run the worker. Read the state of `A` and `B` through the `Queue` until both are final, at most
   30 s. Then stop the worker and wait for the run to end.
5. Exit with code 0.

**The checks of the debug run**

1. The probe exits 0 within the timeout. Each line is valid UTF-8 and one JSON object. No other
   line is on standard output. A byte order mark fails this check: the gate decodes with
   `ignoreBOM: true`, and refuses a mark at the start of the output by name.
2. Each line has the keys of ADR 4.1 in that order. `timestamp` matches
   `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$`, and `observedTimestamp` is equal to it. The
   severity pair is one of the four pairs. `scope` is `{"name":"workhorse"}`.
3. The harness encodes the parsed record again with the TypeScript encoder. The result must be the
   same bytes as the line. This checks the key order, the escapes, and the number text.
4. `resource` is
   `{"service.name":"unknown_service:<language>","telemetry.sdk.language":"<language>"}`
   with the language of the SDK.
5. `workhorse.worker.pool_max_size`, where it occurs, is the integer 4. The text `unknown` and
   each other value fail this check.
6. The harness normalizes each record. It replaces the value of `workhorse.task.id` with `A` or
   `B`. It replaces the values of these keys with their JSON type: `error.type`,
   `workhorse.handler.duration_ms`, `workhorse.worker.active_slots`, and
   `workhorse.worker.elapsed_ms`. It removes `timestamp`, `observedTimestamp`, and `resource`. It
   keeps `workhorse.queue.name`, `workhorse.worker.queues`, `workhorse.worker.id`, and
   `workhorse.worker.pool_max_size` as values.
7. These events can occur any number of times, and the harness checks only their normalized shape:
   `workhorse.worker.registered`, `workhorse.maintenance.completed`, `workhorse.leases.recovered`,
   `workhorse.task.heartbeat_accepted`, `workhorse.worker.heartbeat_late`,
   `workhorse.worker.statement_slow`, and `workhorse.worker.heartbeat_round_failed`. This allowance
   is not evidence for the heartbeat event. The SDK heartbeat tests are that evidence.
8. Of the other records, the harness compares three sequences with
   `protocol/log-format/gate-expected.json`: the records of `A`, the records of `B`, and the
   records without a task ID. The order inside each sequence must be the same. The order between
   the sequences can differ.
9. On a failure, the harness prints the full set of mismatches for each SDK.

**The checks of the run without the variable**

1. Checks 1 to 5 of the debug run.
2. No record has `severityText` `DEBUG`.
3. Of the records with the task ID of `A`, exactly one has `severityText` `INFO`. It is
   `workhorse.task.execution_finished` with `workhorse.handler.outcome` `succeeded`.

**The expected file**

A person writes `protocol/log-format/gate-expected.json` from the ADR and the catalogue, in the
first change. A reviewer checks it against the ADR. The harness has no option that writes it. From
the code at `b4c10a78f`, the sequences are these events. A task record carries
`workhorse.queue.name` after the change.

| Sequence       | Events                                                                                                                                                                                |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Without a task | `handler.registered` (debug) two times, `worker.started` (info), `worker.polling_only` (warn), `worker.stop_requested` (info), `worker.deregistered` (debug), `worker.stopped` (info) |
| `A`            | `task.claimed` (debug), `handler.started` (debug), `task.completed` (debug), `task.execution_finished` (info, `succeeded`), `handler.finished` (debug)                                |
| `B`            | `task.claimed` (debug), `handler.started` (debug), `task.failure_processed` (info, `failed`), `task.execution_finished` (info, `failed`), `handler.finished` (debug)                  |

**The pending list**

`protocol/log-format/gate-pending.json` is a list of entries. Each entry has `sdk`, `issue`, and
`mismatches`. Each item of `mismatches` has `sequence`, `index`, `key`, `expected`, and `actual`.
`expected` and `actual` are normalized values (check 6), or `null` for a missing record or key. The
harness applies these rules:

1. The pending list excuses only the comparison of check 8.
2. The harness computes the full set of mismatches of check 8 for the SDK. It excuses the SDK only
   if that set is equal to the set of the entry: the same items, with the same expected and actual
   values. A missing item or an extra item fails the gate.
3. A missing probe, a failed build, a failed start, a non-zero exit, a timeout, a failed check 1 to
   7, and a database failure fail the gate, also for a pending SDK.
4. A pending SDK that passes check 8 fails the gate, with the message that its entry must go.
5. The change that adds the seventh probe deletes the file and this code. After that change, a test
   in `scripts/log-format-gate.test.ts` checks that `LANDED_PROBES` has the seven SDKs. Before that
   change, the test checks only that each listed probe has its target file.

**Where it runs in CI**

The always-run `demo` lane (`.github/workflows/ci.yml:1166`) has PostgreSQL and the toolchains of
the demo workers. Two gaps exist today:

- The lane does not install the pinned Rust toolchain. The demo smoke step runs `cargo` from the
  runner image. The Rust change adds `actions-rust-lang/setup-rust-toolchain` at the same commit and
  with `toolchain: 1.89.0`, `cache: false`, and `rustflags: ""`, as the `static` lane has
  (`ci.yml:171`). The first change does not add it, because its list has no Rust probe.
- The lane fetches no probe dependency before the gate. The first change adds the prepare step.
  The step reads the same list as the build and run steps, so no SDK change edits the workflow for
  its prepare command.

The first change adds these steps after `pnpm build` and before `pnpm test:demo-smoke:built`:

```yaml
- run: pnpm db:reset:test
  env:
    DATABASE_URL_TEST: postgres://workhorse:workhorse@localhost:5432/workhorse_test
- run: pnpm test:log-format --prepare
- run: pnpm test:log-format
  env:
    DATABASE_URL_TEST: postgres://workhorse:workhorse@localhost:5432/workhorse_test
```

The lane has a timeout of 40 minutes. The gate runs before the demo smoke step, so it does not
depend on the caches of that step.

- `scripts/ci-lanes.ts` needs no new input for `protocol/log-format/**`, because `protocol/**` is a
  shared input (`scripts/ci-lanes.ts:42`). The `demo` lane always runs.
- `scripts/ci-lanes.test.ts` requires that each file a lane source names by path is an input. Add
  the probe paths if the test reports them.

**Local run on the shared machine**

```sh
timeout 900 mise exec -- pnpm test:log-format --prepare
timeout 1800 mise exec -- pnpm test:log-format
```

The harness runs one probe at a time, so it stays within the rules of the shared machine.

## The demo in SM-2105

- `scripts/dev.ts`: add `WORKHORSE_LOG_LEVEL: "debug"` to the `env` of each worker.
- The JVM demo worker gives the OpenTelemetry bridge of the demo log file as its telemetry, and
  calls no `Worker.Builder.logger`. The bridge is then the one destination of each worker record,
  with its attributes and its debug records. Without a log file, it calls `Worker.Builder.logger`
  with `System.getLogger("run.workhorse.Worker")` (JVM section, ADR 7).
- `typescript/core/test/demo-smoke.ts`: add a check that the console output of each demo worker
  has no line that is a JSON object with `scope.name` `workhorse`. This check shows that the
  logger or the logs bridge of each demo worker wins, and that no record goes to two files.

## Documentation

Each SDK change updates the rows of its SDK. The last change updates the shared rows.

| File and section                                                                         | Change                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `docs/architecture/telemetry.md`, "Structured logs"                                      | Add the default destination to the channel table: standard output when no logger wins. Add a subsection "Standard output records" with the format, `WORKHORSE_LOG_LEVEL`, the logger rule, the write path, the stalled reader trade-off and the exception to ADR 0071 rule 8, the closed output, and the Node.js limit and `workhorse.log.records_dropped`. |
| `docs/architecture/telemetry.md`, "Go worker setup"                                      | Replace "A nil logger selects `slog.Default()`" with: a nil logger selects standard output, and an application that wants its `slog` default passes `slog.Default()`.                                                                                                                                                                                       |
| `docs/architecture/telemetry.md`, "JVM logs"                                             | Replace the two-channel rule with the route of ADR 3.1: `Builder.logger`, then OpenTelemetry, then standard output. Add the five events of ADR 3.1 to the `Names.LOG_EVENTS` sentence. State that `run_failed` takes the same route.                                                                                                                        |
| `docs/architecture/telemetry.md`, ".NET logs"                                            | Replace `NullLogger` as the default with standard output. State that `NullLoggerFactory.Instance` is the opt-out, and that the .NET writer cannot detect a closed standard output.                                                                                                                                                                          |
| `docs/architecture/telemetry.md`, "Debug event names" and "Warning event names"          | Move `workhorse.task.completed` to the debug list. Add `workhorse.worker.heartbeat_round_failed` to the warning list. Name `workhorse.log.records_dropped` as a record of the TypeScript standard output writer only.                                                                                                                                       |
| `docs/architecture/telemetry.md`, "Log record attributes"                                | A task record of the worker carries `workhorse.queue.name`. The Go maintenance record carries `db.response.status_code`.                                                                                                                                                                                                                                    |
| `docs/parity.md`, "Worker log differences", row "A heartbeat round that fails"           | Remove the row.                                                                                                                                                                                                                                                                                                                                             |
| `docs/parity.md`, "Worker log differences", row "The severity of a failed reporter"      | State that the row applies only to a logger of the application. Standard output gets `WARN` in each SDK (ADR 4.3).                                                                                                                                                                                                                                          |
| `docs/parity.md`, "Worker log differences", row "The value of `workhorse.worker.queues`" | State that the row applies only to a `tracing` subscriber of the application. Standard output gets a list.                                                                                                                                                                                                                                                  |
| `docs/parity.md`, "Worker log differences", the list of identity attributes              | Remove the items about `workhorse.queue.name` for Go, the JVM, Python, and .NET. Keep the `workhorse.worker.id` items.                                                                                                                                                                                                                                      |
| `docs/parity.md`, "Worker log differences", new rows                                     | The .NET writer cannot detect a closed standard output (ADR 5.3). A non-blocking standard output loses lines in Python, Rust, and the JVM (ADR 5.4). Only the Node.js writer has a memory limit and a drop record (ADR 5.6).                                                                                                                                |
| `docs/compatibility.md`, "What SemVer governs"                                           | Done in the design change: a minor release can add a member to `WorkhorseLogEvent` (ADR 9.1).                                                                                                                                                                                                                                                               |
| `docs/decisions/0071-…`, `0103-…`, and `0107-…`                                          | Done in the design change: amendment notes that name ADR 0131.                                                                                                                                                                                                                                                                                              |
| `docs/guides/350-production-telemetry.md`                                                | Explain the default, `WORKHORSE_LOG_LEVEL`, how a logger replaces standard output, and the stalled reader trade-off. Add a reference block.                                                                                                                                                                                                                 |
| `site/content/docs/operations.mdx`                                                       | Mirror the guide.                                                                                                                                                                                                                                                                                                                                           |
| `site/content/docs/active-job.mdx`                                                       | `ActiveJob.handle` gives `Rails.logger` to a worker without `logger:`.                                                                                                                                                                                                                                                                                      |
| Each SDK README                                                                          | `typescript/core/README.md`, `python/README.md`, `go/README.md`, `rust/README.md`, `ruby/README.md`, `jvm/README.md`, `dotnet/README.md`: the default and the opt-out. The TypeScript README also states the rule for a `Queue` override (ADR section 1).                                                                                                   |
| Each SDK changelog, under `## Unreleased`                                                | `CHANGELOG.md` (TypeScript), `python/CHANGELOG.md`, `go/CHANGELOG.md`, `rust/CHANGELOG.md`, `ruby/CHANGELOG.md`, `jvm/CHANGELOG.md`, `dotnet/CHANGELOG.md`. Name each decision of ADR section 9 that applies to the SDK. The TypeScript changelog names the new member of `WorkhorseLogEvent`.                                                              |
| `protocol/README.md`                                                                     | One paragraph that links `protocol/log-format/README.md`.                                                                                                                                                                                                                                                                                                   |

## Checklist: where the current records differ from the plan

### `workhorse.task.completed` is info

| SDK        | Site                                                         |
| ---------- | ------------------------------------------------------------ |
| TypeScript | `typescript/core/src/queue/claim-lease-fence.ts:887`         |
| Python     | `python/src/workhorse/worker.py:4560`                        |
| Go         | `go/worker.go:4182`                                          |
| Rust       | `rust/src/worker/execute.rs:742`                             |
| Ruby       | `ruby/lib/stablemates/workhorse/worker.rb:2051`              |
| JVM        | `jvm/workhorse/src/main/java/run/workhorse/Worker.java:3411` |
| .NET       | `dotnet/src/Workhorse/Internal/Runtime/WorkerLog.cs:31`      |

### Task records of the worker without `workhorse.queue.name`

A search read each full log call of the seven SDKs, with balanced brackets, not a window of lines.
It reported each call that carries a task ID and no queue name. These are the worker records in the
result. Only the JVM has none.

- TypeScript: `queue/claim-lease-fence.ts:172` (`heartbeat_rejected`), `:178`
  (`heartbeat_accepted`), `:589` (`heartbeat_rejected`), `:595` (`heartbeat_accepted`), `:641`
  (`ownership_expired`), `:664` (`release_processed`), `:680` (`cancellation_acknowledged`),
  `:887` (`completed`), `:927` (`failure_processed`); `queue/checkpoints-progress-waits.ts:304`
  (`checkpoint_saved`), `:347` (`progress_updated`), `:426` (`wait_processed`);
  `queue/child-tasks.ts:381` and `:467` (`child_processed`).
- Python: `worker.py:954` (`progress_updated`), `:1027` (`checkpoint_saved`), `:1123`
  (`wait_processed`), `:1312` and `:1423` (`child_processed`), `:1982` (`heartbeat_accepted`),
  `:1990` (`heartbeat_rejected`), `:2134` (`ownership_expired`), `:4560` (`completed`), `:4650`
  (`cancellation_acknowledged`), `:4846` (`failure_processed`); `_django_tasks.py:168`
  (`django.connection_close_failed`).
- Go: `child_tasks.go:314` (`child_processed`).
- Rust: `src/context.rs:206` (`checkpoint_saved`), `:265` (`progress_updated`); `src/waits.rs:77`
  (`wait_processed`); `src/children.rs:135` and `:232` (`child_processed`);
  `src/worker/execute.rs:574` (`ownership_expired`), `:604` (warning without an event name:
  ownership expiration not accepted), `:640` (`cancellation_acknowledged`), `:722`
  (`completion_rejected`), `:742` (`completed`), `:890` (`release_processed`), `:968`
  (`failure_processed`);
  `src/worker/heartbeat.rs:796` (`heartbeat_accepted`), `:832` (`heartbeat_rejected`).
- Ruby: `context.rb:667`, the `log` helper of the handler context, which writes `checkpoint_saved`
  (`:181`), `child_processed` (`:283` and `:396`), `progress_updated` (`:329`), and
  `wait_processed` (`:350`); `worker/heartbeat.rb:812` (`heartbeat_accepted`), `:816`
  (`heartbeat_rejected`); `worker.rb:2051` (`completed`), `:2248` (`ownership_expired`), `:2339`
  (`cancellation_acknowledged`), `:2359` (`failure_processed`).
- .NET: `Internal/Runtime/WorkerLog.cs:220` (`release_failed`), `:238` (`heartbeat_rejected`),
  `:328` (`heartbeat_accepted`); `Internal/Durable/DurableLog.cs:18` (`checkpoint_saved`), `:27`
  (`wait_processed`), `:36` (`child_processed`), `:49` (`child_processed`, child set), `:58`
  (`progress_updated`).

The search also reported these calls. They are not worker task records, so this change does not
need them:

- Records of a `Queue`, `Admin`, client, or dashboard object of the application:
  `cancellation_processed`, `signal_processed`, `human_wait_processed`, `redrive_processed`, and
  `run_now_requested` in each SDK that has them, the .NET `ClientLog.cs`, and the JVM
  `dashboard/Backend.java:671`.
- `workhorse.schedule.fired` in TypeScript, Python, Go, Rust, Ruby, the JVM, and .NET. It carries
  the ID of a new task that no worker has claimed (ADR 6, item 2).

The search script is in "Evidence".

### `workhorse.worker.queues` is one string

- Rust: `rust/src/worker/mod.rs:898`, `:1573`, `:1674`, `:1682`, `:1695` (`queues_text()`). The
  stdout route gets the queues as a list value through `worker_log!`. The `tracing` route keeps the
  text. The fields do not change.

### A failed heartbeat round has no event name

- Go: `go/worker.go:3694`, message `go/statements.go:550`.
- Rust: `rust/src/worker/heartbeat.rs:655`.
- The other five write no record. Add one at: `typescript/core/src/worker.ts:1090`,
  `python/src/workhorse/worker.py:1956`,
  `ruby/lib/stablemates/workhorse/worker/heartbeat.rb:678-692`,
  `jvm/workhorse/src/main/java/run/workhorse/internal/Heartbeat.java:1087`, and
  `dotnet/src/Workhorse/Internal/Runtime/Heartbeat.cs:827` (`SendBatches`).

### `workhorse.worker.reporter_failed`: severity, second channel, and body

| SDK        | Severity and second channel today                                                       | Body names the callback as                                    |
| ---------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| TypeScript | warn to the provider (`worker.ts:2483`), and `console.error` (`worker.ts:2488`)         | `onRegistrationError` (`worker.ts:2465`)                      |
| Python     | error to `logging` (`_reporters.py:74`), and warn to OpenTelemetry (`_reporters.py:76`) | `on_registration_error` (`_reporters.py:64`)                  |
| Go         | error (`go/reporter.go:86`)                                                             | `OnRegistrationError` (`go/statements.go:663`, `:673`)        |
| Rust       | error (`rust/src/worker/mod.rs:486-488`)                                                | `on_registration_error` (`mod.rs:492`)                        |
| Ruby       | error to the logger (`worker.rb:551`), or `Kernel.warn` without one (`worker.rb:549`)   | `on_registration_error` (`worker.rb:545`)                     |
| JVM        | error to OpenTelemetry and `System.Logger` (`Worker.java:5129` and `:5138`)             | `onRegistrationError` (`Worker.java:5121`)                    |
| .NET       | error (`WorkerLog.cs:28`)                                                               | `registration_error` in another template (`WorkerLog.cs:170`) |

### Events with more than one body

ADR 6.3 lists the events and their bodies. A search of each `logInfo`, `logDebug`, and `logWarn`
call in `typescript/core/src` found them: a call whose body is not one string literal, or one event
with more than one literal body. Each SDK implementer finds the call sites of these events in the
SDK and gives each its body. The `[body variants]` test of each SDK checks them.

### Other differences that the gate finds

- .NET: each record body is the rendered template, such as
  `WorkerLog.cs:197` for `workhorse.task.completed` and `WorkerLog.cs:323` for
  `workhorse.task.execution_finished`. The stdout record needs the TypeScript body.
- JVM: each worker record goes to two channels (`Worker.java:5072-5087`). The new route selects one.
- JVM: `workhorse.worker.run_failed` goes only to `System.Logger`, at error, with the attributes in
  the text (`Worker.java:5187-5191`). After the change, it goes to the route of ADR 3.1 with its
  attributes as data. On standard output it is a `WARN` record (ADR 4.3). The gate scenario does
  not cause it.
- Go: `slog.Float64` for `workhorse.handler.duration_ms` (`go/worker.go:4333`) and
  `workhorse.handler.batch.linger_ms` (`go/batch.go:361`). The JVM gives a `double`
  (`Worker.java:3283`). The TypeScript value is fractional (`worker.ts:1859-1864`). The encoder
  truncates each one. No source change.
- Events that only one SDK writes, such as the JVM and .NET `workhorse.worker.claims_abandoned` and
  the Ruby `workhorse.worker.active_record_pool_too_small`, also go to standard output. The gate
  scenario does not cause them.
- `workhorse.worker.pool_max_size` is the text `unknown` when the SDK cannot read the size
  (`typescript/core/src/worker.ts:3217`, `python/src/workhorse/worker.py:4009`,
  `ruby/lib/stablemates/workhorse/worker.rb:1662`, `Worker.java:1612`, and
  `dotnet/src/Workhorse/Worker.Run.cs:548`). The probe pool of 4 connections avoids it.
- TypeScript `runWorkerProcess` writes `[workhorse] …` lines to standard output
  (`worker-process.ts:368`). They move to standard error.

## Evidence

The design ran these bounded checks on 2026-12-10, with the tools that `mise.toml` pins. The
scripts are in `/tmp/sm2105-r3/` and `/tmp/sm2105-r4/` on the design machine. They are not part of
the repository.

| Check                                                                                | Result                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Go 1.26.11, descriptor 2 closed, `syscall.Dup(1)`, read end closed                   | Descriptor 2. The process ended by `SIGPIPE`, exit status 141.                                                                                                                                      |
| Go 1.26.11, descriptor 2 closed, `F_DUPFD_CLOEXEC` from 3, read end closed           | Descriptor 7. The write returned `EPIPE`, and the process exited 0.                                                                                                                                 |
| Node.js 24.22.1, writer of ADR 5.6, read end closed after the first line             | One `EPIPE` error event, one report, no crash at a later `console.log`, exit 0.                                                                                                                     |
| Node.js 24.22.1, writer of ADR 5.6, reader stalled for 3 s                           | `writableLength` at most 1,049,319 bytes. 918 of about 1,000 timer ticks ran. 433 lines dropped and reported in 2 records. 4,157 lines arrived, in order.                                           |
| Node.js 24.22.1, writer of ADR 5.6, 1,500 and 4,000 lines, slow reader, normal end   | 1,500 of 1,500 lines, exit 0. For 4,000 lines: 2,132 lines arrived, 1,868 dropped with no later line, so not reported, exit 0.                                                                      |
| Node.js 24.22.1, 1,500 lines to a stalled reader, then `process.exit(0)`             | 112 lines arrived. 720,872 bytes in the buffer were lost.                                                                                                                                           |
| Node.js 24.22.1, child with inherited standard output                                | The child saw `O_NONBLOCK` clear on descriptor 1.                                                                                                                                                   |
| Temurin 25.0.4, `FileOutputStream`, interrupt during a 1 MiB write to a full pipe    | Platform thread and virtual thread: the write continued, descriptor 1 stayed on the pipe, the line arrived complete, the interrupt status stayed set, a later line and a `System.out` line arrived. |
| Temurin 25.0.4, interrupt during a blocked `FileChannel.write`                       | `ClosedByInterruptException`. Descriptor 1 of the process pointed to `/dev/null`.                                                                                                                   |
| Temurin 25.0.4, `FileOutputStream`, non-blocking pipe, slow reader                   | `Resource temporarily unavailable`. 112 of 2,000 lines arrived.                                                                                                                                     |
| Temurin 25.0.4, `FileOutputStream`, read end closed                                  | `IOException` with the message `Broken pipe`, exit 0.                                                                                                                                               |
| Ruby 3.4.11, `STDOUT.write` and `flush`, blocking and non-blocking pipe, slow reader | 2,000 of 2,000 lines in order in each case, no exception. The writer later moved to `syswrite` (ADR 5.6).                                                                                           |
| Node.js 24.22.1, `Object.create(queue)` of a subclass with a `#private` field        | `TypeError` at the private read. The instance write of the override went to the view.                                                                                                               |
| Fixture encoders, after the change to `bodyUtf16`                                    | The Node.js reference encoder and the independent Python encoder gave the expected bytes for the 20 vectors. The expected lines did not change.                                                     |
| `serde_json` 1.0.157 and .NET 10.0.403 `System.Text.Json`                            | Each loads `records.json` and `environment.json`, with `GetString()` on each string in .NET. The old lone surrogate escape fails in each.                                                           |

The queue name search is `/tmp/sm2105-r3/queue_audit.py`, and the body search is
`/tmp/sm2105-r3/body_audit.py`. An implementer can run each again from the repository root.

## Maintainer decisions

These decisions are final. The ADR records each one.

1. **Writer policy** (ADR section 5). Each writer acts as the standard console logger of its
   language. It has no deadline, no write budget, no drop rule, no writer thread, and no queue. The
   Node.js writer has the 1 MiB limit and the drop record. A stalled reader can slow the worker,
   also its heartbeat and its stop. A wait for a log write is an exception to ADR 0071 rule 8.
2. **The new member of `WorkhorseLogEvent`** (ADR 9.1). It ships in a minor release, as
   `workhorse.worker.heartbeat_late` did in 1.2.0. `docs/compatibility.md` states the rule.

No question for the maintainer is open.

## Review findings and where this design resolves them

### Python code review

| Finding                                                             | ADR          | Plan and tests                                                                                                   |
| ------------------------------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------- |
| The first standard output record can deadlock on a signal or a fork | 5.8          | Python: writer made at import, PID set last, `[signal at first use]`, `[fork during first use]`                  |
| The first OpenTelemetry logger can deadlock on a configurator       | 3.1 (Python) | Python: logger in the loading state, `[configurator calls back]`, `[signal in logger cache]`                     |
| `context.task_group.add()` bypasses the worker sink                 | 1            | Python: sink argument of `_add_to_task_group`, member add tests in `test_worker_telemetry.py`                    |
| A failed lookup of the parent stops a provider of a forked child    | 3.1, 5.8     | Python: lookup reset in the child unless the parent was done, `[failed lookup then fork]`                        |
| An at-fork child hook before the SDK hook waits in `get_logger()`   | 3.1, 5.8     | Python: the child keeps a done lookup, `[hook before SDK fork hook]`. A parent without a provider is not guarded |
| A C library `fork` can block the child in `get_logger()`            | 5.8          | Python: that fork is not supported, the lookup has no PID check, no test uses that fork                          |
| A surrogate pair gives two escapes                                  | 4.5, 4.6     | Python: the encoder joins each pair, direct encoder tests                                                        |

### Fourth review

| Finding                                                          | ADR          | Plan and tests                                                                                                               |
| ---------------------------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Blocker 1. TypeScript internal paths bypass the sink             | 1            | TypeScript: `workerCompletionPrepare`, fused entries, heartbeat, `claimFast`, `createChildrenAll`                            |
| Blocker 2. Python lookup and writer re-entry deadlock            | 3.1 (Python) | Python: lookup state machine, thread-local writer flag, `[provider calls back during load]`, `[signal handler during write]` |
| Blocker 3. Rust `tracing` features remove or copy stdout records | 3.1 (Rust)   | Rust: direct encoder, `[static max level off]`, `[log always]`                                                               |

Implementation notes from the fourth review. Each SDK implementer applies the notes for that SDK:

1. JVM `[background run failure, stalled reader]`: the 8 KiB filler blocks before `start()` on a
   4 KiB pipe, so the test does not stall a worker write. Make the test wait until the worker
   thread enters the `run_failed` write, and check that `main` has returned before the test drains
   the pipe.
2. TypeScript route tests: run the override test with a provider and without one. A registered
   provider also gets `workhorse.task.execution_finished`. Test receiver preservation on a method
   that the worker calls. In the gate, turn off only the notification subscription. Keep the real
   pool of four connections and the built-in queue operations.
3. .NET heartbeat: keep the rotated order. In the failed batch, report the members that the
   statement selected. For batches not sent, exclude members already removed or expired at the
   failure.
4. Rust closed descriptor: on Linux, `Stdout::write_all` returns `Ok(())` after `close(1)`.
   Document this next to the .NET exception. Keep a separate test for a closed pipe reader, which
   gives `EPIPE`.
5. Python signal during the lookup transition: a signal can arrive after the lookup takes
   `_lookup_lock` and before it sets the state to loading. A handler that writes a record then
   tries the same lock on the same thread. Take the lock only with `acquire(blocking=False)`, and
   send the record to standard output when the lock is not free (ADR 3.1). The lookup has no PID
   check: its own fork hook gives the child a new lock (ADR 5.8). Add
   `[signal during lookup transition]`, and keep `[signal handler during write]`.

### Third review

| Finding                                                                | ADR                  | Plan and tests                                                                                                                            |
| ---------------------------------------------------------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| A. Writer policy of the maintainer                                     | 5, 5.5, Alternatives | Each SDK writer item, Writer tests, Node.js `[closed reader]`, `[stalled reader]`, `[slow exit]`, JVM `[interrupt keeps standard output]` |
| B. `WorkhorseLogEvent` in a minor release                              | 9, 9.1               | `docs/compatibility.md`, Maintainer decisions                                                                                             |
| 1. `Object.create(queue)` breaks `#private` fields and instance writes | 1, Alternatives      | TypeScript: internal path, `[private fields]`, `[instance writes]`, `[unrelated queue after await]`, `[custom adapter after await]`       |
| 2. One list of landed probes for prepare, build, and run               | 8                    | The gate test: `LANDED_PROBES`, step 2, CI steps, Order of work                                                                           |
| 3. JVM probe must declare the pool size                                | 8                    | JVM probe: `.poolMaxSize(4)`; the scenario pool table                                                                                     |
| 4. Python concurrent first lookup                                      | 3.1 (Python)         | Python: `_lookup_lock`, `[concurrent first lookup]`                                                                                       |
| 5. .NET heartbeat rotated send order                                   | 6.1                  | .NET: send order expression, `[rotated send order]`                                                                                       |
| 6. One-shot tests with a fixed last event                              | 5.7                  | `[one-shot exit]` copy file and table; JVM `[background run failure, stalled reader]`                                                     |
| 7. .NET resume bodies                                                  | 6.3                  | .NET: `WorkerLog.Resumed` bodies, `[body variants]` with four bodies                                                                      |
| 8. Lone surrogate stops `serde_json` and .NET `GetString()`            | 4.6                  | `records.json` `bodyUtf16`, `protocol/log-format/README.md` step 4, Evidence                                                              |
| 9. `run_failed` at `ERROR` against "no catalogue event at `ERROR`"     | 4.3                  | JVM: `run_failed` at `WARN` on standard output; Other differences; vector `error-severity`                                                |
| 10. ADRs 0103 and 0107, and the exact pages to update                  | Header               | Amendment notes in ADRs 0071, 0103, and 0107; Documentation table                                                                         |
| 11. Fork: order of the checks, and a separate closed-parent case       | 5.8                  | `[fork held lock]`, `[fork closed parent]` with a fork without the hook (Python) or `Process.daemon` (Ruby), `[reparent keeps state]`     |

### Second review

| Finding                                                          | ADR                     | Plan and tests                                                                                           |
| ---------------------------------------------------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------- |
| Coordinator change: synchronous writes in place of the queue     | 5, Alternatives         | Writer tests in each SDK, `[real pipe]`, `[one-shot exit]`, Evidence                                     |
| 1. Go `Dup(1)` can give descriptor 2                             | 5.3                     | Go: `F_DUPFD_CLOEXEC` from 3, `TestStdoutLogClosedStderr`                                                |
| 2. JVM `run_failed` outside the route                            | 3.1 (JVM), 9 decision 4 | JVM: `route()` in `logFailure`, `Names.LOG_EVENTS`, `[run failed route]`                                 |
| 3. Gate `pool_max_size` can be `unknown`                         | 8                       | The gate test: pool of 4, check 5                                                                        |
| 4. TypeScript scope through a queue override or a custom adapter | 1                       | TypeScript: internal path (third review), `[queue override after await]`, `[custom adapter after await]` |
| 5. Python provider load at import                                | 3.1 (Python)            | Python: `_otel_logger()`, `[raising provider at import]`                                                 |
| 6. Heartbeat warning for split batches                           | 6.1                     | Heartbeat tests: `[split batches]`, `[failure after a successful batch]`                                 |
| 7. CI gate pins and offline dependencies                         | 8                       | The gate test: steps 1, 2, and 4, the Rust toolchain in the `demo` lane, the full mismatch set           |
| 8. Go fixture type for a null item, and malformed keys           | 4.5                     | `protocol/log-format/README.md`, vector `invalid-utf8-key`                                               |
| 9. Type-level change of `WorkhorseLogEvent`                      | 9.1                     | Maintainer decision 2, `docs/compatibility.md`                                                           |
| 10. TypeScript reporter writes twice                             | 3.3                     | TypeScript: `[reporter one route]`                                                                       |
| 11. .NET queue name                                              | 6, item 2               | .NET: queue name list, heartbeat and durable assertions; the full checklist above                        |
| 12. The final record before exit                                 | 5.7                     | `[one-shot exit]` in each SDK, Python `worker_process`, JVM `[background run failure]`                   |
| 13. .NET body variants                                           | 6.3                     | .NET: body for each call; `[body variants]` in each SDK                                                  |

### First review

| Finding                                   | ADR                  | Plan and tests                                                                                                              |
| ----------------------------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 1. Go `SIGPIPE` on a closed pipe          | 5.3                  | Go: `go/stdout_log_unix.go`, `TestStdoutLogClosedPipeKeepsWorkerAlive`                                                      |
| 2. Rust scoped subscriber                 | 1, 3.1 (Rust)        | Rust: `worker_log!`, `[consecutive runs]`, `[registration]`, `[spawned execution]`, `[application queue]`                   |
| 3. JVM provider at each use, two channels | 3.1 (JVM), 9.4       | JVM: `route`, `[logger and OpenTelemetry]`, `[late registration]`, `[run failed route]`                                     |
| 4. Gate compares values that differ       | 8                    | The gate test: one queue name, database reset, the run without the variable, heartbeat tests in each SDK                    |
| 5. Go maintenance error text              | 6.2                  | Go: `TestMaintenancePhaseErrorOmitsMessage`                                                                                 |
| 6. Shutdown, short writes, fork           | 5.2, 5.3, 5.7, 5.8   | Writer tests in each SDK: `[short write]`, `[closed output]`, `[one-shot exit]`, `[fork held lock]`, `[fork closed parent]` |
| 7. TypeScript callback scope              | 1                    | TypeScript: `[batch handler queue]`, `[reporter queue]`, `[late registration]`                                              |
| 8. Python provider lookup and reporter    | 2, 3.1 (Python), 3.3 | Python: `[late registration]`, `[environment provider]`, `[raising provider]`, `[one route]`                                |
| 9. Heartbeat hook                         | 6.1                  | Heartbeat tests in each SDK                                                                                                 |
| 10. CI database and pending list          | 8                    | The gate test: preflight, CI steps, the pending list                                                                        |
| 11. Byte contract                         | 4.5, 4.6, 9          | `records.json` vectors listed in `protocol/log-format/README.md`                                                            |
