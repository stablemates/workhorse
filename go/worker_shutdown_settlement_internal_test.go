package workhorse

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

// A release after the shutdown cancellation fails, as in a short database outage. The worker logs
// the catalogued event that the TypeScript and Python workers log, returns the error for Run, and
// lease recovery settles the task.
func TestWorkerLogsTheShutdownSettlementFailedEvent(t *testing.T) {
	var output bytes.Buffer
	worker := &Worker{
		workerID: "shutdown-worker",
		logger:   slog.New(slog.NewTextHandler(&output, nil)),
	}
	task := ClaimedTask{
		ID:         "11111111-1111-1111-1111-111111111111",
		Type:       "send-invoice",
		Queue:      "billing",
		Attempt:    2,
		FenceToken: 7,
	}

	outcome, err := worker.settleAfterShutdown(
		context.Background(),
		failingRegistryExecutor{},
		task,
		nil,
		errors.New("handler stopped"),
	)

	// The release settled nothing, so the attempt has no outcome, as in TypeScript. The handler
	// metrics then count no execution.
	if outcome != handlerOutcomeUnknown {
		t.Fatalf("expected the unknown outcome, received %v", outcome)
	}
	// SM-2073: Run returns this error, as Ruby, Rust, the JVM, and .NET do.
	if err == nil || err.Error() != "registry is offline" {
		t.Fatalf("expected the release error, received %v", err)
	}
	logged := output.String()
	for _, field := range []string{
		"level=WARN",
		`msg="Worker could not settle a task after the shutdown abort"`,
		"event.name=workhorse.worker.shutdown_settlement_failed",
		"workhorse.task.id=" + task.ID,
		"workhorse.queue.name=billing",
		"workhorse.worker.id=shutdown-worker",
		"error.type=*errors.errorString",
	} {
		if !strings.Contains(logged, field) {
			t.Fatalf("expected %s in the warning:\n%s", field, logged)
		}
	}
	// docs/architecture/telemetry.md, "Log content limits": a record never holds the error message.
	if strings.Contains(logged, "registry is offline") {
		t.Fatalf("the warning holds the error message:\n%s", logged)
	}
}

// A failure write after the shutdown cancellation fails. The attempt settled nothing, so it has no
// outcome, and the handler metrics count no execution.
func TestAFailedFailureWriteAfterTheStopHasNoOutcome(t *testing.T) {
	worker := &Worker{
		workerID: "shutdown-worker",
		logger:   slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil)),
	}
	task := ClaimedTask{
		ID:         "11111111-1111-1111-1111-111111111111",
		Type:       "send-invoice",
		Queue:      "billing",
		Attempt:    2,
		FenceToken: 7,
	}

	outcome, err := worker.failAfterShutdown(context.Background(), failingRegistryExecutor{}, task, errors.New("handler failed"))

	if err == nil {
		t.Fatal("expected the failure write error")
	}
	if outcome != handlerOutcomeUnknown {
		t.Fatalf("expected the unknown outcome, received %v", outcome)
	}
}

// SM-2073: a panic in execute outside the handler, such as in the Error method of a handler error,
// after the stop. failPanickedExecution writes the failure; when that write fails, Run must see
// the error instead of the stop's cancellation.
func TestFailPanickedExecutionReturnsAFailedWriteAfterTheStop(t *testing.T) {
	worker := &Worker{
		workerID: "shutdown-worker",
		logger:   slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil)),
	}
	task := ClaimedTask{
		ID:         "11111111-1111-1111-1111-111111111111",
		Type:       "send-invoice",
		Queue:      "billing",
		Attempt:    2,
		FenceToken: 7,
	}
	stopped, stop := context.WithCancel(context.Background())
	stop()

	_, err := worker.failPanickedExecution(stopped, failingRegistryExecutor{}, task, "defect", nil)

	if err == nil || errors.Is(err, context.Canceled) {
		t.Fatalf("expected the failed write, received %v", err)
	}
}

// cancelledFailureExecutor fails the failure write with a cancellation, as a driver can report it,
// and records whether that write ran on a live context.
type cancelledFailureExecutor struct{ sawLiveWrite bool }

func (executor *cancelledFailureExecutor) Query(ctx context.Context, sql string, _ ...any) ([]Row, error) {
	if sql == protocolStatementRegistry[failStatementName] {
		executor.sawLiveWrite = ctx.Err() == nil
		return nil, fmt.Errorf("failure write canceled: %w", context.Canceled)
	}
	return nil, fmt.Errorf("unexpected statement: %s", sql)
}

