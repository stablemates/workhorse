package workhorse

import (
	"encoding/json"
	"errors"
	"fmt"
)

// CompensationRequest specifies the cleanup task for one checkpoint.
type CompensationRequest struct {
	Queue          string  `json:"queue"`
	Type           string  `json:"type"`
	Payload        any     `json:"payload"`
	HandlerVersion *string `json:"handlerVersion,omitempty"`
}

// CompensationRegistration identifies the registered or existing cleanup task.
type CompensationRegistration struct {
	Status   string
	Position int
}

// CompensationError reports a registration refusal. Position is zero when the
// checkpoint has no previous registration.
type CompensationError struct {
	CheckpointName string
	Status         string
	Position       int
}

func (err *CompensationError) Error() string {
	return fmt.Sprintf(compensationRefusalFormat, err.CheckpointName, err.Status)
}

// RegisterCompensation binds input and cleanup to name before external work on
// a versioned full-tier task. Use the same business key across retries and a
// separate idempotency key for cleanup, even if the external work did not finish.
// On failure or cancellation the tick enqueues cleanup tasks in reverse order.
// It does not guarantee execution order.
func (handler *HandlerContext) RegisterCompensation(name string, input any, cleanup CompensationRequest) (CompensationRegistration, error) {
	if err := handler.rejectOnFastTier(fastTierCompensationFeature); err != nil {
		return CompensationRegistration{}, err
	}
	fingerprint, err := checkedCheckpointInput(name, input)
	if err != nil {
		return CompensationRegistration{}, err
	}
	if err := checkEnqueueNames(cleanup.Type, cleanup.Queue); err != nil {
		return CompensationRegistration{}, err
	}
	if !validRequiredName(cleanup.Type) || !validRequiredName(cleanup.Queue) {
		return CompensationRegistration{}, errors.New(invalidCompensationMessage)
	}
	if cleanup.HandlerVersion != nil && !validHandlerVersion(*cleanup.HandlerVersion) {
		return CompensationRegistration{}, errors.New(invalidHandlerVersionMessage)
	}
	encoded, err := json.Marshal(cleanup)
	if err != nil {
		return CompensationRegistration{}, err
	}
	row, status, err := handler.fencedDecision(protocolStatementRegistry[registerCompensationStatementName],
		name, fingerprint, encoded)
	if err != nil {
		if rejection := fastTierRejection(err); rejection != nil {
			return CompensationRegistration{}, rejection
		}
		return CompensationRegistration{}, err
	}
	position, ok := integer(row[rowPositionField])
	if status != compensationRegisteredValue && status != durableExistingValue {
		return CompensationRegistration{}, &CompensationError{CheckpointName: name, Status: status, Position: position}
	}
	if !ok || position < 1 || position > 100 {
		return CompensationRegistration{}, errors.New(invalidDecisionResultMessage)
	}
	handler.checkpoint.Lock()
	if handler.compensationInputs == nil {
		handler.compensationInputs = make(map[string]string)
	}
	handler.compensationInputs[name] = fingerprint
	handler.checkpoint.Unlock()
	return CompensationRegistration{Status: status, Position: position}, nil
}
