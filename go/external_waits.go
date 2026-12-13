package workhorse

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	maximumExternalWaitTimeout = 7 * 24 * time.Hour
	maximumExternalWaitBytes   = 65_536
	maximumDeliveryKeyBytes    = 512
	maximumExternalActorRunes  = 200
)

// ExternalWaitOptions controls the PostgreSQL-owned deadline for a signal or human wait.
type ExternalWaitOptions struct {
	Timeout time.Duration
}

// ExternalWaitDelivery supplies idempotency and trusted attribution for an external value.
type ExternalWaitDelivery struct {
	IdempotencyKey string
	RequestedBy    string
}

// SignalDeliveryStatus is PostgreSQL's disposition for a signal delivery.
type SignalDeliveryStatus string

const (
	SignalDelivered        SignalDeliveryStatus = externalDeliveredValue
	SignalDuplicate        SignalDeliveryStatus = externalDuplicateValue
	SignalNotWaiting       SignalDeliveryStatus = externalNotWaitingValue
	SignalAlreadyDelivered SignalDeliveryStatus = externalAlreadyDeliveredValue
	SignalStale            SignalDeliveryStatus = durableStaleValue
	SignalNotFound         SignalDeliveryStatus = externalNotFoundValue
)

type InboxSignalStatus string

const (
	InboxSignalAccepted      InboxSignalStatus = inboxAcceptedValue
	InboxSignalDuplicate     InboxSignalStatus = externalDuplicateValue
	InboxSignalStale         InboxSignalStatus = durableStaleValue
	InboxSignalNotFound      InboxSignalStatus = externalNotFoundValue
	InboxSignalLimitExceeded InboxSignalStatus = durableLimitExceededValue
)

// SignalDeliveryResult contains the accepted or retained signal delivery.
type SignalDeliveryResult struct {
	Status      SignalDeliveryStatus
	TaskID      string
	Name        string
	Payload     any
	DeliveredAt *time.Time
	DeliveredBy string
}

// HumanWaitCompletionStatus is PostgreSQL's disposition for a human decision.
type HumanWaitCompletionStatus string

const (
	HumanWaitCompleted        HumanWaitCompletionStatus = externalCompletedValue
	HumanWaitDuplicate        HumanWaitCompletionStatus = externalDuplicateValue
	HumanWaitNotWaiting       HumanWaitCompletionStatus = externalNotWaitingValue
	HumanWaitAlreadyCompleted HumanWaitCompletionStatus = externalAlreadyCompletedValue
	HumanWaitStale            HumanWaitCompletionStatus = durableStaleValue
	HumanWaitNotFound         HumanWaitCompletionStatus = externalNotFoundValue
)

// HumanWaitCompletionResult contains the accepted or retained human decision.
type HumanWaitCompletionResult struct {
	Status      HumanWaitCompletionStatus
	TaskID      string
	Name        string
	Payload     any
	CompletedAt *time.Time
	CompletedBy string
}

// SignalWaitLeaseLostError identifies a signal wait rejected under a stale fence.
type SignalWaitLeaseLostError struct {
	TaskID   string
	WaitName string
}

func (err *SignalWaitLeaseLostError) Error() string {
	return fmt.Sprintf(signalWaitLeaseLostErrorFormat, err.WaitName, err.TaskID)
}

func (err *SignalWaitLeaseLostError) Unwrap() error { return ErrLeaseLost }

// SignalWaitConflictError identifies a signal name already waiting under another activation.
type SignalWaitConflictError struct {
	TaskID   string
	WaitName string
}

func (err *SignalWaitConflictError) Error() string {
	return fmt.Sprintf(signalWaitConflictErrorFormat, err.WaitName, err.TaskID)
}

type SignalReceiveConflictError struct {
	TaskID    string
	ReceiveID string
}

func (err *SignalReceiveConflictError) Error() string {
	return fmt.Sprintf(signalReceiveConflictErrorFormat, err.ReceiveID, err.TaskID)
}

// SignalWaitLimitExceededError identifies a task that owns the supported number of signal waits.
type SignalWaitLimitExceededError struct{ TaskID string }

