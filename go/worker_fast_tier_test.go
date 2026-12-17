package workhorse_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	workhorse "github.com/stablemates/workhorse/go"
)

func fastTierPool(t *testing.T, name string) *pgxpool.Pool {
	t.Helper()
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), name)
	pool, err := pgxpool.New(context.Background(), databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func fastTierAudit() workhorse.AdminAudit {
	return workhorse.AdminAudit{Actor: "go-fast-tier-test", Reason: "exercise the fast tier", RequestID: "fast-tier"}
}

func makeFastQueue(t *testing.T, pool *pgxpool.Pool, queue string) {
	t.Helper()
	admin := workhorse.NewAdmin(workhorse.NewPGXExecutor(pool))
	tier, err := admin.SetQueueTier(context.Background(), queue, workhorse.QueueTierFast, fastTierAudit())
	if err != nil {
		t.Fatal(err)
	}
	if tier != workhorse.QueueTierFast {
		t.Fatalf("queue %s has tier %s", queue, tier)
	}
}

type fastOutcome struct {
	TaskID  string
	State   string
	Attempt int
}

func fastOutcomes(t *testing.T, pool *pgxpool.Pool, taskIDs []string) []fastOutcome {
	t.Helper()
	rows, err := pool.Query(
		context.Background(),
		`SELECT task_id::text, state, attempt FROM workhorse.fast_task_outcome
		  WHERE task_id = ANY($1::uuid[]) ORDER BY task_id`,
		taskIDs,
	)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var outcomes []fastOutcome
	for rows.Next() {
		var outcome fastOutcome
		if err := rows.Scan(&outcome.TaskID, &outcome.State, &outcome.Attempt); err != nil {
			t.Fatal(err)
		}
		outcomes = append(outcomes, outcome)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return outcomes
}

// runFastWorkerUntil runs the worker until every task has an outcome row.
func runFastWorkerUntil(t *testing.T, pool *pgxpool.Pool, worker *workhorse.Worker, taskIDs []string) {
	t.Helper()
	runContext, stop := context.WithCancel(context.Background())
	result := make(chan error, 1)
	go func() { result <- worker.Run(runContext) }()
	deadline := time.Now().Add(20 * time.Second)
	for len(fastOutcomes(t, pool, taskIDs)) != len(taskIDs) {
		if time.Now().After(deadline) {
			stop()
			awaitSignal(t, result, "Run to return after the stop")
			t.Fatal("worker did not finish the fast tasks in time")
		}
		time.Sleep(20 * time.Millisecond)
	}
	stop()
	if err := awaitSignal(t, result, "Run to return after the stop"); err != nil {
		t.Fatal(err)
	}
}

func fastRequests(queue, taskType string, count int) []workhorse.EnqueueRequest {
	requests := make([]workhorse.EnqueueRequest, count)
	for sequence := range count {
		requests[sequence] = workhorse.EnqueueRequest{
			Type:    taskType,
			Payload: map[string]any{"sequence": sequence},
			Options: workhorse.EnqueueOptions{Queue: queue},
		}
	}
	return requests
}

func TestFastQueueRejectsFullTierEnqueueFeatures(t *testing.T) {
	pool := fastTierPool(t, "fast-enqueue")
	ctx := context.Background()
	makeFastQueue(t, pool, "go-fast-enqueue")
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), "go-fast-enqueue")

	_, err := queue.Enqueue(ctx, "keyed", map[string]any{}, workhorse.EnqueueOptions{ConcurrencyKey: "tenant-a"})
	var keyed *workhorse.FastTierUnsupportedError
	if !errors.As(err, &keyed) || keyed.Queue != "go-fast-enqueue" || keyed.Feature != "concurrency keys" {
		t.Fatalf("keyed enqueue returned %v", err)
	}
	if !errors.Is(err, workhorse.ErrFastTierUnsupported) {
		t.Fatalf("rejection does not match ErrFastTierUnsupported: %v", err)
	}

	_, err = queue.EnqueueMany(ctx, []workhorse.EnqueueRequest{
		{Type: "plain", Payload: map[string]any{}, Options: workhorse.EnqueueOptions{Queue: "go-fast-enqueue"}},
		{Type: "debounced", Payload: map[string]any{}, Options: workhorse.EnqueueOptions{
			Queue:    "go-fast-enqueue",
			Debounce: &workhorse.Debounce{Key: "k", WindowMS: 1_000, Schedule: workhorse.DebounceReset},
		}},
	})
	var debounced *workhorse.FastTierUnsupportedError
	if !errors.As(err, &debounced) || debounced.Feature != "debounce" || debounced.Ordinal != 2 {
		t.Fatalf("debounced batch returned %v", err)
	}

	taskID, err := queue.Enqueue(ctx, "plain", map[string]any{"n": 1})
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := workhorse.NewAdmin(workhorse.NewPGXExecutor(pool)).GetTask(ctx, taskID)
	if err != nil {
		t.Fatal(err)
	}
	if snapshot == nil || snapshot.State != "ready" {
		t.Fatalf("unexpected fast task snapshot %#v", snapshot)
	}
}

