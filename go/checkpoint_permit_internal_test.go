package workhorse

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"reflect"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stablemates/workhorse/go/internal/testdatabase"
)

type permitQuery func(context.Context, string, ...any) ([]Row, error)

func (query permitQuery) Query(ctx context.Context, statement string, args ...any) ([]Row, error) {
	return query(ctx, statement, args...)
}

func permitRow(status string) Row {
	row := Row{"status": status, "checkpoint_value": nil, "attempt": nil, "fence_token": nil,
		"worker_id": nil, "created_at": nil, "input_fingerprint": nil}
	if status == "existing" || status == "input_conflict" {
		row["attempt"], row["fence_token"], row["worker_id"], row["created_at"] = int32(1), "7", "other", time.Now()
	}
	return row
}

func permitHandler(t *testing.T, executor Executor) *HandlerContext {
	t.Helper()
	handler := newCheckpointInputHandler(&checkpointInputExecutor{saved: Row{"status": "saved", "checkpoint_value": "saved"}})
	handler.Task.Type, handler.Task.Attempt = "run", 2
	handler.context, handler.cancel = context.WithCancelCause(t.Context())
	t.Cleanup(func() { handler.cancel(nil) })
	handler.permits.executor = executor
	return handler
}

func TestCheckpointPermitValidatesBeforeLeaseOrJoin(t *testing.T) {
	executor := &scriptedExecutor{}
	handler := permitHandler(t, executor)
	handler.checkpoints = map[string]*checkpointCall{"step": {fingerprint: new(chargeFingerprint)}}
	handler.cancel(ErrLeaseLost)
	operation := refusedOperation(t)
	check := func(name, budget string, cost *int, callback func() (any, error), options ...CheckpointOptions) {
		t.Helper()
		_, err := handler.CheckpointWithPermit(name, callback, CheckpointPermit{Budget: budget, Cost: cost}, options...)
		if err == nil || errors.Is(err, ErrLeaseLost) {
			t.Errorf("accepted invalid arguments %q, %q, %v: %v", name, budget, cost, err)
		}
	}
	for _, text := range []string{"", "a\x00b", "\xff"} {
		check(text, "budget", nil, operation)
		check("step", text, nil, operation)
	}
	check(strings.Repeat("界", 201), "budget", nil, operation)
	check("step", strings.Repeat("é", 129), nil, operation)
	for _, cost := range []int{-1, 0, 1_000_001} {
		check("step", "budget", &cost, operation)
	}
	check("step", "budget", nil, nil)
	check("step", "budget", nil, operation, CheckpointOptions{}, CheckpointOptions{})
	check("step", "budget", nil, operation, CheckpointOptions{math.NaN()})
	for _, name := range []string{"step", strings.Repeat("界", 200)} {
		_, err := handler.CheckpointWithPermit(name, operation, CheckpointPermit{strings.Repeat("é", 128), new(1_000_000)}, CheckpointOptions{1})
		if !errors.Is(err, ErrLeaseLost) {
			t.Errorf("valid stale call: %v", err)
		}
	}
	handler.Task.fastTier = true
	var unsupported *FastTierUnsupportedError
	if _, err := handler.CheckpointWithPermit("step", operation, CheckpointPermit{Budget: "budget"}); !errors.As(err, &unsupported) {
		t.Fatalf("fast tier: %v", err)
	}
	handler.Task.fastTier, handler.batch = false, true
	check("step", "budget", nil, operation)
	if len(executor.sent) != 0 || handler.checkpoints["step"].joiners != 0 {
		t.Fatal("invalid or stale call reached admission or joined a checkpoint")
	}
}

