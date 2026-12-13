package workhorse_test

import (
	"context"
	"errors"
	"os/exec"
	"reflect"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	workhorse "github.com/stablemates/workhorse/go"
)

func TestSignalWaitSuspendsAndReplaysDeliveredPayload(t *testing.T) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "worker-signal-wait")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), "go-signal-wait")
	taskID, err := queue.Enqueue(ctx, "signal.approval", nil)
	if err != nil {
		t.Fatal(err)
	}
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: "go-signal-wait", WorkerName: new("go-signal-worker"), LeaseDuration: time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}

	handlerCalls := 0
	worker.Handle("signal.approval", func(
		_ context.Context,
		_ any,
		handler *workhorse.HandlerContext,
	) (any, error) {
		handlerCalls++
		payload, err := handler.WaitForSignal("approval")
		if err != nil {
			return nil, err
		}
		return map[string]any{"approval": payload}, nil
	})

	if processed, err := worker.RunOnce(ctx); err != nil || !processed {
		t.Fatalf("suspend signal wait: processed=%t err=%v", processed, err)
	}
	deliverSignalFromTypeScript(t, databaseURL, taskID)
	delivery, err := queue.SendSignal(
		ctx,
		taskID,
		"approval",
		map[string]any{"approved": true},
		workhorse.ExternalWaitDelivery{IdempotencyKey: "approval-delivery", RequestedBy: "typescript-billing-service"},
	)
	if err != nil {
		t.Fatal(err)
	}
	if delivery.Status != workhorse.SignalDuplicate ||
		!reflect.DeepEqual(delivery.Payload, map[string]any{"approved": true}) {
		t.Fatalf("unexpected signal delivery: %#v", delivery)
	}
	_, err = queue.SendSignal(
		ctx,
		taskID,
		"approval",
		map[string]any{"approved": false},
		workhorse.ExternalWaitDelivery{IdempotencyKey: "approval-delivery", RequestedBy: "typescript-billing-service"},
	)
	var signalConflict *workhorse.SignalIdempotencyConflictError
	if !errors.As(err, &signalConflict) || signalConflict.TaskID != taskID || signalConflict.WaitName != "approval" {
		t.Fatalf("unexpected signal conflict: %#v", err)
	}
	if processed, err := worker.RunOnce(ctx); err != nil || !processed {
		t.Fatalf("replay signal wait: processed=%t err=%v", processed, err)
	}
	if handlerCalls != 2 {
		t.Fatalf("expected two handler activations, received %d", handlerCalls)
	}

	var state string
	var result any
	if err := pool.QueryRow(
		ctx,
		"SELECT state, result FROM workhorse.task_outcome WHERE task_id = $1",
		taskID,
	).Scan(&state, &result); err != nil {
		t.Fatal(err)
	}
	if state != "succeeded" || !reflect.DeepEqual(result, map[string]any{
		"approval": map[string]any{"approved": true},
	}) {
		t.Fatalf("unexpected signal outcome: state=%s result=%#v", state, result)
	}
}

