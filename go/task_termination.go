package workhorse

import (
	"context"
	"errors"
)

// TerminationStatus is the result of a task termination request.
type TerminationStatus string

const (
	TerminationTerminated      TerminationStatus = terminationTerminatedValue
	TerminationReplayed        TerminationStatus = continuationReplayedValue
	TerminationRequestConflict TerminationStatus = terminationConflictValue
	TerminationAlreadyTerminal TerminationStatus = alreadyTerminalValue
	TerminationUnsupported     TerminationStatus = durableUnsupportedValue
	TerminationNotFound        TerminationStatus = externalNotFoundValue
)

// TerminateTask cancels a full-tier task and closes its active attempt. PostgreSQL
// rejects later writes under the old fence. It does not stop the handler process.
// Repeat the same audit data and request ID to check an uncertain result.
func (admin *Admin) TerminateTask(ctx context.Context, taskID string, audit AdminAudit) (TerminationStatus, error) {
	if err := validateAdminAudit(audit); err != nil {
		return emptyString, err
	}
	_, status, err := decisionRow(admin.query(ctx, protocolStatementRegistry[terminateTaskStatementName],
		taskID, audit.Actor, audit.Reason, audit.RequestID))
	if err != nil {
		return emptyString, err
	}
	switch TerminationStatus(status) {
	case TerminationTerminated, TerminationReplayed, TerminationRequestConflict, TerminationAlreadyTerminal,
		TerminationUnsupported, TerminationNotFound:
		return TerminationStatus(status), nil
	default:
		return emptyString, errors.New(invalidDecisionResultMessage)
	}
}