// SM-2073: the stop cancels the execution while RetryDelay runs, so failAttempt sends fail_v1 on the
// unwind window. That write fails with a cancellation. The drain must keep the error, or Run would
// report a clean stop.
func TestFailureWriteDetachedByTheStopReachesTheDrain(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	worker := newDefaultWorker(t, WorkerOptions{
		RetryDelay: func(int, ClaimedTask) *time.Duration {
			cancel()
			return nil
		},
	})
	var output bytes.Buffer
	worker.logger = slog.New(slog.NewTextHandler(&output, nil))
	executor := &cancelledFailureExecutor{}

	err := worker.execute(ctx, executor, claimedResultTask(t), func(
		context.Context, any, *HandlerContext,
	) (any, error) {
		return nil, errors.New("handler failure before the cancellation")
	})

	if !executor.sawLiveWrite {
		t.Fatal("the failure write did not run on the unwind window")
	}
	results := make(chan executionResult, 1)
	results <- executionResult{err: err}
	if _, drained := worker.drainExecutions(ctx, results, 1, nil, func() {}); drained == nil {
		t.Fatalf("execute returned %T %v, and the drain dropped it", err, err)
	}
	// The failed write is logged as every other settlement failure after the stop is.
	if !strings.Contains(output.String(), "event.name=workhorse.worker.shutdown_settlement_failed") {
		t.Fatalf("expected the shutdown settlement failure event:\n%s", output.String())
	}
}

// detachedSettlementExecutor answers the failure write and the cancellation acknowledgement that
// failAttempt sends on the unwind window. Each statement must run on a live context.
type detachedSettlementExecutor struct {
	state       string
	failError   error
	ackError    error
	ackAccepted bool
}

func (executor detachedSettlementExecutor) Query(ctx context.Context, sql string, _ ...any) ([]Row, error) {
	if ctx.Err() != nil {
		return nil, fmt.Errorf("expected the live unwind context: %w", ctx.Err())
	}
	switch sql {
	case protocolStatementRegistry[failStatementName]:
		if executor.failError != nil {
			return nil, executor.failError
		}
		return []Row{{rowStateField: executor.state}}, nil
	case protocolStatementRegistry[acknowledgeCancelStatementName]:
		if executor.ackError != nil {
			return nil, executor.ackError
		}
		return []Row{{rowAcceptedField: executor.ackAccepted}}, nil
	}
	return nil, fmt.Errorf("unexpected statement: %s", sql)
}

// SM-2073: each write that failAttempt sends after the stop moved it into the unwind window reaches
// the drain when it fails with a cancellation, and a success or a lost lease ends no run.
func TestDetachedFailureSettlementPaths(t *testing.T) {
	cancelled := fmt.Errorf("driver: %w", context.Canceled)
	for _, test := range []struct {
		name     string
		executor detachedSettlementExecutor
		keeps    bool
	}{
		{"failure write", detachedSettlementExecutor{failError: cancelled}, true},
		{"acknowledgement", detachedSettlementExecutor{state: workerFailureCancelRequested, ackError: cancelled}, true},
		{"reconciliation", detachedSettlementExecutor{state: workerFailureStale, ackError: cancelled}, true},
		{"success", detachedSettlementExecutor{state: workerFailureFailed}, false},
		{"lost lease", detachedSettlementExecutor{state: workerFailureCancelRequested}, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			worker := newDefaultWorker(t, WorkerOptions{
				RetryDelay: func(int, ClaimedTask) *time.Duration {
					cancel()
					return nil
				},
			})

			err := worker.execute(ctx, test.executor, claimedResultTask(t), func(
				context.Context, any, *HandlerContext,
			) (any, error) {
				return nil, errors.New("handler failure before the cancellation")
			})

			results := make(chan executionResult, 1)
			results <- executionResult{err: err}
			_, drained := worker.drainExecutions(ctx, results, 1, nil, func() {})
			if test.keeps && drained == nil {
				t.Fatalf("execute returned %T %v, and the drain dropped it", err, err)
			}
			if !test.keeps && err != nil {
				t.Fatalf("expected no error of the run, received %v", err)
			}
		})
	}
}

