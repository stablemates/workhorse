package workhorse

import (
	"context"
	"errors"
)

func decisionRow(rows []Row, err error) (Row, string, error) {
	if err != nil {
		return nil, emptyString, err
	}
	if len(rows) != 1 {
		return nil, emptyString, errors.New(invalidDecisionResultMessage)
	}
	status, ok := rows[0][rowStatusField].(string)
	if !ok || status == emptyString {
		return nil, emptyString, errors.New(invalidDecisionResultMessage)
	}
	return rows[0], status, nil
}

func (handler *HandlerContext) fencedDecision(statement string, arguments ...any) (Row, string, error) {
	if err := context.Cause(handler.context); err != nil {
		return nil, emptyString, err
	}
	owner := []any{handler.Task.ID, handler.workerID, handler.Task.FenceToken}
	row, status, err := decisionRow(queryFencedWrite(handler.context, handler.executor, statement, append(owner, arguments...)...))
	if status == durableStaleValue {
		return row, status, &LeaseLostError{TaskID: handler.Task.ID}
	}
	return row, status, err
}

// fencedWriteDeadlockAttempts bounds how often a fenced write is sent after PostgreSQL chose it as a
// deadlock victim.
//
// Settling a task resolves its dependents inside the same statement, and the resolver locks each
// level of that cascade only when it reaches it. Two settlements whose cascades meet at different
// levels can therefore wait on each other, and PostgreSQL then raises 40P01 in one of them.
//
// The concurrency policy sync is sent through the same helper. Its prune can deadlock with a release
// over several capped queues, and a resend writes the same complete desired set.
const fencedWriteDeadlockAttempts = 3

// queryFencedWrite sends a fenced write and sends it again when PostgreSQL chose it as a deadlock
// victim.
//
// PostgreSQL rolls back the whole statement, so nothing in it committed, and the fence decides
// again whether a resend may still act. A caller-owned transaction is aborted by the deadlock, so a
// resend there fails with 25P02, and the caller gets the original deadlock instead.
func queryFencedWrite(
	ctx context.Context,
	executor Executor,
	statement string,
	arguments ...any,
) ([]Row, error) {
	return queryFencedWriteEach(ctx, executor, statement, func() ([]any, error) { return arguments, nil })
}

// queryFencedWriteEach is queryFencedWrite with the arguments of each attempt from argumentsFor,
// which runs right before that attempt is sent. An error from argumentsFor ends the write without
// sending that attempt. A worker reads its claim gate there, so a resend cannot claim after the
// heartbeat connection went away.
func queryFencedWriteEach(
	ctx context.Context,
	executor Executor,
	statement string,
	argumentsFor func() ([]any, error),
) ([]Row, error) {
	var deadlock error
	for attempt := 1; ; attempt++ {
		arguments, err := argumentsFor()
		if err != nil {
			return nil, err
		}
		rows, err := executor.Query(ctx, statement, arguments...)
		if err == nil {
			return rows, nil
		}
		if deadlock != nil && hasSQLState(err, inFailedSQLTransactionSQLState) {
			return nil, deadlock
		}
		if attempt >= fencedWriteDeadlockAttempts || !hasSQLState(err, deadlockDetectedSQLState) {
			return nil, err
		}
		deadlock = err
	}
}