func TestInboxSignalSuspendsAndReplaysByReceiveID(t *testing.T) {
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, createConformanceDatabase(t, testDatabaseURL(t), "worker-inbox"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	var logs lockedBuffer
	executor := workhorse.NewPGXExecutor(pool)
	queue := workhorse.NewQueue(executor, "go-inbox").WithLogger(debugJSONLogger(&logs))
	admin := workhorse.NewAdmin(executor)
	const version = "inbox-v1"
	taskID, err := queue.Enqueue(ctx, "inbox", nil, workhorse.EnqueueOptions{HandlerVersion: new(version)})
	if err != nil {
		t.Fatal(err)
	}
	send := func(id, key string, payload any, want workhorse.InboxSignalStatus) {
		t.Helper()
		delivery := workhorse.ExternalWaitDelivery{IdempotencyKey: key, RequestedBy: "ops"}
		status, err := queue.SendInboxSignal(ctx, id, "approval", payload, delivery, version)
		if err != nil || status != want {
			t.Fatalf("send %s: got %q, %v; want %q", key, status, err, want)
		}
	}
	send("00000000-0000-4000-8000-000000000001", "missing", nil, workhorse.InboxSignalNotFound)
	send(taskID, "one", "early", workhorse.InboxSignalAccepted)
	send(taskID, "one", "early", workhorse.InboxSignalDuplicate)
	delivery := workhorse.ExternalWaitDelivery{IdempotencyKey: "one", RequestedBy: "ops"}
	_, err = queue.SendInboxSignal(ctx, taskID, "approval", "changed", delivery, version)
	var conflict *workhorse.SignalIdempotencyConflictError
	if !errors.As(err, &conflict) || conflict.TaskID != taskID || conflict.WaitName != "approval" {
		t.Fatalf("wrong delivery conflict: %v", err)
	}
	const event = "workhorse.task.signal_processed"
	if records := jsonLogRecords(t, logs.String(), event); len(records) != 3 {
		t.Fatalf("expected one record per non-conflict send, got %v", records)
	}
	requireLogRecord(t, logs.String(), event, map[string]any{
		"workhorse.task.id": taskID, "workhorse.signal.name": "approval", "workhorse.signal.status": "accepted",
	})
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{Queue: "go-inbox"})
	if err != nil {
		t.Fatal(err)
	}
	worker.HandleVersioned("inbox", version, func(_ context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
		first, err := handler.ReceiveSignal("approval", "first")
		if err != nil {
			return nil, err
		}
		replay, err := handler.ReceiveSignal("approval", "first")
		if err != nil {
			return nil, err
		}
		_, err = handler.ReceiveSignal("other", "first")
		var mismatch *workhorse.SignalReceiveConflictError
		if !errors.As(err, &mismatch) || mismatch.ReceiveID != "first" || mismatch.TaskID != taskID {
			return nil, errors.New("expected a receive ID conflict")
		}
		second, err := handler.ReceiveSignal("approval", "second", workhorse.ExternalWaitOptions{Timeout: time.Minute})
		if err != nil {
			return nil, err
		}
		return []any{first, replay, second}, nil
	})
	for _, state := range []workhorse.TaskState{workhorse.TaskScheduled, workhorse.TaskSucceeded} {
		if processed, err := worker.RunOnce(ctx); err != nil || !processed {
			t.Fatalf("inbox activation: processed=%t err=%v", processed, err)
		}
		task, err := admin.GetTask(ctx, taskID)
		if err != nil || task == nil || task.State != state {
			t.Fatalf("expected %s: task=%#v err=%v", state, task, err)
		}
		if state == workhorse.TaskScheduled {
			delivery := workhorse.ExternalWaitDelivery{IdempotencyKey: "two", RequestedBy: "ops"}
			status, err := queue.SendInboxSignal(ctx, taskID, "approval", "wrong version", delivery, "INBOX-v1")
			if err != nil || status != workhorse.InboxSignalStale {
				t.Fatalf("mismatched handler version: got %q, %v; want stale", status, err)
			}
			send(taskID, "two", nil, workhorse.InboxSignalAccepted)
		} else if !reflect.DeepEqual(task.Result, []any{"early", "early", nil}) {
			t.Fatalf("unexpected inbox result: %#v", task.Result)
		}
	}
	send(taskID, "three", nil, workhorse.InboxSignalStale)
}

func deliverSignalFromTypeScript(t *testing.T, databaseURL, taskID string) {
	t.Helper()
	command := exec.Command(
		"pnpm",
		"exec",
		"tsx",
		"typescript/core/test/go-interop-signal.ts",
		databaseURL,
		taskID,
	)
	command.Dir = ".."
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("TypeScript signal delivery failed: %v: %s", err, output)
	}
}

func TestHumanWaitSuspendsAndReplaysCompletedDecision(t *testing.T) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "worker-human-wait")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), "go-human-wait")
	taskID, err := queue.Enqueue(ctx, "account.review", map[string]any{"accountId": "account-42"})
	if err != nil {
		t.Fatal(err)
	}
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: "go-human-wait", WorkerName: new("go-human-worker"), LeaseDuration: time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}

	handlerCalls := 0
	worker.Handle("account.review", func(
		_ context.Context,
		payload any,
		handler *workhorse.HandlerContext,
	) (any, error) {
		handlerCalls++
		accountID := payload.(map[string]any)["accountId"]
		decision, err := handler.WaitForHuman("review", map[string]any{
			"accountId": accountID,
			"prompt":    "Approve this account?",
		})
		if err != nil {
			return nil, err
		}
		return map[string]any{"decision": decision}, nil
	})

	if processed, err := worker.RunOnce(ctx); err != nil || !processed {
		t.Fatalf("suspend human wait: processed=%t err=%v", processed, err)
	}
	completeHumanWaitFromDashboard(t, databaseURL, taskID)
	completion, err := queue.CompleteHumanWait(
		ctx,
		taskID,
		"review",
		map[string]any{"approved": true},
		workhorse.ExternalWaitDelivery{IdempotencyKey: "review-completion", RequestedBy: "dashboard-go-interop"},
	)
	if err != nil {
		t.Fatal(err)
	}
	if completion.Status != workhorse.HumanWaitDuplicate ||
		!reflect.DeepEqual(completion.Payload, map[string]any{"approved": true}) {
		t.Fatalf("unexpected human wait completion: %#v", completion)
	}
	_, err = queue.CompleteHumanWait(
		ctx,
		taskID,
		"review",
		map[string]any{"approved": false},
		workhorse.ExternalWaitDelivery{IdempotencyKey: "review-completion", RequestedBy: "dashboard-go-interop"},
	)
	var humanConflict *workhorse.HumanWaitIdempotencyConflictError
	if !errors.As(err, &humanConflict) || humanConflict.TaskID != taskID || humanConflict.WaitName != "review" {
		t.Fatalf("unexpected human wait conflict: %#v", err)
	}
	if processed, err := worker.RunOnce(ctx); err != nil || !processed {
		t.Fatalf("replay human wait: processed=%t err=%v", processed, err)
	}
	if handlerCalls != 2 {
		t.Fatalf("expected two handler activations, received %d", handlerCalls)
	}

	var state string
	var result any
	if err := pool.QueryRow(
		ctx,
		"SELECT state, result FROM workhorse.task_outcome WHERE task_id = $1",
		taskID,
	).Scan(&state, &result); err != nil {
		t.Fatal(err)
	}
	if state != "succeeded" || !reflect.DeepEqual(result, map[string]any{
		"decision": map[string]any{"approved": true},
	}) {
		t.Fatalf("unexpected human wait outcome: state=%s result=%#v", state, result)
	}
}