// SM-2073: the acknowledgement after the stop finds the lease lost. The handler outcome stays
// lease_lost, as it is without the stop, and the run does not fail.
func TestDetachedAcknowledgementKeepsTheLostLeaseOutcome(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var output bytes.Buffer
	worker := newDefaultWorker(t, WorkerOptions{
		RetryDelay: func(int, ClaimedTask) *time.Duration {
			cancel()
			return nil
		},
	})
	worker.logger = slog.New(slog.NewTextHandler(&output, nil))

	err := worker.execute(ctx, detachedSettlementExecutor{state: workerFailureCancelRequested},
		claimedResultTask(t), func(context.Context, any, *HandlerContext) (any, error) {
			return nil, errors.New("handler failure before the cancellation")
		})

	if err != nil {
		t.Fatalf("a lost lease must not fail Run: %v", err)
	}
	if !strings.Contains(output.String(), "workhorse.handler.outcome=lease_lost") {
		t.Fatalf("expected the lease_lost outcome:\n%s", output.String())
	}
	if strings.Contains(output.String(), "workhorse.worker.shutdown_settlement_failed") {
		t.Fatalf("a lost lease is not a failed settlement:\n%s", output.String())
	}
}

func TestFailAfterShutdownLogsAFailedWriteOnce(t *testing.T) {
	synctest.Test(t, testExpiredFailureWindow)
}

func testExpiredFailureWindow(t *testing.T) {
	var output bytes.Buffer
	worker := newDefaultWorker(t, WorkerOptions{
		RetryDelay: func(int, ClaimedTask) *time.Duration {
			time.Sleep(2 * handlerUnwindPeriod)
			return nil
		},
	})
	worker.logger = slog.New(slog.NewTextHandler(&output, nil))

	window, cancel := context.WithTimeout(context.Background(), handlerUnwindPeriod)
	defer cancel()
	_, err := worker.failAfterShutdown(window,
		detachedSettlementExecutor{failError: errors.New("failure write failed")},
		claimedResultTask(t), errors.New("handler failure"))

	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected the original unwind deadline to end the write, received %v", err)
	}
	if logged := strings.Count(output.String(), "event.name=workhorse.worker.shutdown_settlement_failed"); logged != 1 {
		t.Fatalf("expected one shutdown settlement failure event, received %d:\n%s", logged, output.String())
	}
}

// lostLeaseExecutor answers every statement with a lost lease, as a fenced write does after lease
// recovery or an expiry took the task.
type lostLeaseExecutor struct{ err error }

func (executor lostLeaseExecutor) Query(context.Context, string, ...any) ([]Row, error) {
	return nil, executor.err
}

// SM-2074: a settlement write after the stop that finds the lease lost is not a failed write. The
// attempt is lease_lost, Run gets no error, and the worker writes no shutdown settlement warning.
func TestAfterShutdownSettlementDoesNotLogALostLease(t *testing.T) {
	task := ClaimedTask{
		ID:         "11111111-1111-1111-1111-111111111111",
		Type:       "send-invoice",
		Queue:      "billing",
		Attempt:    2,
		FenceToken: 7,
	}
	settlements := []struct {
		name   string
		settle func(*Worker, Executor) (handlerOutcome, error)
	}{
		{"release", func(worker *Worker, executor Executor) (handlerOutcome, error) {
			return worker.settleAfterShutdown(context.Background(), executor, task, nil,
				errors.New("handler stopped"))
		}},
		{"completion", func(worker *Worker, executor Executor) (handlerOutcome, error) {
			return worker.settleAfterShutdown(context.Background(), executor, task, []byte("null"), nil)
		}},
		{"failure", func(worker *Worker, executor Executor) (handlerOutcome, error) {
			return worker.failAfterShutdown(context.Background(), executor, task, errors.New("handler failed"))
		}},
	}
	for _, settlement := range settlements {
		for _, lost := range []error{fmt.Errorf("fenced write: %w", ErrStaleLease), errExpirationNotDue} {
			t.Run(settlement.name+"/"+lost.Error(), func(t *testing.T) {
				var output bytes.Buffer
				worker := newDefaultWorker(t, WorkerOptions{})
				worker.logger = slog.New(slog.NewTextHandler(&output, nil))

				outcome, err := settlement.settle(worker, lostLeaseExecutor{err: lost})

				if outcome != handlerOutcomeLeaseLost {
					t.Fatalf("expected the lease_lost outcome, received %v", outcome)
				}
				if shutdownSettlementError(err) != nil {
					t.Fatalf("a lost lease must not fail Run: %v", err)
				}
				if strings.Contains(output.String(), shutdownSettlementFailedEvent) {
					t.Fatalf("a lost lease is not a failed settlement:\n%s", output.String())
				}
			})
		}
	}
}