func (err *SignalWaitLimitExceededError) Error() string {
	return fmt.Sprintf(signalWaitLimitExceededErrorFormat, err.TaskID)
}

// SignalIdempotencyConflictError identifies a retained key reused with another signal delivery.
type SignalIdempotencyConflictError struct {
	TaskID   string
	WaitName string
}

func (err *SignalIdempotencyConflictError) Error() string {
	return fmt.Sprintf(signalIdempotencyConflictFormat, err.WaitName, err.TaskID)
}

// HumanWaitLeaseLostError identifies a human wait rejected under a stale fence.
type HumanWaitLeaseLostError struct {
	TaskID   string
	WaitName string
}

func (err *HumanWaitLeaseLostError) Error() string {
	return fmt.Sprintf(humanWaitLeaseLostErrorFormat, err.WaitName, err.TaskID)
}

func (err *HumanWaitLeaseLostError) Unwrap() error { return ErrLeaseLost }

// HumanWaitAlreadyWaitingError identifies a human wait already owned by another activation.
type HumanWaitAlreadyWaitingError struct {
	TaskID   string
	WaitName string
}

func (err *HumanWaitAlreadyWaitingError) Error() string {
	return fmt.Sprintf(humanWaitAlreadyWaitingErrorFormat, err.WaitName, err.TaskID)
}

// HumanWaitLimitExceededError identifies a task that owns the supported number of human waits.
type HumanWaitLimitExceededError struct{ TaskID string }

func (err *HumanWaitLimitExceededError) Error() string {
	return fmt.Sprintf(humanWaitLimitExceededErrorFormat, err.TaskID)
}

// HumanWaitConflictError identifies a human wait name replayed with different context.
type HumanWaitConflictError struct {
	TaskID   string
	WaitName string
}

func (err *HumanWaitConflictError) Error() string {
	return fmt.Sprintf(humanWaitConflictErrorFormat, err.WaitName, err.TaskID)
}

// HumanWaitIdempotencyConflictError identifies a retained key reused with another decision.
type HumanWaitIdempotencyConflictError struct {
	TaskID   string
	WaitName string
}

func (err *HumanWaitIdempotencyConflictError) Error() string {
	return fmt.Sprintf(humanWaitIdempotencyConflictFormat, err.WaitName, err.TaskID)
}

type externalWaitCall struct {
	done chan struct{}
	// joiners counts the duplicate calls that joined this entry, for the internal tests only. The
	// lock of the call guards it, and no production code reads it.
	joiners int
	value   any
	err     error
}

type humanWaitCall struct {
	externalWaitCall
	context string
}

type signalCallKey struct {
	waitName  string
	receiveID string
}

type signalWaitCall struct {
	externalWaitCall
	name string
}

// WaitForSignal suspends the task until a named signal is delivered, then returns its JSON payload.
func (handler *HandlerContext) WaitForSignal(name string, options ...ExternalWaitOptions) (any, error) {
	return handler.signalWait(name, signalCallKey{waitName: name}, options)
}

func (handler *HandlerContext) ReceiveSignal(name, receiveID string, options ...ExternalWaitOptions) (any, error) {
	return handler.signalWait(name, signalCallKey{receiveID: receiveID}, options)
}