func TestFastQueueThrottlesAnEnqueueAndWritesNoThrottledEvent(t *testing.T) {
	pool := fastTierPool(t, "fast-throttle")
	ctx := context.Background()
	makeFastQueue(t, pool, "go-fast-throttle")
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), "go-fast-throttle")
	throttle := workhorse.Throttle{Key: "digest", Scope: "go-fast-throttle", WindowMS: 60_000}
	options := workhorse.EnqueueOptions{Throttle: &throttle}

	first, err := queue.EnqueueWithResult(ctx, "digest", map[string]any{"n": 1}, options)
	if err != nil || first.Outcome != workhorse.EnqueueAccepted {
		t.Fatalf("first throttled enqueue returned %#v, %v", first, err)
	}
	second, err := queue.EnqueueWithResult(ctx, "digest", map[string]any{"n": 1}, options)
	if err != nil || second.Outcome != workhorse.EnqueueCoalesced || second.TaskID != first.TaskID {
		t.Fatalf("second throttled enqueue returned %#v, %v", second, err)
	}
	var events int
	if err := pool.QueryRow(
		ctx, "SELECT count(*)::integer FROM workhorse.task_event WHERE task_id = $1", first.TaskID,
	).Scan(&events); err != nil {
		t.Fatal(err)
	}
	if events != 0 {
		t.Fatalf("fast-tier throttle wrote %d task events", events)
	}

	// A member that runs alone reports a fast-tier rejection with its ordinal in the batch.
	_, err = queue.EnqueueManyWithResults(ctx, []workhorse.EnqueueRequest{
		{Type: "plain", Payload: map[string]any{}},
		{Type: "keyed", Payload: map[string]any{}, Options: workhorse.EnqueueOptions{
			ConcurrencyKey: "tenant-a",
			Throttle:       &workhorse.Throttle{Key: "keyed", Scope: "go-fast-throttle", WindowMS: 60_000},
		}},
	})
	var keyed *workhorse.FastTierUnsupportedError
	if !errors.As(err, &keyed) || keyed.Queue != "go-fast-throttle" || keyed.Feature != "concurrency keys" ||
		keyed.Ordinal != 2 {
		t.Fatalf("keyed throttle batch returned %v", err)
	}
}

func TestQueueTierChangeRequiresAnEmptyQueue(t *testing.T) {
	pool := fastTierPool(t, "fast-tier-change")
	ctx := context.Background()
	executor := workhorse.NewPGXExecutor(pool)
	admin := workhorse.NewAdmin(executor)
	if _, err := workhorse.NewQueue(executor, "go-tier-change").Enqueue(ctx, "live", map[string]any{}); err != nil {
		t.Fatal(err)
	}

	_, err := admin.SetQueueTier(ctx, "go-tier-change", workhorse.QueueTierFast, fastTierAudit())
	var refused *workhorse.FastTierUnsupportedError
	if !errors.As(err, &refused) || refused.Feature != "tier change" {
		t.Fatalf("tier change on a live queue returned %v", err)
	}
	if _, err := admin.SetQueueTier(ctx, "go-tier-change", "medium", fastTierAudit()); err == nil {
		t.Fatal("SetQueueTier accepted an unknown tier")
	}

	if _, err := admin.PurgeQueue(ctx, "go-tier-change", fastTierAudit()); err != nil {
		t.Fatal(err)
	}
	makeFastQueue(t, pool, "go-tier-change")
	recordAttempts := true
	history, err := admin.SetQueueHistory(ctx, "go-tier-change", &recordAttempts, nil)
	if err != nil {
		t.Fatal(err)
	}
	if history != (workhorse.QueueHistory{RecordAttempts: true}) {
		t.Fatalf("unexpected history settings %#v", history)
	}
	tier, err := admin.SetQueueTier(ctx, "go-tier-change", workhorse.QueueTierFull, fastTierAudit())
	if err != nil || tier != workhorse.QueueTierFull {
		t.Fatalf("moving back to the full tier returned %s, %v", tier, err)
	}
}

