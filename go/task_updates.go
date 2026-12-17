package workhorse

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
)

// PublishedTaskState holds the JSON state that a live handler chose to publish.
type PublishedTaskState struct {
	State    any
	Revision int
}

// TaskUpdateStatus is the status of an update request, delivery, or receipt.
type TaskUpdateStatus string

const (
	TaskUpdatePending       TaskUpdateStatus = updatePendingValue
	TaskUpdateDelivered     TaskUpdateStatus = externalDeliveredValue
	TaskUpdateApplied       TaskUpdateStatus = updateAppliedValue
	TaskUpdateRejected      TaskUpdateStatus = updateRejectedValue
	TaskUpdateClosed        TaskUpdateStatus = updateClosedValue
	TaskUpdateConflict      TaskUpdateStatus = durableConflictValue
	TaskUpdateUnavailable   TaskUpdateStatus = updateUnavailableValue
	TaskUpdateInvalid       TaskUpdateStatus = updateInvalidValue
	TaskUpdateFull          TaskUpdateStatus = durableFullValue
	TaskUpdateStale         TaskUpdateStatus = durableStaleValue
	TaskUpdateLimitExceeded TaskUpdateStatus = durableLimitExceededValue
	TaskUpdateNotFound      TaskUpdateStatus = externalNotFoundValue
	TaskUpdateNotDelivered  TaskUpdateStatus = updateNotDeliveredValue
	TaskUpdateOutOfOrder    TaskUpdateStatus = updateOutOfOrderValue
)

// TaskUpdateReceipt gives the result of a decided request or the reason it closed
// without a decision (canceled, failed, or finished). A pending request has neither.
type TaskUpdateReceipt struct {
	Status TaskUpdateStatus
	Result any
	Reason *string
}

// TaskUpdateDelivery identifies a request by its receipt, not by fields in Input.
type TaskUpdateDelivery struct {
	Status      TaskUpdateStatus
	RequestID   string
	RequestedBy string
	Input       any
}

// TaskUpdateError reports a refused state publication, receive, or decision.
type TaskUpdateError struct{ Status TaskUpdateStatus }

func (err *TaskUpdateError) Error() string {
	return fmt.Sprintf(taskUpdateRefusalFormat, err.Status)
}

// GetTaskState returns nil when no live claim publishes state. A non-nil record
// with State equal to nil represents a published JSON null.
func (queue *Queue) GetTaskState(ctx context.Context, taskID string) (*PublishedTaskState, error) {
	if err := queue.compatibility.Assert(ctx); err != nil {
		return nil, err
	}
	return getTaskState(ctx, queue.executor, taskID)
}

// GetTaskState reads the current published state and revision without a replay cache.
func (handler *HandlerContext) GetTaskState() (*PublishedTaskState, error) {
	if err := handler.rejectOnFastTier(fastTierUpdatesFeature); err != nil {
		return nil, err
	}
	return getTaskState(handler.context, handler.executor, handler.Task.ID)
}

func getTaskState(ctx context.Context, executor Executor, taskID string) (*PublishedTaskState, error) {
	rows, err := executor.Query(ctx, protocolStatementRegistry[getTaskStateStatementName], taskID)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	revision, ok := integer(rows[0][rowRevisionField])
	value, present := rows[0][rowStateField]
	if len(rows) != 1 || !ok || revision < 0 || !present {
		return nil, errors.New(invalidDecisionResultMessage)
	}
	state, err := decodedJSON(value)
	if err != nil {
		return nil, err
	}
	return &PublishedTaskState{State: state, Revision: revision}, nil
}

// RequestTaskUpdate sends input to a versioned handler. Supply a stable request
// UUID and an actor from a trusted source. Reuse both and the input on a retry.
// A task can retain 64 receipts. Input, result, and state each permit 65,536 bytes.
func (queue *Queue) RequestTaskUpdate(ctx context.Context, taskID, handlerVersion, requestID, actor string, input any) (TaskUpdateStatus, error) {
	if !validHandlerVersion(handlerVersion) {
		return emptyString, errors.New(invalidHandlerVersionMessage)
	}
	encoded, err := json.Marshal(input)
	if err != nil {
		return emptyString, err
	}
	if err := queue.compatibility.Assert(ctx); err != nil {
		return emptyString, err
	}
	_, status, err := decisionRow(queue.executor.Query(ctx, protocolStatementRegistry[requestTaskUpdateStatementName],
		taskID, handlerVersion, requestID, actor, encoded))
	if err != nil {
		return emptyString, err
	}
	switch TaskUpdateStatus(status) {
	case TaskUpdatePending, TaskUpdateApplied, TaskUpdateRejected, TaskUpdateClosed, TaskUpdateConflict,
		TaskUpdateUnavailable, TaskUpdateInvalid, TaskUpdateFull, TaskUpdateStale, TaskUpdateLimitExceeded, TaskUpdateNotFound:
		return TaskUpdateStatus(status), nil
	default:
		return emptyString, errors.New(invalidDecisionResultMessage)
	}
}