func TestCheckpointPermitJoinsByInputAlone(t *testing.T) {
	for _, metered := range []bool{false, true} {
		t.Run(fmt.Sprint(metered), func(t *testing.T) {
			executor := &scriptedExecutor{row: permitRow("granted")}
			handler := permitHandler(t, executor)
			entered, release := make(chan struct{}), make(chan struct{})
			initiator := make(chan checkpointResult, 1)
			go func() {
				callback := func() (any, error) {
					close(entered)
					<-release
					return "saved", nil
				}
				var value any
				var err error
				if metered {
					value, err = handler.CheckpointWithPermit("charge-card", callback, CheckpointPermit{Budget: "first"}, CheckpointOptions{chargeInput})
				} else {
					value, err = handler.Checkpoint("charge-card", callback, CheckpointOptions{chargeInput})
				}
				initiator <- checkpointResult{value, err}
			}()
			awaitSignal(t, entered, "first operation")
			ordinary := startDuplicate(handler, "charge-card")
			permitted := make(chan checkpointResult, 1)
			go func() {
				value, err := handler.CheckpointWithPermit("charge-card", refusedOperation(t), CheckpointPermit{Budget: "other", Cost: new(20)}, CheckpointOptions{chargeInput})
				permitted <- checkpointResult{value, err}
			}()
			awaitJoiners(t, handler, "charge-card", 2)
			_, err := handler.CheckpointWithPermit("charge-card", refusedOperation(t), CheckpointPermit{Budget: "other"}, CheckpointOptions{discountedInput})
			close(release)
			digest, _ := CheckpointInputFingerprint(discountedInput)
			requireInputConflict(t, err, chargeFingerprint, digest)
			for _, joined := range []<-chan checkpointResult{initiator, ordinary, permitted} {
				if result := awaitDuplicate(t, joined); result.value != "saved" || result.err != nil {
					t.Fatalf("joined result: %+v", result)
				}
			}
			if (metered && len(executor.sent) != 1) || (!metered && len(executor.sent) != 0) || inFlightCheckpoints(handler) != 0 {
				t.Fatalf("admissions: %v", executor.sent)
			}
		})
	}
}

func TestCheckpointPermitDrainsFiveSavesWithoutPolling(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var modes []bool
		var saved, operations atomic.Int32
		release := make(chan struct{})
		handler := permitHandler(t, permitQuery(func(_ context.Context, statement string, args ...any) ([]Row, error) {
			if statement != protocolStatementRegistry["checkpoint_permit_v1"] {
				t.Errorf("unexpected statement: %s", statement)
			}
			modes = append(modes, args[7].(bool))
			if len(modes) == 6 {
				return []Row{permitRow("denied")}, nil
			}
			return []Row{permitRow("granted")}, nil
		}))
		handler.executor = permitQuery(func(_ context.Context, statement string, args ...any) ([]Row, error) {
			if statement != protocolStatementRegistry["save_checkpoint_v3"] {
				t.Errorf("unexpected statement: %s", statement)
			}
			saved.Add(1)
			<-release
			return []Row{{"status": "saved", "checkpoint_value": args[3]}}, nil
		})
		var logs internalLogBuffer
		handler.logger = slog.New(slog.NewJSONHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
		for index := range 10 {
			go func() {
				name := fmt.Sprint(index)
				value, err := handler.CheckpointWithPermit(name, func() (any, error) {
					operations.Add(1)
					return name, nil
				}, CheckpointPermit{Budget: "budget"})
				if err != nil || value != name {
					t.Errorf("%s: %v, %v", name, value, err)
				}
			}()
		}
		synctest.Wait()
		time.Sleep(time.Minute)
		synctest.Wait()
		if !slices.Equal(modes, []bool{true, false, false, false, false, false}) || saved.Load() != 5 || len(logs.records(t, checkpointPermitEvent)) != 5 {
			t.Errorf("during drain: modes=%v saves=%d", modes, saved.Load())
		}
		close(release)
		synctest.Wait()
		if len(modes) != 11 || !modes[6] || operations.Load() != 10 || saved.Load() != 10 || inFlightCheckpoints(handler) != 0 || handler.permits.pending() != nil {
			t.Errorf("after refill: modes=%v calls=%d saves=%d", modes, operations.Load(), saved.Load())
		}
	})
}