// stopDuringMarshal is a handler result whose MarshalJSON runs while the stop arrives. It counts its
// calls, so a test can prove that the worker encodes the value only once.
type stopDuringMarshal struct {
	stop    context.CancelFunc
	calls   *int
	encoded string
}

func (value stopDuringMarshal) MarshalJSON() ([]byte, error) {
	*value.calls++
	value.stop()
	if value.encoded != "" {
		return []byte(value.encoded), nil
	}
	return []byte(`{"total":3}`), nil
}

// stoppedCompletionExecutor answers the statements of a completion whose result check the stop
// interrupted. Each statement refuses a cancelled context, as a driver does. The contract query
// can stop the execution itself on its first call, and completeError fails the completion.
type stoppedCompletionExecutor struct {
	stopAtContractQuery context.CancelFunc
	stopAtCompletion    context.CancelFunc
	contractError       error
	contractDocument    any
	checkDeadline       time.Time
	writeDeadline       time.Time
	envelope            []byte
	completeError       error
	contractQueries     int
	completions         [][]byte
	statements          []string
}

func (executor *stoppedCompletionExecutor) Query(ctx context.Context, sql string, arguments ...any) ([]Row, error) {
	executor.statements = append(executor.statements, sql)
	if sql == protocolStatementRegistry[getContractDefinitionStatementName] {
		executor.contractQueries++
		if executor.stopAtContractQuery != nil && executor.contractQueries == 1 {
			executor.stopAtContractQuery()
		}
	}
	if ctx.Err() != nil {
		return nil, fmt.Errorf("driver: %w", ctx.Err())
	}
	switch sql {
	case protocolStatementRegistry[getContractDefinitionStatementName]:
		executor.checkDeadline, _ = ctx.Deadline()
		if executor.contractDocument == nil || executor.contractError != nil {
			return nil, executor.contractError
		}
		return []Row{{contractSchemaField: executor.contractDocument}}, nil
	case protocolStatementRegistry[completeStatementName]:
		executor.writeDeadline, _ = ctx.Deadline()
		encoded, _ := arguments[len(arguments)-1].([]byte)
		executor.completions = append(executor.completions, encoded)
		if executor.stopAtCompletion != nil {
			executor.stopAtCompletion()
			return nil, fmt.Errorf("driver: %w", ctx.Err())
		}
		if executor.completeError != nil {
			return nil, executor.completeError
		}
		return []Row{{rowAcceptedField: true}}, nil
	case protocolStatementRegistry[failStatementName]:
		executor.writeDeadline, _ = ctx.Deadline()
		executor.envelope, _ = arguments[len(arguments)-2].([]byte)
		return []Row{{rowStateField: workerFailureFailed}}, nil
	case protocolStatementRegistry[releaseOwnedStatementName]:
		executor.writeDeadline, _ = ctx.Deadline()
		return []Row{{rowStatusField: workerReleaseReleased}}, nil
	}
	return nil, fmt.Errorf("unexpected statement: %s", sql)
}

// drainResult gives the error of one execution to the drain after the stop and returns what the
// drain keeps for Run.
func drainResult(t *testing.T, worker *Worker, stopped context.Context, err error) error {
	t.Helper()
	results := make(chan executionResult, 1)
	results <- executionResult{err: err}
	_, kept := worker.drainExecutions(stopped, results, 1, nil, func() {})
	return kept
}

// ADR 0117, rule 3: a handler returns a value before its cancellation, and the stop arrives while
// MarshalJSON encodes it. The value is one that the task can store, so the worker completes the
// task in the unwind window with the bytes it already encoded. Lease recovery must not get the
// task, and the stop stays clean.
func TestAValueEncodedWhileTheStopArrivesCompletesInTheUnwindWindow(t *testing.T) {
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	var output bytes.Buffer
	worker := newDefaultWorker(t, WorkerOptions{})
	worker.logger = slog.New(slog.NewTextHandler(&output, nil))
	executor := &stoppedCompletionExecutor{}
	calls := 0

	err := worker.execute(ctx, executor, claimedResultTask(t), func(
		context.Context, any, *HandlerContext,
	) (any, error) {
		return stopDuringMarshal{stop: stop, calls: &calls}, nil
	})

	if len(executor.completions) != 1 || string(executor.completions[0]) != `{"total":3}` {
		t.Fatalf("expected one completion with the encoded bytes, received %q", executor.completions)
	}
	if calls != 1 {
		t.Fatalf("expected one MarshalJSON call, received %d", calls)
	}
	if kept := drainResult(t, worker, ctx, err); kept != nil {
		t.Fatalf("a completed task must not fail the stop: %T %v", kept, kept)
	}
	if !strings.Contains(output.String(), "workhorse.handler.outcome=succeeded") {
		t.Fatalf("expected the succeeded outcome:\n%s", output.String())
	}
}