func TestWorkerRunsFastTasksWithinItsConcurrency(t *testing.T) {
	pool := fastTierPool(t, "fast-run")
	ctx := context.Background()
	makeFastQueue(t, pool, "go-fast-run")
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), "go-fast-run")
	taskIDs, err := queue.EnqueueMany(ctx, fastRequests("go-fast-run", "square", 40))
	if err != nil {
		t.Fatal(err)
	}
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: "go-fast-run", WorkerName: new("go-fast-runner"), Concurrency: 4,
		LeaseDuration: 5 * time.Second, PollInterval: 5 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	running, peak := 0, 0
	worker.Handle("square", func(_ context.Context, payload any, _ *workhorse.HandlerContext) (any, error) {
		sequence := int(payload.(map[string]any)["sequence"].(float64))
		mu.Lock()
		running++
		peak = max(peak, running)
		mu.Unlock()
		time.Sleep(time.Duration(sequence%3) * time.Millisecond)
		mu.Lock()
		running--
		mu.Unlock()
		return map[string]any{"square": sequence * sequence}, nil
	})

	runFastWorkerUntil(t, pool, worker, taskIDs)

	if peak > 4 {
		t.Fatalf("worker ran %d fast tasks at once with a concurrency of 4", peak)
	}
	for _, outcome := range fastOutcomes(t, pool, taskIDs) {
		if outcome.State != "succeeded" || outcome.Attempt != 1 {
			t.Fatalf("unexpected fast outcome %#v", outcome)
		}
	}
	snapshot, err := workhorse.NewAdmin(workhorse.NewPGXExecutor(pool)).GetTask(ctx, taskIDs[7])
	if err != nil {
		t.Fatal(err)
	}
	if snapshot == nil || snapshot.Result.(map[string]any)["square"] != float64(49) {
		t.Fatalf("unexpected fast task snapshot %#v", snapshot)
	}
	var remaining int
	if err := pool.QueryRow(
		ctx, "SELECT count(*) FROM workhorse.fast_task_runtime WHERE queue_name = 'go-fast-run'",
	).Scan(&remaining); err != nil {
		t.Fatal(err)
	}
	if remaining != 0 {
		t.Fatalf("%d fast runtime rows remain after completion", remaining)
	}
}

func TestFastTaskContextRejectsDurableFeatures(t *testing.T) {
	cases := []struct {
		feature   string
		operation func(*workhorse.HandlerContext) error
	}{
		{"checkpoints", func(handler *workhorse.HandlerContext) error {
			_, err := handler.Checkpoint("step", func() (any, error) { return 1, nil })
			return err
		}},
		{"checkpoints", func(handler *workhorse.HandlerContext) error {
			_, err := handler.RetryCheckpoint("step", nil, 2, time.Second, func() (any, error) { return 1, nil })
			return err
		}},
		{"task compensation", func(handler *workhorse.HandlerContext) error {
			_, err := handler.RegisterCompensation("step", nil, workhorse.CompensationRequest{Queue: "full", Type: "reverse"})
			return err
		}},
		{"task updates", func(handler *workhorse.HandlerContext) error {
			return handler.PublishTaskState(nil)
		}},
		{"task updates", func(handler *workhorse.HandlerContext) error {
			_, err := handler.GetTaskState()
			return err
		}},
		{"task updates", func(handler *workhorse.HandlerContext) error {
			_, err := handler.ReceiveUpdate("first")
			return err
		}},
		{"task updates", func(handler *workhorse.HandlerContext) error {
			return handler.AcknowledgeUpdate("first", handler.Task.ID, 0, workhorse.TaskUpdateApplied, nil, nil)
		}},
		{"progress", func(handler *workhorse.HandlerContext) error {
			_, err := handler.SetProgress(map[string]any{"done": 1})
			return err
		}},
		{"durable waits", func(handler *workhorse.HandlerContext) error {
			return handler.Sleep("pause", 10*time.Millisecond)
		}},
		{"signal waits", func(handler *workhorse.HandlerContext) error {
			_, err := handler.WaitForSignal("go")
			return err
		}},
		{"signal waits", func(handler *workhorse.HandlerContext) error {
			_, err := handler.ReceiveSignal("go", "first")
			return err
		}},
		{"human waits", func(handler *workhorse.HandlerContext) error {
			_, err := handler.WaitForHuman("approve", map[string]any{})
			return err
		}},
		{"child tasks", func(handler *workhorse.HandlerContext) error {
			_, err := handler.RunChild("child", "leaf", map[string]any{})
			return err
		}},
	}
	pool := fastTierPool(t, "fast-guard")
	ctx := context.Background()
	makeFastQueue(t, pool, "go-fast-guard")
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), "go-fast-guard")
	for _, testCase := range cases {
		t.Run(testCase.feature, func(t *testing.T) {
			taskID, err := queue.Enqueue(ctx, "guarded", map[string]any{}, workhorse.EnqueueOptions{MaxAttempts: 1})
			if err != nil {
				t.Fatal(err)
			}
			worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
				Queue: "go-fast-guard", WorkerName: new("go-fast-guard"), LeaseDuration: 5 * time.Second,
			})
			if err != nil {
				t.Fatal(err)
			}
			var rejection error
			worker.Handle("guarded", func(_ context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
				rejection = testCase.operation(handler)
				return nil, rejection
			})
			processed, err := worker.RunOnce(ctx)
			if err != nil || !processed {
				t.Fatalf("RunOnce returned processed=%t err=%v", processed, err)
			}
			var unsupported *workhorse.FastTierUnsupportedError
			if !errors.As(rejection, &unsupported) ||
				unsupported.Queue != "go-fast-guard" || unsupported.Feature != testCase.feature {
				t.Fatalf("operation returned %v", rejection)
			}
			snapshot, err := workhorse.NewAdmin(workhorse.NewPGXExecutor(pool)).GetTask(ctx, taskID)
			if err != nil {
				t.Fatal(err)
			}
			if snapshot == nil || snapshot.State != "failed" {
				t.Fatalf("unexpected guarded task snapshot %#v", snapshot)
			}
		})
	}
}