func TestCheckpointPermitCancellationBreaksWaits(t *testing.T) {
	for _, cause := range []error{context.Canceled, ErrExecutionTimeout, ErrDeadlineExceeded, ErrLeaseLost, ErrCancellationRequested} {
		t.Run(cause.Error(), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				executor := &answeringExecutor{answers: []executorAnswer{{rows: []Row{permitRow("granted")}}, {rows: []Row{permitRow("denied")}}}}
				handler := permitHandler(t, executor)
				var logs internalLogBuffer
				handler.logger = slog.New(slog.NewJSONHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
				permit := CheckpointPermit{Budget: "provider"}
				results := make(chan error, 3)
				go func() {
					_, err := handler.CheckpointWithPermit("outer", func() (any, error) {
						return handler.CheckpointWithPermit("nested", refusedOperation(t), permit)
					}, permit)
					results <- err
				}()
				synctest.Wait()
				for _, name := range []string{"outer", "queued"} {
					go func() {
						_, err := handler.CheckpointWithPermit(name, refusedOperation(t), permit)
						results <- err
					}()
				}
				synctest.Wait()
				handler.cancel(cause)
				synctest.Wait()
				if len(results) != 3 || len(executor.answers) != 0 || inFlightCheckpoints(handler) != 0 || handler.permits.pending() != nil || len(logs.records(t, checkpointPermitEvent)) != 1 {
					t.Fatalf("results=%d decisions left=%d", len(results), len(executor.answers))
				}
				for range 3 {
					if err := <-results; !errors.Is(err, cause) {
						t.Errorf("got %v, want %v", err, cause)
					}
				}
			})
		})
	}
}

