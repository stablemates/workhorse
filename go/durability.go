package workhorse

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

const maximumWaitDuration = 365 * 24 * time.Hour

var errDurableWaitSuspension = errors.New(durableWaitSuspensionMessage)

// CheckpointLeaseLostError identifies a checkpoint rejected under a stale fence.
type CheckpointLeaseLostError struct {
	TaskID         string
	CheckpointName string
}

func (err *CheckpointLeaseLostError) Error() string {
	return fmt.Sprintf(checkpointLeaseLostErrorFormat, err.CheckpointName, err.TaskID)
}

func (err *CheckpointLeaseLostError) Unwrap() error { return ErrLeaseLost }

// CheckpointConflictError identifies an immutable checkpoint name reused with another value.
type CheckpointConflictError struct {
	TaskID         string
	CheckpointName string
}

func (err *CheckpointConflictError) Error() string {
	return fmt.Sprintf(checkpointConflictErrorFormat, err.CheckpointName, err.TaskID)
}

// CheckpointInputConflictError identifies a checkpoint name stored with the fingerprint of a
// different input (ADR 0098). The stored value is the result of another input, so the worker fails
// the task at once and keeps the current attempt.
type CheckpointInputConflictError struct {
	TaskID               string
	CheckpointName       string
	StoredFingerprint    string
	RequestedFingerprint string
}

func (err *CheckpointInputConflictError) Error() string {
	return fmt.Sprintf(checkpointInputConflictErrorFormat, err.CheckpointName, err.TaskID)
}

// CheckpointValueSizeLimitError reports a checkpoint value that PostgreSQL cannot store, because
// its jsonb text is above the checkpoint limit. The operation of the checkpoint already ran, and a
// retry would run it again with its effects, so the worker fails the task without a retry
// (SM-1982).
type CheckpointValueSizeLimitError struct {
	TaskID         string
	CheckpointName string
	ActualBytes    int
	MaxBytes       int
}

func (err *CheckpointValueSizeLimitError) Error() string {
	return fmt.Sprintf(checkpointValueSizeLimitErrorFormat, err.CheckpointName, err.TaskID, err.ActualBytes, err.MaxBytes)
}

// CheckpointOptions configures one Checkpoint call.
type CheckpointOptions struct {
	// Input is the input of the checkpoint operation. If Input is not nil, the checkpoint stores the
	// fingerprint of the input with its value, as CheckpointInputFingerprint computes it. A nil
	// Input gives no input. Use json.RawMessage("null") for the JSON input null.
	Input any
}

// WaitLeaseLostError identifies a durable wait rejected under a stale fence.
type WaitLeaseLostError struct {
	TaskID   string
	WaitName string
}

func (err *WaitLeaseLostError) Error() string {
	return fmt.Sprintf(waitLeaseLostErrorFormat, err.WaitName, err.TaskID)
}

func (err *WaitLeaseLostError) Unwrap() error { return ErrLeaseLost }

// WaitConflictError identifies a durable wait name reused with another target.
type WaitConflictError struct {
	TaskID   string
	WaitName string
}

func (err *WaitConflictError) Error() string {
	return fmt.Sprintf(waitConflictErrorFormat, err.WaitName, err.TaskID)
}

type ContinuationLimitExceededError struct{ TaskID string }

func (err *ContinuationLimitExceededError) Error() string {
	return fmt.Sprintf(continuationLimitErrorFormat, err.TaskID)
}

// WaitLimitExceededError identifies a task that already owns the supported number of waits.
type WaitLimitExceededError struct{ TaskID string }

func (err *WaitLimitExceededError) Error() string {
	return fmt.Sprintf(waitLimitExceededErrorFormat, err.TaskID)
}

// TaskProgress is the latest mutable progress projection for a stable task identity.
type TaskProgress struct {
	TaskID     string
	Value      any
	Revision   int64
	Attempt    int
	FenceToken int64
	WorkerID   string
	CreatedAt  time.Time
	UpdatedAt  time.Time
}

// ProgressLeaseLostError identifies a progress write rejected under a stale fence.
type ProgressLeaseLostError struct{ TaskID string }

func (err *ProgressLeaseLostError) Error() string {
	return fmt.Sprintf(progressLeaseLostErrorFormat, err.TaskID)
}

