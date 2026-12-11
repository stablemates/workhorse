# Workhorse for Ruby

The Ruby queue client, operator client, and worker runtime for the Workhorse durable task queue for
PostgreSQL.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="https://workhorse.run/diagrams/readme-overview-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="https://workhorse.run/diagrams/readme-overview-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="https://workhorse.run/diagrams/readme-overview-dark.png">
  <img src="https://workhorse.run/diagrams/readme-overview-light.png" width="960" alt="One protocol for your workers and your dashboard">
</picture>

An AI agent should read [the Workhorse documentation index](https://workhorse.run/llms.txt) first.

## Install

Add the gem and the connection pool it runs on:

```bash
bundle add stablemates-workhorse
bundle add connection_pool
```

Install the schema once, as a deployment step. The application never installs or migrates it.

```bash
npx --package @stablemates/workhorse@1.3.0 workhorse schema install
```

The machine that runs that deployment step needs Node.js 22 or newer. The application itself needs
no Node.js.

Pin that version to the gem version the application depends on. The two come from one commit of this
repository, so the numbers match. The application refuses a schema below its schema floor, the
oldest schema version it runs against. A schema at or above the floor is compatible while it still
serves the application's protocol. A schema tool from an older release can leave a schema below that
floor.

Runtime processes verify compatibility instead of changing the schema. Call
`Queue#assert_compatible` or `Admin#assert_compatible` at startup. A refusal is
`Stablemates::Workhorse::CompatibilityError`, whose `code` names the reason.

Requires Ruby 3.3 or newer and PostgreSQL 15 through 18.

## Run one task

```ruby
require "connection_pool"
require "json"
require "pg"
require "stablemates/workhorse"

url = ENV.fetch("DATABASE_URL")
pool = ConnectionPool.new(size: 4) { PG.connect(url) }

queue = Stablemates::Workhorse::Queue.new(pool)
enqueued = queue.enqueue("email.welcome", {"to" => "ada@example.com"})

worker = Stablemates::Workhorse::Worker.new(pool)
worker.handle("email.welcome") do |payload, _context|
  {"deliveredTo" => payload["to"]}
end
worker.run_once # production uses Stablemates::Workhorse.run_worker_process(worker)

task = Stablemates::Workhorse::Admin.new(pool).get_task(enqueued.task_id)
puts "#{task.state} #{JSON.generate(task.result)}" if task
```

Handlers receive at-least-once delivery. Use stable provider idempotency keys around external
effects. `ruby/examples/` also holds a transactional enqueue, a dedicated worker process, and an
orchestration of child tasks, signals, and human decisions. An integration spec runs every one of
them against PostgreSQL.

## Task groups, checkpoint inputs, and single passes

- A [task group](https://workhorse.run/docs/task-groups) tracks many tasks as one unit. After the
  group is sealed and every member task is finished, Workhorse enqueues the callback tasks of the
  group. The `Queue#task_group` block creates a group, adds its tasks, and seals it in one
  transaction.
- A handler can give the [input of a
  checkpoint](https://workhorse.run/docs/durable-execution#check-the-input-of-a-checkpoint). Give it
  as `context.checkpoint(name, input: input) { ... }`. If a later run gives a different input, the
  call raises `CheckpointInputConflictError`, the task fails, and the operation does not run again.
  If the stored checkpoint or the call has no input, Workhorse compares nothing.
- A worker claims only the task types that it has handlers for. Thus a higher-priority task of
  another type does not hide the tasks that the worker can run. A handler that you register after
  the worker starts joins its next claim.
- `Worker#run_once` returns true only when a handler ran. It returns false after a pass that claimed
  nothing, or that only [released the tasks that it
  claimed](https://workhorse.run/docs/workers#return-a-task-that-the-worker-cannot-run). If you call
  it in a loop, wait after false.

## Package boundary

The gem is `stablemates-workhorse`, and its namespace is `Stablemates::Workhorse`.

- `Queue` enqueues, cancels, signals, and synchronizes schedules, policies, budgets, and contracts.
  `Queue.new` accepts a `PG::Connection`, a `ConnectionPool`, or an open `pg` transaction.
  `ActiveRecordExecutor` joins the caller's Active Record transaction instead. Either way, the
  enqueue becomes part of your commit. When a statement finds its pooled connection unusable, the
  SDK discards that connection through the pool's `discard_current_connection`. The SDK never
  closes a connection the caller owns. A source without `discard_current_connection` must replace
  an unusable connection itself.
  Each enqueue returns an `EnqueueResult` with the task ID and an `outcome`. A debounced request
  that was `:non_replaceable` also carries a `reason`: `:incompatible_key_mode`, `:not_pending`, or
  `:window_elapsed_pending`.
- `Worker` takes a pool, registers handlers by task type, and runs them under a lease with a shared
  heartbeat connection. The pool must report a maximum size of at least 3 connections, or the
  constructor raises `ArgumentError`. `run_worker_process` drains the worker on `TERM` or `INT`.
- `HandlerContext` offers checkpoints, durable sleeps, signal and human waits, child tasks, and
  progress. PostgreSQL owns every durable decision, and an unresolved wait suspends the task.
- `Admin` lists, inspects, and repairs tasks, dead letters, waits, workers, and queues.
- `Dashboard` is a Rack application that Rails routes or any Rack builder mounts under its own path.
- The [Active Job adapter](https://workhorse.run/docs/active-job) runs Rails jobs on Workhorse.
- When the application loads `opentelemetry-api`, the gem adds spans and trace propagation. Loading
  `opentelemetry-metrics-api` as well adds metrics.

The gem never installs or migrates the shared PostgreSQL schema.

## Worker log records

A worker writes its log records to standard output, one JSON object on each line. These are the
records of its runs, claims, heartbeats, settlements, maintenance, and handler contexts. The format
is the same in each Workhorse SDK
([ADR 0131](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md)).

- `WORKHORSE_LOG_LEVEL` sets the threshold of standard output: `debug`, `info`, `warn`, or `off`.
  Without a value, the worker writes its `INFO` and `WARN` records. For another value,
  `Worker.new` raises `ArgumentError`, also when you give a `logger:`.
- If you give `Worker.new` a `logger:` that is not nil, each record goes to that `Logger` and not
  to standard output. The logger keeps its own level.
- `ActiveJob.handle` gives `Rails.logger` to a worker without a `logger:`. Call it before the
  first run of the worker. A record that the worker wrote before the call went to standard output.
- To write no record to standard output, set `WORKHORSE_LOG_LEVEL=off`, or give a `Logger` that
  writes to `File::NULL`. A process that writes data to standard output and also runs a worker
  must do one of these.
- A `Queue` or `Admin` object that the application makes, also in a handler, writes no record to
  standard output.
- The worker writes each line on the thread that writes the record, and waits for the write. If
  the reader of standard output stops, the worker waits too. If the reader closes standard output,
  the worker stops writing records, and the process continues.
- A child of a fork of Ruby writes its own records. It does not wait for a write of its parent.
  The forks of Ruby are `Kernel#fork`, `Process.fork`, `Process.daemon`, and each server or
  supervisor that forks through Ruby, such as `run_worker_processes`.
- Workhorse does not support Ruby code in a child of a fork of the C library, for example through
  Fiddle or a native extension. Such a child can wait for a write of its parent, or write no
  record.

## Next

- Follow the [quickstart](https://workhorse.run/docs/quickstart) and deploy
  [worker processes](https://workhorse.run/docs/worker-processes).
- Move Rails jobs over with the [Active Job adapter](https://workhorse.run/docs/active-job).
- Read the [compatibility policy](https://workhorse.run/docs/compatibility).