// statementTracer records the SQL of each statement that a pool sends, and each statement that
// fails.
type statementTracer struct {
	mu         sync.Mutex
	statements []string
	errors     []error
}

type statementTraceKey struct{}

func (tracer *statementTracer) TraceQueryStart(
	ctx context.Context,
	_ *pgx.Conn,
	data pgx.TraceQueryStartData,
) context.Context {
	tracer.mu.Lock()
	tracer.statements = append(tracer.statements, data.SQL)
	tracer.mu.Unlock()
	return context.WithValue(ctx, statementTraceKey{}, data.SQL)
}

func (tracer *statementTracer) TraceQueryEnd(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryEndData) {
	if data.Err == nil {
		return
	}
	statement, _ := ctx.Value(statementTraceKey{}).(string)
	tracer.mu.Lock()
	tracer.errors = append(tracer.errors, fmt.Errorf("%s: %w", statement, data.Err))
	tracer.mu.Unlock()
}

func (tracer *statementTracer) count(statement string) int {
	tracer.mu.Lock()
	defer tracer.mu.Unlock()
	count := 0
	for _, sent := range tracer.statements {
		if sent == statement {
			count++
		}
	}
	return count
}

func (tracer *statementTracer) failures() []error {
	tracer.mu.Lock()
	defer tracer.mu.Unlock()
	return slices.Clone(tracer.errors)
}

