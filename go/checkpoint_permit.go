package workhorse

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// CheckpointPermit selects the named budget to charge before a checkpoint operation.
type CheckpointPermit struct {
	Budget string
	// Cost is the number of tokens to charge, from 1 through 1,000,000. Nil means 1.
	Cost *int
}

// CheckpointPermitConflictError reports a request to charge the task's own budget
// (reason own_budget). The worker fails the task without a retry.
type CheckpointPermitConflictError struct {
	Name   string
	Budget string
	Cost   int
	Reason string
}

func (err *CheckpointPermitConflictError) Error() string {
	return fmt.Sprintf(permitConflictFormat, err.Name, err.Budget)
}

// CheckpointPermitConfigurationError reports a missing budget (missing_budget), a
// budget without a rate (no_rate), or a cost above the burst (over_burst). The worker
// uses the task's retry policy instead of WorkerOptions.RetryDelay.
type CheckpointPermitConfigurationError struct {
	Name   string
	Budget string
	Cost   int
	Reason string
}

func (err *CheckpointPermitConfigurationError) Error() string {
	return fmt.Sprintf(permitConfigurationFormat, err.Name, err.Budget, err.Cost, err.Reason)
}

type permitRequest struct {
	budget string
	cost   int
}

// CheckpointWithPermit works like Checkpoint for a full-tier handler outside a batch.
// A stored value costs nothing. Overlapping calls with compatible inputs share the
// first call's permit choice and result, even if that call used Checkpoint.
// If Workhorse cannot confirm a permit decision in this activation, a duplicate
// call returns that error if either call used CheckpointWithPermit.
//
// On a miss, Workhorse charges the budget before operation starts. If tokens are
// insufficient, the task can suspend in the same attempt. Return the error to the worker.
// A failed operation or save does not refund the charge. Use the task ID and checkpoint
// name as the provider idempotency key. The operation must not call checkpoint, suspension
// or child methods or wait for another checkpoint in this activation.
func (handler *HandlerContext) CheckpointWithPermit(
	name string, operation func() (any, error), permit CheckpointPermit, options ...CheckpointOptions,
) (any, error) {
	if handler.batch {
		return nil, errors.New(batchPermitMessage)
	}
	if !utf8.ValidString(name) || strings.ContainsRune(name, 0) {
		return nil, errors.New(invalidPermitNameMessage)
	}
	budget := permit.Budget
	if len(budget) < 1 || len(budget) > maxNameBytes || !utf8.ValidString(budget) || strings.ContainsRune(budget, 0) {
		return nil, errors.New(invalidCooldownBudgetMessage)
	}
	cost := 1
	if permit.Cost != nil {
		cost = *permit.Cost
	}
	if cost < 1 || cost > budgetCostLimit {
		return nil, errors.New(invalidPermitCostMessage)
	}
	return handler.checkpointOnce(name, operation, &permitRequest{budget: budget, cost: cost}, options)
}

type permitPool struct{ pool *pgxpool.Pool }

