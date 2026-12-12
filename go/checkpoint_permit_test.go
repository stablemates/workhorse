package workhorse_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	workhorse "github.com/stablemates/workhorse/go"
)

type permitTrace struct {
	saving           chan struct{}
	denied           chan struct{}
	drainHeartbeat   atomic.Bool
	pulse            chan struct{}
	pool             *pgxpool.Pool
	handlerContext   context.Context
	drainConnections int32
	stale            bool
	modes            []bool
}

type permitTraceKey struct{}

func (trace *permitTrace) logger(logs *lockedBuffer) *slog.Logger {
	return slog.New(slog.NewJSONHandler(logs, &slog.HandlerOptions{
		Level: slog.LevelDebug,
		ReplaceAttr: func(_ []string, attr slog.Attr) slog.Attr {
			if attr.Key == "event.name" && attr.Value.String() == "workhorse.task.heartbeat_accepted" && trace.drainHeartbeat.Load() {
				select {
				case trace.pulse <- struct{}{}:
				default:
				}
			}
			return attr
		},
	}))
}

func (trace *permitTrace) TraceQueryStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	if strings.Contains(data.SQL, "workhorse.heartbeat_many_v2(") {
		select {
		case <-trace.denied:
			trace.drainHeartbeat.Store(true)
		default:
		}
	}
	if strings.Contains(data.SQL, "workhorse.save_checkpoint_v3(") && data.Args[3] == "first" {
		before := trace.pool.Stat().AcquiredConns()
		close(trace.saving)
		select {
		case <-trace.pulse:
		case <-ctx.Done():
			return ctx
		}
		trace.drainConnections = trace.pool.Stat().AcquiredConns() - before
	}
	if strings.Contains(data.SQL, "workhorse.checkpoint_permit_v1(") {
		trace.modes = append(trace.modes, data.Args[7].(bool))
		return context.WithValue(ctx, permitTraceKey{}, len(trace.modes))
	}
	return ctx
}

func (trace *permitTrace) TraceQueryEnd(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryEndData) {
	if data.Err != nil {
		return
	}
	switch ctx.Value(permitTraceKey{}) {
	case 2:
		close(trace.denied)
	case 3:
		select {
		case <-trace.handlerContext.Done():
			trace.stale = errors.Is(context.Cause(trace.handlerContext), workhorse.ErrLeaseLost)
		case <-time.After(3 * time.Second):
		}
	}
}