func TestWorkerReadsTheTierAndSendsNoFastClaimToAFullTierQueue(t *testing.T) {
	ctx := context.Background()
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "fast-probe")
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	tracer := &statementTracer{}
	recordingConfig, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	recordingConfig.ConnConfig.Tracer = tracer
	recordingPool, err := pgxpool.NewWithConfig(ctx, recordingConfig)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(recordingPool.Close)

	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), "go-full-queue")
	worker, err := workhorse.NewWorker(recordingPool, workhorse.WorkerOptions{
		Queue: "go-full-queue", WorkerName: new("go-prober"), LeaseDuration: 5 * time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	worker.Handle("full-work", func(context.Context, any, *workhorse.HandlerContext) (any, error) {
		return map[string]any{"ok": true}, nil
	})
	admin := workhorse.NewAdmin(workhorse.NewPGXExecutor(pool))
	for range 2 {
		taskID, err := queue.Enqueue(ctx, "full-work", map[string]any{})
		if err != nil {
			t.Fatal(err)
		}
		processed, err := worker.RunOnce(ctx)
		if err != nil || !processed {
			t.Fatalf("RunOnce returned processed=%t err=%v", processed, err)
		}
		snapshot, err := admin.GetTask(ctx, taskID)
		if err != nil {
			t.Fatal(err)
		}
		if snapshot == nil || snapshot.State != "succeeded" {
			t.Fatalf("unexpected full-tier snapshot %#v", snapshot)
		}
		// The tier read holds the queue on claim_many_v2 until the next probe interval.
		if !workhorse.FullTierQueueForTest(worker, "go-full-queue") {
			t.Fatal("the worker does not hold the queue as full tier")
		}
		// End the interval, so the next claim probes the tier again.
		workhorse.EndFullTierIntervalForTest(worker, "go-full-queue")
	}
	// Each probe read the tier, and no probe sent a fast claim that PostgreSQL rejects.
	if reads := tracer.count(workhorse.QueueTierStatementForTest); reads != 2 {
		t.Fatalf("the worker read the tier %d times, want 2", reads)
	}
	if claims := tracer.count(workhorse.FastClaimStatementForTest); claims != 0 {
		t.Fatalf("the worker sent %d fast claims to a full-tier queue", claims)
	}
	if failures := tracer.failures(); len(failures) != 0 {
		t.Fatalf("statements failed: %v", failures)
	}

	// A queue that moves to the fast tier reaches the worker at its next probe.
	makeFastQueue(t, pool, "go-full-queue")
	fastTaskID, err := queue.Enqueue(ctx, "full-work", map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	processed, err := worker.RunOnce(ctx)
	if err != nil || !processed {
		t.Fatalf("RunOnce returned processed=%t err=%v", processed, err)
	}
	outcomes := fastOutcomes(t, pool, []string{fastTaskID})
	if len(outcomes) != 1 || outcomes[0].State != "succeeded" || outcomes[0].Attempt != 1 {
		t.Fatalf("unexpected fast-tier outcomes %#v", outcomes)
	}
	if workhorse.FullTierQueueForTest(worker, "go-full-queue") {
		t.Fatal("the worker still holds the queue as full tier")
	}
	if failures := tracer.failures(); len(failures) != 0 {
		t.Fatalf("statements failed: %v", failures)
	}
}

// slowTierReadTracer delays each tier read by delay before the pool sends it.
type slowTierReadTracer struct {
	delay time.Duration
}

func (tracer slowTierReadTracer) TraceQueryStart(
	ctx context.Context,
	_ *pgx.Conn,
	data pgx.TraceQueryStartData,
) context.Context {
	if data.SQL == workhorse.QueueTierStatementForTest {
		time.Sleep(tracer.delay)
	}
	return ctx
}

func (slowTierReadTracer) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

func TestWorkerStartsTheLeaseOfAClaimedTaskAtItsClaimNotAtASlowTierRead(t *testing.T) {
	ctx := context.Background()
	const leaseDuration = 500 * time.Millisecond
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "slow-probe")
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	slowConfig, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	// The tier read takes longer than the whole lease.
	slowConfig.ConnConfig.Tracer = slowTierReadTracer{delay: leaseDuration + 300*time.Millisecond}
	slowPool, err := pgxpool.NewWithConfig(ctx, slowConfig)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(slowPool.Close)

	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), "go-full-queue")
	worker, err := workhorse.NewWorker(slowPool, workhorse.WorkerOptions{
		Queue: "go-full-queue", WorkerName: new("go-slow-prober"), LeaseDuration: leaseDuration,
	})
	if err != nil {
		t.Fatal(err)
	}
	var ran atomic.Int32
	// The handler runs for a short time, so the lease watchdog can stop it if the lease looks
	// expired at the claim.
	worker.Handle("full-work", func(handlerContext context.Context, _ any, _ *workhorse.HandlerContext) (any, error) {
		ran.Add(1)
		select {
		case <-time.After(100 * time.Millisecond):
			return map[string]any{"ok": true}, nil
		case <-handlerContext.Done():
			return nil, context.Cause(handlerContext)
		}
	})
	taskID, err := queue.Enqueue(ctx, "full-work", map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	processed, err := worker.RunOnce(ctx)
	if err != nil || !processed {
		t.Fatalf("RunOnce returned processed=%t err=%v", processed, err)
	}
	if count := ran.Load(); count != 1 {
		t.Fatalf("the handler ran %d times, want 1", count)
	}
	snapshot, err := workhorse.NewAdmin(workhorse.NewPGXExecutor(pool)).GetTask(ctx, taskID)
	if err != nil {
		t.Fatal(err)
	}
	if snapshot == nil || snapshot.State != "succeeded" {
		t.Fatalf("unexpected full-tier snapshot %#v", snapshot)
	}
}

