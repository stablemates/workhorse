package workhorse_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	workhorse "github.com/stablemates/workhorse/go"
)

func TestGoParentJoinsTypeScriptChildrenInCreationOrderWithoutDuplicatingThem(t *testing.T) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "go-child-interop")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	queueName := "go-child-parent"
	childQueue := "typescript-child"
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName)
	parentID, err := queue.Enqueue(ctx, "go.parent", nil)
	if err != nil {
		t.Fatal(err)
	}
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new("go-child-parent-worker"), LeaseDuration: time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}

	activations := 0
	var joined []workhorse.ChildResult
	worker.Handle("go.parent", func(
		_ context.Context,
		_ any,
		handler *workhorse.HandlerContext,
	) (any, error) {
		activations++
		results, err := handler.RunChildren([]workhorse.ChildTaskRequest{
			{Name: "second", Type: "typescript.child", Payload: map[string]any{"value": 2}, Options: workhorse.EnqueueOptions{Queue: childQueue}},
			{Name: "first", Type: "typescript.child", Payload: map[string]any{"value": 1}, Options: workhorse.EnqueueOptions{Queue: childQueue}},
		})
		if err != nil {
			return nil, err
		}
		joined = results
		return results, nil
	})

	if processed, err := worker.RunOnce(ctx); err != nil || !processed {
		t.Fatalf("create children: processed=%t err=%v", processed, err)
	}
	assertChildCount(t, pool, parentID, 2)
	processChildrenWithTypeScript(t, databaseURL, childQueue)
	if processed, err := worker.RunOnce(ctx); err != nil || !processed {
		t.Fatalf("join children: processed=%t err=%v", processed, err)
	}

	assertChildCount(t, pool, parentID, 2)
	if activations != 2 {
		t.Fatalf("expected two parent activations, received %d", activations)
	}
	expected := []workhorse.ChildResult{
		{Name: "second", Outcome: workhorse.ChildSucceeded{Result: map[string]any{"value": float64(20)}}},
		{Name: "first", Outcome: workhorse.ChildSucceeded{Result: map[string]any{"value": float64(10)}}},
	}
	if !reflect.DeepEqual(joined, expected) {
		t.Fatalf("joined results lost creation order: %#v", joined)
	}
}

func TestGoParentReceivesMixedSettledOutcomes(t *testing.T) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "go-child-settled")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), "go-settled-parents")
	parentID, err := queue.Enqueue(ctx, "go.settled-parent", nil)
	if err != nil {
		t.Fatal(err)
	}
	parent, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: "go-settled-parents", WorkerName: new("go-settled-parent-worker"), LeaseDuration: time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	var joined []workhorse.ChildResult
	parent.Handle("go.settled-parent", func(_ context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
		results, err := handler.RunChildren([]workhorse.ChildTaskRequest{
			{Name: "accepted", Type: "go.settled-success", Options: workhorse.EnqueueOptions{Queue: "go-settled-success", MaxAttempts: 1, CancelWithParent: true}},
			{Name: "rejected", Type: "go.settled-failure", Options: workhorse.EnqueueOptions{Queue: "go-settled-failure", MaxAttempts: 1}},
			{Name: "skipped", Type: "go.settled-canceled", Options: workhorse.EnqueueOptions{Queue: "go-settled-canceled", MaxAttempts: 1}},
		})
		if err == nil {
			joined = results
		}
		return results, err
	})
	if processed, err := parent.RunOnce(ctx); err != nil || !processed {
		t.Fatalf("create children: processed=%t err=%v", processed, err)
	}

	assertChildCancellationPolicy(t, pool, parentID, "accepted", true)
	assertChildCancellationPolicy(t, pool, parentID, "rejected", false)

	success, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{Queue: "go-settled-success", WorkerName: new("go-settled-success-worker")})
	if err != nil {
		t.Fatal(err)
	}
	success.Handle("go.settled-success", func(context.Context, any, *workhorse.HandlerContext) (any, error) {
		return map[string]any{"value": 1}, nil
	})
	failure, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{Queue: "go-settled-failure", WorkerName: new("go-settled-failure-worker")})
	if err != nil {
		t.Fatal(err)
	}
	failure.Handle("go.settled-failure", func(context.Context, any, *workhorse.HandlerContext) (any, error) {
		return nil, errors.New("rejected")
	})
	if processed, err := success.RunOnce(ctx); err != nil || !processed {
		t.Fatalf("complete child: processed=%t err=%v", processed, err)
	}
	if processed, err := failure.RunOnce(ctx); err != nil || !processed {
		t.Fatalf("fail child: processed=%t err=%v", processed, err)
	}
	var canceledID string
	if err := pool.QueryRow(ctx,
		"SELECT child_task_id FROM workhorse.task_child WHERE parent_task_id = $1 AND child_name = $2",
		parentID, "skipped",
	).Scan(&canceledID); err != nil {
		t.Fatal(err)
	}
	if result, err := queue.Cancel(ctx, canceledID, workhorse.CancellationRequest{}); err != nil || result.Status != workhorse.CancelCanceled {
		t.Fatalf("cancel child: result=%#v err=%v", result, err)
	}
	if processed, err := parent.RunOnce(ctx); err != nil || !processed {
		t.Fatalf("join children: processed=%t err=%v", processed, err)
	}
	if len(joined) != 3 || joined[0].Name != "accepted" || joined[1].Name != "rejected" || joined[2].Name != "skipped" {
		t.Fatalf("settled results lost request order: %#v", joined)
	}
	if _, ok := joined[0].Outcome.(workhorse.ChildSucceeded); !ok {
		t.Fatalf("expected success outcome: %#v", joined[0])
	}
	if _, ok := joined[1].Outcome.(workhorse.ChildFailed); !ok {
		t.Fatalf("expected failure outcome: %#v", joined[1])
	}
	if _, ok := joined[2].Outcome.(workhorse.ChildCanceled); !ok {
		t.Fatalf("expected cancellation outcome: %#v", joined[2])
	}
}

