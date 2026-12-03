package workhorse

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// panickingDurableExecutor blocks the first statement until release closes, then panics. Each
// later statement returns errSecondDurableCall, so a duplicate that starts a call of its own shows.
type panickingDurableExecutor struct {
	entered chan struct{}
	release chan struct{}
	calls   atomic.Int64
}

var errSecondDurableCall = errors.New("the duplicate started a call of its own")

func newPanickingDurableExecutor() *panickingDurableExecutor {
	return &panickingDurableExecutor{entered: make(chan struct{}), release: make(chan struct{})}
}

// durableWriteStatements are the statements that run inside the in-flight entry of a durable call.
// Other statements, such as a contract lookup, find no row.
var durableWriteStatements = map[string]bool{
	protocolStatementRegistry[scheduleWaitStatementName]:   true,
	protocolStatementRegistry[waitForSignalStatementName]:  true,
	protocolStatementRegistry[waitForHumanStatementName]:   true,
	protocolStatementRegistry[createChildStatementName]:    true,
	protocolStatementRegistry[createChildrenStatementName]: true,
}

func (executor *panickingDurableExecutor) Query(_ context.Context, statement string, _ ...any) ([]Row, error) {
	if !durableWriteStatements[statement] {
		return nil, nil
	}
	if executor.calls.Add(1) > 1 {
		return nil, errSecondDurableCall
	}
	close(executor.entered)
	<-executor.release
	panic("the executor failed")
}

func newDurableCallHandler(ctx context.Context, executor Executor) *HandlerContext {
	return &HandlerContext{
		Task:     ClaimedTask{ID: "task", Queue: "defaults", FenceToken: 1},
		context:  ctx,
		cancel:   func(error) {},
		executor: executor,
		workerID: "worker",
	}
}

// durableCallCase names one durable call that keeps an in-flight entry for its duplicates.
type durableCallCase struct {
	name    string
	call    func(*HandlerContext) error
	joiners func(*HandlerContext) int
}

// awaitDurableJoiner waits until a duplicate joined the in-flight entry of testCase.
func awaitDurableJoiner(t *testing.T, handler *HandlerContext, testCase durableCallCase) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for testCase.joiners(handler) < 1 {
		if time.Now().After(deadline) {
			t.Fatal("the duplicate did not join the in-flight entry")
		}
		time.Sleep(time.Millisecond)
	}
}

func waitJoiners(handler *HandlerContext, name string) int {
	handler.wait.Lock()
	defer handler.wait.Unlock()
	if pending := handler.waits[name]; pending != nil {
		return pending.joiners
	}
	return 0
}

var durableCallCases = []durableCallCase{
	{"Sleep", func(handler *HandlerContext) error { return handler.Sleep("nap", time.Second) },
		func(handler *HandlerContext) int { return waitJoiners(handler, "nap") }},
	{"WaitForSignal", func(handler *HandlerContext) error {
		_, err := handler.WaitForSignal("approval")
		return err
	}, func(handler *HandlerContext) int {
		handler.signal.Lock()
		defer handler.signal.Unlock()
		if pending := handler.signals["approval"]; pending != nil {
			return pending.joiners
		}
		return 0
	}},
	{"WaitForHuman", func(handler *HandlerContext) error {
		_, err := handler.WaitForHuman("review", map[string]any{"step": 1})
		return err
	}, func(handler *HandlerContext) int {
		handler.human.Lock()
		defer handler.human.Unlock()
		if pending := handler.humanWaits["review"]; pending != nil {
			return pending.joiners
		}
		return 0
	}},
	{"RunChild", func(handler *HandlerContext) error {
		_, err := handler.RunChild("child", "child-type", map[string]any{"value": 1})
		return err
	}, func(handler *HandlerContext) int {
		handler.child.Lock()
		defer handler.child.Unlock()
		if pending := handler.children["child"]; pending != nil {
			return pending.joiners
		}
		return 0
	}},
	{"RunChildren", func(handler *HandlerContext) error {
		_, err := handler.RunChildren([]ChildTaskRequest{{Name: "child", Type: "child-type", Payload: 1}})
		return err
	}, func(handler *HandlerContext) int {
		handler.childSet.Lock()
		defer handler.childSet.Unlock()
		if pending := handler.childSetCall; pending != nil {
			return pending.joiners
		}
		return 0
	}},
}

// If the first call of a durable operation panics, each concurrent duplicate gets an error. The
// panic continues to the caller of the first call, and no duplicate waits forever.
func TestDurableCallPanicReleasesEveryDuplicate(t *testing.T) {
	for _, testCase := range durableCallCases {
		t.Run(testCase.name, func(t *testing.T) {
			executor := newPanickingDurableExecutor()
			handler := newDurableCallHandler(context.Background(), executor)
			panicked := make(chan any, 1)
			go func() {
				defer func() { panicked <- recover() }()
				_ = testCase.call(handler)
			}()
			awaitSignal(t, executor.entered, "the first call to reach PostgreSQL", func() { close(executor.release) })
			duplicate := make(chan error, 1)
			go func() { duplicate <- testCase.call(handler) }()
			// Release the first call only after the duplicate joined its in-flight entry.
			awaitDurableJoiner(t, handler, testCase)
			close(executor.release)

			if recovered := awaitSignal(t, panicked, "the first call to panic"); recovered != "the executor failed" {
				t.Fatalf("the first call recovered %v, want the executor panic", recovered)
			}
			err := awaitSignal(t, duplicate, "the duplicate to return")
			if err == nil || !strings.HasSuffix(err.Error(), "call panicked") {
				t.Fatalf("the duplicate returned %v, want the panic error", err)
			}
		})
	}
}

