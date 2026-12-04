package workhorse

import (
	"context"
	"encoding/json"
	"reflect"
	"testing"
)

// claimArgumentsExecutor answers the tier read with tier and every other statement with no row.
// It records the arguments of each claim statement.
type claimArgumentsExecutor struct {
	tier   string
	claims map[string][][]any
}

func (executor *claimArgumentsExecutor) Query(_ context.Context, statement string, arguments ...any) ([]Row, error) {
	if statement == internalStatementRegistry[queueTierStatementName] {
		return []Row{{rowTierField: executor.tier}}, nil
	}
	if executor.claims == nil {
		executor.claims = make(map[string][][]any)
	}
	executor.claims[statement] = append(executor.claims[statement], arguments)
	return nil, nil
}

// lastTaskTypes returns the last argument of the last call of statement: the task-type filter.
func (executor *claimArgumentsExecutor) lastTaskTypes(t *testing.T, statement string) []string {
	t.Helper()
	calls := executor.claims[statement]
	if len(calls) == 0 {
		t.Fatalf("no call of %q", statement)
	}
	arguments := calls[len(calls)-1]
	taskTypes, ok := arguments[len(arguments)-1].([]string)
	if !ok {
		t.Fatalf("the last argument of %q is %T, want []string", statement, arguments[len(arguments)-1])
	}
	return taskTypes
}

func noopHandler(context.Context, any, *HandlerContext) (any, error) { return nil, nil }

// SM-2085: each claim names the task types that the worker has a single or batch handler for. The
// worker reads them at each claim, so a handler registered later takes part in the next claim.
func TestTypeFilterClaimNamesTheHandledTaskTypesOnEachTier(t *testing.T) {
	worker := newDefaultWorker(t, WorkerOptions{Concurrency: 2})
	openClaimGate(worker)
	worker.Handle("order.ship", noopHandler)
	worker.HandleBatch("order.bill", BatchHandlerOptions{MaxSize: 2}, func([]BatchHandlerItem) []BatchHandlerOutcome {
		return nil
	})

	full := &claimArgumentsExecutor{tier: string(QueueTierFull)}
	if _, _, _, err := worker.claimQueue(context.Background(), full, "defaults", 2, 2); err != nil {
		t.Fatal(err)
	}
	claimMany := protocolStatementRegistry[claimManyStatementName]
	if got := full.lastTaskTypes(t, claimMany); !reflect.DeepEqual(got, []string{"order.bill", "order.ship"}) {
		t.Fatalf("claim_many_v2 task types = %q", got)
	}

	// A handler registered while the worker runs joins the next claim.
	worker.Handle("order.audit", noopHandler)
	worker.fullTierUntil = nil
	fast := &claimArgumentsExecutor{tier: string(QueueTierFast)}
	if _, _, _, err := worker.claimQueue(context.Background(), fast, "defaults", 2, 2); err != nil {
		t.Fatal(err)
	}
	fusedClaim := protocolStatementRegistry[completeManyAndClaimStatementName]
	want := []string{"order.audit", "order.bill", "order.ship"}
	if got := fast.lastTaskTypes(t, fusedClaim); !reflect.DeepEqual(got, want) {
		t.Fatalf("complete_many_and_claim_v2 probe task types = %q, want %q", got, want)
	}
}

// pgx binds a nil slice as NULL, and a NULL filter claims every type. A worker without a handler
// must send an empty list, which claims no task.
func TestTypeFilterWorkerWithoutHandlersSendsAnEmptyList(t *testing.T) {
	worker := newDefaultWorker(t, WorkerOptions{})
	openClaimGate(worker)
	full := &claimArgumentsExecutor{tier: string(QueueTierFull)}
	if _, _, _, err := worker.claimQueue(context.Background(), full, "defaults", 1, 1); err != nil {
		t.Fatal(err)
	}
	taskTypes := full.lastTaskTypes(t, protocolStatementRegistry[claimManyStatementName])
	if taskTypes == nil || len(taskTypes) != 0 {
		t.Fatalf("task types = %#v, want a non-nil empty list", taskTypes)
	}
}

// The fused completion of a fast task names the task types of its entry, and the batch key keeps
// entries with different lists in different statements.
func TestTypeFilterFusedCompletionNamesTheEntryTaskTypes(t *testing.T) {
	worker := newDefaultWorker(t, WorkerOptions{})
	executor := &claimArgumentsExecutor{}
	entry := &completionEntry{
		ctx:       context.Background(),
		executor:  executor,
		task:      ClaimedTask{ID: "00000000-0000-0000-0000-000000000001", FenceToken: 1},
		encoded:   json.RawMessage(`{}`),
		taskTypes: []string{"order.ship"},
		answer:    make(chan completionAnswer, 1),
	}
	worker.completeChunk("defaults", []*completionEntry{entry}, false)
	<-entry.answer
	fusedClaim := protocolStatementRegistry[completeManyAndClaimStatementName]
	if got := executor.lastTaskTypes(t, fusedClaim); !reflect.DeepEqual(got, []string{"order.ship"}) {
		t.Fatalf("complete_many_and_claim_v2 task types = %q", got)
	}
	if taskTypesKey([]string{"a", "b"}) == taskTypesKey([]string{"a,b"}) ||
		taskTypesKey([]string{"a"}) == taskTypesKey([]string{"a", "b"}) {
		t.Fatal("different task-type lists share a batch key")
	}
}
