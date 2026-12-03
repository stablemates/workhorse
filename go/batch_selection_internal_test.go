package workhorse

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"testing"
	"time"
)

// batchTestMember starts one member of coordinator with its own context and gives the result of
// handle on done.
type batchTestMember struct {
	cancel context.CancelFunc
	done   chan batchMemberResult
}

func startBatchTestMember(
	t *testing.T,
	coordinator *batchCoordinator,
	id string,
	priority int,
) *batchTestMember {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	handler := &HandlerContext{
		Task:     ClaimedTask{ID: id, Queue: "defaults", FenceToken: 1, Priority: priority},
		context:  ctx,
		executor: &countingExecutor{},
		workerID: "worker",
	}
	member := &batchTestMember{cancel: cancel, done: make(chan batchMemberResult, 1)}
	go func() {
		value, err := coordinator.handle(ctx, id, handler)
		member.done <- batchMemberResult{value: value, err: err}
	}()
	return member
}

func waitForPending(t *testing.T, coordinator *batchCoordinator, count int) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		coordinator.mu.Lock()
		pending := len(coordinator.pending["defaults"])
		coordinator.mu.Unlock()
		if pending == count {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d members are pending, want %d", pending, count)
		}
		time.Sleep(time.Millisecond)
	}
}

// A member that the coordinator selected for a batch does not settle when its context ends. The
// batch callback owns its outcome, so the member waits for the callback (lifecycle, batch handlers).
func TestSelectedBatchMemberWaitsForTheCallbackAfterItsCancellation(t *testing.T) {
	worker := newDefaultWorker(t, WorkerOptions{})
	entered := make(chan struct{})
	release := make(chan struct{})
	coordinator := &batchCoordinator{
		worker: worker, taskType: "batch", options: BatchHandlerOptions{MaxSize: 2, Linger: time.Minute},
		pending: make(map[string][]*batchMember),
		handler: func(items []BatchHandlerItem) []BatchHandlerOutcome {
			close(entered)
			<-release
			outcomes := make([]BatchHandlerOutcome, len(items))
			for index, item := range items {
				outcomes[index] = BatchSucceeded{Result: item.Payload}
			}
			return outcomes
		},
	}
	waiting := startBatchTestMember(t, coordinator, "first", 0)
	waitForPending(t, coordinator, 1)
	startBatchTestMember(t, coordinator, "second", 0)
	waitFor(t, entered, "the batch handler did not start")

	waiting.cancel()
	select {
	case result := <-waiting.done:
		t.Fatalf("the selected member settled with %v before the callback returned", result.err)
	case <-time.After(100 * time.Millisecond):
	}
	close(release)
	select {
	case result := <-waiting.done:
		if result.err != nil || result.value != "first" {
			t.Fatalf("the member settled with (%v, %v), want the callback result", result.value, result.err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the selected member did not settle")
	}
}

// A member that still waits in its queue leaves at once when its context ends.
func TestPendingBatchMemberLeavesAtOnceAfterItsCancellation(t *testing.T) {
	worker := newDefaultWorker(t, WorkerOptions{})
	coordinator := &batchCoordinator{
		worker: worker, taskType: "batch", options: BatchHandlerOptions{MaxSize: 2, Linger: time.Minute},
		pending: make(map[string][]*batchMember),
		handler: func([]BatchHandlerItem) []BatchHandlerOutcome {
			t.Error("the batch handler must not run")
			return nil
		},
	}
	waiting := startBatchTestMember(t, coordinator, "first", 0)
	waitForPending(t, coordinator, 1)
	waiting.cancel()
	select {
	case result := <-waiting.done:
		if !errors.Is(result.err, context.Canceled) {
			t.Fatalf("the member settled with %v, want the cancellation", result.err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the pending member did not leave")
	}
	waitForPending(t, coordinator, 0)
}

// When the timer of a member fires after another member took its batch, the timer does not take
// the later batch. The later batch keeps its own linger.
func TestBatchTimerDoesNotTakeALaterBatch(t *testing.T) {
	worker := newDefaultWorker(t, WorkerOptions{})
	coordinator := &batchCoordinator{
		worker: worker, taskType: "batch", options: BatchHandlerOptions{MaxSize: 2, Linger: time.Minute},
		pending: make(map[string][]*batchMember),
	}
	first := &batchMember{arrival: 0, arrived: time.Now(), item: BatchHandlerItem{
		Context: &BatchHandlerContext{Task: ClaimedTask{ID: "first", Queue: "defaults"}},
	}}
	later := &batchMember{arrival: 1, arrived: time.Now(), item: BatchHandlerItem{
		Context: &BatchHandlerContext{Task: ClaimedTask{ID: "later", Queue: "defaults"}},
	}}
	coordinator.pending["defaults"] = []*batchMember{later}
	if batch := coordinator.take("defaults", first); batch != nil {
		t.Fatalf("the timer of a dispatched member took %d later members", len(batch))
	}
	if len(coordinator.pending["defaults"]) != 1 {
		t.Fatal("the later member left its queue")
	}
	if batch := coordinator.take("defaults", later); len(batch) != 1 || batch[0] != later {
		t.Fatal("the member did not take its own batch")
	}
	if coordinator.remove("defaults", later) {
		t.Fatal("remove found a member that the coordinator selected")
	}
}

// With no linger, each arrival dispatches its own batch under the lock of the arrival. Each member
// thus settles with the callback result for its own payload.
func TestBatchWithoutLingerDispatchesEachArrival(t *testing.T) {
	worker := newDefaultWorker(t, WorkerOptions{})
	coordinator := &batchCoordinator{
		worker: worker, taskType: "batch", options: BatchHandlerOptions{MaxSize: 4},
		pending: make(map[string][]*batchMember),
		handler: func(items []BatchHandlerItem) []BatchHandlerOutcome {
			outcomes := make([]BatchHandlerOutcome, len(items))
			for index, item := range items {
				outcomes[index] = BatchSucceeded{Result: item.Payload}
			}
			return outcomes
		},
	}
	members := make([]*batchTestMember, 8)
	for index := range members {
		members[index] = startBatchTestMember(t, coordinator, string(rune('a'+index)), 0)
	}
	for index, member := range members {
		select {
		case result := <-member.done:
			if result.err != nil || result.value != string(rune('a'+index)) {
				t.Fatalf("member %d settled with (%v, %v)", index, result.value, result.err)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("member %d did not settle", index)
		}
	}
	waitForPending(t, coordinator, 0)
}

// The linger of a batch starts at its earliest arrival, also when the priority sort puts a later
// arrival first.
func TestBatchLingerStartsAtTheEarliestArrival(t *testing.T) {
	var logs bytes.Buffer
	worker := newDefaultWorker(t, WorkerOptions{Logger: slog.New(slog.NewJSONHandler(&logs, nil))})
	coordinator := &batchCoordinator{
		worker: worker, taskType: "batch", options: BatchHandlerOptions{MaxSize: 2, Linger: time.Minute},
		pending: make(map[string][]*batchMember),
		handler: func(items []BatchHandlerItem) []BatchHandlerOutcome {
			return []BatchHandlerOutcome{BatchSucceeded{}, BatchSucceeded{}}
		},
	}
	now := time.Now()
	batch := []*batchMember{
		{arrival: 1, arrived: now, item: BatchHandlerItem{Context: &BatchHandlerContext{
			Task: ClaimedTask{ID: "high", Queue: "defaults", Priority: 5}, Context: context.Background(),
			handler: newBatchOrderHandler(&countingExecutor{}),
		}}, result: make(chan batchMemberResult, 1)},
		{arrival: 0, arrived: now.Add(-time.Hour), item: BatchHandlerItem{Context: &BatchHandlerContext{
			Task: ClaimedTask{ID: "low", Queue: "defaults"}, Context: context.Background(),
			handler: newBatchOrderHandler(&countingExecutor{}),
		}}, result: make(chan batchMemberResult, 1)},
	}
	coordinator.dispatch(batch)
	linger, ok := -1.0, false
	for _, line := range bytes.Split(bytes.TrimSpace(logs.Bytes()), []byte("\n")) {
		var record map[string]any
		if json.Unmarshal(line, &record) != nil || record[eventNameAttribute] != batchDispatchedEvent {
			continue
		}
		linger, ok = record[batchLingerAttribute].(float64)
	}
	if !ok {
		t.Fatalf("the dispatch did not log its linger: %s", logs.String())
	}
	if linger < float64(time.Hour/time.Millisecond) {
		t.Fatalf("the linger is %v ms, want at least one hour", linger)
	}
}