// A duplicate stops waiting for the first call when the handler context ends.
func TestDurableCallDuplicateReturnsWhenTheHandlerContextEnds(t *testing.T) {
	for _, testCase := range durableCallCases {
		t.Run(testCase.name, func(t *testing.T) {
			ctx, cancel := context.WithCancelCause(context.Background())
			executor := newPanickingDurableExecutor()
			handler := newDurableCallHandler(ctx, executor)
			first := make(chan any, 1)
			go func() {
				defer func() { first <- recover() }()
				_ = testCase.call(handler)
			}()
			awaitSignal(t, executor.entered, "the first call to reach PostgreSQL", func() { close(executor.release) })
			duplicate := make(chan error, 1)
			go func() { duplicate <- testCase.call(handler) }()
			awaitDurableJoiner(t, handler, testCase)
			lost := errors.New("lease lost")
			cancel(lost)

			if err := awaitSignal(t, duplicate, "the duplicate to return"); !errors.Is(err, lost) {
				t.Fatalf("the duplicate returned %v, want the context cause", err)
			}
			close(executor.release)
			awaitSignal(t, first, "the first call to end")
		})
	}
}

// waitTargetExecutor returns one scheduled status after release closes.
type waitTargetExecutor struct {
	entered chan struct{}
	release chan struct{}
	calls   atomic.Int64
}

func (executor *waitTargetExecutor) Query(context.Context, string, ...any) ([]Row, error) {
	if executor.calls.Add(1) == 1 {
		close(executor.entered)
	}
	<-executor.release
	return []Row{{rowStatusField: durableElapsedValue}}, nil
}

// A concurrent duplicate of a wait with another target gets a WaitConflictError, as a replay with
// another target does. A duplicate with the same target, in milliseconds, joins the first call.
func TestConcurrentWaitWithAnotherTargetConflicts(t *testing.T) {
	wakeAt := time.Now().Add(time.Hour).Truncate(time.Millisecond)
	for _, testCase := range []struct {
		name     string
		first    func(*HandlerContext) error
		second   func(*HandlerContext) error
		conflict bool
	}{
		{
			"another duration",
			func(handler *HandlerContext) error { return handler.Sleep("nap", time.Second) },
			func(handler *HandlerContext) error { return handler.Sleep("nap", 2*time.Second) },
			true,
		},
		{
			"a wake time against a duration",
			func(handler *HandlerContext) error { return handler.Sleep("nap", time.Second) },
			func(handler *HandlerContext) error { return handler.SleepUntil("nap", wakeAt) },
			true,
		},
		{
			"another wake time",
			func(handler *HandlerContext) error { return handler.SleepUntil("nap", wakeAt) },
			func(handler *HandlerContext) error { return handler.SleepUntil("nap", wakeAt.Add(time.Second)) },
			true,
		},
		{
			"the same wake time in milliseconds",
			func(handler *HandlerContext) error { return handler.SleepUntil("nap", wakeAt) },
			func(handler *HandlerContext) error {
				return handler.SleepUntil("nap", wakeAt.Add(100*time.Microsecond))
			},
			false,
		},
		{
			"the same duration",
			func(handler *HandlerContext) error { return handler.Sleep("nap", time.Second) },
			func(handler *HandlerContext) error { return handler.Sleep("nap", time.Second) },
			false,
		},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			executor := &waitTargetExecutor{entered: make(chan struct{}), release: make(chan struct{})}
			handler := newDurableCallHandler(context.Background(), executor)
			first := make(chan error, 1)
			go func() { first <- testCase.first(handler) }()
			awaitSignal(t, executor.entered, "the first wait to reach PostgreSQL", func() { close(executor.release) })
			second := make(chan error, 1)
			go func() { second <- testCase.second(handler) }()
			if testCase.conflict {
				var conflict *WaitConflictError
				if err := awaitSignal(t, second, "the duplicate wait to return"); !errors.As(err, &conflict) {
					t.Fatalf("the duplicate wait returned %v, want a WaitConflictError", err)
				}
				close(executor.release)
			} else {
				awaitDurableJoiner(t, handler, durableCallCase{joiners: func(handler *HandlerContext) int {
					return waitJoiners(handler, "nap")
				}})
				close(executor.release)
				if err := awaitSignal(t, second, "the duplicate wait to return"); err != nil {
					t.Fatalf("the duplicate wait returned %v", err)
				}
				if calls := executor.calls.Load(); calls != 1 {
					t.Fatalf("schedule_wait ran %d times, want 1", calls)
				}
			}
			if err := awaitSignal(t, first, "the first wait to return"); err != nil {
				t.Fatalf("the first wait returned %v", err)
			}
		})
	}
}