func (handler *HandlerContext) signalWait(name string, key signalCallKey, options []ExternalWaitOptions) (any, error) {
	if err := handler.rejectOnFastTier(fastTierSignalWaitsFeature); err != nil {
		return nil, err
	}
	timeoutMS, err := validateExternalWait(name, signalLabelValue, options)
	if err != nil {
		return nil, err
	}
	if key.waitName == emptyString {
		if err := validateExternalWaitName(key.receiveID, signalReceiveLabelValue); err != nil {
			return nil, err
		}
	}
	handler.signal.Lock()
	if handler.signals == nil {
		handler.signals = make(map[signalCallKey]*signalWaitCall)
	}
	if pending := handler.signals[key]; pending != nil {
		if pending.name != name {
			handler.signal.Unlock()
			return nil, &SignalReceiveConflictError{TaskID: handler.Task.ID, ReceiveID: key.receiveID}
		}
		pending.joiners++
		handler.signal.Unlock()
		select {
		case <-pending.done:
			return pending.value, pending.err
		case <-handler.context.Done():
			return nil, context.Cause(handler.context)
		}
	}
	pending := &signalWaitCall{externalWaitCall: externalWaitCall{done: make(chan struct{})}, name: name}
	handler.signals[key] = pending
	handler.signal.Unlock()

	// A panic still releases every duplicate and removes the in-flight entry. The duplicates
	// receive an error, and the panic continues to the worker.
	completed := false
	defer func() {
		if !completed {
			pending.value, pending.err = nil, fmt.Errorf(durableCallPanickedFormat, signalLabelValue, name)
		}
		handler.signal.Lock()
		delete(handler.signals, key)
		close(pending.done)
		handler.signal.Unlock()
	}()
	pending.value, pending.err = handler.runSignalWait(name, key.receiveID, timeoutMS)
	completed = true
	return pending.value, pending.err
}

func (handler *HandlerContext) runSignalWait(name, receiveID string, timeoutMS *int64) (any, error) {
	if err := context.Cause(handler.context); err != nil {
		return nil, err
	}
	var timeoutArgument any
	if timeoutMS != nil {
		timeoutArgument = *timeoutMS
	}
	statement := protocolStatementRegistry[waitForSignalStatementName]
	arguments := []any{handler.Task.ID, handler.workerID, handler.Task.FenceToken, name}
	if receiveID != emptyString {
		statement = protocolStatementRegistry[receiveSignalStatementName]
		arguments = append(arguments, receiveID)
	}
	rows, err := queryFencedWrite(handler.context, handler.executor, statement, append(arguments, timeoutArgument)...)
	if err != nil {
		return nil, err
	}
	if len(rows) != 1 {
		return nil, errors.New(invalidSignalWaitResultMessage)
	}
	switch status, _ := rows[0][rowStatusField].(string); status {
	case externalDeliveredValue:
		return decodedJSON(rows[0][rowPayloadField])
	case externalWaitingValue:
		handler.suspended.Store(true)
		handler.cancel(errDurableWaitSuspension)
		return nil, errDurableWaitSuspension
	case durableStaleValue:
		return nil, &SignalWaitLeaseLostError{TaskID: handler.Task.ID, WaitName: name}
	case externalAlreadyWaitingValue:
		return nil, &SignalWaitConflictError{TaskID: handler.Task.ID, WaitName: name}
	case durableConflictValue:
		return nil, &SignalReceiveConflictError{TaskID: handler.Task.ID, ReceiveID: receiveID}
	case durableLimitExceededValue:
		return nil, &SignalWaitLimitExceededError{TaskID: handler.Task.ID}
	default:
		return nil, fmt.Errorf(unknownSignalWaitStatusFormat, status)
	}
}

// WaitForHuman suspends the task until a named decision is completed, then returns its JSON result.
func (handler *HandlerContext) WaitForHuman(
	name string,
	waitContext any,
	options ...ExternalWaitOptions,
) (any, error) {
	if err := handler.rejectOnFastTier(fastTierHumanWaitsFeature); err != nil {
		return nil, err
	}
	timeoutMS, err := validateExternalWait(name, humanWaitLabelValue, options)
	if err != nil {
		return nil, err
	}
	encodedContext, err := encodeExternalWaitValue(waitContext, humanWaitContextLabelValue)
	if err != nil {
		return nil, err
	}
	canonicalContext := string(encodedContext)
	handler.human.Lock()
	if handler.humanWaits == nil {
		handler.humanWaits = make(map[string]*humanWaitCall)
	}
	if pending := handler.humanWaits[name]; pending != nil {
		if pending.context != canonicalContext {
			handler.human.Unlock()
			return nil, &HumanWaitConflictError{TaskID: handler.Task.ID, WaitName: name}
		}
		pending.joiners++
		handler.human.Unlock()
		select {
		case <-pending.done:
			return pending.value, pending.err
		case <-handler.context.Done():
			return nil, context.Cause(handler.context)
		}
	}
	pending := &humanWaitCall{
		externalWaitCall: externalWaitCall{done: make(chan struct{})},
		context:          canonicalContext,
	}
	handler.humanWaits[name] = pending
	handler.human.Unlock()

	// A panic still releases every duplicate and removes the in-flight entry. The duplicates
	// receive an error, and the panic continues to the worker.
	completed := false
	defer func() {
		if !completed {
			pending.value, pending.err = nil, fmt.Errorf(durableCallPanickedFormat, humanWaitLabelValue, name)
		}
		handler.human.Lock()
		delete(handler.humanWaits, name)
		close(pending.done)
		handler.human.Unlock()
	}()
	pending.value, pending.err = handler.runHumanWait(name, encodedContext, timeoutMS)
	completed = true
	return pending.value, pending.err
}