// SM-2073: the completion that the stop moved into the unwind window fails. The drain keeps the
// error, also when the driver reports it as a cancellation, so Run does not report a clean stop.
func TestAFailedCompletionOfAValueEncodedAtTheStopReachesTheDrain(t *testing.T) {
	for _, completeError := range []error{
		fmt.Errorf("completion write canceled: %w", context.Canceled),
		errors.New("connection lost during completion"),
	} {
		t.Run(completeError.Error(), func(t *testing.T) {
			ctx, stop := context.WithCancel(context.Background())
			defer stop()
			var output bytes.Buffer
			worker := newDefaultWorker(t, WorkerOptions{})
			worker.logger = slog.New(slog.NewTextHandler(&output, nil))
			executor := &stoppedCompletionExecutor{completeError: completeError}
			calls := 0

			err := worker.execute(ctx, executor, claimedResultTask(t), func(
				context.Context, any, *HandlerContext,
			) (any, error) {
				return stopDuringMarshal{stop: stop, calls: &calls}, nil
			})

			if len(executor.completions) != 1 {
				t.Fatalf("expected one completion on the unwind window, received %d", len(executor.completions))
			}
			if kept := drainResult(t, worker, ctx, err); kept == nil {
				t.Fatalf("execute returned %T %v, and the drain dropped it", err, err)
			}
			if !strings.Contains(output.String(), "event.name=workhorse.worker.shutdown_settlement_failed") {
				t.Fatalf("expected the shutdown settlement failure event:\n%s", output.String())
			}
		})
	}
}

func TestShutdownResultCheckAndWriteShareOneDeadline(t *testing.T) {
	objectContract := map[string]any{contractResultSchemaField: map[string]any{"type": "object"}}
	for _, phase := range []string{"during query", "during encode", "after return", "before return"} {
		for _, test := range []struct {
			name     string
			encoded  string
			document any
			refusal  string
			message  string
		}{
			{"accepted", `{"total":3}`, objectContract, "", ""},
			{"refused", `[1]`, objectContract, "TaskContractValidationError", "payload.task result does not satisfy contract version v1"},
			{"missing", `[1]`, nil, "TaskContractUnavailableError", "payload.task contract version v1 is unavailable"},
			{"malformed", `[1]`, 42, "Error", "invalid contract definition returned by PostgreSQL"},
			{"decode", `[1]`, `{`, "Error", "unexpected EOF"},
			{"compile", `[1]`, map[string]any{contractResultSchemaField: 42}, "Error", "$ must be an object or boolean JSON Schema"},
		} {
			t.Run(phase+"/"+test.name, func(t *testing.T) {
				executor := &stoppedCompletionExecutor{contractDocument: test.document}
				log, kept := runStoppedResultCheck(t, phase, executor, test.encoded)
				if kept != nil || strings.Contains(log, shutdownSettlementFailedEvent) {
					t.Fatalf("unexpected shutdown error %v:\n%s", kept, log)
				}
				write := completeStatementName
				switch {
				case test.refusal == "":
					if len(executor.completions) != 1 || string(executor.completions[0]) != test.encoded {
						t.Fatalf("expected one completion with the encoded bytes, received %q", executor.completions)
					}
				case phase == "before return":
					write = releaseOwnedStatementName
				default:
					write = failStatementName
					var envelope map[string]any
					if err := json.Unmarshal(executor.envelope, &envelope); err != nil {
						t.Fatal(err)
					}
					if envelope[errorNameField] != test.refusal || envelope[errorMessageField] != test.message {
						t.Fatalf("expected %s: %s, received %s", test.refusal, test.message, executor.envelope)
					}
				}
				if !slices.Equal(executor.statements[executor.contractQueries:], []string{protocolStatementRegistry[write]}) {
					t.Fatalf("expected only %s after the check, received %q", write, executor.statements)
				}
				if executor.checkDeadline.IsZero() || !executor.checkDeadline.Equal(executor.writeDeadline) {
					t.Fatalf("check deadline %v, write deadline %v", executor.checkDeadline, executor.writeDeadline)
				}
			})
		}
	}
}

