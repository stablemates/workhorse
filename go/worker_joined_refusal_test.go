package workhorse

import (
	"errors"
	"fmt"
	"testing"
)

func TestWorkerJoinedRefusals(t *testing.T) {
	worker := &Worker{}
	overlap := &CheckpointRetryError{Status: retryInFlightValue}
	for _, test := range []struct {
		ordinary error
		terminal error
		name     string
	}{
		{&TaskUpdateError{Status: TaskUpdateFull}, &TaskUpdateError{Status: TaskUpdateConflict}, taskUpdateConflictErrorName},
		{&CompensationError{Status: durableFullValue}, &CompensationError{Status: durableConflictValue}, compensationConflictErrorName},
		{overlap, &CheckpointRetryError{Status: durableInputConflictValue}, checkpointInputConflictErrorName},
		{overlap, &CheckpointRetryError{Status: retryPolicyConflictValue}, checkpointRetryPolicyConflictErrorName},
		{overlap, &CheckpointRetryError{Status: retryExhaustedValue}, checkpointRetryExhaustedErrorName},
	} {
		t.Run(test.name, func(t *testing.T) {
			for _, joined := range []error{
				errors.Join(test.ordinary, test.terminal),
				errors.Join(test.terminal, test.ordinary),
			} {
				wrapped := fmt.Errorf("handler: %w", joined)
				delay, failure, err := worker.failureDelay(ClaimedTask{}, wrapped)
				if err != nil || failure != wrapped || delay != int64(-1) {
					t.Errorf("failureDelay(%v) = %v, %v, %v; want terminal delay and original error", wrapped, delay, failure, err)
				}
				if name := handlerErrorName(wrapped); name != test.name {
					t.Errorf("handlerErrorName(%v) = %q, want %q", wrapped, name, test.name)
				}
			}
			ordinary := errors.Join(test.ordinary, overlap)
			if delay, _, err := worker.failureDelay(ClaimedTask{}, ordinary); delay != nil || err != nil {
				t.Errorf("failureDelay(%v) = %v, %v; want the retry policy", ordinary, delay, err)
			}
		})
	}
}

type joinedUpdateAlias struct{}

func (joinedUpdateAlias) Error() string { return "update alias" }

func (joinedUpdateAlias) As(target any) bool {
	update, ok := target.(**TaskUpdateError)
	if ok {
		*update = &TaskUpdateError{Status: TaskUpdateConflict}
	}
	return ok
}

func TestWorkerJoinedRefusalPrecedence(t *testing.T) {
	retry := &CheckpointRetryError{Status: retryExhaustedValue}
	update := errors.Join(&TaskUpdateError{Status: TaskUpdateFull}, fmt.Errorf("update: %w", joinedUpdateAlias{}))
	compensation := &CompensationError{Status: durableConflictValue}
	for _, test := range []struct {
		err  error
		name string
	}{
		{joinedUpdateAlias{}, taskUpdateConflictErrorName},
		{errors.Join(retry, update), taskUpdateConflictErrorName},
		{errors.Join(update, compensation), compensationConflictErrorName},
		{errors.Join(compensation, &WaitConflictError{}), waitConflictErrorName},
		{errors.Join(retry, &CheckpointRetryError{Status: retryPolicyConflictValue}), checkpointRetryExhaustedErrorName},
	} {
		if name := handlerErrorName(test.err); name != test.name {
			t.Errorf("handlerErrorName(%v) = %q, want %q", test.err, name, test.name)
		}
	}
}

type cyclicRefusal []error

func (cyclicRefusal) Error() string { return "cycle" }

func (cycle cyclicRefusal) Unwrap() []error { return cycle }

func TestWorkerJoinedRefusalAfterCycle(t *testing.T) {
	cycle := make(cyclicRefusal, 1)
	cycle[0] = cycle
	worker := &Worker{}
	if delay, _, err := worker.failureDelay(ClaimedTask{}, cycle); delay != nil || err != nil {
		t.Fatalf("cycle alone changed the retry policy: %v, %v", delay, err)
	}
	if name := handlerErrorName(cycle); name != genericHandlerErrorName {
		t.Fatalf("cycle alone has name %q", name)
	}
	joined := errors.Join(cycle, (*TaskUpdateError)(nil), &TaskUpdateError{Status: TaskUpdateConflict})
	if name := handlerErrorName(joined); name != taskUpdateConflictErrorName {
		t.Fatalf("cycle hid the task update conflict: %q", name)
	}
}