func (handler *HandlerContext) runHumanWait(name string, waitContext []byte, timeoutMS *int64) (any, error) {
	if err := context.Cause(handler.context); err != nil {
		return nil, err
	}
	var timeoutArgument any
	if timeoutMS != nil {
		timeoutArgument = *timeoutMS
	}
	rows, err := queryFencedWrite(
		handler.context,
		handler.executor,
		protocolStatementRegistry[waitForHumanStatementName],
		handler.Task.ID,
		handler.workerID,
		handler.Task.FenceToken,
		name,
		waitContext,
		timeoutArgument,
	)
	if err != nil {
		return nil, err
	}
	if len(rows) != 1 {
		return nil, errors.New(invalidHumanWaitResultMessage)
	}
	switch status, _ := rows[0][rowStatusField].(string); status {
	case externalCompletedValue:
		return decodedJSON(rows[0][rowResultField])
	case externalWaitingValue:
		handler.suspended.Store(true)
		handler.cancel(errDurableWaitSuspension)
		return nil, errDurableWaitSuspension
	case durableStaleValue:
		return nil, &HumanWaitLeaseLostError{TaskID: handler.Task.ID, WaitName: name}
	case externalAlreadyWaitingValue:
		return nil, &HumanWaitAlreadyWaitingError{TaskID: handler.Task.ID, WaitName: name}
	case durableLimitExceededValue:
		return nil, &HumanWaitLimitExceededError{TaskID: handler.Task.ID}
	case durableConflictValue:
		return nil, &HumanWaitConflictError{TaskID: handler.Task.ID, WaitName: name}
	default:
		return nil, fmt.Errorf(unknownHumanWaitStatusFormat, status)
	}
}

// SendSignal delivers one idempotent JSON payload to a named signal wait.
func (queue *Queue) SendSignal(
	ctx context.Context,
	taskID string,
	name string,
	payload any,
	delivery ExternalWaitDelivery,
) (SignalDeliveryResult, error) {
	row, status, err := queue.deliverSignal(ctx, taskID, name, payload, delivery, emptyString)
	if err != nil {
		return SignalDeliveryResult{}, err
	}
	result := SignalDeliveryResult{Status: SignalDeliveryStatus(status), TaskID: taskID, Name: name}
	switch result.Status {
	case SignalDelivered, SignalDuplicate, SignalNotWaiting, SignalAlreadyDelivered, SignalStale, SignalNotFound:
	default:
		return SignalDeliveryResult{}, fmt.Errorf(unknownSignalDeliveryStatusFormat, status)
	}
	queue.logSignalProcessed(ctx, taskID, name, status)
	result.Payload, err = decodedJSON(row[rowPayloadField])
	if err != nil {
		return SignalDeliveryResult{}, err
	}
	if deliveredAt, ok := row[rowDeliveredAtField].(time.Time); ok {
		result.DeliveredAt = &deliveredAt
	}
	if deliveredBy, ok := row[rowDeliveredByField].(string); ok {
		result.DeliveredBy = deliveredBy
	}
	return result, nil
}

