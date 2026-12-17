package workhorse_test

import (
	"context"
	"errors"
	"fmt"
	"testing"

	workhorse "github.com/stablemates/workhorse/go"
)

func TestTaskUpdateSuspensionDecisionAndReceiptReplay(t *testing.T) {
	harness := newCheckpointInputHarness(t, "task-updates")
	taskID := harness.enqueueVersioned(t, "edit", 1)
	const first = "00000000-0000-4000-8000-000000000001"
	const second = "00000000-0000-4000-8000-000000000002"
	const third = "00000000-0000-4000-8000-000000000003"
	input := map[string]any{"requested_by": "forged", "request_id": second}
	request := func(version, requestID, actor string, payload any, want workhorse.TaskUpdateStatus) {
		t.Helper()
		status, err := harness.queue.RequestTaskUpdate(harness.ctx, taskID, version, requestID, actor, payload)
		if err != nil || status != want {
			t.Fatalf("request %s = %s, %v; want %s", requestID, status, err, want)
		}
	}
	receipt := func(requestID string, want workhorse.TaskUpdateStatus, result any) *workhorse.TaskUpdateReceipt {
		t.Helper()
		got, err := harness.queue.GetTaskUpdate(harness.ctx, taskID, requestID)
		if err != nil || got == nil || got.Status != want || got.Result != result {
			t.Fatalf("receipt %s = %+v, %v; want %s, %v", requestID, got, err, want, result)
		}
		return got
	}
	if got, err := harness.queue.GetTaskUpdate(harness.ctx, taskID, first); err != nil || got != nil {
		t.Fatalf("unexpected receipt = %+v, %v", got, err)
	}
	request("blue", first, "ops", input, workhorse.TaskUpdateUnavailable)
	decisions := 0
	harness.worker.HandleVersioned("edit", "blue", func(ctx context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
		if err := handler.PublishTaskState("initial"); err != nil {
			return nil, err
		}
		var refusal *workhorse.TaskUpdateError
		if err := handler.PublishTaskState("changed"); !errors.As(err, &refusal) || refusal.Status != workhorse.TaskUpdateConflict {
			return nil, fmt.Errorf("changed initial state = %v", err)
		}
		update, err := handler.ReceiveUpdate("first")
		if err != nil {
			return nil, err
		}
		if update.RequestID != first || update.RequestedBy != "ops" || update.Input.(map[string]any)["requested_by"] != "forged" {
			return nil, fmt.Errorf("bad delivery: %+v", update)
		}
		if update.Status == workhorse.TaskUpdateDelivered {
			decisions++
			state, err := handler.GetTaskState()
			if err != nil || state == nil || state.Revision != 0 || state.State != "initial" {
				return nil, fmt.Errorf("initial state = %+v, %v", state, err)
			}
			_, err = handler.ReceiveUpdate("second")
			if !errors.As(err, &refusal) || refusal.Status != workhorse.TaskUpdateOutOfOrder {
				return nil, fmt.Errorf("out-of-order receive = %v", err)
			}
			ack := func(revision int) error {
				return handler.AcknowledgeUpdate("first", update.RequestID, revision, workhorse.TaskUpdateApplied, nil, "done")
			}
			if err := ack(1); !errors.As(err, &refusal) || refusal.Status != workhorse.TaskUpdateConflict {
				return nil, fmt.Errorf("wrong revision = %v", err)
			}
			for range 2 {
				if err := ack(state.Revision); err != nil {
					return nil, err
				}
			}
		} else if update.Status != workhorse.TaskUpdateApplied {
			return nil, fmt.Errorf("unexpected replay: %+v", update)
		}
		state, err := harness.queue.GetTaskState(ctx, taskID)
		if err != nil || state == nil || state.State != nil || state.Revision != 1 {
			return nil, fmt.Errorf("applied state = %+v, %v", state, err)
		}
		update, err = handler.ReceiveUpdate("second")
		if err != nil {
			return nil, err
		}
		if update.RequestID != second || update.Input != nil || update.Status != workhorse.TaskUpdateDelivered {
			return nil, fmt.Errorf("second delivery = %+v", update)
		}
		if err := handler.AcknowledgeUpdate("second", second, state.Revision, workhorse.TaskUpdateRejected, nil, nil); err != nil {
			return nil, err
		}
		replay, err := handler.ReceiveUpdate("second")
		if err != nil || replay.Status != workhorse.TaskUpdateRejected {
			return nil, fmt.Errorf("rejected replay = %+v, %v", replay, err)
		}
		state, err = handler.GetTaskState()
		if err != nil || state == nil || state.State != nil || state.Revision != 1 {
			return nil, fmt.Errorf("rejected state = %+v, %v", state, err)
		}
		status, err := harness.queue.RequestTaskUpdate(ctx, taskID, "blue", third, "ops", "late")
		if err != nil || status != workhorse.TaskUpdatePending {
			return nil, fmt.Errorf("late request = %s, %v", status, err)
		}
		return nil, nil
	})
	harness.runOnce(t)
	harness.requireState(t, taskID, workhorse.TaskScheduled)
	if state, err := harness.queue.GetTaskState(harness.ctx, taskID); err != nil || state != nil {
		t.Fatalf("published while suspended: %+v, %v", state, err)
	}
	request("green", first, "ops", input, workhorse.TaskUpdateStale)
	request("blue", first, "ops", input, workhorse.TaskUpdatePending)
	request("blue", first, "other", input, workhorse.TaskUpdateConflict)
	receipt(first, workhorse.TaskUpdatePending, nil)
	harness.runOnce(t)
	harness.requireState(t, taskID, workhorse.TaskScheduled)
	receipt(first, workhorse.TaskUpdateApplied, "done")
	request("blue", first, "ops", input, workhorse.TaskUpdateApplied)
	request("blue", second, "ops", nil, workhorse.TaskUpdatePending)
	harness.runOnce(t)
	harness.requireState(t, taskID, workhorse.TaskSucceeded)
	receipt(second, workhorse.TaskUpdateRejected, nil)
	closed := receipt(third, workhorse.TaskUpdateClosed, nil)
	if closed.Reason == nil || *closed.Reason != "finished" || decisions != 1 {
		t.Fatalf("closed receipt = %+v; decisions = %d", closed, decisions)
	}
	if state, err := harness.queue.GetTaskState(harness.ctx, taskID); err != nil || state != nil {
		t.Fatalf("published after completion: %+v, %v", state, err)
	}
}