func TestGoRunChildrenAllPropagatesFailure(t *testing.T) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "go-child-all-success")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), "go-all-success-parent")
	parentID, err := queue.Enqueue(ctx, "go.all-success-parent", nil)
	if err != nil {
		t.Fatal(err)
	}
	parent, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{Queue: "go-all-success-parent", WorkerName: new("go-all-success-parent-worker")})
	if err != nil {
		t.Fatal(err)
	}
	parent.Handle("go.all-success-parent", func(_ context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
		return handler.RunChildrenAll([]workhorse.ChildTaskRequest{{Name: "rejected", Type: "go.all-success-child", Options: workhorse.EnqueueOptions{Queue: "go-all-success-child", MaxAttempts: 1}}})
	})
	child, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{Queue: "go-all-success-child", WorkerName: new("go-all-success-child-worker")})
	if err != nil {
		t.Fatal(err)
	}
	child.Handle("go.all-success-child", func(context.Context, any, *workhorse.HandlerContext) (any, error) {
		return nil, errors.New("rejected")
	})
	if processed, err := parent.RunOnce(ctx); err != nil || !processed {
		t.Fatalf("create child: processed=%t err=%v", processed, err)
	}
	if processed, err := child.RunOnce(ctx); err != nil || !processed {
		t.Fatalf("fail child: processed=%t err=%v", processed, err)
	}
	var state string
	if err := pool.QueryRow(ctx, "SELECT state FROM workhorse.task_outcome WHERE task_id = $1", parentID).Scan(&state); err != nil {
		t.Fatal(err)
	}
	if state != "failed" {
		t.Fatalf("all-success failure did not propagate: %s", state)
	}
}

func TestGoChildRequestWithoutAQueueGoesToTheQueueOfTheParent(t *testing.T) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "go-child-default-queue")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), "go-default-child-parents")
	parentID, err := queue.Enqueue(ctx, "go.default-child-parent", nil)
	if err != nil {
		t.Fatal(err)
	}
	parent, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{Queue: "go-default-child-parents", WorkerName: new("go-default-child-parent-worker")})
	if err != nil {
		t.Fatal(err)
	}
	parent.Handle("go.default-child-parent", func(_ context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
		return handler.RunChildren([]workhorse.ChildTaskRequest{
			// The request names no queue, so the child goes to the queue of the parent task.
			{Name: "unnamed", Type: "go.default-child", Options: workhorse.EnqueueOptions{MaxAttempts: 1}},
			{Name: "named", Type: "go.default-child", Options: workhorse.EnqueueOptions{Queue: "go-default-child-named", MaxAttempts: 1}},
		})
	})
	if processed, err := parent.RunOnce(ctx); err != nil || !processed {
		t.Fatalf("create children: processed=%t err=%v", processed, err)
	}
	rows, err := pool.Query(ctx, `SELECT edge.child_name, task.queue_name FROM workhorse.task_child edge
		JOIN workhorse.task task ON task.id = edge.child_task_id WHERE edge.parent_task_id = $1`, parentID)
	if err != nil {
		t.Fatal(err)
	}
	queues := map[string]string{}
	for rows.Next() {
		var name, queueName string
		if err := rows.Scan(&name, &queueName); err != nil {
			t.Fatal(err)
		}
		queues[name] = queueName
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if len(queues) != 2 || queues["unnamed"] != "go-default-child-parents" || queues["named"] != "go-default-child-named" {
		t.Fatalf("unexpected child queues: %v", queues)
	}
}