func TestCheckpointPermitTransportAndLogs(t *testing.T) {
	for _, stdout := range []bool{false, true} {
		t.Run(fmt.Sprint(stdout), func(t *testing.T) {
			var logs internalLogBuffer
			output := &fakeStdoutOutput{}
			calls := 0
			digest, _ := CheckpointInputFingerprint(json.RawMessage("null"))
			handler := permitHandler(t, permitQuery(func(_ context.Context, statement string, args ...any) ([]Row, error) {
				calls++
				if !slices.Equal(args, []any{"task", "worker", int64(1), "step", digest, "provider", 1, true}) || statement != protocolStatementRegistry["checkpoint_permit_v1"] {
					t.Fatalf("%s: %v", statement, args)
				}
				if calls == 1 {
					return nil, sqlStateError("40P01")
				}
				return []Row{permitRow("existing")}, nil
			}))
			if stdout {
				handler.logger = stdoutTestLogger(stdoutSeverityDebug, fakeWriter(output, &reportRecorder{}))
			} else {
				handler.logger = slog.New(slog.NewJSONHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
			}
			value, err := handler.CheckpointWithPermit("step", refusedOperation(t), CheckpointPermit{Budget: "provider"}, CheckpointOptions{json.RawMessage("null")})
			if err != nil || value != nil || calls != 2 {
				t.Fatalf("hit: %v, %v, %d calls", value, err, calls)
			}
			var attributes map[string]any
			if stdout {
				text, _ := output.snapshot()
				lines := stdoutLines(t, text)
				if len(lines) != 1 || lines[0]["eventName"] != "workhorse.task.checkpoint_permit" || lines[0]["severityText"] != "DEBUG" || lines[0]["body"] != "Checkpoint permit decided" {
					t.Fatalf("stdout: %s", text)
				}
				attributes = stdoutAttributes(lines[0])
			} else {
				records := logs.records(t, "workhorse.task.checkpoint_permit")
				if len(records) != 1 || records[0]["level"] != "DEBUG" || records[0]["msg"] != "Checkpoint permit decided" {
					t.Fatalf("supplied logger: %v", records)
				}
				attributes = records[0]
				for _, key := range []string{"level", "time", "msg", "event.name"} {
					delete(attributes, key)
				}
			}
			want := map[string]any{"workhorse.task.id": "task", "workhorse.task.type": "run", "workhorse.queue.name": "defaults", "workhorse.worker.id": "worker",
				"workhorse.task.attempt": float64(2), "workhorse.checkpoint.name": "step", "workhorse.budget.name": "provider", "workhorse.checkpoint.permit.cost": float64(1), "workhorse.operation.status": "existing"}
			if !reflect.DeepEqual(attributes, want) {
				t.Fatalf("attributes=%v", attributes)
			}
		})
	}
}

func TestCheckpointPermitRejectsUnconfirmedDecisions(t *testing.T) {
	invalidGrant := permitRow("granted")
	invalidGrant["worker_id"] = "worker"
	for _, answer := range []executorAnswer{
		{}, {rows: []Row{permitRow("granted"), permitRow("granted")}}, {rows: []Row{invalidGrant}},
		{rows: []Row{{"status": "granted"}}}, {rows: []Row{permitRow("denied")}}, {rows: []Row{permitRow("unknown")}},
		{rows: []Row{permitRow("input_conflict")}}, {err: errors.New("lost reply")}, {err: sqlStateError("08007")},
		{err: sqlStateError("40003")}, {err: sqlStateError("57P01")},
		{err: &pgconn.PgError{Severity: "FATAL", Code: "XX000"}},
		{err: &pgconn.PgError{SeverityUnlocalized: "PANIC", Code: "40P01"}},
	} {
		executor := &answeringExecutor{answers: []executorAnswer{answer, {rows: []Row{permitRow("granted")}}}}
		handler := permitHandler(t, executor)
		for _, name := range []string{"first", "next"} {
			_, err := handler.CheckpointWithPermit(name, refusedOperation(t), CheckpointPermit{Budget: "provider"})
			if err == nil || !errors.Is(err, handler.finishAdmissions()) || len(executor.answers) != 1 {
				t.Fatalf("decision %+v: error=%v, remaining answers=%d", answer, err, len(executor.answers))
			}
			if refusal := handler.ContinueAsNew("next"); !errors.Is(refusal, err) {
				t.Fatalf("continuation after unconfirmed decision: got %v, want %v", refusal, err)
			}
		}
	}
	var unsupported HandlerContext
	if _, err := unsupported.CheckpointWithPermit("step", refusedOperation(t), CheckpointPermit{Budget: "provider"}); err == nil {
		t.Fatal("accepted a context without worker transport")
	}
}

func TestCheckpointPermitFailureLeavesGrantedSiblingLive(t *testing.T) {
	for _, reply := range []string{"lost", "malformed"} {
		t.Run(reply, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				release, answer := make(chan struct{}), make(chan struct{})
				var admissions []string
				handler := permitHandler(t, permitQuery(func(_ context.Context, _ string, args ...any) ([]Row, error) {
					name := args[3].(string)
					admissions = append(admissions, name)
					if name == "first" {
						return []Row{permitRow("granted")}, nil
					}
					<-answer
					if reply == "lost" {
						return nil, sqlStateError("40003")
					}
					return []Row{{"status": "granted"}}, nil
				}))
				permit := CheckpointPermit{Budget: "provider"}
				sibling := make(chan checkpointResult, 1)
				go func() {
					value, err := handler.CheckpointWithPermit("first", func() (any, error) {
						<-release
						return "saved", nil
					}, permit)
					sibling <- checkpointResult{value, err}
				}()
				synctest.Wait()
				results := make(chan error, 3)
				for _, name := range []string{"second", "queued", "second"} {
					go func() {
						_, err := handler.CheckpointWithPermit(name, refusedOperation(t), permit)
						results <- err
					}()
					synctest.Wait()
				}
				close(answer)
				synctest.Wait()
				failure := handler.finishAdmissions()
				if len(results) != 3 || failure == nil || handler.context.Err() != nil {
					t.Errorf("results=%d admission=%v handler=%v", len(results), failure, context.Cause(handler.context))
				}
				for len(results) > 0 {
					if err := <-results; !errors.Is(err, failure) {
						t.Errorf("waiter returned %v, want %v", err, failure)
					}
				}
				close(release)
				result := <-sibling
				saves := handler.executor.(*checkpointInputExecutor).saves
				if result.err != nil || result.value != "saved" || len(saves) != 1 || saves[0][3] != "first" {
					t.Errorf("granted sibling: %+v saves=%v", result, saves)
				}
				_, err := handler.CheckpointWithPermit("later", refusedOperation(t), permit)
				if !errors.Is(err, failure) || !slices.Equal(admissions, []string{"first", "second"}) {
					t.Errorf("admissions=%v later error=%v", admissions, err)
				}
				handler.cancel(ErrLeaseLost)
				if _, err := handler.CheckpointWithPermit("stale", refusedOperation(t), permit); !errors.Is(err, ErrLeaseLost) {
					t.Errorf("lease loss did not take precedence: %v", err)
				}
			})
		})
	}
}

