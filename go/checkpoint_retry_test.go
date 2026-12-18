package workhorse_test

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	workhorse "github.com/stablemates/workhorse/go"
)

func (harness checkpointInputHarness) enqueueVersioned(t *testing.T, taskType string, attempts int) string {
	t.Helper()
	taskID, err := harness.queue.Enqueue(harness.ctx, taskType, nil, workhorse.EnqueueOptions{
		HandlerVersion: new("blue"), MaxAttempts: attempts,
	})
	if err != nil {
		t.Fatal(err)
	}
	return taskID
}

func (harness checkpointInputHarness) requireState(t *testing.T, taskID string, state workhorse.TaskState) *workhorse.TaskSnapshot {
	t.Helper()
	task, err := harness.admin.GetTask(harness.ctx, taskID)
	if err != nil || task == nil || task.State != state {
		t.Fatalf("task = %+v, %v; want %s", task, err, state)
	}
	return task
}

func TestRetryCheckpointSuspendsOnceAndReplaysTheSavedValue(t *testing.T) {
	harness := newCheckpointInputHarness(t, "retry-checkpoint")
	taskID := harness.enqueueVersioned(t, "charge", 1)
	starts := 0
	harness.worker.HandleVersioned("charge", "blue", func(_ context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
		operation := func() (any, error) {
			starts++
			if starts == 1 {
				return nil, errors.New("provider unavailable")
			}
			return "paid", nil
		}
		value, err := handler.RetryCheckpoint("card", nil, 2, time.Hour, operation)
		if err != nil || value != "paid" {
			return nil, err
		}
		for _, conflict := range []struct {
			input  any
			limit  int
			status string
		}{{1, 2, "input_conflict"}, {nil, 3, "policy_conflict"}} {
			_, err := handler.RetryCheckpoint("card", conflict.input, conflict.limit, time.Hour, operation)
			var refusal *workhorse.CheckpointRetryError
			if !errors.As(err, &refusal) || refusal.Status != conflict.status || refusal.Starts != 2 {
				return nil, fmt.Errorf("expected %s, got %v", conflict.status, err)
			}
		}
		return handler.RetryCheckpoint("card", nil, 2, time.Hour, operation)
	})
	harness.runOnce(t)
	harness.requireState(t, taskID, workhorse.TaskScheduled)
	waits, err := harness.admin.ListWaits(harness.ctx, taskID)
	if err != nil || len(waits) != 1 || waits[0].DurationMS == nil || *waits[0].DurationMS != time.Hour.Milliseconds() {
		t.Fatalf("waits = %+v, %v", waits, err)
	}
	harness.wake(t, taskID)
	harness.runOnce(t)
	task := harness.requireState(t, taskID, workhorse.TaskSucceeded)
	if task.CurrentAttempt != 1 || starts != 2 || task.Result != "paid" {
		t.Fatalf("starts = %d, task = %+v", starts, task)
	}
	fingerprint, err := workhorse.CheckpointInputFingerprint(nil)
	if err != nil {
		t.Fatal(err)
	}
	saved, err := harness.admin.GetCheckpoint(harness.ctx, taskID, "card")
	if err != nil || saved == nil || saved.InputFingerprint == nil || *saved.InputFingerprint != fingerprint {
		t.Fatalf("saved = %+v, %v", saved, err)
	}
}

func TestRetryCheckpointRetriesProviderContextErrors(t *testing.T) {
	harness := newCheckpointInputHarness(t, "retry-provider")
	taskID := harness.enqueueVersioned(t, "charge", 1)
	starts := 0
	harness.worker.HandleVersioned("charge", "blue", func(ctx context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
		return handler.RetryCheckpoint("card", nil, 3, time.Hour, func() (any, error) {
			starts++
			switch starts {
			case 1:
				provider, cancel := context.WithTimeout(ctx, 0)
				defer cancel()
				return nil, fmt.Errorf("provider timeout: %w", provider.Err())
			case 2:
				provider, cancel := context.WithCancel(ctx)
				cancel()
				return nil, provider.Err()
			default:
				return "paid", nil
			}
		})
	})
	for range 2 {
		harness.runOnce(t)
		harness.requireState(t, taskID, workhorse.TaskScheduled)
		harness.wake(t, taskID)
	}
	harness.runOnce(t)
	task := harness.requireState(t, taskID, workhorse.TaskSucceeded)
	if task.CurrentAttempt != 1 || starts != 3 || task.Result != "paid" {
		t.Fatalf("starts = %d, task = %+v", starts, task)
	}
}

func TestRetryCheckpointExhaustionSurvivesTaskRetry(t *testing.T) {
	harness := newCheckpointInputHarness(t, "retry-exhausted")
	taskID := harness.enqueueVersioned(t, "charge", 2)
	providerError := errors.New("declined")
	starts := 0
	var outcomes []error
	harness.worker.HandleVersioned("charge", "blue", func(_ context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
		_, err := handler.RetryCheckpoint("card", 10, 1, time.Millisecond, func() (any, error) {
			starts++
			return nil, providerError
		})
		outcomes = append(outcomes, err)
		return nil, err
	})
	harness.runOnce(t)
	harness.wake(t, taskID)
	harness.runOnce(t)
	task := harness.requireState(t, taskID, workhorse.TaskFailed)
	var refusal *workhorse.CheckpointRetryError
	if starts != 1 || task.CurrentAttempt != 2 || len(outcomes) != 2 || outcomes[0] != providerError ||
		!errors.As(outcomes[1], &refusal) || refusal.Status != "exhausted" || refusal.Starts != 1 {
		t.Fatalf("starts = %d, outcomes = %v, task = %+v", starts, outcomes, task)
	}
}