func TestGoChildReplayWithoutAQueueKeepsTheQueueOfTheStoredChild(t *testing.T) {
	for _, set := range []bool{false, true} {
		t.Run(fmt.Sprintf("set=%t", set), func(t *testing.T) {
			databaseURL := createConformanceDatabase(t, testDatabaseURL(t), fmt.Sprintf("go-child-legacy-queue-%t", set))
			ctx := context.Background()
			pool, err := pgxpool.New(ctx, databaseURL)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(pool.Close)
			queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), "go-legacy-child-parents")
			parentID, err := queue.Enqueue(ctx, "go.legacy-child-parent", nil)
			if err != nil {
				t.Fatal(err)
			}
			parent, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{Queue: "go-legacy-child-parents", WorkerName: new("go-legacy-parent-worker")})
			if err != nil {
				t.Fatal(err)
			}
			activations := 0
			parent.Handle("go.legacy-child-parent", func(_ context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
				activations++
				// The first activation acts as an earlier SDK, which put a child with no queue on
				// `default`. The replay names no queue, so it keeps the queue of the stored child.
				options := workhorse.EnqueueOptions{MaxAttempts: 1}
				if activations == 1 {
					options.Queue = "default"
				}
				if set {
					return handler.RunChildrenAll([]workhorse.ChildTaskRequest{{Name: "charge", Type: "go.legacy-child", Options: options}})
				}
				return handler.RunChild("charge", "go.legacy-child", nil, options)
			})
			child, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{Queue: "default", WorkerName: new("go-legacy-child-worker")})
			if err != nil {
				t.Fatal(err)
			}
			child.Handle("go.legacy-child", func(context.Context, any, *workhorse.HandlerContext) (any, error) {
				return map[string]int{"receipt": 1}, nil
			})
			for index, worker := range []*workhorse.Worker{parent, child, parent} {
				if processed, err := worker.RunOnce(ctx); err != nil || !processed {
					t.Fatalf("run %d: processed=%t err=%v", index, processed, err)
				}
			}
			var state string
			if err := pool.QueryRow(ctx, "SELECT state FROM workhorse.task_outcome WHERE task_id = $1", parentID).Scan(&state); err != nil {
				t.Fatal(err)
			}
			if activations != 2 || state != "succeeded" {
				t.Fatalf("unexpected replay: activations=%d state=%s", activations, state)
			}
		})
	}
}

func TestGoParentCreatesAndJoinsOneChild(t *testing.T) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "go-single-child")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), "go-single-parent")
	parentID, err := queue.Enqueue(ctx, "go.single-parent", nil)
	if err != nil {
		t.Fatal(err)
	}
	parent, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: "go-single-parent", WorkerName: new("go-single-parent-worker"), LeaseDuration: time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	parent.Handle("go.single-parent", func(_ context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
		return handler.RunChild(
			"only", "go.single-child", map[string]any{"value": 4},
			workhorse.EnqueueOptions{Queue: "go-single-child", CancelWithParent: true},
		)
	})
	child, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: "go-single-child", WorkerName: new("go-single-child-worker"), LeaseDuration: time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	child.Handle("go.single-child", func(_ context.Context, payload any, _ *workhorse.HandlerContext) (any, error) {
		return payload, nil
	})

	if processed, err := parent.RunOnce(ctx); err != nil || !processed {
		t.Fatalf("create child: processed=%t err=%v", processed, err)
	}
	if processed, err := child.RunOnce(ctx); err != nil || !processed {
		t.Fatalf("complete child: processed=%t err=%v", processed, err)
	}
	if processed, err := parent.RunOnce(ctx); err != nil || !processed {
		t.Fatalf("join child: processed=%t err=%v", processed, err)
	}
	assertChildCount(t, pool, parentID, 1)
	assertChildCancellationPolicy(t, pool, parentID, "only", true)

	var result any
	if err := pool.QueryRow(ctx, "SELECT result FROM workhorse.task_outcome WHERE task_id = $1", parentID).Scan(&result); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(result, map[string]any{"value": float64(4)}) {
		t.Fatalf("unexpected single-child result: %#v", result)
	}
}