func (transport permitPool) Query(ctx context.Context, statement string, args ...any) ([]Row, error) {
	if transport.pool == nil {
		return nil, errors.New(permitTransportMessage)
	}
	conn, err := transport.pool.Acquire(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Release()
	if conn.Conn().PgConn().TxStatus() != 'I' {
		return nil, errors.New(permitTransportMessage)
	}
	if err := context.Cause(ctx); err != nil {
		return nil, err
	}
	rows, err := NewPGXExecutor(conn).Query(context.WithoutCancel(ctx), statement, args...)
	if err == nil && conn.Conn().PgConn().TxStatus() != 'I' {
		return nil, errors.New(permitTransportMessage)
	}
	return rows, err
}

type permitGate struct {
	executor  Executor
	turn      chan struct{}
	decision  chan struct{}
	failed    chan struct{}
	failure   error
	scheduled bool
	stale     atomic.Pointer[CheckpointLeaseLostError]

	mu          sync.Mutex
	outstanding int
	changed     chan struct{}
}

func (gate *permitGate) lockDecision(ctx context.Context) error {
	if gate.decision == nil {
		return nil
	}
	select {
	case gate.decision <- struct{}{}:
		return nil
	case <-ctx.Done():
		return context.Cause(ctx)
	}
}

func (gate *permitGate) unlockDecision() {
	if gate.decision != nil {
		<-gate.decision
	}
}

func (gate *permitGate) start() {
	gate.mu.Lock()
	defer gate.mu.Unlock()
	gate.outstanding++
}

func (gate *permitGate) finish() {
	gate.mu.Lock()
	defer gate.mu.Unlock()
	gate.outstanding--
	if gate.changed != nil {
		close(gate.changed)
		gate.changed = nil
	}
}

func (gate *permitGate) pending() <-chan struct{} {
	gate.mu.Lock()
	defer gate.mu.Unlock()
	if gate.outstanding == 0 {
		return nil
	}
	if gate.changed == nil {
		gate.changed = make(chan struct{})
	}
	return gate.changed
}

func (handler *HandlerContext) markPermitStale(lost *CheckpointLeaseLostError) {
	handler.permits.stale.CompareAndSwap(nil, lost)
	handler.cancel(handler.permits.stale.Load())
}

func (handler *HandlerContext) permitCause() error {
	if handler.context == nil {
		return errors.New(permitTransportMessage)
	}
	stale := handler.permits.stale.Load()
	cause := context.Cause(handler.context)
	if handler.suspended.Load() && !errors.Is(cause, errChildSuspension) {
		return errDurableWaitSuspension
	}
	if cause == nil && stale != nil {
		return stale
	}
	return cause
}

func (handler *HandlerContext) admissionCause() error {
	if cause := handler.permitCause(); cause != nil {
		return cause
	}
	select {
	case <-handler.permits.failed:
		return handler.permits.failure
	default:
		return nil
	}
}

func (handler *HandlerContext) finishAdmissions() error {
	handler.checkpoint.Lock()
	turn := handler.permits.turn
	handler.checkpoint.Unlock()
	if turn == nil {
		return nil
	}
	turn <- struct{}{}
	defer func() { <-turn }()
	return handler.permits.failure
}

func (handler *HandlerContext) runPermittedCheckpoint(
	name string, fingerprint *string, operation func() (any, error), request permitRequest,
) (any, error) {
	granted, value, err := handler.decidePermit(name, fingerprint, request)
	if !granted {
		return value, err
	}
	defer handler.permits.finish()
	return handler.executeCheckpoint(name, fingerprint, operation, true)
}

func (handler *HandlerContext) decidePermit(name string, fingerprint *string, request permitRequest) (bool, any, error) {
	gate := &handler.permits
	select {
	case gate.turn <- struct{}{}:
		defer func() { <-gate.turn }()
	case <-gate.failed:
		return false, nil, handler.admissionCause()
	case <-handler.context.Done():
		return false, nil, handler.permitCause()
	}
	if cause := handler.admissionCause(); cause != nil {
		return false, nil, cause
	}
	if gate.executor == nil {
		return false, nil, errors.New(permitTransportMessage)
	}
	for {
		status, value, err := handler.requestPermit(name, fingerprint, request, gate.pending() == nil)
		if status != permitDenied {
			return status == permitGranted, value, err
		}
		for changed := gate.pending(); changed != nil; changed = gate.pending() {
			select {
			case <-changed:
			case <-handler.context.Done():
				return false, nil, handler.permitCause()
			}
		}
	}
}

func (handler *HandlerContext) requestPermit(name string, fingerprint *string, request permitRequest, suspend bool) (string, any, error) {
	gate := &handler.permits
	if err := gate.lockDecision(handler.context); err != nil {
		return emptyString, nil, handler.permitCause()
	}
	defer gate.unlockDecision()
	for attempt := 1; ; attempt++ {
		if cause := handler.permitCause(); cause != nil {
			return emptyString, nil, cause
		}
		rows, err := gate.executor.Query(handler.context, protocolStatementRegistry[checkpointPermitStatementName],
			handler.Task.ID, handler.workerID, handler.Task.FenceToken, name,
			optionalStringArgument(fingerprint), request.budget, request.cost, suspend)
		if err != nil && attempt < fencedWriteDeadlockAttempts && permitDeadlock(err) {
			continue
		}
		status, stored, valid := permitResult(rows, fingerprint, suspend)
		if err != nil || !valid {
			if err == nil {
				err = errors.New(invalidCheckpointResultMessage)
			}
			if cause := handler.permitCause(); cause != nil && (errors.Is(err, cause) || errors.Is(err, handler.context.Err())) {
				return emptyString, nil, cause
			}
			gate.failure = err
			close(gate.failed)
			return emptyString, nil, handler.admissionCause()
		}
		if status == permitDenied {
			return status, nil, nil
		}
		if status == durableScheduledValue {
			gate.scheduled = true
			handler.suspended.Store(true)
			handler.cancel(errDurableWaitSuspension)
		} else if status == durableStaleValue {
			handler.markPermitStale(&CheckpointLeaseLostError{TaskID: handler.Task.ID, CheckpointName: name})
		}
		handler.logDurableEvent(slog.LevelDebug, checkpointPermitEvent, checkpointPermitLogMessage,
			slog.String(checkpointNameAttribute, name), slog.String(budgetNameAttribute, request.budget),
			slog.Int(checkpointPermitCostAttribute, request.cost), slog.String(operationStatusAttribute, status))
		if status == permitGranted {
			gate.start()
			return status, nil, nil
		}
		if cause := handler.permitCause(); cause != nil {
			return status, nil, cause
		}
		switch status {
		case durableInputConflictValue:
			return status, nil, handler.checkInput(name, stored, fingerprint)
		case durableExistingValue:
			value, err := decodedJSON(rows[0][rowCheckpointValueField])
			return status, value, err
		case permitOwnBudget:
			return status, nil, &CheckpointPermitConflictError{Name: name, Budget: request.budget, Cost: request.cost, Reason: status}
		default:
			return status, nil, &CheckpointPermitConfigurationError{Name: name, Budget: request.budget, Cost: request.cost, Reason: status}
		}
	}
}

func permitDeadlock(err error) bool {
	if !hasSQLState(err, deadlockDetectedSQLState) {
		return false
	}
	var server *pgconn.PgError
	if !errors.As(err, &server) {
		return true
	}
	if server.SeverityUnlocalized != emptyString {
		return server.SeverityUnlocalized == postgresErrorSeverity
	}
	return server.Severity == emptyString || server.Severity == postgresErrorSeverity
}

func permitResult(rows []Row, requested *string, suspend bool) (string, *string, bool) {
	if len(rows) != 1 || len(rows[0]) != 7 {
		return emptyString, nil, false
	}
	row := rows[0]
	status, _ := row[rowStatusField].(string)
	read := status == durableExistingValue || status == durableInputConflictValue
	for _, field := range []string{rowCheckpointValueField, rowAttemptField, rowFenceTokenField, rowWorkerIDField, rowCreatedAtField, rowInputFingerprintField} {
		if value, ok := row[field]; !ok || (!read && value != nil) {
			return emptyString, nil, false
		}
	}
	switch status {
	case durableExistingValue, durableInputConflictValue:
		attempt, _ := integer(row[rowAttemptField])
		fence, _ := row[rowFenceTokenField].(string)
		token, err := strconv.ParseInt(fence, 10, 64)
		worker, _ := row[rowWorkerIDField].(string)
		_, created := row[rowCreatedAtField].(time.Time)
		if attempt < 1 || err != nil || token < 1 || worker == emptyString || !created {
			return emptyString, nil, false
		}
		stored, err := storedInputFingerprint(row)
		if err != nil {
			return emptyString, nil, false
		}
		if stored != nil {
			if _, err := hex.DecodeString(*stored); err != nil || len(*stored) != 64 || strings.ToLower(*stored) != *stored {
				return emptyString, nil, false
			}
		}
		conflict := requested != nil && stored != nil && *requested != *stored
		return status, stored, conflict == (status == durableInputConflictValue)
	case permitDenied:
		return status, nil, !suspend
	case durableScheduledValue:
		return status, nil, suspend
	case permitGranted, durableStaleValue, permitOwnBudget, permitMissingBudget, permitNoRate, permitOverBurst:
		return status, nil, true
	default:
		return emptyString, nil, false
	}
}