// GetTaskUpdate returns nil for a missing receipt. Absence does not mean it is
// safe to send the request again.
func (queue *Queue) GetTaskUpdate(ctx context.Context, taskID, requestID string) (*TaskUpdateReceipt, error) {
	if err := queue.compatibility.Assert(ctx); err != nil {
		return nil, err
	}
	rows, err := queue.executor.Query(ctx, protocolStatementRegistry[getTaskUpdateStatementName], taskID, requestID)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	row, status, err := decisionRow(rows, nil)
	if err != nil {
		return nil, err
	}
	switch TaskUpdateStatus(status) {
	case TaskUpdatePending, TaskUpdateApplied, TaskUpdateRejected, TaskUpdateClosed:
	default:
		return nil, errors.New(invalidDecisionResultMessage)
	}
	reason, ok := optionalString(row[rowReasonField])
	if !ok {
		return nil, errors.New(invalidDecisionResultMessage)
	}
	result, err := decodedJSON(row[rowResultField])
	if err != nil {
		return nil, err
	}
	return &TaskUpdateReceipt{Status: TaskUpdateStatus(status), Result: result, Reason: reason}, nil
}

// PublishTaskState publishes initial on the first claim. Call it on each claim
// with the same initial JSON to keep the latest state and revision.
func (handler *HandlerContext) PublishTaskState(initial any) error {
	if err := handler.rejectOnFastTier(fastTierUpdatesFeature); err != nil {
		return err
	}
	encoded, err := json.Marshal(initial)
	if err != nil {
		return err
	}
	_, status, err := handler.fencedDecision(protocolStatementRegistry[publishTaskStateStatementName], encoded)
	if err != nil {
		return err
	}
	if status != updatePublishedValue {
		return &TaskUpdateError{Status: TaskUpdateStatus(status)}
	}
	return nil
}

// ReceiveUpdate receives one request or suspends the task. Return the suspension
// error to the worker. Reuse receiveID on replay and process only TaskUpdateDelivered.
// A replay of a decided request returns TaskUpdateApplied or TaskUpdateRejected.
func (handler *HandlerContext) ReceiveUpdate(receiveID string) (*TaskUpdateDelivery, error) {
	if err := handler.rejectOnFastTier(fastTierUpdatesFeature); err != nil {
		return nil, err
	}
	if err := validateExternalWaitName(receiveID, signalReceiveLabelValue); err != nil {
		return nil, err
	}
	row, status, err := handler.fencedDecision(protocolStatementRegistry[receiveTaskUpdateStatementName], receiveID)
	if err != nil {
		return nil, err
	}
	switch status {
	case externalWaitingValue:
		return nil, handler.suspendWait()
	case externalDeliveredValue, updateAppliedValue, updateRejectedValue:
	default:
		return nil, &TaskUpdateError{Status: TaskUpdateStatus(status)}
	}
	requestID, validID := uuidString(row[rowRequestIDField])
	actor, validActor := row[rowRequestedByField].(string)
	value, present := row[rowInputField]
	if !validID || !validActor || actor == emptyString || !present {
		return nil, errors.New(invalidDecisionResultMessage)
	}
	input, err := decodedJSON(value)
	if err != nil {
		return nil, err
	}
	return &TaskUpdateDelivery{Status: TaskUpdateStatus(status), RequestID: requestID, RequestedBy: actor, Input: input}, nil
}

// AcknowledgeUpdate records the result at the revision from GetTaskState.
// TaskUpdateApplied sets state (nil means JSON null) and advances the revision
// in the same transaction. TaskUpdateRejected requires nil and keeps the state.
func (handler *HandlerContext) AcknowledgeUpdate(
	receiveID, requestID string, revision int, decision TaskUpdateStatus, state, result any,
) error {
	if err := handler.rejectOnFastTier(fastTierUpdatesFeature); err != nil {
		return err
	}
	if err := validateExternalWaitName(receiveID, signalReceiveLabelValue); err != nil {
		return err
	}
	var encodedState any
	switch decision {
	case TaskUpdateApplied:
		encoded, err := json.Marshal(state)
		if err != nil {
			return err
		}
		encodedState = encoded
	case TaskUpdateRejected:
		if state != nil {
			return &TaskUpdateError{Status: TaskUpdateInvalid}
		}
	default:
		return &TaskUpdateError{Status: TaskUpdateInvalid}
	}
	encodedResult, err := json.Marshal(result)
	if err != nil {
		return err
	}
	_, status, err := handler.fencedDecision(protocolStatementRegistry[acknowledgeTaskUpdateStatementName],
		receiveID, requestID, revision, string(decision), encodedState, encodedResult)
	if err != nil {
		return err
	}
	if TaskUpdateStatus(status) != decision {
		return &TaskUpdateError{Status: TaskUpdateStatus(status)}
	}
	return nil
}