func assertChildCancellationPolicy(t *testing.T, pool *pgxpool.Pool, parentID, name string, enabled bool) {
	t.Helper()
	var fingerprint map[string]any
	var cancelWithParent bool
	if err := pool.QueryRow(context.Background(), `SELECT request_fingerprint, cancel_with_parent FROM workhorse.task_child
		WHERE parent_task_id = $1 AND child_name = $2`, parentID, name).Scan(&fingerprint, &cancelWithParent); err != nil {
		t.Fatal(err)
	}
	if cancelWithParent != enabled {
		t.Fatalf("%s: cancel_with_parent = %t, want %t", name, cancelWithParent, enabled)
	}
	if value, present := fingerprint["cancelWithParent"]; present != enabled || (present && value != true) {
		t.Fatalf("%s: cancelWithParent = %#v, present = %t, want enabled = %t", name, value, present, enabled)
	}
}

func TestNamedChildJoinRequiresParentHandlerVersion(t *testing.T) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "go-unversioned-parent")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), "go-unversioned-parent")
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{Queue: "go-unversioned-parent", WorkerName: new("worker")})
	if err != nil {
		t.Fatal(err)
	}
	worker.HandleVersioned("parent", "parent-blue", func(_ context.Context, payload any, handler *workhorse.HandlerContext) (any, error) {
		if payload == "single" {
			options := workhorse.EnqueueOptions{HandlerVersion: new("calculate-green")}
			return handler.RunChildIn("first", "calculate", "tool", nil, options)
		}
		return handler.RunChildrenIn("first", []workhorse.ChildTaskRequest{{Name: "calculate", Type: "tool"}})
	})
	for _, shape := range []string{"single", "set"} {
		parentID, err := queue.Enqueue(ctx, "parent", shape, workhorse.EnqueueOptions{MaxAttempts: 3})
		if err != nil {
			t.Fatal(err)
		}
		if processed, err := worker.RunOnce(ctx); err != nil || !processed {
			t.Fatalf("%s: processed=%t err=%v", shape, processed, err)
		}
		var state, name string
		var attempt, children, dependencies int
		if err := pool.QueryRow(ctx, `SELECT state, current_attempt, error->>'name',
			(SELECT count(*) FROM workhorse.task WHERE task_type = 'tool'),
			(SELECT count(*) FROM workhorse.task_dependency WHERE dependent_task_id = $1)
			FROM workhorse.task_outcome WHERE task_id = $1`, parentID).Scan(&state, &attempt, &name, &children, &dependencies); err != nil {
			t.Fatal(err)
		}
		if state != "failed" || attempt != 1 || name != "ChildConflictError" || children != 0 || dependencies != 0 {
			t.Fatalf("%s: %s at attempt %d with %s, %d children, %d dependencies", shape, state, attempt, name, children, dependencies)
		}
		assertChildCount(t, pool, parentID, 0)
	}
}

func TestRunChildInReturnsTypedJoinedResultLimitError(t *testing.T) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "go-named-child-limit")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), "go-named-child-limit")
	syncChildContract(t, queue, "parent", "v1", map[string]workhorse.TaskContractVersion{
		"v1": {PayloadSchema: true, MaxResultBytes: 1},
	})
	parentID, err := queue.Enqueue(ctx, "parent", nil, workhorse.EnqueueOptions{HandlerVersion: new("parent-blue")})
	if err != nil {
		t.Fatal(err)
	}
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{Queue: "go-named-child-limit", WorkerName: new("worker")})
	if err != nil {
		t.Fatal(err)
	}
	returned := make(chan *workhorse.ChildResultLimitExceededError, 1)
	worker.HandleVersioned("parent", "parent-blue", func(_ context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
		_, err := handler.RunChildIn(" ", "calculate", "tool", nil)
		var limit *workhorse.ChildResultLimitExceededError
		if errors.As(err, &limit) {
			returned <- limit
		}
		return nil, err
	})
	worker.Handle("tool", func(context.Context, any, *workhorse.HandlerContext) (any, error) { return 42, nil })
	for step := range 3 {
		if processed, err := worker.RunOnce(ctx); err != nil || !processed {
			t.Fatalf("step %d: processed=%t err=%v", step, processed, err)
		}
	}
	limit := awaitSignal(t, returned, "the child result error from the handler")
	if limit.ParentTaskID != parentID || limit.ResultBytes != 2 || limit.ResultLimitBytes != 1 {
		t.Fatalf("unexpected joined-result limit error: %#v", limit)
	}
}