func completeHumanWaitFromDashboard(t *testing.T, databaseURL, taskID string) {
	t.Helper()
	command := exec.Command(
		"pnpm",
		"exec",
		"tsx",
		"--conditions=workhorse-source",
		"typescript/dashboard-server/test/go-interop-human-dashboard.ts",
		databaseURL,
		taskID,
	)
	command.Dir = ".."
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("dashboard human completion failed: %v: %s", err, output)
	}
}

func TestExternalWaitDeadlinesProduceDurableDeadlineOutcome(t *testing.T) {
	tests := []struct {
		name           string
		handlerVersion *string
		wait           func(*workhorse.HandlerContext) (any, error)
	}{
		{
			name: "signal",
			wait: func(handler *workhorse.HandlerContext) (any, error) {
				return handler.WaitForSignal("approval", workhorse.ExternalWaitOptions{Timeout: 40 * time.Millisecond})
			},
		},
		{
			name:           "inbox",
			handlerVersion: new("inbox-v1"),
			wait: func(handler *workhorse.HandlerContext) (any, error) {
				return handler.ReceiveSignal("approval", "first", workhorse.ExternalWaitOptions{Timeout: 40 * time.Millisecond})
			},
		},
		{
			name: "human",
			wait: func(handler *workhorse.HandlerContext) (any, error) {
				return handler.WaitForHuman(
					"review",
					map[string]any{"prompt": "Review?"},
					workhorse.ExternalWaitOptions{Timeout: 40 * time.Millisecond},
				)
			},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "worker-"+test.name+"-timeout")
			ctx := context.Background()
			pool, err := pgxpool.New(ctx, databaseURL)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(pool.Close)

			queueName := "go-" + test.name + "-timeout"
			queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName)
			taskType := test.name + ".timeout"
			taskID, err := queue.Enqueue(ctx, taskType, nil, workhorse.EnqueueOptions{HandlerVersion: test.handlerVersion})
			if err != nil {
				t.Fatal(err)
			}
			worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
				Queue: queueName, WorkerName: new(queueName + "-worker"), LeaseDuration: time.Second,
			})
			if err != nil {
				t.Fatal(err)
			}
			run := func(_ context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
				return test.wait(handler)
			}
			if test.handlerVersion == nil {
				worker.Handle(taskType, run)
			} else {
				worker.HandleVersioned(taskType, *test.handlerVersion, run)
			}

			if processed, err := worker.RunOnce(ctx); err != nil || !processed {
				t.Fatalf("suspend external wait: processed=%t err=%v", processed, err)
			}
			time.Sleep(60 * time.Millisecond)
			if processed, err := worker.RunOnce(ctx); err != nil || processed {
				t.Fatalf("terminalize external wait: processed=%t err=%v", processed, err)
			}

			var state, errorName string
			if err := pool.QueryRow(
				ctx,
				"SELECT state, error->>'name' FROM workhorse.task_outcome WHERE task_id = $1",
				taskID,
			).Scan(&state, &errorName); err != nil {
				t.Fatal(err)
			}
			if state != "failed" || errorName != "DeadlineExceeded" {
				t.Fatalf("unexpected timeout outcome: state=%s error=%s", state, errorName)
			}
		})
	}
}