func (queue *Queue) SendInboxSignal(
	ctx context.Context,
	taskID string,
	name string,
	payload any,
	delivery ExternalWaitDelivery,
	expectedHandlerVersion string,
) (InboxSignalStatus, error) {
	if !validHandlerVersion(expectedHandlerVersion) {
		return emptyString, errors.New(invalidHandlerVersionMessage)
	}
	_, status, err := queue.deliverSignal(ctx, taskID, name, payload, delivery, expectedHandlerVersion)
	if err != nil {
		return emptyString, err
	}
	switch InboxSignalStatus(status) {
	case InboxSignalAccepted, InboxSignalDuplicate, InboxSignalStale, InboxSignalNotFound, InboxSignalLimitExceeded:
		queue.logSignalProcessed(ctx, taskID, name, status)
		return InboxSignalStatus(status), nil
	default:
		return emptyString, fmt.Errorf(unknownSignalDeliveryStatusFormat, status)
	}
}

func (queue *Queue) deliverSignal(
	ctx context.Context,
	taskID, name string,
	payload any,
	delivery ExternalWaitDelivery,
	expectedHandlerVersion string,
) (Row, string, error) {
	if err := validateExternalWaitName(name, signalLabelValue); err != nil {
		return nil, emptyString, err
	}
	if err := validateExternalWaitDelivery(delivery, signalLabelValue); err != nil {
		return nil, emptyString, err
	}
	encoded, err := encodeExternalWaitValue(payload, signalPayloadLabelValue)
	if err != nil {
		return nil, emptyString, err
	}
	if err := queue.compatibility.Assert(ctx); err != nil {
		return nil, emptyString, err
	}
	statement := protocolStatementRegistry[sendSignalStatementName]
	arguments := []any{taskID, name, encoded, delivery.IdempotencyKey, delivery.RequestedBy}
	if expectedHandlerVersion != emptyString {
		statement = protocolStatementRegistry[sendInboxSignalStatementName]
		arguments = append(arguments, expectedHandlerVersion)
	}
	rows, err := queue.executor.Query(ctx, statement, arguments...)
	if err != nil {
		return nil, emptyString, err
	}
	if len(rows) != 1 {
		return nil, emptyString, errors.New(invalidSignalDeliveryResultMessage)
	}
	status, _ := rows[0][rowStatusField].(string)
	if status == durableConflictValue {
		return nil, emptyString, &SignalIdempotencyConflictError{TaskID: taskID, WaitName: name}
	}
	return rows[0], status, nil
}

func (queue *Queue) logSignalProcessed(ctx context.Context, taskID, name, status string) {
	logWorkerEvent(ctx, sdkLogger(queue.logger), slog.LevelInfo, signalProcessedEvent, signalProcessedLogMessage,
		func() []any {
			return []any{
				slog.String(taskIDAttribute, taskID),
				slog.String(signalNameAttribute, name),
				slog.String(signalStatusAttribute, status),
			}
		})
}

// CompleteHumanWait supplies one idempotent JSON result to a named human wait.
func (queue *Queue) CompleteHumanWait(
	ctx context.Context,
	taskID string,
	name string,
	result any,
	delivery ExternalWaitDelivery,
) (HumanWaitCompletionResult, error) {
	if err := validateExternalWaitName(name, humanWaitLabelValue); err != nil {
		return HumanWaitCompletionResult{}, err
	}
	if err := validateExternalWaitDelivery(delivery, humanWaitLabelValue); err != nil {
		return HumanWaitCompletionResult{}, err
	}
	encoded, err := encodeExternalWaitValue(result, humanWaitResultLabelValue)
	if err != nil {
		return HumanWaitCompletionResult{}, err
	}
	if err := queue.compatibility.Assert(ctx); err != nil {
		return HumanWaitCompletionResult{}, err
	}
	rows, err := queue.executor.Query(
		ctx,
		protocolStatementRegistry[completeHumanWaitStatementName],
		taskID,
		name,
		encoded,
		delivery.IdempotencyKey,
		delivery.RequestedBy,
	)
	if err != nil {
		return HumanWaitCompletionResult{}, err
	}
	if len(rows) != 1 {
		return HumanWaitCompletionResult{}, errors.New(invalidHumanCompletionResultMessage)
	}
	status, _ := rows[0][rowStatusField].(string)
	if status == durableConflictValue {
		return HumanWaitCompletionResult{}, &HumanWaitIdempotencyConflictError{TaskID: taskID, WaitName: name}
	}
	completion := HumanWaitCompletionResult{
		Status: HumanWaitCompletionStatus(status), TaskID: taskID, Name: name,
	}
	switch completion.Status {
	case HumanWaitCompleted, HumanWaitDuplicate, HumanWaitNotWaiting,
		HumanWaitAlreadyCompleted, HumanWaitStale, HumanWaitNotFound:
	default:
		return HumanWaitCompletionResult{}, fmt.Errorf(unknownHumanCompletionStatusFormat, status)
	}
	logWorkerEvent(ctx, sdkLogger(queue.logger), slog.LevelInfo, humanWaitProcessedEvent,
		humanWaitProcessedLogMessage, func() []any {
			return []any{
				slog.String(taskIDAttribute, taskID),
				slog.String(humanWaitNameAttribute, name),
				slog.String(humanWaitStatusAttribute, status),
			}
		})
	completion.Payload, err = decodedJSON(rows[0][rowResultField])
	if err != nil {
		return HumanWaitCompletionResult{}, err
	}
	if completedAt, ok := rows[0][rowCompletedAtField].(time.Time); ok {
		completion.CompletedAt = &completedAt
	}
	if completedBy, ok := rows[0][rowCompletedByField].(string); ok {
		completion.CompletedBy = completedBy
	}
	return completion, nil
}