func TestExpiredFastClaimRerunsOnceAndRejectsTheStaleCompletion(t *testing.T) {
	pool := fastTierPool(t, "fast-crash")
	ctx := context.Background()
	makeFastQueue(t, pool, "go-fast-crash")
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), "go-fast-crash")
	taskIDs, err := queue.EnqueueMany(ctx, fastRequests("go-fast-crash", "effect", 12))
	if err != nil {
		t.Fatal(err)
	}
	// A worker that crashed after claiming leaves three leases to expire.
	rows, err := pool.Query(ctx, `SELECT task_id::text, fence_token FROM workhorse.complete_many_and_claim_v1(
		'crashed', '{}', '{}', '{}', 'go-fast-crash', 3, 100) WHERE task_id IS NOT NULL`)
	if err != nil {
		t.Fatal(err)
	}
	type lease struct {
		taskID     string
		fenceToken int64
	}
	var crashed []lease
	for rows.Next() {
		var claimed lease
		if err := rows.Scan(&claimed.taskID, &claimed.fenceToken); err != nil {
			t.Fatal(err)
		}
		crashed = append(crashed, claimed)
	}
	rows.Close()
	if len(crashed) != 3 {
		t.Fatalf("crashed worker claimed %d tasks", len(crashed))
	}
	time.Sleep(200 * time.Millisecond)
	if _, err := pool.Exec(ctx, "SELECT * FROM workhorse.recover_expired_telemetry_v1(100, 0)"); err != nil {
		t.Fatal(err)
	}

	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: "go-fast-crash", WorkerName: new("go-survivor"), Concurrency: 3,
		LeaseDuration: 5 * time.Second, PollInterval: 5 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	effects := map[string]int{}
	worker.Handle("effect", func(_ context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
		mu.Lock()
		effects[handler.Task.ID]++
		mu.Unlock()
		return map[string]any{"ok": true}, nil
	})
	runFastWorkerUntil(t, pool, worker, taskIDs)

	outcomes := fastOutcomes(t, pool, taskIDs)
	recorded := make([]string, 0, len(outcomes))
	for _, outcome := range outcomes {
		if outcome.State != "succeeded" {
			t.Fatalf("unexpected fast outcome %#v", outcome)
		}
		recorded = append(recorded, outcome.TaskID)
	}
	expected := append([]string{}, taskIDs...)
	sort.Strings(expected)
	if len(recorded) != len(expected) {
		t.Fatalf("recorded %d outcomes for %d tasks", len(recorded), len(expected))
	}
	for index := range expected {
		if recorded[index] != expected[index] || effects[expected[index]] != 1 {
			t.Fatalf("task %s ran %d times", expected[index], effects[expected[index]])
		}
	}

	var accepted []string
	if err := pool.QueryRow(ctx, `SELECT accepted::text[] FROM workhorse.complete_many_and_claim_v1(
		'crashed', $1::uuid[], $2::bigint[], ARRAY['{}'::jsonb], 'go-fast-crash', 0, 30000)`,
		[]string{crashed[0].taskID}, []int64{crashed[0].fenceToken},
	).Scan(&accepted); err != nil {
		t.Fatal(err)
	}
	var count int
	if err := pool.QueryRow(ctx,
		"SELECT count(*) FROM workhorse.fast_task_outcome WHERE task_id = $1::uuid", crashed[0].taskID,
	).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if len(accepted) != 0 || count != 1 {
		t.Fatalf("stale completion accepted=%v outcomes=%d", accepted, count)
	}
}

// fastCrashChild is the application_name of the killed worker's sessions, so the test can find the
// sessions its process left open in PostgreSQL.
const fastCrashChild = "go-fast-crash-child"