func TestRunChildrenReturnsTypedJoinedResultLimitError(t *testing.T) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "go-child-result-limit")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	request, err := json.Marshal([]map[string]any{{
		"queue": "go-child-result-limit", "type": "go.result-limit", "payload": nil,
		"resultMaxBytes": 1, "maxAttempts": 1,
	}})
	if err != nil {
		t.Fatal(err)
	}
	var parentID string
	if err := pool.QueryRow(ctx,
		"SELECT task_id FROM workhorse.enqueue_many_v1($1::jsonb)", request,
	).Scan(&parentID); err != nil {
		t.Fatal(err)
	}
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: "go-child-result-limit", WorkerName: new("go-child-result-limit-worker"), LeaseDuration: time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	returned := make(chan error, 1)
	worker.Handle("go.result-limit", func(_ context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
		_, err := handler.RunChildren(nil)
		returned <- err
		return nil, err
	})
	if processed, err := worker.RunOnce(ctx); err != nil || !processed {
		t.Fatalf("process result limit: processed=%t err=%v", processed, err)
	}

	var limitError *workhorse.ChildResultLimitExceededError
	err = awaitSignal(t, returned, "the child result error from the handler")
	if !errors.As(err, &limitError) || limitError.ParentTaskID != parentID || limitError.ResultBytes != 2 || limitError.ResultLimitBytes != 1 {
		t.Fatalf("unexpected joined-result limit error: %#v", err)
	}
}

func assertChildCount(t *testing.T, pool *pgxpool.Pool, parentID string, expected int) {
	t.Helper()
	var count int
	if err := pool.QueryRow(
		context.Background(), "SELECT count(*) FROM workhorse.task_child WHERE parent_task_id = $1", parentID,
	).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != expected {
		t.Fatalf("expected %d retained children, received %d", expected, count)
	}
}

func processChildrenWithTypeScript(t *testing.T, databaseURL, queueName string) {
	t.Helper()
	command := exec.Command(
		"pnpm", "exec", "tsx", "typescript/core/test/go-interop-child-worker.ts", databaseURL, queueName,
	)
	command.Dir = ".."
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("TypeScript child worker failed: %v: %s", err, output)
	}
}

func TestSingleChildRenameAndSecondChild(t *testing.T) {
	for _, second := range []bool{false, true} {
		t.Run(fmt.Sprintf("second=%t", second), func(t *testing.T) {
			databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "go-child-rename")
			ctx := context.Background()
			pool, err := pgxpool.New(ctx, databaseURL)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(pool.Close)
			queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), "rename-parents")
			parentID, err := queue.Enqueue(ctx, "rename-parent", nil)
			if err != nil {
				t.Fatal(err)
			}
			parent, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{Queue: "rename-parents", WorkerName: new("rename-parent-worker")})
			if err != nil {
				t.Fatal(err)
			}
			child, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{Queue: "rename-children", WorkerName: new("rename-child-worker")})
			if err != nil {
				t.Fatal(err)
			}
			name := "a"
			var refusal error
			parent.Handle("rename-parent", func(_ context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
				if second {
					if _, err := handler.RunChild("a", "rename-child", nil, workhorse.EnqueueOptions{Queue: "rename-children"}); err != nil {
						return nil, err
					}
				}
				_, err := handler.RunChild(name, "rename-child", nil, workhorse.EnqueueOptions{Queue: "rename-children"})
				if name == "a" {
					return nil, err
				}
				refusal = err
				return nil, nil
			})
			child.Handle("rename-child", func(_ context.Context, _ any, _ *workhorse.HandlerContext) (any, error) { return nil, nil })
			if ok, err := parent.RunOnce(ctx); err != nil || !ok {
				t.Fatalf("suspend: %t %v", ok, err)
			}
			var state string
			if err := pool.QueryRow(ctx, "SELECT state FROM workhorse.task_runtime WHERE task_id = $1", parentID).Scan(&state); err != nil || state != "blocked" {
				t.Fatalf("state: %s %v", state, err)
			}
			if ok, err := child.RunOnce(ctx); err != nil || !ok {
				t.Fatalf("child: %t %v", ok, err)
			}
			name = "b"
			if ok, err := parent.RunOnce(ctx); err != nil || !ok {
				t.Fatalf("replay: %t %v", ok, err)
			}
			var conflict *workhorse.ChildConflictError
			var limit *workhorse.ChildLimitExceededError
			if second {
				if !errors.As(refusal, &limit) {
					t.Fatalf("wanted limit: %v", refusal)
				}
			} else {
				if !errors.As(refusal, &conflict) || !strings.Contains(refusal.Error(), `stored child "a", requested child "b"`) {
					t.Fatalf("wanted rename conflict: %v", refusal)
				}
			}
			assertChildCount(t, pool, parentID, 1)
		})
	}
}
