package workhorse

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"testing"
	"time"
)

func TestTerminalTaskRefusalsAreNotOrdinaryCheckpointFailures(t *testing.T) {
	for _, refusal := range []error{
		&CheckpointRetryError{Status: "input_conflict"},
		&CheckpointRetryError{Status: "policy_conflict"},
		&CheckpointRetryError{Status: "exhausted"},
		&CompensationError{Status: "conflict"},
		&TaskUpdateError{Status: TaskUpdateConflict},
	} {
		wrapped := fmt.Errorf("wrapped: %w", refusal)
		if durableReplayConflictName(wrapped) == "" || !checkpointInterrupted(wrapped) {
			t.Errorf("not terminal: %v", refusal)
		}
	}
	if durableReplayConflictName(&CheckpointRetryError{Status: "in_flight"}) != "" {
		t.Fatal("an overlapping call is not a replay conflict")
	}
}

func TestRetryCheckpointRejectsInvalidPolicyAndBatchBeforeStart(t *testing.T) {
	executor := &scriptedExecutor{}
	handler := newCheckpointInputHandler(executor)
	for _, policy := range []struct {
		starts int
		delay  time.Duration
	}{{0, time.Second}, {101, time.Second}, {1, 0}, {1, time.Millisecond + 1}, {1, 365*24*time.Hour + time.Millisecond}} {
		if _, err := handler.RetryCheckpoint("charge", nil, policy.starts, policy.delay, refusedOperation(t)); err == nil {
			t.Errorf("accepted %+v", policy)
		}
	}
	handler.batch = true
	if _, err := handler.RetryCheckpoint("charge", nil, 2, time.Second, refusedOperation(t)); err == nil {
		t.Error("accepted a batch")
	}
	if len(executor.sent) != 0 {
		t.Fatal("sent a statement before validation")
	}
}

func TestRetryCheckpointRefusalNeverRunsTheOperation(t *testing.T) {
	for _, status := range []string{"input_conflict", "policy_conflict", "not_started", "in_flight", "limit_exceeded", "unsupported", "stale", "exhausted", "execute"} {
		executor := &scriptedExecutor{row: Row{"status": status}}
		handler := newCheckpointInputHandler(executor)
		_, err := handler.RetryCheckpoint("charge", nil, 2, time.Second, refusedOperation(t))
		if err == nil || len(executor.sent) != 1 {
			t.Fatalf("%s: err = %v, statements = %d", status, err, len(executor.sent))
		}
		if status == "stale" && !errors.Is(err, ErrLeaseLost) {
			t.Fatalf("stale decision = %v", err)
		}
	}
}

func TestRetryCheckpointDoesNotShareAnOrdinaryOrPermittedOperation(t *testing.T) {
	executor := &scriptedExecutor{row: Row{"status": "execute", "starts": 1}}
	handler := newCheckpointInputHandler(executor)
	handler.context, handler.cancel = context.WithCancelCause(handler.context)
	defer handler.cancel(nil)
	_, err := handler.RetryCheckpoint("charge", nil, 2, time.Second, func() (any, error) {
		_, ordinary := handler.Checkpoint("charge", refusedOperation(t))
		_, permitted := handler.CheckpointWithPermit("charge", refusedOperation(t), CheckpointPermit{Budget: "cards"})
		_, retry := handler.RetryCheckpoint("charge", nil, 2, time.Second, refusedOperation(t))
		for _, err := range []error{ordinary, permitted, retry} {
			var refusal *CheckpointRetryError
			if !errors.As(err, &refusal) || refusal.Status != "in_flight" {
				t.Fatalf("overlapping checkpoint = %v", err)
			}
		}
		handler.cancel(nil)
		return nil, handler.context.Err()
	})
	if !errors.Is(err, context.Canceled) || len(executor.sent) != 1 {
		t.Fatalf("err = %v, statements = %d", err, len(executor.sent))
	}
}

func TestRetryCheckpointDoesNotRetryInterruptedOperationsOrUncertainWrites(t *testing.T) {
	uncertain := errors.New("connection lost")
	for _, test := range []struct {
		name      string
		interrupt error
		failAt    string
		want      []string
	}{
		{"start", nil, "start", []string{"start"}},
		{"save", nil, "save", []string{"start", "operation", "save"}},
		{"fail", nil, "fail", []string{"start", "operation", "fail"}},
		{"cancel", ErrCancellationRequested, "", []string{"start", "operation"}},
		{"deadline", ErrDeadlineExceeded, "", []string{"start", "operation"}},
		{"timeout", ErrExecutionTimeout, "", []string{"start", "operation"}},
		{"lease", ErrLeaseLost, "", []string{"start", "operation"}},
		{"suspend", errDurableWaitSuspension, "", []string{"start", "operation"}},
		{"child", errChildSuspension, "", []string{"start", "operation"}},
	} {
		t.Run(test.name, func(t *testing.T) {
			var calls []string
			handler := newCheckpointInputHandler(permitQuery(func(_ context.Context, statement string, args ...any) ([]Row, error) {
				action := "save"
				if statement == protocolStatementRegistry[checkpointRetryStatementName] {
					action = args[7].(string)
				}
				calls = append(calls, action)
				if test.failAt == action {
					return nil, uncertain
				}
				return []Row{{"status": "execute", "starts": 1}}, nil
			}))
			_, err := handler.RetryCheckpoint("charge", nil, 100, 365*24*time.Hour, func() (any, error) {
				calls = append(calls, "operation")
				if test.interrupt != nil {
					return nil, fmt.Errorf("stop: %w", test.interrupt)
				}
				if test.failAt == "fail" {
					return nil, errors.New("ordinary failure")
				}
				return 10, nil
			})
			wantErr := test.interrupt
			if wantErr == nil {
				wantErr = uncertain
			}
			if !errors.Is(err, wantErr) || !slices.Equal(calls, test.want) {
				t.Fatalf("calls %v, error %v; want %v, %v", calls, err, test.want, wantErr)
			}
		})
	}
}