// TestKilledFastWorkerLosesNoBufferedCompletion kills a real worker process while its completions
// and refill claims are in flight. A trigger holds every outcome insert of the queue on an advisory
// lock the test owns, so the worker's first completion statement waits inside PostgreSQL. Later
// completions wait in the worker's memory behind it. The worker is then killed, its sessions
// end, and a second worker recovers every task.
func TestKilledFastWorkerLosesNoBufferedCompletion(t *testing.T) {
	ctx := context.Background()
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "fast-kill")
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	const queueName, concurrency, total = "go-fast-kill", 4, 12
	makeFastQueue(t, pool, queueName)
	requests := fastRequests(queueName, "effect", total)
	for index := range requests {
		requests[index].Options.MaxAttempts = 3
	}
	taskIDs, err := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName).EnqueueMany(ctx, requests)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		CREATE TABLE fast_crash_invocation (task_id uuid NOT NULL, attempt integer NOT NULL, worker text NOT NULL);
		CREATE FUNCTION hold_fast_outcome() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN PERFORM pg_advisory_xact_lock(1172); RETURN NEW; END; $$;
		CREATE TRIGGER hold_fast_outcome AFTER INSERT ON workhorse.fast_task_outcome
		  FOR EACH ROW WHEN (NEW.queue_name = 'go-fast-kill') EXECUTE FUNCTION hold_fast_outcome()`,
	); err != nil {
		t.Fatal(err)
	}
	holder, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer holder.Release()
	var holderPID int
	if err := holder.QueryRow(ctx, "SELECT pg_backend_pid() FROM (SELECT pg_advisory_lock(1172)) held").Scan(&holderPID); err != nil {
		t.Fatal(err)
	}

	childURL, err := url.Parse(databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	query := childURL.Query()
	query.Set("application_name", fastCrashChild)
	childURL.RawQuery = query.Encode()
	binary := filepath.Join(t.TempDir(), "fast-crash-worker")
	build := exec.Command("go", "build", "-o", binary, "./testdata/fast-crash-worker")
	build.Env = append(os.Environ(), "GOWORK=off")
	if output, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build fast crash worker: %v\n%s", err, output)
	}
	process, done, output := startProcessWorker(t, binary, childURL.String(), queueName, strconv.Itoa(concurrency))

	// Every slot's handler has run, and a completion statement waits on the test's lock.
	waitForFastCrash(t, func() bool {
		var invoked, blocked int
		if err := pool.QueryRow(ctx, `SELECT
			  (SELECT count(DISTINCT task_id) FROM fast_crash_invocation),
			  (SELECT count(*) FROM pg_stat_activity WHERE $1::integer = ANY(pg_blocking_pids(pid)))`,
			holderPID,
		).Scan(&invoked, &blocked); err != nil {
			t.Fatal(err)
		}
		return invoked >= concurrency && blocked > 0
	}, output)
	if err := process.Kill(); err != nil {
		t.Fatal(err)
	}
	_ = waitForProcessExit(t, done, output)
	// The kernel closes the dead process's sockets, but a session waiting on a lock does not notice
	// until it next talks to the client. Ending the sessions rolls their statements back now.
	waitForFastCrash(t, func() bool {
		var remaining int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM pg_stat_activity, pg_terminate_backend(pid)
			  WHERE application_name = $1`, fastCrashChild,
		).Scan(&remaining); err != nil {
			t.Fatal(err)
		}
		return remaining == 0
	}, output)
	if _, err := holder.Exec(ctx, "SELECT pg_advisory_unlock(1172); DROP TRIGGER hold_fast_outcome ON workhorse.fast_task_outcome"); err != nil {
		t.Fatal(err)
	}

	// No completion committed, and every task the killed worker ran still holds its lease.
	if outcomes := fastOutcomes(t, pool, taskIDs); len(outcomes) != 0 {
		t.Fatalf("the killed worker committed outcomes %#v", outcomes)
	}
	active := fastCrashTaskSet(t, pool, "SELECT task_id::text FROM workhorse.fast_task_runtime WHERE queue_name = $1 AND state = 'active' AND attempt = 1", queueName)
	ran := fastCrashTaskSet(t, pool, "SELECT task_id::text FROM fast_crash_invocation WHERE worker = 'crashed' AND attempt = 1")
	var crashedRuns int
	if err := pool.QueryRow(ctx, "SELECT count(*) FROM fast_crash_invocation").Scan(&crashedRuns); err != nil {
		t.Fatal(err)
	}
	if len(ran) < concurrency || crashedRuns != len(ran) {
		t.Fatalf("the killed worker ran %d tasks in %d invocations", len(ran), crashedRuns)
	}
	for taskID := range ran {
		if !active[taskID] {
			t.Fatalf("task %s ran in the killed worker but holds no lease", taskID)
		}
	}

	if _, err := pool.Exec(ctx, `UPDATE workhorse.fast_task_runtime SET expires_at = clock_timestamp() - interval '1 millisecond'
		  WHERE queue_name = $1 AND state = 'active'`, queueName); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, "SELECT * FROM workhorse.recover_expired_telemetry_v1(100, 0)"); err != nil {
		t.Fatal(err)
	}
	survivor, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new("go-fast-survivor"), Concurrency: concurrency,
		LeaseDuration: 30 * time.Second, PollInterval: 5 * time.Millisecond, PollingOnly: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	survivor.Handle("effect", func(handlerContext context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
		_, err := pool.Exec(handlerContext,
			"INSERT INTO fast_crash_invocation(task_id, attempt, worker) VALUES ($1::uuid, $2, 'survivor')",
			handler.Task.ID, handler.Task.Attempt)
		return map[string]any{"ok": true}, err
	})
	runFastWorkerUntil(t, pool, survivor, taskIDs)

	// A task the killed worker held runs again as attempt 2. Every other task runs once.
	for _, outcome := range fastOutcomes(t, pool, taskIDs) {
		expected := 1
		if active[outcome.TaskID] {
			expected = 2
		}
		var survivorRuns, survivorAttempt int
		if err := pool.QueryRow(ctx, `SELECT count(*), coalesce(max(attempt), 0) FROM fast_crash_invocation
			  WHERE task_id = $1::uuid AND worker = 'survivor'`, outcome.TaskID,
		).Scan(&survivorRuns, &survivorAttempt); err != nil {
			t.Fatal(err)
		}
		if outcome.State != "succeeded" || outcome.Attempt != expected || survivorRuns != 1 || survivorAttempt != expected {
			t.Fatalf("task %s: outcome %#v, %d survivor runs at attempt %d, want attempt %d",
				outcome.TaskID, outcome, survivorRuns, survivorAttempt, expected)
		}
	}
	if outcomes := fastOutcomes(t, pool, taskIDs); len(outcomes) != total {
		t.Fatalf("recorded %d outcomes for %d tasks", len(outcomes), total)
	}
}