func TestCheckpointPermitDrainsSaveSuspendsAndReplays(t *testing.T) {
	harness := newCheckpointInputHarness(t, "permit-replay")
	ctx, cancel := context.WithTimeout(harness.ctx, 15*time.Second)
	defer cancel()
	harness.ctx = ctx
	trace := &permitTrace{saving: make(chan struct{}), denied: make(chan struct{}), pulse: make(chan struct{}, 1)}
	config := harness.pool.Config()
	config.ConnConfig.Tracer = trace
	pool, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	trace.pool = pool
	var logs lockedBuffer
	harness.worker, err = workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: "go-permit-replay", Concurrency: 1, Logger: trace.logger(&logs),
		LeaseDuration: 2 * time.Second, HeartbeatInterval: 100 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := harness.queue.SyncBudgets(ctx, "test", []workhorse.BudgetDefinition{
		{Name: "provider", Rate: &workhorse.RateLimit{Limit: 1, IntervalMS: 86_400_000, Burst: 2}},
		{Name: "claims", Rate: &workhorse.RateLimit{Limit: 1, IntervalMS: 86_400_000, Burst: 4}},
	}); err != nil {
		t.Fatal(err)
	}
	taskID, err := harness.queue.Enqueue(ctx, "run", nil, workhorse.EnqueueOptions{Budget: "claims", BudgetCost: new(2)})
	if err != nil {
		t.Fatal(err)
	}
	var fences []int64
	var script durableScriptOperation
	if err := json.Unmarshal([]byte(`{"op":"checkpoint","name":"second","permit":{"budget":"provider"},"value":"done"}`), &script); err != nil {
		t.Fatal(err)
	}
	var counters durableScriptCounters
	first := 0
	harness.worker.Handle("run", func(call context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
		trace.handlerContext = call
		fences = append(fences, handler.Task.FenceToken)
		if handler.Task.Attempt != 1 {
			t.Errorf("attempt %d, want 1", handler.Task.Attempt)
		}
		budget := "provider"
		if len(fences) > 1 {
			budget = "claims"
		}
		start := func() error {
			value, err := handler.CheckpointWithPermit("first", func() (any, error) {
				first++
				var charged bool
				err := harness.pool.QueryRow(ctx, `SELECT tokens = 0 FROM workhorse.budget_bucket WHERE budget_name = 'provider'`).Scan(&charged)
				if err != nil || !charged {
					t.Errorf("charge not visible at callback entry: %t, %v", charged, err)
				}
				return nil, nil
			}, workhorse.CheckpointPermit{Budget: budget, Cost: new(2)}, workhorse.CheckpointOptions{json.RawMessage("null")})
			if value != nil {
				t.Errorf("JSON null became %v", value)
			}
			return err
		}
		finish := func() (any, error) {
			return runDurableScriptOperation(durableScriptFixture{}, script, nil, handler, &counters)
		}
		if len(fences) == 1 {
			saved := make(chan error, 1)
			go func() { saved <- start() }()
			select {
			case <-trace.saving:
			case err := <-saved:
				return nil, fmt.Errorf("no save: %v", err)
			case <-call.Done():
				return nil, context.Cause(call)
			}
			_, err := finish()
			if err == nil || errors.Is(err, workhorse.ErrLeaseLost) {
				t.Errorf("expected suspension after stale heartbeat, got %v", err)
			}
			if err := <-saved; err != nil {
				t.Errorf("save failed: %v", err)
			}
			return nil, errors.New("swallowed suspension")
		}
		if err := start(); err != nil {
			return nil, err
		}
		return finish()
	})
	harness.runOnce(t)
	var scheduled bool
	err = harness.pool.QueryRow(ctx, `SELECT state = 'scheduled' AND current_attempt = 1 AND permit_wait_fence IS NOT NULL
		FROM workhorse.task_runtime WHERE task_id = $1`, taskID).Scan(&scheduled)
	if err != nil || !scheduled || !trace.stale || first != 1 || counters.checkpointOperations.Load() != 0 {
		t.Fatalf("scheduled=%t stale=%t operations=%d,%d err=%v logs=%s", scheduled, trace.stale, first, counters.checkpointOperations.Load(), err, logs.String())
	}
	if trace.drainConnections != 0 || len(jsonLogRecords(t, logs.String(), "workhorse.task.heartbeat_accepted")) == 0 {
		t.Fatalf("drain held %d connections, logs=%s", trace.drainConnections, logs.String())
	}
	if _, err := harness.pool.Exec(ctx, `UPDATE workhorse.budget_bucket SET tokens = 1 WHERE budget_name = 'provider'`); err != nil {
		t.Fatal(err)
	}
	harness.wake(t, taskID)
	harness.runOnce(t)
	task, err := harness.admin.GetTask(ctx, taskID)
	if err != nil || task == nil || task.State != "succeeded" || task.CurrentAttempt != 1 || first != 1 || counters.checkpointOperations.Load() != 1 ||
		counters.returnedSuspending.Load() != 0 || len(fences) != 2 || fences[0] == fences[1] {
		t.Fatalf("task=%v err=%v operations=%d,%d fences=%v", task, err, first, counters.checkpointOperations.Load(), fences)
	}
	var remaining int
	if err := harness.pool.QueryRow(ctx, `SELECT count(*) FROM workhorse.budget_bucket WHERE tokens >= 1`).Scan(&remaining); err != nil || remaining != 0 {
		t.Fatalf("uncharged claims or operations: %d, %v", remaining, err)
	}
	if !slices.Equal(trace.modes, []bool{true, false, true, true, true}) {
		t.Fatalf("suspension modes: %v", trace.modes)
	}
	var statuses []string
	for _, record := range jsonLogRecords(t, logs.String(), "workhorse.task.checkpoint_permit") {
		statuses = append(statuses, record["workhorse.operation.status"].(string))
	}
	if !slices.Equal(statuses, []string{"granted", "scheduled", "existing", "granted"}) ||
		len(jsonLogRecords(t, logs.String(), "workhorse.handler.signal_swallowed")) != 1 ||
		len(jsonLogRecords(t, logs.String(), "workhorse.task.checkpoint_saved")) != 2 {
		t.Fatalf("unexpected logs: %s", logs.String())
	}
}

