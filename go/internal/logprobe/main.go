// Command logprobe is the Go probe of the log format gate (ADR 0131 section 8,
// scripts/log-format-gate.ts).
//
// The probe runs the gate scenario with a worker without WorkerOptions.Logger, so the worker writes
// its records to standard output. The probe itself writes nothing to standard output. A failure
// goes to standard error, and the probe exits 1.
//
//	WORKHORSE_LOG_PROBE_DATABASE_URL=<test database> go run ./internal/logprobe
package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	workhorse "github.com/stablemates/workhorse/go"
)

const (
	probeQueue      = "log-probe"
	probeWorkerName = "log-probe-worker"
	settleTimeout   = 30 * time.Second
	settlePollDelay = 50 * time.Millisecond
	// The worker reports this maximum as workhorse.worker.pool_max_size.
	probePoolMaxSize = 4
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "log probe failed:", err)
		os.Exit(1)
	}
}

func run() error {
	databaseURL := os.Getenv("WORKHORSE_LOG_PROBE_DATABASE_URL")
	if databaseURL == "" {
		return errors.New("WORKHORSE_LOG_PROBE_DATABASE_URL is required")
	}
	ctx := context.Background()
	config, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		return err
	}
	config.MaxConns = probePoolMaxSize
	pool, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		return err
	}
	defer pool.Close()

	// A Queue and an Admin without a logger write no record, so only the worker writes lines.
	executor := workhorse.NewPGXExecutor(pool)
	queue := workhorse.NewQueue(executor, probeQueue)
	succeed, err := queue.Enqueue(ctx, "log-probe.succeed", map[string]any{})
	if err != nil {
		return err
	}
	fail, err := queue.Enqueue(ctx, "log-probe.fail", map[string]any{}, workhorse.EnqueueOptions{MaxAttempts: 1})
	if err != nil {
		return err
	}

	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue:       probeQueue,
		Concurrency: 1,
		WorkerName:  new(probeWorkerName),
		PollingOnly: true,
	})
	if err != nil {
		return err
	}
	worker.
		Handle("log-probe.succeed", func(context.Context, any, *workhorse.HandlerContext) (any, error) {
			return map[string]any{}, nil
		}).
		Handle("log-probe.fail", func(context.Context, any, *workhorse.HandlerContext) (any, error) {
			return nil, errors.New("log probe failure")
		})

	runContext, stop := context.WithCancel(ctx)
	defer stop()
	finished := make(chan error, 1)
	go func() { finished <- worker.Run(runContext) }()

	settleErr := waitForFinalStates(ctx, workhorse.NewAdmin(executor), succeed, fail)
	stop()
	runErr := <-finished
	if settleErr != nil {
		return settleErr
	}
	if runErr != nil && !errors.Is(runErr, context.Canceled) {
		return runErr
	}
	return nil
}

// waitForFinalStates reads the state of each task until each is final, at most settleTimeout.
func waitForFinalStates(ctx context.Context, admin *workhorse.Admin, ids ...string) error {
	deadline := time.Now().Add(settleTimeout)
	for {
		final := true
		for _, id := range ids {
			task, err := admin.GetTask(ctx, id)
			if err != nil {
				return err
			}
			if task == nil || (task.State != workhorse.TaskSucceeded && task.State != workhorse.TaskFailed &&
				task.State != workhorse.TaskCanceled) {
				final = false
			}
		}
		if final {
			return nil
		}
		if time.Now().After(deadline) {
			return errors.New("the probe tasks did not reach a final state")
		}
		time.Sleep(settlePollDelay)
	}
}
