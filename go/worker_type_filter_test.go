package workhorse_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	workhorse "github.com/stablemates/workhorse/go"
)

func TestHandlerVersionMixedBatch(t *testing.T) {
	executor := &queueExecutor{responses: [][]workhorse.Row{compatibleRows(), {
		{"ordinal": int32(1), "task_id": "first", "outcome": "accepted"},
		{"ordinal": int32(2), "task_id": "second", "outcome": "accepted"},
	}}}
	version := strings.Repeat("é", 128)
	_, err := workhorse.NewQueue(executor, "default").EnqueueMany(context.Background(), []workhorse.EnqueueRequest{
		{Type: "ship"}, {Type: "ship", Options: workhorse.EnqueueOptions{HandlerVersion: &version}},
	})
	if err != nil {
		t.Fatal(err)
	}
	call := executor.calls[1]
	if !strings.Contains(call.statement, "enqueue_many_v2") {
		t.Fatalf("expected enqueue_many_v2, got %s", call.statement)
	}
	var batch []map[string]any
	if err := json.Unmarshal(call.arguments[0].([]byte), &batch); err != nil {
		t.Fatal(err)
	}
	if _, present := batch[0]["handlerVersion"]; present || batch[1]["handlerVersion"] != version {
		t.Fatalf("mixed batch = %#v", batch)
	}
}

func TestHandlerVersionRouting(t *testing.T) {
	if testing.Short() {
		t.Skip("needs PostgreSQL")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, createConformanceDatabase(t, testDatabaseURL(t), "handler-version"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	executor := workhorse.NewPGXExecutor(pool)
	for _, tier := range []workhorse.QueueTier{workhorse.QueueTierFull, workhorse.QueueTierFast} {
		t.Run(string(tier), func(t *testing.T) {
			name := "go-version-" + string(tier)
			if tier == workhorse.QueueTierFast {
				audit := workhorse.AdminAudit{Actor: "go", Reason: "handler version", RequestID: name}
				if _, err := workhorse.NewAdmin(executor).SetQueueTier(ctx, name, tier, audit); err != nil {
					t.Fatal(err)
				}
			}
			first, second := "ship-É", "ship-é"
			ids, err := workhorse.NewQueue(executor, name).EnqueueMany(ctx, []workhorse.EnqueueRequest{
				{Type: "ship", Payload: 1, Options: workhorse.EnqueueOptions{HandlerVersion: &first, Priority: 10}},
				{Type: "ship", Payload: 2, Options: workhorse.EnqueueOptions{HandlerVersion: &second, Priority: 5}},
				{Type: "ship", Payload: 3},
			})
			if err != nil {
				t.Fatal(err)
			}
			for _, step := range []struct{ version, want string }{{"", ids[2]}, {second, ids[1]}, {second, ""}, {first, ids[0]}} {
				worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{Queue: name, DisableRegistry: true})
				if err != nil {
					t.Fatal(err)
				}
				var got string
				handler := func(_ context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
					got = handler.Task.ID
					return nil, nil
				}
				if step.version == "" {
					worker.Handle("ship", handler)
				} else {
					worker.HandleVersioned("ship", step.version, handler)
				}
				if ran, err := worker.RunOnce(ctx); err != nil || ran != (step.want != "") || got != step.want {
					t.Fatalf("version %q: ran %t, got %s, want %s, error %v", step.version, ran, got, step.want, err)
				}
			}
		})
	}
}

// SM-2085: a higher-priority task without a handler hid the lower-priority tasks that the worker
// can run. The worker now names its handled task types in each claim, so one pass runs the
// lower-priority task and does not claim or release the other one.
func TestTypeFilterWorkerReachesAHandledTaskBehindAHigherPriorityUnhandledTask(t *testing.T) {
	if testing.Short() {
		t.Skip("needs PostgreSQL")
	}
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "worker-type-filter")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	executor := workhorse.NewPGXExecutor(pool)
	admin := workhorse.NewAdmin(executor)

	for _, tier := range []workhorse.QueueTier{workhorse.QueueTierFull, workhorse.QueueTierFast} {
		t.Run(string(tier), func(t *testing.T) {
			queueName := "go-type-filter-" + string(tier)
			if tier == workhorse.QueueTierFast {
				audit := workhorse.AdminAudit{Actor: "go-type-filter", Reason: "type filter", RequestID: "type-filter"}
				if _, err := admin.SetQueueTier(ctx, queueName, workhorse.QueueTierFast, audit); err != nil {
					t.Fatal(err)
				}
			}
			queue := workhorse.NewQueue(executor, queueName)
			if _, err := queue.Enqueue(ctx, "order.ship-v2", map[string]any{},
				workhorse.EnqueueOptions{Priority: 5}); err != nil {
				t.Fatal(err)
			}
			handledID, err := queue.Enqueue(ctx, "order.ship", map[string]any{}, workhorse.EnqueueOptions{Priority: 0})
			if err != nil {
				t.Fatal(err)
			}
			worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
				Queue: queueName, WorkerName: new("go-type-filter-" + string(tier)),
				LeaseDuration: 5 * time.Second, DisableRegistry: true,
			})
			if err != nil {
				t.Fatal(err)
			}
			handled := make(chan string, 1)
			worker.Handle("order.ship", func(_ context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
				handled <- handler.Task.ID
				return nil, nil
			})
			if processed, err := worker.RunOnce(ctx); err != nil || !processed {
				t.Fatalf("RunOnce() = %t, %v", processed, err)
			}
			if id := awaitSignal(t, handled, "the handler of order.ship"); id != handledID {
				t.Fatalf("the handler ran task %s, want %s", id, handledID)
			}
			var claims int
			if err := pool.QueryRow(ctx, `SELECT
				(SELECT count(*) FROM workhorse.task_event event JOIN workhorse.task task ON task.id = event.task_id
					WHERE task.queue_name = $1 AND task.task_type = 'order.ship-v2'
					AND event.event_type IN ('claimed', 'released'))
				+ (SELECT count(*) FROM workhorse.fast_task_runtime runtime
					WHERE runtime.queue_name = $1 AND runtime.task_type = 'order.ship-v2' AND runtime.fence_token <> 0)`,
				queueName,
			).Scan(&claims); err != nil {
				t.Fatal(err)
			}
			if claims != 0 {
				t.Fatalf("the worker claimed the unhandled task %d times", claims)
			}
		})
	}
}