func TestCheckpointPermitWaitsForSentSQLBeforeSettlement(t *testing.T) {
	for _, test := range []struct {
		name, status string
		state        workhorse.TaskState
		timeoutMS    int
		stop         bool
	}{
		{"cancel", "stale", "canceled", 0, false},
		{"timeout", "stale", "failed", 1000, false},
		{"stop-after-grant", "granted", "ready", 0, true},
		{"stop-after-suspension", "scheduled", "scheduled", 0, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			harness := newCheckpointInputHarness(t, "permit-lock")
			ctx, cancel := context.WithTimeout(harness.ctx, 15*time.Second)
			defer cancel()
			var logs lockedBuffer
			worker, err := workhorse.NewWorker(harness.pool, workhorse.WorkerOptions{
				Queue: "go-permit-lock", Concurrency: 1, Logger: debugJSONLogger(&logs),
				LeaseDuration: 10 * time.Second, HeartbeatInterval: 100 * time.Millisecond,
			})
			if err != nil {
				t.Fatal(err)
			}
			if _, err := harness.queue.SyncBudgets(ctx, "test", []workhorse.BudgetDefinition{
				{Name: "provider", Rate: new(workhorse.RateLimitEvery(1000))},
			}); err != nil {
				t.Fatal(err)
			}
			if test.status == "scheduled" {
				if _, err := harness.pool.Exec(ctx, `INSERT INTO workhorse.budget_bucket (budget_name, tokens, refilled_at)
					VALUES ('provider', 0, clock_timestamp() + interval '1 hour')`); err != nil {
					t.Fatal(err)
				}
			}
			taskID, err := harness.queue.Enqueue(ctx, "run", nil, workhorse.EnqueueOptions{MaxAttempts: 1, ExecutionTimeoutMS: test.timeoutMS})
			if err != nil {
				t.Fatal(err)
			}
			locker, err := harness.pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer locker.Rollback(harness.ctx)
			if _, err := locker.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('workhorse:budget:provider', 0))`); err != nil {
				t.Fatal(err)
			}
			started := make(chan context.Context, 1)
			returned := make(chan error, 1)
			worker.Handle("run", func(call context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
				started <- call
				_, err := handler.CheckpointWithPermit("step", func() (any, error) {
					t.Error("operation ran after cancellation")
					return nil, nil
				}, workhorse.CheckpointPermit{Budget: "provider"})
				returned <- err
				return nil, err
			})
			run, stop := context.WithCancel(ctx)
			defer stop()
			settled := make(chan error, 1)
			go func() {
				_, err := worker.RunOnce(run)
				settled <- err
			}()
			waitForBudgetRace(t, "permit never waited on the budget lock", func() bool {
				var waiting bool
				err := harness.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_stat_activity
					WHERE datname = current_database() AND state = 'active' AND query LIKE '%checkpoint_permit_v1(%'
					AND $1 = ANY(pg_blocking_pids(pid)))`, int32(locker.Conn().PgConn().PID())).Scan(&waiting)
				if err != nil {
					t.Fatal(err)
				}
				return waiting
			})
			call := <-started
			if test.stop {
				stop()
			} else if test.timeoutMS == 0 {
				if _, err := harness.queue.Cancel(ctx, taskID, workhorse.CancellationRequest{}); err != nil {
					t.Fatal(err)
				}
			}
			select {
			case <-call.Done():
			case <-ctx.Done():
				t.Fatal("handler did not receive cancellation")
			}
			select {
			case err := <-returned:
				t.Fatalf("permit returned before PostgreSQL answered: %v", err)
			case err := <-settled:
				t.Fatalf("RunOnce settled before PostgreSQL answered: %v", err)
			case <-time.After(150 * time.Millisecond):
			}
			var active bool
			if err := harness.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM workhorse.task_runtime
				WHERE task_id = $1 AND state = 'active')`, taskID).Scan(&active); err != nil || !active {
				t.Fatalf("supervisor settled during admission: active=%t err=%v", active, err)
			}
			if err := locker.Rollback(ctx); err != nil {
				t.Fatal(err)
			}
			select {
			case err := <-settled:
				if (test.stop && !errors.Is(err, context.Canceled)) || (!test.stop && err != nil) {
					t.Fatalf("RunOnce returned %v", err)
				}
			case <-ctx.Done():
				t.Fatal("RunOnce did not finish after unlock")
			}
			if err := <-returned; err == nil || (test.status != "scheduled" && !errors.Is(err, context.Cause(call))) {
				t.Errorf("permit returned %v for %v", err, context.Cause(call))
			}
			if task, err := harness.admin.GetTask(ctx, taskID); err != nil || task == nil || task.State != test.state {
				t.Fatalf("want %s: task=%v err=%v", test.state, task, err)
			}
			records := jsonLogRecords(t, logs.String(), "workhorse.task.checkpoint_permit")
			if len(records) != 1 || records[0]["workhorse.operation.status"] != test.status ||
				len(jsonLogRecords(t, logs.String(), "workhorse.handler.signal_swallowed")) != 0 {
				t.Fatalf("unexpected decisions: %s", logs.String())
			}
			waitForBudgetRace(t, "worker kept a pool connection", func() bool { return harness.pool.Stat().AcquiredConns() == 0 })
		})
	}
}

func TestCheckpointPermitRefusals(t *testing.T) {
	for _, reason := range []string{"own_budget", "missing_budget", "no_rate", "over_burst", "input_conflict", "oversized"} {
		t.Run(reason, func(t *testing.T) {
			harness := newCheckpointInputHarness(t, "permit-refusal")
			if _, err := harness.queue.SyncBudgets(harness.ctx, "test", []workhorse.BudgetDefinition{
				{Name: "no_rate", MaxActive: new(1)}, {Name: "over_burst", Rate: new(workhorse.RateLimitEvery(1000))},
				{Name: "oversized", Rate: &workhorse.RateLimit{Limit: 1, IntervalMS: 1000, Burst: 2}},
			}); err != nil {
				t.Fatal(err)
			}
			taskID, err := harness.queue.Enqueue(harness.ctx, "run", nil, workhorse.EnqueueOptions{MaxAttempts: 3, Budget: "own_budget"})
			if err != nil {
				t.Fatal(err)
			}
			harness.worker.Handle("run", func(_ context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
				if reason == "input_conflict" {
					if _, err := handler.Checkpoint("step", func() (any, error) { return 1, nil }, workhorse.CheckpointOptions{1}); err != nil {
						return nil, err
					}
				}
				_, err := handler.CheckpointWithPermit("step", func() (any, error) {
					if reason != "oversized" {
						t.Errorf("callback ran for %s", reason)
					}
					return strings.Repeat("x", 1<<20), nil
				}, workhorse.CheckpointPermit{Budget: reason, Cost: new(2)}, workhorse.CheckpointOptions{2})
				var configuration *workhorse.CheckpointPermitConfigurationError
				if errors.As(err, &configuration) {
					if configuration.Reason != reason || configuration.Budget != reason || configuration.Cost != 2 || configuration.Name != "step" {
						t.Errorf("configuration: %#v", configuration)
					}
					return nil, err
				}
				return nil, fmt.Errorf("wrapped: %w", err)
			})
			harness.runOnce(t)
			task, err := harness.admin.GetTask(harness.ctx, taskID)
			if err != nil || task == nil {
				t.Fatalf("task=%v err=%v", task, err)
			}
			terminal := map[string]string{"own_budget": "CheckpointPermitConflictError", "input_conflict": "CheckpointInputConflictError", "oversized": "CheckpointValueSizeLimitError"}
			if name, ok := terminal[reason]; ok {
				if task.State != "failed" || task.CurrentAttempt != 1 || task.Error.(map[string]any)["name"] != name {
					t.Fatalf("expected terminal %s, got %+v", name, task)
				}
			} else if (task.State != "scheduled" && task.State != "ready") || task.Error.(map[string]any)["name"] != "CheckpointPermitConfigurationError" {
				t.Fatalf("expected configuration retry, got %+v", task)
			}
		})
	}
}

func TestCheckpointPermitReconcilesCancellationAtSave(t *testing.T) {
	harness := newCheckpointInputHarness(t, "permit-cancel")
	if _, err := harness.queue.SyncBudgets(harness.ctx, "test", []workhorse.BudgetDefinition{
		{Name: "provider", Rate: new(workhorse.RateLimitEvery(1000))},
	}); err != nil {
		t.Fatal(err)
	}
	taskID, err := harness.queue.Enqueue(harness.ctx, "run", nil)
	if err != nil {
		t.Fatal(err)
	}
	harness.worker.Handle("run", func(ctx context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
		_, err := handler.CheckpointWithPermit("step", func() (any, error) {
			_, err := harness.queue.Cancel(ctx, taskID, workhorse.CancellationRequest{})
			return "effect", err
		}, workhorse.CheckpointPermit{Budget: "provider"})
		if !errors.Is(err, workhorse.ErrLeaseLost) && !errors.Is(err, workhorse.ErrCancellationRequested) {
			t.Errorf("save after cancellation: %v", err)
		}
		return "swallowed", nil
	})
	harness.runOnce(t)
	if task, err := harness.admin.GetTask(harness.ctx, taskID); err != nil || task == nil || task.State != "canceled" {
		t.Fatalf("cancellation: task=%v, err=%v", task, err)
	}
	if saved, err := harness.admin.GetCheckpoint(harness.ctx, taskID, "step"); err != nil || saved != nil {
		t.Fatalf("unexpected checkpoint %v, %v", saved, err)
	}
}

func TestCheckpointPermitChargesAgainAfterAnUnstoredEffect(t *testing.T) {
	harness := newCheckpointInputHarness(t, "permit-unsaved")
	if _, err := harness.queue.SyncBudgets(harness.ctx, "test", []workhorse.BudgetDefinition{
		{Name: "provider", Rate: &workhorse.RateLimit{Limit: 1, IntervalMS: 86_400_000, Burst: 2}},
	}); err != nil {
		t.Fatal(err)
	}
	taskID, err := harness.queue.Enqueue(harness.ctx, "run", nil, workhorse.EnqueueOptions{MaxAttempts: 3})
	if err != nil {
		t.Fatal(err)
	}
	var keys []string
	harness.worker.Handle("run", func(_ context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
		return handler.CheckpointWithPermit("step", func() (any, error) {
			keys = append(keys, handler.Task.ID+":step")
			if len(keys) == 1 {
				panic("lost response after the provider accepted the request")
			}
			return "done", nil
		}, workhorse.CheckpointPermit{Budget: "provider"})
	})
	harness.runOnce(t)
	harness.wake(t, taskID)
	harness.runOnce(t)
	if task, err := harness.admin.GetTask(harness.ctx, taskID); err != nil || task == nil || task.State != "succeeded" || task.CurrentAttempt != 2 {
		t.Fatalf("retry: task=%v, err=%v", task, err)
	}
	var charged bool
	err = harness.pool.QueryRow(harness.ctx, `SELECT tokens < 1 FROM workhorse.budget_bucket WHERE budget_name = 'provider'`).Scan(&charged)
	if err != nil || !charged || !slices.Equal(keys, []string{taskID + ":step", taskID + ":step"}) {
		t.Fatalf("charged=%t keys=%v err=%v", charged, keys, err)
	}
}