func TestCheckpointPermitFailureWakesOnlyJoinsWithAPermit(t *testing.T) {
	for _, permitted := range []bool{false, true} {
		t.Run(fmt.Sprintf("permitted initiator=%t", permitted), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				lost := sqlStateError("40003")
				var admissions []string
				handler := permitHandler(t, permitQuery(func(_ context.Context, _ string, args ...any) ([]Row, error) {
					name := args[3].(string)
					admissions = append(admissions, name)
					if name == "first" {
						return []Row{permitRow("granted")}, nil
					}
					return nil, lost
				}))
				permit := CheckpointPermit{Budget: "provider"}
				start := func(metered bool, operation func() (any, error)) <-chan checkpointResult {
					result := make(chan checkpointResult, 1)
					go func() {
						if metered {
							value, err := handler.CheckpointWithPermit("first", operation, permit)
							result <- checkpointResult{value, err}
						} else {
							value, err := handler.Checkpoint("first", operation)
							result <- checkpointResult{value, err}
						}
					}()
					synctest.Wait()
					return result
				}
				release := make(chan struct{})
				first := start(permitted, func() (any, error) {
					<-release
					return "saved", nil
				})
				metered := start(true, refusedOperation(t))
				ordinary := start(false, refusedOperation(t))
				if _, err := handler.CheckpointWithPermit("other", refusedOperation(t), permit); !errors.Is(err, lost) {
					t.Errorf("other admission: %v", err)
				}
				late := start(true, refusedOperation(t))
				if len(metered) != 1 || len(late) != 1 || (len(ordinary) == 1) != permitted || len(first) != 0 {
					t.Errorf("before release: permitted=%d late=%d ordinary=%d initiator=%d", len(metered), len(late), len(ordinary), len(first))
				}
				close(release)
				for _, result := range []checkpointResult{<-metered, <-late} {
					if result.value != nil || !errors.Is(result.err, lost) {
						t.Errorf("permitted join: %+v", result)
					}
				}
				if result := <-ordinary; permitted && !errors.Is(result.err, lost) || !permitted && (result.err != nil || result.value != "saved") {
					t.Errorf("ordinary join: %+v", result)
				}
				if result := <-first; result.err != nil || result.value != "saved" {
					t.Errorf("initiator: %+v", result)
				}
				want := []string{"other"}
				if permitted {
					want = []string{"first", "other"}
				}
				if !slices.Equal(admissions, want) || len(handler.executor.(*checkpointInputExecutor).saves) != 1 || inFlightCheckpoints(handler) != 0 {
					t.Errorf("unexpected admissions or saves: %v", admissions)
				}
			})
		})
	}
}

func TestCheckpointPermitFailureBeforeInvocationOrJoinCompletion(t *testing.T) {
	lost := sqlStateError("40003")
	handler := permitHandler(t, permitQuery(func(context.Context, string, ...any) ([]Row, error) { return nil, lost }))
	if _, err := handler.CheckpointWithPermit("other", refusedOperation(t), CheckpointPermit{Budget: "provider"}); !errors.Is(err, lost) {
		t.Fatal(err)
	}
	if _, err := handler.executeCheckpoint("granted", nil, refusedOperation(t), true); !errors.Is(err, lost) {
		t.Errorf("granted but not started: %v", err)
	}
	done := make(chan struct{})
	close(done)
	handler.checkpoints["first"] = &checkpointCall{done: done, permitted: true, value: "saved"}
	check := func(want error) {
		t.Helper()
		if value, err := handler.Checkpoint("first", refusedOperation(t)); value != nil || !errors.Is(err, want) {
			t.Errorf("completed join: %v, %v, want %v", value, err, want)
		}
	}
	check(lost)
	handler.cancel(ErrLeaseLost)
	check(ErrLeaseLost)
	handler.suspended.Store(true)
	check(errDurableWaitSuspension)
}

