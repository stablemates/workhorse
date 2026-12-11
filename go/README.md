# `github.com/stablemates/workhorse/go`

The Go client, worker runtime, and dashboard handler for the Workhorse durable task queue for
PostgreSQL.

![One protocol for your workers and your dashboard](https://workhorse.run/diagrams/readme-overview-light.png)

An AI agent should read [the Workhorse documentation index](https://workhorse.run/llms.txt) first.

## Install

```bash
go get github.com/stablemates/workhorse/go
```

Install the schema once, as a deployment step. The application never installs or migrates it.
The module has the `workhorse-schema` command from version 1.2.0. Version 1.1.0 and earlier use the
Node.js CLI. Run the `workhorse-schema` command of the module from the directory of your application module:

```bash
go run github.com/stablemates/workhorse/go/cmd/workhorse-schema install
```

Before processes of a new release start, migrate the schema in the same way:

```bash
go run github.com/stablemates/workhorse/go/cmd/workhorse-schema migrate
```

`go run` gives exit code 1 for each failure of the command, and writes the real code on standard
error, such as `exit status 64`. If a deployment script checks for the usage exit code 64, build
the command with `go build` or `go install`, and run the binary.

The command reads the database URL from `--database-url`, then `WORKHORSE_DATABASE_URL`, then
`DATABASE_URL`. Prefer the environment variables, because other users of the machine can read a
`--database-url` value in the process list. `workhorse-schema install` and `workhorse-schema migrate`
need no Node.js. `go run`
uses the module version that your `go.mod` requires, so the schema matches the application. The
command applies the additive migrations and stops before a contract step.

The command reads `sslmode` as pgx does. With `prefer`, the default, it tries TLS first. If the
server refuses TLS, the command uses plain text. With `prefer`, it does not verify the server
certificate. With `require`, it verifies the chain only if `sslrootcert`
names a root certificate file. The Node.js CLI reads `require` as `verify-full`. If the connection
uses TLS and does not verify the server, the command writes a warning on standard error. To verify
the server, set `sslmode=verify-full`.

The command and the package refuse a URL with `hostaddr` before they connect, because pgx does not
dial that address. Put the address in `host`. They also refuse an `sslnegotiation` value other than
`postgres` or `direct`, and an empty URL or a URL of only white space.

A Go deployment program can call `schema.Install` and `schema.Migrate` of the package
`github.com/stablemates/workhorse/go/schema` in place of the command. If a function cannot open a
connection from a database URL, it returns a `*schema.ConnectionError`. Its message is a fixed
sentence without the URL. Its `DriverError` method gives the error of pgx, whose text can quote the
password.

Only `workhorse schema status` and `workhorse schema contract` need the Node.js CLI, which needs
Node.js 22 or newer. The status command reports the schema and PostgreSQL compatibility, and the
contract command applies a contract step. `workhorse-schema` refuses those two commands with exit
code 64. That CLI also gives `schema install` and `schema migrate`, with the same result. Pin it to
the `github.com/stablemates/workhorse/go` version that the application depends on:

```bash
npx --package @stablemates/workhorse@1.3.0 workhorse schema install
```

The two are released together from one commit, so the numbers match. The application refuses a
schema below its schema floor, the oldest schema version it runs against. A schema at or above the
floor is compatible while it still serves the application's protocol. A schema tool from an older
release can leave a schema below that floor.

Runtime processes verify compatibility instead of changing the schema. Call
`AssertSchemaCompatible` at startup.

Requires Go 1.26 or newer and PostgreSQL 15 through 18. pgx v5.13.0 is the minimum and the tested version.

## Run one task

```go
package main

import (
	"context"
	"fmt"
	"os"

	"github.com/jackc/pgx/v5/pgxpool"
	workhorse "github.com/stablemates/workhorse/go"
)

type welcome struct {
	To string `json:"to"`
}

func main() {
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, os.Getenv("DATABASE_URL"))
	if err != nil {
		panic(err)
	}
	defer pool.Close()

	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), "default")
	taskID, err := queue.Enqueue(ctx, "email.welcome", map[string]any{"to": "ada@example.com"})
	if err != nil {
		panic(err)
	}

	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{PollingOnly: true})
	if err != nil {
		panic(err)
	}
	worker.Handle("email.welcome", workhorse.Typed(func(
		_ context.Context,
		message welcome,
		_ *workhorse.HandlerContext,
	) (any, error) {
		return map[string]any{"deliveredTo": message.To}, nil
	}))
	if _, err := worker.RunOnce(ctx); err != nil {
		panic(err)
	}

	fmt.Println(taskID)
}
```

You can call `Worker.Handle` and `Worker.HandleBatch` before `Run` or from any goroutine while the
worker runs. If the worker claims a task before its handler exists, it returns the task to its
queue and charges no attempt.

Handlers receive at-least-once delivery. Use stable provider idempotency keys around external
effects; named checkpoints prevent completed application stages from running after a later restart.

## Task groups, checkpoint inputs, and single passes

- A [task group](https://workhorse.run/docs/task-groups) tracks many tasks as one unit. After the
  group is sealed and every member task is finished, Workhorse enqueues the callback tasks of the
  group. `Queue.TaskGroup` creates a group, adds its tasks, and seals it in one transaction.
- A handler can give the [input of a
  checkpoint](https://workhorse.run/docs/durable-execution#check-the-input-of-a-checkpoint). Give it
  to `HandlerContext.Checkpoint` as `CheckpointOptions{Input: input}`. If a later run gives a
  different input, the call returns `*CheckpointInputConflictError`, the task fails, and the
  operation does not run again. If the stored checkpoint or the call has no input, Workhorse
  compares nothing.
- `Worker.RunOnce` returns true only when a handler ran. It returns false after a pass that only
  [released the tasks that it
  claimed](https://workhorse.run/docs/workers#return-a-task-that-the-worker-cannot-run). If you call
  it in a loop, wait after false.
- A worker claims only the task types that it has a handler or a batch handler for. Thus a
  higher-priority task of another type does not hide the tasks that the worker can run. The worker
  reads its handlers at each claim, so a handler that you register later takes part in the next
  claim.

## Worker log records

A worker writes its log records to standard output, one JSON object on each line. These are the
records of its runs, claims, heartbeats, settlements, maintenance, and handler contexts. The format
is the same in each Workhorse SDK
([ADR 0131](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md)).

- `WORKHORSE_LOG_LEVEL` sets the threshold of standard output: `debug`, `info`, `warn`, or `off`.
  Without a value, the worker writes its `INFO` and `WARN` records. `NewWorker` returns an error
  for another value, also when `WorkerOptions.Logger` is set. The variable does not filter the
  records that go to `WorkerOptions.Logger`.
- If `WorkerOptions.Logger` is not nil, each record goes to that logger and not to standard
  output. The worker does not read `slog.Default()`. To use the `slog` default, pass
  `slog.Default()` as `WorkerOptions.Logger`.
- To write no record, set `WORKHORSE_LOG_LEVEL=off`, or pass
  `slog.New(slog.DiscardHandler)` as `WorkerOptions.Logger`.
- A process that writes data to standard output and also runs a worker must keep the worker records
  out of standard output. Pass a `WorkerOptions.Logger` that writes to another place, such as
  `slog.New(slog.NewJSONHandler(os.Stderr, nil))`, or turn off the records as the item above
  states.
- A `Queue` or an `Admin` without `WithLogger` writes no record, also when a handler calls it.
- If the reader of standard output stops, the worker turns off the route and continues. On Unix,
  including AIX, the worker writes to a duplicate of descriptor 1, so a closed pipe does not stop
  the process with `SIGPIPE`. On AIX, a child process that the application starts without the Go
  runtime, for example through cgo, can get that duplicate. A reader
  that is slow makes each write wait, also the writes of the heartbeat and the stop. If this is a
  risk, give the worker a logger with its own buffer.

## Package boundary

For Go's Bun ORM, use the [transactional enqueue recipe](https://workhorse.run/docs/go-bun).
It passes Bun's embedded `tx.Tx` to `NewSQLExecutor`, preserving native PostgreSQL parameters
without Bun formatting or query hooks. This is not the JavaScript Bun runtime.

This module provides transactional enqueue and worker APIs over caller-owned pgx or `database/sql`
resources. Workers borrow a caller-owned pgx pool for claims and lifecycle calls. The client and worker
packages never install or migrate the shared PostgreSQL schema. Only the `schema` package and the
`workhorse-schema` command do that, from a deployment step.

## Next

- Follow the [quickstart](https://workhorse.run/docs/quickstart) and deploy
  [worker processes](https://workhorse.run/docs/worker-processes).
- Read the [API reference](https://workhorse.run/docs/api) and
  [compatibility policy](https://workhorse.run/docs/compatibility).
- Use the [operations guide](https://workhorse.run/docs/operations) for telemetry, health, and
  maintenance.
- Browse the [repository](https://github.com/stablemates/workhorse) or report a problem in
  [GitHub issues](https://github.com/stablemates/workhorse/issues).

## License

Apache-2.0. See `LICENSE` and `NOTICE` in the module.
