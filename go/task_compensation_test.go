package workhorse_test

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"testing"

	workhorse "github.com/stablemates/workhorse/go"
)

func TestCompensationRegistrationAndTerminationFence(t *testing.T) {
	harness := newCheckpointInputHarness(t, "compensation")
	taskID := harness.enqueueVersioned(t, "reserve", 1)
	audit := workhorse.AdminAudit{Actor: "operator", Reason: "order withdrawn", RequestID: "stop-order"}
	if _, err := harness.admin.TerminateTask(harness.ctx, taskID, workhorse.AdminAudit{}); err == nil {
		t.Fatal("termination without audit data succeeded")
	}
	var lateWrite error
	var cleanups []string
	harness.worker.HandleVersioned("reverse", "green", func(_ context.Context, payload any, _ *workhorse.HandlerContext) (any, error) {
		cleanups = append(cleanups, payload.(string))
		return nil, nil
	})
	harness.worker.HandleVersioned("reserve", "blue", func(ctx context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
		for index, name := range []string{"stock", "payment"} {
			cleanup := workhorse.CompensationRequest{
				Queue: "go-compensation", Type: "reverse", Payload: "reverse-" + name, HandlerVersion: new("green"),
			}
			for _, status := range []string{"registered", "existing"} {
				registration, err := handler.RegisterCompensation(name, name, cleanup)
				if err != nil || registration.Position != index+1 || registration.Status != status {
					return nil, fmt.Errorf("registration = %+v, %v", registration, err)
				}
			}
			var mismatch *workhorse.CheckpointInputConflictError
			_, err := handler.Checkpoint(name, func() (any, error) {
				return nil, errors.New("operation ran without the registered input")
			})
			if !errors.As(err, &mismatch) || mismatch.RequestedFingerprint != "" || mismatch.StoredFingerprint == "" {
				return nil, fmt.Errorf("missing input = %v", err)
			}
			var conflict *workhorse.CompensationError
			_, err = handler.RegisterCompensation(name, "other", cleanup)
			if !errors.As(err, &conflict) || conflict.Status != "conflict" {
				return nil, fmt.Errorf("changed input = %v", err)
			}
			cleanup.Payload = "other"
			_, err = handler.RegisterCompensation(name, name, cleanup)
			if !errors.As(err, &conflict) || conflict.Status != "conflict" {
				return nil, fmt.Errorf("changed cleanup = %v", err)
			}
		}
		status, err := harness.admin.TerminateTask(ctx, taskID, audit)
		if err != nil || status != workhorse.TerminationTerminated {
			return nil, fmt.Errorf("termination = %s, %v", status, err)
		}
		lateWrite = handler.PublishTaskState("too late")
		return "too late", nil
	})
	harness.runOnce(t)
	harness.requireState(t, taskID, workhorse.TaskCanceled)
	if !errors.Is(lateWrite, workhorse.ErrLeaseLost) {
		t.Fatalf("late write = %v", lateWrite)
	}
	for _, want := range []workhorse.TerminationStatus{workhorse.TerminationReplayed, workhorse.TerminationRequestConflict, workhorse.TerminationAlreadyTerminal} {
		status, err := harness.admin.TerminateTask(harness.ctx, taskID, audit)
		if err != nil || status != want {
			t.Fatalf("termination = %s, %v; want %s", status, err, want)
		}
		audit.Reason = "changed"
		if want == workhorse.TerminationRequestConflict {
			audit.RequestID = "other"
		}
	}
	harness.runOnce(t)
	harness.runOnce(t)
	slices.Sort(cleanups)
	if !slices.Equal(cleanups, []string{"reverse-payment", "reverse-stock"}) {
		t.Fatalf("cleanup payloads = %v", cleanups)
	}
}
