package workhorse

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"
)

// CheckpointRetryError reports a refused retry or a start limit reached before
// the operation ran. Starts is zero when PostgreSQL did not return a count.
type CheckpointRetryError struct {
	CheckpointName string
	Status         string
	Starts         int
}

func (err *CheckpointRetryError) Error() string {
	return fmt.Sprintf(checkpointRetryRefusalFormat, err.CheckpointName, err.Status)
}

type checkpointRetryPolicy struct {
	maxStarts int
	delayMS   int64
}

func checkedCheckpointInput(name string, input any) (string, error) {
	if err := validateDurableName(name, durableCheckpointKindValue); err != nil {
		return emptyString, err
	}
	if !utf8.ValidString(name) || strings.ContainsRune(name, 0) {
		return emptyString, errors.New(invalidPermitNameMessage)
	}
	return CheckpointInputFingerprint(input)
}

// RetryCheckpoint runs operation on a versioned full-tier task outside a batch.
// It permits 1 through 100 starts across task attempts. The delay must be a whole
// number of milliseconds from 1 through 31,536,000,000. Do not combine with permits.
// Return a suspension error to the worker. Replay uses the stored result or starts
// the next operation. Use the same business key for every start: an external effect
// can succeed before the checkpoint save fails. A nil input means JSON null.
func (handler *HandlerContext) RetryCheckpoint(
	name string, input any, maxStarts int, delay time.Duration, operation func() (any, error),
) (any, error) {
	if err := handler.rejectOnFastTier(fastTierCheckpointsFeature); err != nil {
		return nil, err
	}
	if handler.batch {
		return nil, errors.New(batchCheckpointRetryMessage)
	}
	if maxStarts < 1 || maxStarts > 100 || delay < time.Millisecond || delay > maximumWaitDuration || delay%time.Millisecond != 0 {
		return nil, errors.New(invalidCheckpointRetryMessage)
	}
	if operation == nil {
		return nil, errors.New(nilCheckpointOperationMessage)
	}
	fingerprint, err := checkedCheckpointInput(name, input)
	if err != nil {
		return nil, err
	}
	policy := checkpointRetryPolicy{maxStarts: maxStarts, delayMS: delay.Milliseconds()}
	return handler.checkpointWithFingerprint(name, operation, &fingerprint, nil, &policy)
}

func (handler *HandlerContext) runRetryCheckpoint(
	name, fingerprint string, policy checkpointRetryPolicy, operation func() (any, error),
) (any, error) {
	decide := func(action string) (Row, string, error) {
		return handler.fencedDecision(protocolStatementRegistry[checkpointRetryStatementName],
			name, fingerprint, policy.maxStarts, policy.delayMS, action)
	}
	refusal := func(row Row, status string) error {
		starts, _ := integer(row[rowStartsField])
		return &CheckpointRetryError{CheckpointName: name, Status: status, Starts: starts}
	}
	row, status, err := decide(retryStartAction)
	if err != nil {
		return nil, err
	}
	switch status {
	case durableExistingValue:
		value, present := row[rowCheckpointValueField]
		if !present {
			return nil, errors.New(invalidCheckpointResultMessage)
		}
		return decodedJSON(value)
	case retryExecuteValue:
		if starts, ok := integer(row[rowStartsField]); !ok || starts < 1 || starts > policy.maxStarts {
			return nil, errors.New(invalidCheckpointResultMessage)
		}
	default:
		return nil, refusal(row, status)
	}
	return handler.executeCheckpoint(name, &fingerprint, func() (any, error) {
		if err := context.Cause(handler.context); err != nil {
			return nil, err
		}
		value, operationError := operation()
		if operationError == nil || checkpointInterrupted(operationError) {
			return value, operationError
		}
		row, status, err := decide(retryFailAction)
		if err != nil {
			return nil, err
		}
		switch status {
		case durableScheduledValue:
			return nil, handler.suspendWait()
		case retryExhaustedValue:
			return nil, operationError
		default:
			return nil, refusal(row, status)
		}
	}, false)
}

func checkpointInterrupted(err error) bool {
	var retry *CheckpointRetryError
	var compensation *CompensationError
	var update *TaskUpdateError
	return errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) ||
		errors.As(err, &retry) || errors.As(err, &compensation) || errors.As(err, &update) ||
		durableReplayConflictName(err) != emptyString ||
		errors.Is(err, ErrLeaseLost) || errors.Is(err, ErrStaleLease) || errors.Is(err, ErrCancellationRequested) ||
		errors.Is(err, ErrDeadlineExceeded) || errors.Is(err, ErrExecutionTimeout) ||
		errors.Is(err, errDurableWaitSuspension) || errors.Is(err, errChildSuspension)
}