func TestCheckpointPermitAcquisitionStaysCancellable(t *testing.T) {
	config, err := pgxpool.ParseConfig(testdatabase.Scratch(t, "permit"))
	if err != nil {
		t.Fatal(err)
	}
	beforeSend, cancel := context.WithCancel(t.Context())
	defer cancel()
	config.MaxConns = 1
	config.PrepareConn = func(ctx context.Context, _ *pgx.Conn) (bool, error) {
		if ctx == beforeSend {
			cancel()
		}
		return true, nil
	}
	pool, err := pgxpool.NewWithConfig(t.Context(), config)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	transport := permitPool{pool: pool}
	held, err := pool.Acquire(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer held.Release()
	waiting, stop := context.WithTimeout(t.Context(), 100*time.Millisecond)
	defer stop()
	result := make(chan error, 1)
	go func() {
		_, err := transport.Query(waiting, "SELECT 1")
		result <- err
	}()
	select {
	case err := <-result:
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("blocked acquisition returned %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("cancellation did not stop pool acquisition")
	}
	held.Release()
	if _, err := transport.Query(beforeSend, "SELECT 1"); !errors.Is(err, context.Canceled) || pool.Stat().AcquiredConns() != 0 {
		t.Fatalf("canceled before send: err=%v acquired=%d", err, pool.Stat().AcquiredConns())
	}
}

func TestCheckpointPermitDoesNotResendAfterCancellation(t *testing.T) {
	var handler *HandlerContext
	calls := 0
	handler = permitHandler(t, permitQuery(func(context.Context, string, ...any) ([]Row, error) {
		calls++
		handler.cancel(ErrCancellationRequested)
		return nil, &pgconn.PgError{Severity: "ERROR", Code: "40P01"}
	}))
	_, err := handler.CheckpointWithPermit("step", refusedOperation(t), CheckpointPermit{Budget: "provider"})
	if !errors.Is(err, ErrCancellationRequested) || calls != 1 || handler.finishAdmissions() != nil {
		t.Fatalf("canceled deadlock: calls=%d err=%v", calls, err)
	}
}

func TestCheckpointPermitFailureOnlyReplacesSuccess(t *testing.T) {
	for _, ending := range []string{"success", "independent failure", "suspension", "subsequent suspension"} {
		t.Run(ending, func(t *testing.T) {
			var logs internalLogBuffer
			worker := loggingWorker(t, &logs, WorkerOptions{})
			lost := errors.New("lost permit reply")
			entered := make(chan struct{})
			finished := make(chan struct{})
			var failures failureRecordingExecutor
			executor := permitQuery(func(ctx context.Context, statement string, args ...any) ([]Row, error) {
				if statement == protocolStatementRegistry[scheduleWaitStatementName] {
					return []Row{{rowStatusField: durableScheduledValue}}, nil
				}
				return failures.Query(ctx, statement, args...)
			})
			err := worker.execute(t.Context(), executor, claimedResultTask(t), func(_ context.Context, _ any, handler *HandlerContext) (any, error) {
				handler.permits.executor = permitQuery(func(ctx context.Context, _ string, _ ...any) ([]Row, error) {
					close(entered)
					if ending != "subsequent suspension" {
						<-ctx.Done()
					}
					return nil, lost
				})
				go func() {
					defer close(finished)
					_, _ = handler.CheckpointWithPermit("step", refusedOperation(t), CheckpointPermit{Budget: "provider"})
				}()
				<-entered
				switch ending {
				case "subsequent suspension":
					<-finished
					return nil, handler.Sleep("pause", time.Minute)
				case "suspension":
					return nil, handler.Sleep("pause", time.Minute)
				case "independent failure":
					return nil, &CheckpointInputConflictError{CheckpointName: "other"}
				default:
					return "ignored", nil
				}
			})
			<-finished
			if err != nil || len(logs.records(t, signalSwallowedEvent)) != 0 {
				t.Fatalf("execution error=%v logs=%v", err, logs.records(t, signalSwallowedEvent))
			}
			if ending == "suspension" || ending == "subsequent suspension" {
				if len(failures.statements) != 0 {
					t.Errorf("settled a suspended task: %v", failures.statements)
				}
				return
			}
			want := lost.Error()
			if ending == "independent failure" {
				want = "CheckpointInputConflictError"
			}
			if len(failures.envelopes) != 1 || !strings.Contains(failures.envelopes[0], want) {
				t.Fatalf("want %s, got %v", want, failures.envelopes)
			}
		})
	}
}

func TestCheckpointPermitCanceledDuringAdmission(t *testing.T) {
	for _, status := range []string{"granted", "scheduled"} {
		t.Run(status, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				reply := make(chan struct{})
				calls := 0
				handler := permitHandler(t, permitQuery(func(ctx context.Context, _ string, _ ...any) ([]Row, error) {
					calls++
					<-ctx.Done()
					<-reply
					return []Row{permitRow(status)}, nil
				}))
				result := make(chan error, 1)
				go func() {
					_, err := handler.CheckpointWithPermit("step", refusedOperation(t), CheckpointPermit{Budget: "provider"})
					result <- err
				}()
				synctest.Wait()
				handler.cancel(ErrLeaseLost)
				settle := make(chan bool, 1)
				go func() {
					handler.finishAdmissions()
					settle <- handler.suspended.Load()
				}()
				synctest.Wait()
				if len(settle) != 0 {
					t.Error("settled before the admission reply")
				}
				close(reply)
				synctest.Wait()
				want := ErrLeaseLost
				if status == "scheduled" {
					want = errDurableWaitSuspension
				}
				if err := <-result; !errors.Is(err, want) || <-settle != (status == "scheduled") || calls != 1 || handler.permits.pending() != nil || context.Cause(handler.context) != ErrLeaseLost {
					t.Errorf("got %v, want %v, calls=%d", err, want, calls)
				}
			})
		})
	}
}