func TestResultQueryErrorOutsideShutdownKeepsItsFailureEnvelope(t *testing.T) {
	worker := newDefaultWorker(t, WorkerOptions{})
	task := claimedResultTask(t)
	version := "v1"
	task.ContractVersion = &version
	failure := &TaskContractUnavailableError{TaskType: task.Type, Version: version}
	executor := &stoppedCompletionExecutor{contractError: failure}
	err := worker.execute(context.Background(), executor, task, func(context.Context, any, *HandlerContext) (any, error) {
		return 3, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	var envelope map[string]any
	if err := json.Unmarshal(executor.envelope, &envelope); err != nil {
		t.Fatal(err)
	}
	if envelope[errorNameField] != "TaskContractUnavailableError" || envelope[errorMessageField] != failure.Error() {
		t.Fatalf("unexpected failure envelope: %s", executor.envelope)
	}
}

func TestShutdownResultLookupFailureReachesTheDrainWithoutAWrite(t *testing.T) {
	for _, phase := range []string{"during query", "during encode", "after return", "before return"} {
		for _, failure := range []error{
			fmt.Errorf("lookup timeout: %w", context.DeadlineExceeded),
			fmt.Errorf("lookup cancelled: %w", context.Canceled),
			errors.New("connection lost during lookup"),
			&TaskContractUnavailableError{TaskType: "payload.task", Version: "v1"},
		} {
			t.Run(phase+"/"+failure.Error(), func(t *testing.T) {
				executor := &stoppedCompletionExecutor{contractError: failure}
				log, kept := runStoppedResultCheck(t, phase, executor, `{"total":3}`)
				if len(executor.statements) != executor.contractQueries {
					t.Errorf("unexpected settlement after a failed lookup: %q", executor.statements)
				}
				if kept == nil || kept.Error() != failure.Error() || errors.Is(kept, context.Canceled) {
					t.Errorf("expected the drain to keep %v, received %T %v", failure, kept, kept)
				}
				if !errors.Is(failure, context.Canceled) && kept != failure {
					t.Errorf("the drain did not keep the original query error: %T %v", kept, kept)
				}
				if strings.Count(log, "event.name="+shutdownSettlementFailedEvent) != 1 {
					t.Errorf("expected one shutdown settlement warning:\n%s", log)
				}
			})
		}
	}
}

func runStoppedResultCheck(t *testing.T, phase string, executor *stoppedCompletionExecutor, encoded string) (string, error) {
	t.Helper()
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	var output bytes.Buffer
	worker := newDefaultWorker(t, WorkerOptions{})
	worker.logger = slog.New(slog.NewTextHandler(&output, nil))
	task := claimedResultTask(t)
	version := "v1"
	task.ContractVersion = &version
	calls := 0
	queries := 1
	err := worker.execute(ctx, executor, task, func(_ context.Context, _ any, durability *HandlerContext) (any, error) {
		result := stopDuringMarshal{stop: func() {}, calls: &calls, encoded: encoded}
		switch phase {
		case "during query":
			executor.stopAtContractQuery = stop
			queries = 2
		case "during encode":
			result.stop = stop
		case "after return":
			durability.markReturned()
			stop()
		case "before return":
			stop()
		}
		return result, nil
	})
	if executor.checkDeadline.IsZero() {
		t.Fatal("the contract query had no unwind deadline")
	}
	if executor.contractQueries != queries || calls != 1 {
		t.Fatalf("expected %d queries and one encode, received %d and %d", queries, executor.contractQueries, calls)
	}
	kept := drainResult(t, worker, ctx, err)
	return output.String(), kept
}

func TestShutdownInterruptsAnInFlightCompletionWithoutRetry(t *testing.T) {
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	var output bytes.Buffer
	worker := newDefaultWorker(t, WorkerOptions{})
	worker.logger = slog.New(slog.NewTextHandler(&output, nil))
	executor := &stoppedCompletionExecutor{stopAtCompletion: stop}
	err := worker.execute(ctx, executor, claimedResultTask(t), func(context.Context, any, *HandlerContext) (any, error) {
		return 3, nil
	})
	if !errors.Is(err, context.Canceled) || len(executor.completions) != 1 || len(executor.statements) != 1 {
		t.Fatalf("expected one interrupted completion, received %q and %v", executor.statements, err)
	}
	if kept := drainResult(t, worker, ctx, err); kept != nil {
		t.Fatalf("the drain kept an interrupted write: %v", kept)
	}
	if strings.Contains(output.String(), shutdownSettlementFailedEvent) {
		t.Fatalf("unexpected shutdown settlement warning:\n%s", output.String())
	}
}