func (err *ProgressLeaseLostError) Unwrap() error { return ErrLeaseLost }

// ProgressRateLimitError reports when this ownership generation may next change progress.
type ProgressRateLimitError struct {
	TaskID     string
	RetryAfter time.Duration
}

func (err *ProgressRateLimitError) Error() string {
	return fmt.Sprintf(progressRateLimitErrorFormat, err.TaskID, err.RetryAfter)
}

type checkpointCall struct {
	done        chan struct{}
	fingerprint *string
	permitted   bool
	retrying    bool
	// joiners counts the duplicate calls that found this entry, for the internal tests only.
	// HandlerContext.checkpoint guards it, and no production code reads it.
	joiners int
	value   any
	err     error
}

type waitCall struct {
	done chan struct{}
	// target is the wait target of the first call, so a concurrent duplicate with another target
	// gets a WaitConflictError, as PostgreSQL gives for a stored wait.
	target waitTarget
	// joiners counts the duplicate calls that joined this entry, for the internal tests only. The
	// lock of the call guards it, and no production code reads it.
	joiners int
	err     error
}

type waitRequest struct {
	durationMS *int64
	wakeAt     *time.Time
}

// waitTarget is the mode and the millisecond target of one wait request.
type waitTarget struct {
	wakeAt   bool
	targetMS int64
}

func (request waitRequest) target() waitTarget {
	if request.wakeAt != nil {
		return waitTarget{wakeAt: true, targetMS: request.wakeAt.UnixMilli()}
	}
	return waitTarget{targetMS: *request.durationMS}
}

// HandlerContext exposes fenced durable operations for one claimed handler activation.
type HandlerContext struct {
	Task ClaimedTask

	context       context.Context
	cancel        context.CancelCauseFunc
	executor      Executor
	contracts     *contractCache
	compatibility *CachedCompatibilityCheck
	workerID      string
	// logger receives the durable records of the activation. It is the logger of the worker.
	logger             *slog.Logger
	checkpoint         sync.Mutex
	checkpoints        map[string]*checkpointCall
	compensationInputs map[string]string
	batch              bool
	permits            permitGate
	wait               sync.Mutex
	waits              map[string]*waitCall
	progress           sync.Mutex
	progressRead       bool
	progressValue      *TaskProgress
	progressError      error
	signal             sync.Mutex
	signals            map[signalCallKey]*signalWaitCall
	human              sync.Mutex
	humanWaits         map[string]*humanWaitCall
	child              sync.Mutex
	children           map[childCallKey]*childCall
	suspended          atomic.Bool
	continued          atomic.Bool
	// taskGroup guards the group read and the member-add queue of this activation.
	taskGroup      sync.Mutex
	taskGroupRead  bool
	taskGroupLink  *TaskGroupLink
	taskGroupQueue *Queue
	// returned holds the cancellation cause of the handler context when the handler returned. A
	// batch member records it when the batch handler returns (ADR 0117).
	returned atomic.Pointer[returnedCause]
}

// logDurableEvent writes one record of a durable operation of this activation, with the task and
// worker identity plus attributes. It never writes the stored value.
func (handler *HandlerContext) logDurableEvent(level slog.Level, event, message string, attributes ...slog.Attr) {
	if handler.logger == nil {
		return
	}
	logWorkerEvent(handler.context, handler.logger, level, event, message, func() []any {
		values := taskLogAttributes(handler.Task, handler.workerID)
		for _, attribute := range attributes {
			values = append(values, attribute)
		}
		return values
	})
}

// returnedCause is the cancellation cause of a handler context when its handler returned.
type returnedCause struct{ cause error }

// markReturned records the cancellation cause of the handler context. Only the first call counts.
func (durability *HandlerContext) markReturned() {
	durability.returned.CompareAndSwap(nil, &returnedCause{cause: context.Cause(durability.context)})
}

// causeAtReturn records the return of the handler and gives the first recorded cause.
func (durability *HandlerContext) causeAtReturn() error {
	durability.markReturned()
	return durability.returned.Load().cause
}