func TestCheckpointPermitStaleAdmissionOrSaveClosesTheFence(t *testing.T) {
	for _, status := range []string{"stale", "granted"} {
		executor := &scriptedExecutor{row: permitRow(status)}
		handler := permitHandler(t, executor)
		handler.executor = &scriptedExecutor{row: Row{"status": "stale"}}
		operations := 0
		for range 2 {
			_, err := handler.CheckpointWithPermit("step", func() (any, error) {
				operations++
				return "result", nil
			}, CheckpointPermit{Budget: "provider"})
			var stale *CheckpointLeaseLostError
			if !errors.As(err, &stale) || stale.CheckpointName != "step" || !errors.Is(context.Cause(handler.context), ErrLeaseLost) {
				t.Fatalf("stale result: %v", err)
			}
		}
		if _, err := handler.Checkpoint("ordinary", refusedOperation(t)); !errors.Is(err, ErrLeaseLost) {
			t.Errorf("ordinary checkpoint after %s: %v", status, err)
		}
		if len(executor.sent) != 1 || (status == "granted" && operations != 1) || (status == "stale" && operations != 0) || handler.permits.pending() != nil {
			t.Fatalf("status=%s admissions=%d operations=%d", status, len(executor.sent), operations)
		}
	}
}

func TestCheckpointPermitStaleDuringOrdinaryLookup(t *testing.T) {
	for _, test := range []struct {
		outcome     string
		cancelFirst bool
		block       bool
	}{
		{"stale decision", false, true}, {"stale save", false, true},
		{"stale decision", true, true}, {"stale save", true, true},
		{"lost reply", false, false}, {"cancellation only", true, false}, {"ordinary stale save", false, false},
	} {
		t.Run(fmt.Sprintf("%s/cancelFirst=%t", test.outcome, test.cancelFirst), func(t *testing.T) {
			lost := sqlStateError("40003")
			handler := permitHandler(t, nil)
			cancelFirst := func() {
				if test.cancelFirst {
					handler.cancel(ErrCancellationRequested)
				}
			}
			handler.permits.executor = permitQuery(func(context.Context, string, ...any) ([]Row, error) {
				switch test.outcome {
				case "stale decision":
					cancelFirst()
					return []Row{permitRow("stale")}, nil
				case "stale save":
					return []Row{permitRow("granted")}, nil
				default:
					return nil, lost
				}
			})
			lookup, release := make(chan struct{}), make(chan struct{})
			ordinary := handler.executor.(*checkpointInputExecutor)
			handler.executor = permitQuery(func(ctx context.Context, statement string, args ...any) ([]Row, error) {
				if statement == adminStatementRegistry[getCheckpointStatementName] {
					if args[1] == "ordinary" {
						close(lookup)
						<-release
					}
					return nil, nil
				}
				if args[3] == "sibling" {
					cancelFirst()
					return []Row{{"status": "stale"}}, nil
				}
				return ordinary.Query(ctx, statement, args...)
			})
			result := make(chan checkpointResult, 1)
			ran := false
			go func() {
				value, err := handler.Checkpoint("ordinary", func() (any, error) {
					ran = true
					return "saved", nil
				})
				result <- checkpointResult{value, err}
			}()
			awaitSignal(t, lookup, "ordinary lookup")
			operation := func() (any, error) { return "value", nil }
			var err error
			switch test.outcome {
			case "cancellation only":
				cancelFirst()
			case "ordinary stale save":
				_, err = handler.Checkpoint("sibling", operation)
			default:
				_, err = handler.CheckpointWithPermit("sibling", operation, CheckpointPermit{Budget: "provider"})
			}
			close(release)
			got := <-result
			cause := context.Cause(handler.context)
			if test.cancelFirst && cause != ErrCancellationRequested {
				t.Errorf("lost first cancellation: %v", cause)
			}
			if test.block {
				if !test.cancelFirst {
					var stale *CheckpointLeaseLostError
					if !errors.As(err, &stale) || stale.CheckpointName != "sibling" {
						t.Errorf("stale sibling: %v", err)
					}
				}
				if err != cause || got.err != cause || got.value != nil || ran || len(ordinary.saves) != 0 {
					t.Fatalf("sibling=%v cause=%v ordinary=%+v ran=%t saves=%d", err, cause, got, ran, len(ordinary.saves))
				}
				return
			}
			if !test.cancelFirst && cause != nil {
				t.Errorf("unexpected cancellation: %v", cause)
			}
			if test.outcome == "lost reply" && !errors.Is(err, lost) {
				t.Errorf("lost reply: %v", err)
			}
			if test.outcome == "ordinary stale save" && !errors.Is(err, ErrLeaseLost) {
				t.Errorf("ordinary stale save: %v", err)
			}
			if got.err != nil || got.value != "saved" || !ran || len(ordinary.saves) != 1 {
				t.Fatalf("ordinary=%+v ran=%t saves=%d", got, ran, len(ordinary.saves))
			}
		})
	}
}

