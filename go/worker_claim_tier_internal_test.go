package workhorse

import (
	"context"
	"reflect"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
)

// tierExecutor answers the tier read with tier, and each claim with no row. It records the
// statements in order.
type tierExecutor struct {
	tier       string
	statements []string
}

func (executor *tierExecutor) Query(_ context.Context, statement string, _ ...any) ([]Row, error) {
	executor.statements = append(executor.statements, statement)
	if statement == internalStatementRegistry[queueTierStatementName] {
		return []Row{{rowTierField: executor.tier}}, nil
	}
	return nil, nil
}

func openClaimGate(worker *Worker) {
	worker.heartbeatLease = &heartbeatConnectionLease{
		pool:       worker.pool,
		connection: &heartbeatConnection{pool: worker.pool, conn: &pgxpool.Conn{}},
	}
}

// A full-tier queue does not use the fast limit. When the fast limit is zero, the worker reads the
// tier first and still claims from a full-tier queue.
func TestClaimQueueReadsTheTierBeforeTheFastLimit(t *testing.T) {
	worker := newDefaultWorker(t, WorkerOptions{})
	openClaimGate(worker)
	full := &tierExecutor{tier: string(QueueTierFull)}
	if _, fast, _, err := worker.claimQueue(context.Background(), full, "defaults", 4, 0); err != nil || fast {
		t.Fatalf("claimQueue returned fast %v and %v", fast, err)
	}
	want := []string{
		internalStatementRegistry[queueTierStatementName],
		protocolStatementRegistry[claimManyStatementName],
	}
	if !reflect.DeepEqual(full.statements, want) {
		t.Fatalf("statements = %q, want the tier read and claim_many_v2", full.statements)
	}

	fastWorker := newDefaultWorker(t, WorkerOptions{})
	openClaimGate(fastWorker)
	fastQueue := &tierExecutor{tier: string(QueueTierFast)}
	if rows, _, _, err := fastWorker.claimQueue(context.Background(), fastQueue, "defaults", 4, 0); err != nil || rows != nil {
		t.Fatalf("claimQueue returned %v and %v", rows, err)
	}
	if len(fastQueue.statements) != 1 || fastQueue.statements[0] != internalStatementRegistry[queueTierStatementName] {
		t.Fatalf("statements = %q, want only the tier read", fastQueue.statements)
	}
}

// Recovery counts each retry by the queue and task type of retry_dimensions, as the other SDKs do.
func TestRecoveryRetriesUseTheirDimensions(t *testing.T) {
	encoded := `[{"queue":"a","type":"x"},{"queue":"a","type":"x"},{"queue":"b"}]`
	want := []recoveryRetry{
		{queue: "a", taskType: "x", count: 2},
		{queue: "b", taskType: telemetryUnknownValue, count: 1},
		{queue: telemetryUnknownValue, taskType: telemetryUnknownValue, count: 2},
	}
	for _, value := range []any{
		encoded,
		[]byte(encoded),
		[]any{
			map[string]any{"queue": "a", "type": "x"},
			map[string]any{"queue": "a", "type": "x"},
			map[string]any{"queue": "b"},
		},
	} {
		if got := recoveryRetries(5, value); !reflect.DeepEqual(got, want) {
			t.Fatalf("recoveryRetries(%T) = %+v, want %+v", value, got, want)
		}
	}
	if got := recoveryRetries(2, nil); !reflect.DeepEqual(got, []recoveryRetry{
		{queue: telemetryUnknownValue, taskType: telemetryUnknownValue, count: 2},
	}) {
		t.Fatalf("recoveryRetries without dimensions = %+v", got)
	}
}