func waitForFastCrash(t *testing.T, condition func() bool, output *bytes.Buffer) {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatalf("the fast crash scenario did not reach its next step\n%s", output.String())
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func fastCrashTaskSet(t *testing.T, pool *pgxpool.Pool, statement string, arguments ...any) map[string]bool {
	t.Helper()
	rows, err := pool.Query(context.Background(), statement, arguments...)
	if err != nil {
		t.Fatal(err)
	}
	taskIDs, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	set := make(map[string]bool, len(taskIDs))
	for _, taskID := range taskIDs {
		set[taskID] = true
	}
	return set
}

// crashingTracer makes every statement of one pool fail before it reaches PostgreSQL once crashed
// is set. The worker on that pool then loses every write it has not sent, like a process that
// vanished with its handlers done and their outcomes unwritten.
type crashingTracer struct {
	crashed atomic.Bool
}

func (tracer *crashingTracer) TraceQueryStart(
	ctx context.Context,
	_ *pgx.Conn,
	_ pgx.TraceQueryStartData,
) context.Context {
	if !tracer.crashed.Load() {
		return ctx
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	return cancelled
}

func (*crashingTracer) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

// Concurrency 4 has one cohort, 16 has two and 64 has eight, so a crash drops every cohort's
// unwritten outcomes at once.
func TestFastWorkerCrashLosesNoTaskAndRerunsAtMostItsConcurrency(t *testing.T) {
	for _, concurrency := range []int{4, 16, 64} {
		t.Run(strconv.Itoa(concurrency), func(t *testing.T) {
			ctx := context.Background()
			databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "fast-cohort-crash")
			pool, err := pgxpool.New(ctx, databaseURL)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(pool.Close)
			tracer := &crashingTracer{}
			crashingConfig, err := pgxpool.ParseConfig(databaseURL)
			if err != nil {
				t.Fatal(err)
			}
			crashingConfig.ConnConfig.Tracer = tracer
			crashingPool, err := pgxpool.NewWithConfig(ctx, crashingConfig)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(crashingPool.Close)

			queueName := "go-fast-crash-" + strconv.Itoa(concurrency)
			makeFastQueue(t, pool, queueName)
			total := concurrency * 15
			requests := fastRequests(queueName, "effect", total)
			for index := range requests {
				requests[index].Options.MaxAttempts = 3
			}
			taskIDs, err := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName).EnqueueMany(ctx, requests)
			if err != nil {
				t.Fatal(err)
			}
			var mu sync.Mutex
			effects := map[string]int{}
			handler := func(_ context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
				mu.Lock()
				effects[handler.Task.ID]++
				ran := len(effects)
				mu.Unlock()
				// After a third of the tasks ran, no completion reaches PostgreSQL.
				if ran > total/3 {
					tracer.crashed.Store(true)
				}
				return map[string]any{"ok": true}, nil
			}

			crashing, err := workhorse.NewWorker(crashingPool, workhorse.WorkerOptions{
				Queue: queueName, WorkerName: new("go-crashing"), Concurrency: concurrency,
				LeaseDuration: 500 * time.Millisecond, HeartbeatInterval: 100 * time.Millisecond,
				PollInterval: 5 * time.Millisecond, ShutdownGracePeriod: 100 * time.Millisecond,
			})
			if err != nil {
				t.Fatal(err)
			}
			crashing.Handle("effect", handler)
			runContext, stop := context.WithTimeout(ctx, 20*time.Second)
			defer stop()
			// The first lost write ends the run.
			if err := crashing.Run(runContext); err == nil {
				t.Fatal("the crashing worker stopped without an error")
			}
			if runContext.Err() != nil {
				t.Fatal("the crashing worker did not stop after its writes failed")
			}

			time.Sleep(600 * time.Millisecond)
			if _, err := pool.Exec(ctx, "SELECT * FROM workhorse.recover_expired_telemetry_v1(1000, 0)"); err != nil {
				t.Fatal(err)
			}
			survivor, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
				Queue: queueName, WorkerName: new("go-survivor"), Concurrency: concurrency,
				PollInterval: 5 * time.Millisecond,
			})
			if err != nil {
				t.Fatal(err)
			}
			survivor.Handle("effect", handler)
			runFastWorkerUntil(t, pool, survivor, taskIDs)

			outcomes := fastOutcomes(t, pool, taskIDs)
			if len(outcomes) != total {
				t.Fatalf("recorded %d outcomes for %d tasks", len(outcomes), total)
			}
			for index, outcome := range outcomes {
				if outcome.State != "succeeded" || (index > 0 && outcomes[index-1].TaskID == outcome.TaskID) {
					t.Fatalf("unexpected fast outcome %#v", outcome)
				}
			}
			reruns := 0
			for _, taskID := range taskIDs {
				switch runs := effects[taskID]; {
				case runs == 0 || runs > 2:
					t.Fatalf("task %s ran %d times", taskID, runs)
				case runs == 2:
					reruns++
				}
			}
			if reruns == 0 || reruns > concurrency {
				t.Fatalf("%d tasks ran twice, want between 1 and %d", reruns, concurrency)
			}
		})
	}
}