func validateExternalWait(name, label string, options []ExternalWaitOptions) (*int64, error) {
	if err := validateExternalWaitName(name, label); err != nil {
		return nil, err
	}
	if len(options) > 1 {
		return nil, errors.New(externalWaitOptionsCountMessage)
	}
	if len(options) == 0 || options[0].Timeout == 0 {
		return nil, nil
	}
	timeout := options[0].Timeout
	if timeout < time.Millisecond || timeout > maximumExternalWaitTimeout || timeout%time.Millisecond != 0 {
		return nil, fmt.Errorf(externalWaitTimeoutRangeMessage, time.Millisecond, maximumExternalWaitTimeout)
	}
	timeoutMS := int64(timeout / time.Millisecond)
	return &timeoutMS, nil
}

func validateExternalWaitName(name, label string) error {
	if strings.TrimSpace(name) != name || utf8.RuneCountInString(name) < 1 || utf8.RuneCountInString(name) > 200 {
		return fmt.Errorf(externalWaitNameRangeFormat, label)
	}
	return nil
}

func validateExternalWaitDelivery(delivery ExternalWaitDelivery, label string) error {
	if len(delivery.IdempotencyKey) < 1 || len(delivery.IdempotencyKey) > maximumDeliveryKeyBytes {
		return fmt.Errorf(externalWaitDeliveryKeyRangeFormat, label)
	}
	actorRunes := utf8.RuneCountInString(delivery.RequestedBy)
	if actorRunes < 1 || actorRunes > maximumExternalActorRunes {
		return fmt.Errorf(externalWaitActorRangeFormat, label)
	}
	return nil
}

// encodeExternalWaitValue encodes a signal or human wait value and refuses it before any statement
// when PostgreSQL would. PostgreSQL bounds the value with octet_length(value::jsonb::text). That
// text puts a space after each ':' and ',', so it can be longer than the compact encoding. The
// client measures the same text. Without exponent notation that text is at most twice as long as
// the compact encoding, so most values skip the exact measure. A value nested deeper than the
// decoder accepts is measured from its tokens instead.
func encodeExternalWaitValue(value any, label string) ([]byte, error) {
	encoded, err := json.Marshal(value)
	if err != nil {
		return nil, err
	}
	if len(encoded)*2 <= maximumExternalWaitBytes && !hasExponentNumber(encoded) {
		return encoded, nil
	}
	var actual int
	var decoded any
	if err := decodeContractJSON(encoded, &decoded); err == nil {
		actual = jsonbTextBytes(decoded)
	} else {
		actual = scannedJSONBTextBytes(encoded)
	}
	if actual > maximumExternalWaitBytes {
		return nil, fmt.Errorf(externalWaitValueSizeFormat, label)
	}
	return encoded, nil
}