func TestCheckpointPermitPanicAndSelfJoin(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		executor := &scriptedExecutor{row: permitRow("granted")}
		handler := permitHandler(t, executor)
		handler.logger = newRecoveringLogger(slog.New(everyMethodPanics{}))
		permit := CheckpointPermit{Budget: "provider"}
		func() {
			defer func() {
				if recover() != "operation" || handler.permits.pending() != nil || inFlightCheckpoints(handler) != 0 {
					t.Fatal("panic did not release the operation")
				}
			}()
			_, _ = handler.CheckpointWithPermit("step", func() (any, error) { panic("operation") }, permit)
		}()
		result := make(chan error, 1)
		go func() {
			_, err := handler.CheckpointWithPermit("step", func() (any, error) {
				return handler.CheckpointWithPermit("step", refusedOperation(t), permit)
			}, permit)
			result <- err
		}()
		synctest.Wait()
		handler.cancel(ErrExecutionTimeout)
		synctest.Wait()
		if err := <-result; !errors.Is(err, ErrExecutionTimeout) || len(executor.sent) != 2 || handler.permits.pending() != nil {
			t.Fatalf("self-join returned %v, admissions=%d", err, len(executor.sent))
		}
	})
}

func TestCheckpointPermitFailureOverride(t *testing.T) {
	worker := newDefaultWorker(t, WorkerOptions{RetryDelay: func(int, ClaimedTask) *time.Duration { return new(time.Minute) }})
	conflict := &CheckpointPermitConflictError{Name: "step", Budget: "claims", Cost: 2, Reason: "own_budget"}
	configuration := &CheckpointPermitConfigurationError{Name: "step", Budget: "missing", Cost: 2, Reason: "missing_budget"}
	for _, test := range []struct {
		err  error
		want any
	}{
		{fmt.Errorf("wrapped: %w", conflict), int64(-1)},
		{errors.Join(errors.New("wrapped"), configuration), nil},
		{errors.New(conflict.Error()), int64(60_000)},
	} {
		delay, failure, err := worker.failureDelay(ClaimedTask{}, test.err)
		if err != nil || failure != test.err || delay != test.want {
			t.Errorf("failureDelay(%v) = %v, %v, %v; want %v", test.err, delay, failure, err, test.want)
		}
	}
}