// GetProgress returns the latest progress observed by this handler activation.
func (handler *HandlerContext) GetProgress() (*TaskProgress, error) {
	handler.progress.Lock()
	defer handler.progress.Unlock()
	if handler.progressRead {
		return handler.progressValue, handler.progressError
	}
	handler.progressRead = true
	rows, err := handler.executor.Query(
		handler.context,
		internalStatementRegistry[listProgressStatementName],
		handler.Task.ID,
	)
	if err != nil {
		handler.progressError = err
		return nil, err
	}
	if len(rows) > 1 {
		handler.progressError = errors.New(invalidProgressResultMessage)
		return nil, handler.progressError
	}
	if len(rows) == 0 {
		return nil, nil
	}
	handler.progressValue, handler.progressError = progressRecord(handler.Task.ID, rows[0])
	return handler.progressValue, handler.progressError
}

// rejectOnFastTier refuses a durable feature for a fast-tier task before any round trip. A fast
// task keeps no state beyond its runtime row, so PostgreSQL has nowhere to store the feature.
func (handler *HandlerContext) rejectOnFastTier(feature string) error {
	if !handler.Task.fastTier {
		return nil
	}
	return &FastTierUnsupportedError{Queue: handler.Task.Queue, Feature: feature}
}

func (handler *HandlerContext) ContinueAsNew(payload any) error {
	if err := handler.rejectOnFastTier(fastTierContinuationFeature); err != nil {
		return err
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	handler.checkpoint.Lock()
	if handler.permits.turn == nil {
		handler.permits.turn = make(chan struct{}, 1)
		handler.permits.failed = make(chan struct{})
	}
	turn := handler.permits.turn
	handler.checkpoint.Unlock()
	select {
	case turn <- struct{}{}:
		defer func() { <-turn }()
	default:
		return errors.New(continuationBusyMessage)
	}
	if err := handler.admissionCause(); err != nil {
		return err
	}
	if handler.permits.pending() != nil {
		return errors.New(continuationBusyMessage)
	}
	rows, err := queryFencedWrite(handler.context, handler.executor, protocolStatementRegistry[continueAsNewStatementName],
		handler.Task.ID, handler.workerID, handler.Task.FenceToken, encoded)
	if err != nil {
		return err
	}
	if len(rows) != 1 {
		return errors.New(invalidContinuationResultMessage)
	}
	switch status := rows[0][rowStatusField]; status {
	case durableStaleValue:
		return ErrLeaseLost
	case durableLimitExceededValue:
		return &ContinuationLimitExceededError{TaskID: handler.Task.ID}
	case continuationContinuedValue, continuationReplayedValue:
		handler.continued.Store(true)
		handler.suspended.Store(true)
		handler.cancel(errDurableWaitSuspension)
		return errDurableWaitSuspension
	default:
		return fmt.Errorf(continuationRefusalFormat, status)
	}
}

func (handler *HandlerContext) Cooldown(budgetName string, delay time.Duration) (*time.Time, error) {
	if err := handler.rejectOnFastTier(fastTierCooldownFeature); err != nil {
		return nil, err
	}
	if len(budgetName) < 1 || len(budgetName) > maxNameBytes || !utf8.ValidString(budgetName) || strings.ContainsRune(budgetName, 0) {
		return nil, errors.New(invalidCooldownBudgetMessage)
	}
	delayMS := delay.Round(time.Millisecond).Milliseconds()
	if delayMS < 1 || delayMS > 86_400_000 {
		return nil, errors.New(invalidCooldownDelayMessage)
	}
	if err := context.Cause(handler.context); err != nil {
		return nil, err
	}
	rows, err := queryFencedWrite(
		handler.context, handler.executor, protocolStatementRegistry[cooldownStatementName],
		handler.Task.ID, handler.workerID, handler.Task.FenceToken, budgetName, delayMS,
	)
	if err != nil {
		return nil, err
	}
	if len(rows) != 1 {
		return nil, errors.New(invalidCooldownResultMessage)
	}
	switch rows[0][rowStatusField] {
	case durableStaleValue:
		return nil, ErrLeaseLost
	case cooldownNotConfiguredValue:
		if until, ok := rows[0][rowCooldownUntilField]; ok && until == nil {
			return nil, nil
		}
	case cooldownAppliedValue:
		if until, ok := rows[0][rowCooldownUntilField].(time.Time); ok {
			return &until, nil
		}
	}
	return nil, errors.New(invalidCooldownResultMessage)
}

// SetProgress replaces the latest progress under this handler's fenced lease.
func (handler *HandlerContext) SetProgress(value any) (*TaskProgress, error) {
	if err := handler.rejectOnFastTier(fastTierProgressFeature); err != nil {
		return nil, err
	}
	encoded, err := json.Marshal(value)
	if err != nil {
		return nil, err
	}
	handler.progress.Lock()
	defer handler.progress.Unlock()
	if err := context.Cause(handler.context); err != nil {
		return nil, err
	}
	rows, err := queryFencedWrite(
		handler.context,
		handler.executor,
		protocolStatementRegistry[updateProgressStatementName],
		handler.Task.ID,
		handler.workerID,
		handler.Task.FenceToken,
		encoded,
	)
	if err != nil {
		return nil, err
	}
	if len(rows) != 1 {
		return nil, errors.New(invalidProgressResultMessage)
	}
	status, _ := rows[0][rowStatusField].(string)
	switch status {
	case progressUpdatedValue, progressUnchangedValue:
		handler.logDurableEvent(slog.LevelDebug, progressUpdatedEvent, progressUpdatedLogMessage,
			slog.String(progressStatusAttribute, status))
		progress, err := progressRecord(handler.Task.ID, rows[0])
		if err != nil {
			return nil, err
		}
		handler.progressRead = true
		handler.progressValue = progress
		handler.progressError = nil
		return progress, nil
	case durableStaleValue:
		return nil, &ProgressLeaseLostError{TaskID: handler.Task.ID}
	case progressRateLimitedValue:
		retryAfterMS, ok := progressInt64(rows[0][rowRetryAfterMSField])
		if !ok {
			return nil, errors.New(invalidProgressResultMessage)
		}
		return nil, &ProgressRateLimitError{
			TaskID: handler.Task.ID, RetryAfter: time.Duration(retryAfterMS) * time.Millisecond,
		}
	default:
		return nil, fmt.Errorf(unknownProgressStatusFormat, status)
	}
}

func progressRecord(taskID string, row Row) (*TaskProgress, error) {
	value, err := decodedJSON(row[rowProgressValueField])
	if err != nil {
		return nil, err
	}
	revision, revisionOK := progressInt64(row[rowRevisionField])
	attempt, attemptOK := integer(row[rowAttemptField])
	fenceToken, fenceOK := progressInt64(row[rowFenceTokenField])
	workerID, workerOK := row[rowWorkerIDField].(string)
	createdAt, createdOK := row[rowCreatedAtField].(time.Time)
	updatedAt, updatedOK := row[rowUpdatedAtField].(time.Time)
	if !revisionOK || !attemptOK || !fenceOK || !workerOK || !createdOK || !updatedOK {
		return nil, errors.New(invalidProgressResultMessage)
	}
	return &TaskProgress{
		TaskID: taskID, Value: value, Revision: revision, Attempt: attempt,
		FenceToken: fenceToken, WorkerID: workerID, CreatedAt: createdAt, UpdatedAt: updatedAt,
	}, nil
}

func progressInt64(value any) (int64, bool) {
	if text, ok := value.(string); ok {
		parsed, err := strconv.ParseInt(text, 10, 64)
		return parsed, err == nil
	}
	return int64Value(value)
}

// Checkpoint returns the stored value for name, or runs and immutably saves operation once.
//
// With CheckpointOptions.Input, the checkpoint also stores the fingerprint of the input (ADR 0098).
// If the stored checkpoint, or an overlapping call with the same name, has the fingerprint of a
// different input, the call returns CheckpointInputConflictError and operation does not run. If
// either side has no input, the call compares nothing.
func (handler *HandlerContext) Checkpoint(
	name string,
	operation func() (any, error),
	options ...CheckpointOptions,
) (any, error) {
	return handler.checkpointOnce(name, operation, nil, options)
}

func (handler *HandlerContext) checkpointOnce(
	name string, operation func() (any, error), permit *permitRequest, options []CheckpointOptions,
) (any, error) {
	if err := handler.rejectOnFastTier(fastTierCheckpointsFeature); err != nil {
		return nil, err
	}
	if err := validateDurableName(name, durableCheckpointKindValue); err != nil {
		return nil, err
	}
	if operation == nil {
		return nil, errors.New(nilCheckpointOperationMessage)
	}
	fingerprint, err := checkpointFingerprint(options)
	if err != nil {
		return nil, err
	}
	return handler.checkpointWithFingerprint(name, operation, fingerprint, permit, nil)
}

func (handler *HandlerContext) checkpointWithFingerprint(
	name string, operation func() (any, error), fingerprint *string, permit *permitRequest, retry *checkpointRetryPolicy,
) (any, error) {
	handler.checkpoint.Lock()
	if registered, ok := handler.compensationInputs[name]; ok && retry == nil && (fingerprint == nil || *fingerprint != registered) {
		handler.checkpoint.Unlock()
		if fingerprint == nil {
			fingerprint = new(string)
		}
		return nil, handler.checkInput(name, &registered, fingerprint)
	}
	if permit != nil {
		if err := handler.admissionCause(); err != nil {
			handler.checkpoint.Unlock()
			return nil, err
		}
		if handler.permits.turn == nil {
			handler.permits.turn = make(chan struct{}, 1)
			handler.permits.failed = make(chan struct{})
		}
	}
	if handler.checkpoints == nil {
		handler.checkpoints = make(map[string]*checkpointCall)
	}
	if pending := handler.checkpoints[name]; pending != nil {
		if pending.retrying || retry != nil {
			handler.checkpoint.Unlock()
			return nil, &CheckpointRetryError{CheckpointName: name, Status: retryInFlightValue}
		}
		pending.joiners++
		var failed <-chan struct{}
		if permit != nil || pending.permitted {
			failed = handler.permits.failed
		}
		handler.checkpoint.Unlock()
		if err := handler.checkInput(name, pending.fingerprint, fingerprint); err != nil {
			return nil, err
		}
		// The initiator runs application code that may ignore cancellation, so a duplicate stops
		// waiting for it once the handler context ends.
		select {
		case <-pending.done:
		case <-failed:
		case <-handler.context.Done():
			if failed == nil {
				return nil, context.Cause(handler.context)
			}
		}
		if failed != nil {
			if err := handler.admissionCause(); err != nil {
				return nil, err
			}
		}
		return pending.value, pending.err
	}
	pending := &checkpointCall{done: make(chan struct{}), fingerprint: fingerprint, permitted: permit != nil, retrying: retry != nil}
	handler.checkpoints[name] = pending
	handler.checkpoint.Unlock()

	// A panic in the operation still releases every duplicate and removes the in-flight entry.
	// The duplicates receive an error, never the nil result of an operation that did not finish,
	// and the panic continues to the worker, which records it as the task failure.
	completed := false
	defer func() {
		if !completed {
			pending.value, pending.err = nil, fmt.Errorf(checkpointOperationPanickedFormat, name)
		}
		handler.checkpoint.Lock()
		delete(handler.checkpoints, name)
		close(pending.done)
		handler.checkpoint.Unlock()
	}()
	switch {
	case retry != nil:
		pending.value, pending.err = handler.runRetryCheckpoint(name, *fingerprint, *retry, operation)
	case permit != nil:
		pending.value, pending.err = handler.runPermittedCheckpoint(name, fingerprint, operation, *permit)
	default:
		pending.value, pending.err = handler.runCheckpoint(name, fingerprint, operation)
	}
	completed = true
	return pending.value, pending.err
}

// checkpointFingerprint returns the input fingerprint of one Checkpoint call, or nil without an
// input.
func checkpointFingerprint(options []CheckpointOptions) (*string, error) {
	if len(options) > 1 {
		return nil, errors.New(checkpointOptionsCountMessage)
	}
	if len(options) == 0 || options[0].Input == nil {
		return nil, nil
	}
	fingerprint, err := CheckpointInputFingerprint(options[0].Input)
	if err != nil {
		return nil, err
	}
	return &fingerprint, nil
}

// checkInput compares two input fingerprints. Inputs are compared only when both sides carry a
// fingerprint, so a handler that adds or removes an input keeps the stored result.
func (handler *HandlerContext) checkInput(name string, stored, requested *string) error {
	if stored == nil || requested == nil || *stored == *requested {
		return nil
	}
	return &CheckpointInputConflictError{
		TaskID: handler.Task.ID, CheckpointName: name,
		StoredFingerprint: *stored, RequestedFingerprint: *requested,
	}
}

func (handler *HandlerContext) runCheckpoint(
	name string,
	fingerprint *string,
	operation func() (any, error),
) (any, error) {
	if err := context.Cause(handler.context); err != nil {
		return nil, err
	}
	rows, err := handler.executor.Query(
		handler.context,
		adminStatementRegistry[getCheckpointStatementName],
		handler.Task.ID,
		name,
	)
	if err != nil {
		return nil, err
	}
	if len(rows) > 1 {
		return nil, errors.New(invalidCheckpointResultMessage)
	}
	if len(rows) == 1 {
		stored, err := storedInputFingerprint(rows[0])
		if err != nil {
			return nil, err
		}
		if err := handler.checkInput(name, stored, fingerprint); err != nil {
			return nil, err
		}
		return decodedJSON(rows[0][rowCheckpointValueField])
	}
	return handler.executeCheckpoint(name, fingerprint, operation, false)
}

func (handler *HandlerContext) executeCheckpoint(
	name string, fingerprint *string, operation func() (any, error), permitted bool,
) (any, error) {
	if permitted {
		if err := handler.admissionCause(); err != nil {
			return nil, err
		}
	} else if handler.permits.stale.Load() != nil {
		return nil, handler.permitCause()
	}
	value, err := operation()
	if err != nil {
		return nil, err
	}
	if permitted {
		if err := handler.permitCause(); err != nil {
			return nil, err
		}
	}
	encoded, err := json.Marshal(value)
	if err != nil {
		return nil, err
	}
	rows, err := queryFencedWrite(
		handler.context,
		handler.executor,
		protocolStatementRegistry[saveCheckpointStatementName],
		handler.Task.ID,
		handler.workerID,
		handler.Task.FenceToken,
		name,
		encoded,
		optionalStringArgument(fingerprint),
	)
	if err != nil {
		return nil, err
	}
	if len(rows) != 1 {
		return nil, errors.New(invalidCheckpointResultMessage)
	}
	switch status, _ := rows[0][rowStatusField].(string); status {
	case durableSavedValue, durableExistingValue:
		handler.logDurableEvent(slog.LevelDebug, checkpointSavedEvent, checkpointSavedLogMessage,
			slog.String(checkpointNameAttribute, name), slog.String(checkpointStatusAttribute, status))
		return decodedJSON(rows[0][rowCheckpointValueField])
	case durableStaleValue:
		lost := &CheckpointLeaseLostError{TaskID: handler.Task.ID, CheckpointName: name}
		if permitted {
			handler.markPermitStale(lost)
			return nil, handler.permitCause()
		}
		return nil, lost
	case durableConflictValue:
		return nil, &CheckpointConflictError{TaskID: handler.Task.ID, CheckpointName: name}
	case durableValueTooLargeValue:
		actualBytes, _ := integer(rows[0][rowValueBytesField])
		maxBytes, _ := integer(rows[0][rowMaxBytesField])
		return nil, &CheckpointValueSizeLimitError{
			TaskID: handler.Task.ID, CheckpointName: name, ActualBytes: actualBytes, MaxBytes: maxBytes,
		}
	case durableInputConflictValue:
		stored, err := storedInputFingerprint(rows[0])
		if err != nil {
			return nil, err
		}
		if err := handler.checkInput(name, stored, fingerprint); err != nil {
			return nil, err
		}
		// PostgreSQL returns input_conflict only when both fingerprints are present and differ.
		return nil, errors.New(invalidCheckpointResultMessage)
	default:
		return nil, fmt.Errorf(unknownCheckpointStatusFormat, status)
	}
}

// storedInputFingerprint reads the input fingerprint of a checkpoint row. NULL is a checkpoint
// saved without an input.
func storedInputFingerprint(row Row) (*string, error) {
	stored, ok := optionalString(row[rowInputFingerprintField])
	if !ok {
		return nil, errors.New(invalidCheckpointResultMessage)
	}
	return stored, nil
}

// Sleep suspends the task without consuming its logical attempt until duration elapses.
func (handler *HandlerContext) Sleep(name string, duration time.Duration) error {
	if err := handler.rejectOnFastTier(fastTierDurableWaitsFeature); err != nil {
		return err
	}
	if duration < time.Millisecond || duration > maximumWaitDuration || duration%time.Millisecond != 0 {
		return fmt.Errorf(waitDurationRangeFormat, time.Millisecond, maximumWaitDuration)
	}
	durationMS := int64(duration / time.Millisecond)
	return handler.scheduleWait(name, waitRequest{durationMS: &durationMS})
}

// SleepUntil suspends the task without consuming its logical attempt until wakeAt.
func (handler *HandlerContext) SleepUntil(name string, wakeAt time.Time) error {
	if err := handler.rejectOnFastTier(fastTierDurableWaitsFeature); err != nil {
		return err
	}
	if wakeAt.IsZero() || time.Until(wakeAt) > maximumWaitDuration {
		return errors.New(waitTargetRangeMessage)
	}
	return handler.scheduleWait(name, waitRequest{wakeAt: &wakeAt})
}

func (handler *HandlerContext) scheduleWait(name string, request waitRequest) error {
	if err := validateDurableName(name, durableWaitKindValue); err != nil {
		return err
	}
	handler.wait.Lock()
	if handler.waits == nil {
		handler.waits = make(map[string]*waitCall)
	}
	target := request.target()
	if pending := handler.waits[name]; pending != nil {
		if pending.target != target {
			handler.wait.Unlock()
			return &WaitConflictError{TaskID: handler.Task.ID, WaitName: name}
		}
		pending.joiners++
		handler.wait.Unlock()
		// The first call can panic, so a duplicate stops waiting for it once the handler context
		// ends, as a Checkpoint duplicate does.
		select {
		case <-pending.done:
			return pending.err
		case <-handler.context.Done():
			return context.Cause(handler.context)
		}
	}
	pending := &waitCall{done: make(chan struct{}), target: target}
	handler.waits[name] = pending
	handler.wait.Unlock()

	// A panic still releases every duplicate and removes the in-flight entry.
	completed := false
	defer func() {
		if !completed {
			pending.err = fmt.Errorf(durableCallPanickedFormat, durableWaitKindValue, name)
		}
		handler.wait.Lock()
		delete(handler.waits, name)
		close(pending.done)
		handler.wait.Unlock()
	}()
	pending.err = handler.runWait(name, request)
	completed = true
	return pending.err
}

func (handler *HandlerContext) runWait(name string, request waitRequest) error {
	if err := context.Cause(handler.context); err != nil {
		return err
	}
	var durationMS any
	if request.durationMS != nil {
		durationMS = *request.durationMS
	}
	var wakeAt any
	if request.wakeAt != nil {
		wakeAt = *request.wakeAt
	}
	rows, err := queryFencedWrite(
		handler.context,
		handler.executor,
		protocolStatementRegistry[scheduleWaitStatementName],
		handler.Task.ID,
		handler.workerID,
		handler.Task.FenceToken,
		name,
		durationMS,
		wakeAt,
	)
	if err != nil {
		return err
	}
	if len(rows) != 1 {
		return errors.New(invalidDurableWaitResultMessage)
	}
	status, _ := rows[0][rowStatusField].(string)
	if status == durableElapsedValue || status == durableScheduledValue {
		handler.logDurableEvent(slog.LevelInfo, waitProcessedEvent, waitProcessedLogMessage,
			slog.String(waitNameAttribute, name), slog.String(waitStatusAttribute, status))
	}
	switch status {
	case durableElapsedValue:
		return nil
	case durableScheduledValue:
		return handler.suspendWait()
	case durableStaleValue:
		return &WaitLeaseLostError{TaskID: handler.Task.ID, WaitName: name}
	case durableConflictValue:
		return &WaitConflictError{TaskID: handler.Task.ID, WaitName: name}
	case durableLimitExceededValue:
		return &WaitLimitExceededError{TaskID: handler.Task.ID}
	default:
		return fmt.Errorf(unknownDurableWaitStatusFormat, status)
	}
}

func (handler *HandlerContext) suspendWait() error {
	handler.suspended.Store(true)
	handler.cancel(errDurableWaitSuspension)
	return errDurableWaitSuspension
}

func validateDurableName(name, kind string) error {
	length := utf8.RuneCountInString(name)
	if length < 1 || length > 200 {
		return fmt.Errorf(durableNameRangeFormat, kind)
	}
	return nil
}
