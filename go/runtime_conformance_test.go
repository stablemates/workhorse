package workhorse_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"reflect"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	workhorse "github.com/stablemates/workhorse/go"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/propagation"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
)

type pollCadenceQueryContextKey struct{}

// pollCadenceClaim is one claim_many_v2 call: its start, its return to the worker, and whether
// it found a task.
type pollCadenceClaim struct {
	started  time.Time
	returned time.Time
	found    bool
}

// pollCadenceQueryTracer holds the worker at the end of each empty claim until the test
// releases it. Counting empty polls is not enough: an uncounted poll between the count and
// the enqueue advances the backoff step, and the delay is then measured against the wrong one.
type pollCadenceQueryTracer struct {
	holding  atomic.Bool
	reached  chan struct{}
	released chan struct{}
	mu       sync.Mutex
	claims   []pollCadenceClaim
}

func (tracer *pollCadenceQueryTracer) TraceQueryStart(
	ctx context.Context,
	_ *pgx.Conn,
	data pgx.TraceQueryStartData,
) context.Context {
	if !strings.Contains(data.SQL, "claim_many_v2") {
		return ctx
	}
	return context.WithValue(ctx, pollCadenceQueryContextKey{}, time.Now())
}

func (tracer *pollCadenceQueryTracer) TraceQueryEnd(
	ctx context.Context,
	_ *pgx.Conn,
	data pgx.TraceQueryEndData,
) {
	started, ok := ctx.Value(pollCadenceQueryContextKey{}).(time.Time)
	if !ok {
		return
	}
	found := data.CommandTag.RowsAffected() > 0
	if !found && tracer.holding.Load() {
		tracer.reached <- struct{}{}
		<-tracer.released
	}
	tracer.mu.Lock()
	tracer.claims = append(tracer.claims, pollCadenceClaim{started: started, returned: time.Now(), found: found})
	tracer.mu.Unlock()
}

func TestGoWorkerSatisfiesEverySharedRuntimeFixture(t *testing.T) {
	manifest := readFixture[protocolFixtureManifest](t, "manifest.json")
	assertRuntimeManifestCompatibility(t, manifest)
	fixtures := readFixture[[]workerRuntimeFixture](t, "runtime.json")
	executors := map[string]func(*testing.T, workerRuntimeFixture){
		"batch": func(t *testing.T, fixture workerRuntimeFixture) {
			executeWorkerBatchFixture(t, loadBatchRuntimeFixture(t, fixture.ID))
		},
		"suspension-replay":        executeWorkerSuspensionReplayFixture,
		"suspension-race":          executeWorkerSuspensionRaceFixture,
		"replay-conflict":          executeReplayConflictFixture,
		"cooperative-cancellation": executeWorkerCancellationFixture,
		"expiration":               executeWorkerExpirationFixture,
		"lease-loss":               executeWorkerLeaseLossFixture,
		"refused-completion":       executeWorkerRefusedCompletionFixture,
		"heartbeat-cadence":        executeWorkerHeartbeatFixture,
		"poll-cadence":             executeWorkerPollCadenceFixture,
		"subscription-recovery":    executeWorkerSubscriptionRecoveryFixture,
		"graceful-drain":           executeWorkerGracefulDrainFixture,
		"slot-refill":              executeWorkerSlotRefillFixture,
		"queue-fairness":           executeWorkerQueueFairnessFixture,
		"queue-fairness-cost":      executeWorkerQueueFairnessCostFixture,
		"trace-propagation":        executeWorkerTracePropagationFixture,
		"budget-admission-race":    executeBudgetAdmissionRaceFixture,
		"missing-handler":          executeWorkerMissingHandlerFixture,
		"release-wait":             executeWorkerReleaseWaitFixture,
		"release-run":              executeWorkerReleaseRunFixture,
		"type-filtered-claim":      executeWorkerTypeFilteredClaimFixture,
		"json-round-trip":          executeWorkerJSONRoundTripFixture,
		"checkpoint-no-value":      executeWorkerCheckpointNoValueFixture,
		"durable-script":           executeWorkerDurableScriptFixture,
		"oversized-result":         executeWorkerOversizedResultFixture,
		"oversized-checkpoint":     executeWorkerOversizedCheckpointFixture,
		"result-contract-failure":  executeWorkerResultContractFailureFixture,
		"shutdown-cancellation":    executeWorkerShutdownCancellationFixture,
		"heartbeat-failure":        executeWorkerHeartbeatFailureFixture,
		"heartbeat-busy":           executeWorkerHeartbeatBusyFixture,
		"maintenance-phase-error":  executeWorkerMaintenancePhaseErrorFixture,
	}
	coverage := make(map[string]struct{}, len(manifest.RuntimeCoverage))
	for _, fixture := range fixtures {
		fixture := fixture
		execute, ok := executors[fixture.Kind]
		if !ok {
			t.Fatalf("unsupported runtime fixture kind %q", fixture.Kind)
		}
		t.Run(fixture.ID, func(t *testing.T) {
			execute(t, fixture)
		})
		for _, capability := range fixture.Covers {
			coverage[capability] = struct{}{}
		}
	}
	actual := make([]string, 0, len(coverage))
	for capability := range coverage {
		actual = append(actual, capability)
	}
	sort.Strings(actual)
	expected := append([]string(nil), manifest.RuntimeCoverage...)
	sort.Strings(expected)
	if !reflect.DeepEqual(actual, expected) {
		t.Fatalf("runtime fixture coverage differs from the manifest: expected %v, received %v", expected, actual)
	}
}

func executeWorkerTracePropagationFixture(t *testing.T, fixture workerRuntimeFixture) {
	exporter := tracetest.NewInMemoryExporter()
	provider := sdktrace.NewTracerProvider(sdktrace.WithSyncer(exporter))
	previousProvider := otel.GetTracerProvider()
	previousPropagator := otel.GetTextMapPropagator()
	otel.SetTracerProvider(provider)
	otel.SetTextMapPropagator(propagation.TraceContext{})
	t.Cleanup(func() {
		otel.SetTracerProvider(previousProvider)
		otel.SetTextMapPropagator(previousPropagator)
		_ = provider.Shutdown(context.Background())
	})

	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "worker-trace-propagation")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	queueName := "runtime-" + fixture.ID
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName)
	traceCtx, caller := provider.Tracer("runtime-fixture").Start(ctx, "caller")
	taskID, err := queue.Enqueue(traceCtx, fixture.TaskType, map[string]any{})
	caller.End()
	if err != nil {
		t.Fatal(err)
	}
	var stored []byte
	if err := pool.QueryRow(
		ctx,
		"SELECT trace_context FROM workhorse.task WHERE id = $1::uuid",
		taskID,
	).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	var carrier map[string]string
	if err := json.Unmarshal(stored, &carrier); err != nil {
		t.Fatal(err)
	}
	parts := strings.Split(carrier["traceparent"], "-")
	if len(parts) != 4 {
		t.Fatalf("stored traceparent is invalid: %q", carrier["traceparent"])
	}

	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new("go-" + fixture.ID),
	})
	if err != nil {
		t.Fatal(err)
	}
	worker.Handle(fixture.TaskType, func(context.Context, any, *workhorse.HandlerContext) (any, error) {
		return nil, nil
	})
	worked, err := worker.RunOnce(ctx)
	if err != nil || !worked {
		t.Fatalf("RunOnce() = %v, %v", worked, err)
	}
	for _, span := range exporter.GetSpans() {
		if span.Name != "workhorse.handler" {
			continue
		}
		if span.SpanContext.TraceID() != caller.SpanContext().TraceID() {
			t.Fatalf("handler trace %s does not match caller trace %s", span.SpanContext.TraceID(), caller.SpanContext().TraceID())
		}
		if span.Parent.SpanID().String() != parts[2] {
			t.Fatalf("handler parent %s does not match stored span %s", span.Parent.SpanID(), parts[2])
		}
		return
	}
	t.Fatal("worker did not export a workhorse.handler span")
}

func executeWorkerPollCadenceFixture(t *testing.T, fixture workerRuntimeFixture) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "worker-poll-cadence-fixture")
	ctx := context.Background()
	tracer := &pollCadenceQueryTracer{
		reached:  make(chan struct{}),
		released: make(chan struct{}),
	}
	tracer.holding.Store(true)
	config, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	config.ConnConfig.Tracer = tracer
	// The enqueue runs while a held poll still owns its connection.
	config.MaxConns = 8
	pool, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	queueName := "runtime-" + fixture.ID
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName)
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new("go-" + fixture.ID),
		PollInterval:    time.Duration(fixture.PollMS) * time.Millisecond,
		DisableRegistry: true, PollingOnly: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	handled := make(chan struct{}, 1)
	worker.Handle(fixture.TaskType, func(_ context.Context, _ any, _ *workhorse.HandlerContext) (any, error) {
		handled <- struct{}{}
		return nil, nil
	})
	runContext, stop := context.WithCancel(ctx)
	runResult := make(chan error, 1)
	go func() { runResult <- worker.Run(runContext) }()
	// The worker is held at the end of every empty poll, so the enqueue happens against a
	// known backoff step and no further poll can advance it. The delay runs from the moment the
	// last empty claim returns to the worker to the start of the next claim. That span is the
	// worker's own cadence. It leaves out the claim that finds the task and the dispatch to the
	// handler, so a slow runner cannot charge them to the backoff.
	pollTimeout := time.Duration(fixture.ExpectedMaximumDelayMS+1000) * time.Millisecond
	for poll := 1; poll <= fixture.EmptyPollsBeforeEnqueue; poll++ {
		select {
		case <-tracer.reached:
		case <-time.After(pollTimeout):
			stop()
			t.Fatalf("worker did not complete empty poll %d before the backoff check", poll)
		}
		if poll == fixture.EmptyPollsBeforeEnqueue {
			// A stall longer than one backoff step. A held worker cannot advance past the
			// pinned step, so this changes nothing; an unheld one fails on every run.
			time.Sleep(time.Duration(fixture.EnqueueStallMS) * time.Millisecond)
			if _, err := queue.Enqueue(ctx, fixture.TaskType, map[string]any{}); err != nil {
				stop()
				t.Fatal(err)
			}
			tracer.holding.Store(false)
		}
		tracer.released <- struct{}{}
	}
	select {
	case <-handled:
	case <-time.After(time.Duration(fixture.ExpectedMaximumDelayMS+1000) * time.Millisecond):
		stop()
		t.Fatal("worker did not claim after the polling backoff")
	}
	stop()
	if err := awaitSignal(t, runResult, "Run to return after the stop"); err != nil {
		t.Fatal(err)
	}
	tracer.mu.Lock()
	claims := slices.Clone(tracer.claims)
	tracer.mu.Unlock()
	slices.SortFunc(claims, func(a, b pollCadenceClaim) int { return a.started.Compare(b.started) })
	found := slices.IndexFunc(claims, func(claim pollCadenceClaim) bool { return claim.found })
	if found < 1 {
		t.Fatal("no claim_many_v2 call after an empty poll returned the enqueued task")
	}
	empty := 0
	for _, claim := range claims[:found] {
		if !claim.found {
			empty++
		}
	}
	if empty != fixture.EmptyPollsBeforeEnqueue {
		t.Fatalf("the worker claimed the task after %d empty polls, want %d", empty, fixture.EmptyPollsBeforeEnqueue)
	}
	delay := claims[found].started.Sub(claims[found-1].returned)
	if delay < time.Duration(fixture.ExpectedMinimumDelayMS)*time.Millisecond ||
		delay > time.Duration(fixture.ExpectedMaximumDelayMS)*time.Millisecond {
		t.Fatalf("the claim after %d empty polls waited %s, want %d ms to %d ms",
			fixture.EmptyPollsBeforeEnqueue, delay, fixture.ExpectedMinimumDelayMS, fixture.ExpectedMaximumDelayMS)
	}
}

// subscriptionRecoveryQueryTracer holds each LISTEN of the listener until the test closes the
// current listen gate, so the worker has no live subscription until then. The test can arm a new
// gate to hold the next LISTEN. The tracer records the backend pid of the connection that runs
// LISTEN. It records every claim_many_v2 call. It holds the first empty claim that starts at or
// after holdFrom: it closes reached and returns that claim to the worker only after released. If
// the release does not come within 15 s, it sets holdExpired.
type subscriptionRecoveryQueryTracer struct {
	mu          sync.Mutex
	listenGate  chan struct{}
	listenerPID uint32
	recording   bool
	claims      []pollCadenceClaim
	holdFrom    time.Time
	holdExpired bool
	reached     chan struct{}
	released    chan struct{}
}

func (tracer *subscriptionRecoveryQueryTracer) TraceQueryStart(
	ctx context.Context,
	conn *pgx.Conn,
	data pgx.TraceQueryStartData,
) context.Context {
	if data.SQL == "LISTEN workhorse_tasks" {
		tracer.mu.Lock()
		gate := tracer.listenGate
		tracer.mu.Unlock()
		select {
		case <-gate:
		case <-ctx.Done():
		}
		tracer.mu.Lock()
		tracer.listenerPID = conn.PgConn().PID()
		tracer.mu.Unlock()
		return ctx
	}
	if !strings.Contains(data.SQL, "claim_many_v2") {
		return ctx
	}
	return context.WithValue(ctx, pollCadenceQueryContextKey{}, time.Now())
}

func (tracer *subscriptionRecoveryQueryTracer) TraceQueryEnd(
	ctx context.Context,
	_ *pgx.Conn,
	data pgx.TraceQueryEndData,
) {
	started, ok := ctx.Value(pollCadenceQueryContextKey{}).(time.Time)
	if !ok {
		return
	}
	claim := pollCadenceClaim{started: started, returned: time.Now(), found: data.CommandTag.RowsAffected() > 0}
	tracer.mu.Lock()
	if tracer.recording {
		tracer.claims = append(tracer.claims, claim)
	}
	hold := !tracer.holdFrom.IsZero() && !started.Before(tracer.holdFrom) && !claim.found
	if hold {
		tracer.holdFrom = time.Time{}
	}
	tracer.mu.Unlock()
	if hold {
		close(tracer.reached)
		select {
		case <-tracer.released:
		case <-time.After(15 * time.Second):
			tracer.mu.Lock()
			tracer.holdExpired = true
			tracer.mu.Unlock()
		}
	}
}

func (tracer *subscriptionRecoveryQueryTracer) snapshot() []pollCadenceClaim {
	tracer.mu.Lock()
	defer tracer.mu.Unlock()
	return slices.Clone(tracer.claims)
}

// The shortest wait at the notification base: 5 s less its jitter of 10 %.
const notificationWaitMinimum = 4500 * time.Millisecond

func executeWorkerSubscriptionRecoveryFixture(t *testing.T, fixture workerRuntimeFixture) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "worker-subscription-recovery")
	ctx := context.Background()
	tracer := &subscriptionRecoveryQueryTracer{
		listenGate: make(chan struct{}), recording: true,
		reached: make(chan struct{}), released: make(chan struct{}),
	}
	var releaseOnce sync.Once
	releaseClaim := func() { releaseOnce.Do(func() { close(tracer.released) }) }
	// releaseListen opens the current listen gate. holdListen arms a new gate for the next LISTEN.
	listenOpen := false
	releaseListen := func() {
		tracer.mu.Lock()
		defer tracer.mu.Unlock()
		if !listenOpen {
			listenOpen = true
			close(tracer.listenGate)
		}
	}
	holdListen := func() {
		tracer.mu.Lock()
		defer tracer.mu.Unlock()
		listenOpen = false
		tracer.listenGate = make(chan struct{})
	}
	config, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	config.ConnConfig.Tracer = tracer
	// The pool lends connections to the listener and the heartbeat, so the worker can listen.
	config.MaxConns = 8
	pool, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	queueName := "runtime-" + fixture.ID
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName)
	// The worker is configured for notifications and has no explicit poll interval.
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new("go-" + fixture.ID), Concurrency: 1, DisableRegistry: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	emptyWait := workhorse.ObserveEmptyWaitForTest(worker)
	handled := make(chan string, 3)
	worker.Handle(fixture.TaskType, func(_ context.Context, payload any, _ *workhorse.HandlerContext) (any, error) {
		task, _ := payload.(map[string]any)["task"].(string)
		handled <- task
		return nil, nil
	})
	runContext, stop := context.WithCancel(ctx)
	runResult := make(chan error, 1)
	go func() { runResult <- worker.Run(runContext) }()
	stopped := false
	stopWorker := func() {
		if stopped {
			return
		}
		stopped = true
		releaseClaim()
		releaseListen()
		stop()
		if err := awaitSignal(t, runResult, "Run to return after the stop"); err != nil {
			t.Error(err)
		}
	}
	defer stopWorker()
	waitForHandled := func(expected string, timeout time.Duration) {
		t.Helper()
		select {
		case task := <-handled:
			if task != expected {
				t.Fatalf("the worker ran task %q, want %q", task, expected)
			}
		case <-time.After(timeout):
			t.Fatalf("the worker did not run the %s task", expected)
		}
	}

	waitForBudgetRace(t, "the worker made no empty claim before the first enqueue", func() bool {
		return slices.ContainsFunc(tracer.snapshot(), func(claim pollCadenceClaim) bool { return !claim.found })
	})
	if _, err := queue.Enqueue(ctx, fixture.TaskType, map[string]any{"task": "first"}); err != nil {
		t.Fatal(err)
	}
	waitForHandled("first", 5*time.Second)

	releaseListen()
	waitForBudgetRace(t, "the listener did not run LISTEN", func() bool {
		var listening int
		err := pool.QueryRow(ctx, `SELECT count(*) FROM pg_stat_activity
			WHERE datname = current_database() AND query = 'LISTEN workhorse_tasks' AND state = 'idle'`).Scan(&listening)
		return err == nil && listening > 0
	})
	if _, err := queue.Enqueue(ctx, fixture.TaskType, map[string]any{"task": "second"}); err != nil {
		t.Fatal(err)
	}
	waitForHandled("second", 7*time.Second)
	time.Sleep(time.Duration(fixture.ObserveAfterRecoveryMS) * time.Millisecond)
	recoveryEnd := len(tracer.snapshot())

	// The next empty claim starts a new wait at the notification base. Then the runner ends the
	// live listener session and holds the next LISTEN, so the subscription is lost. The runner
	// first waits until the worker has installed that wait. A loss before that moment gives the
	// polling base without a wake.
	waitUntil := func(message string, condition func() bool) {
		t.Helper()
		deadline := time.Now().Add(7 * time.Second)
		for !condition() {
			if time.Now().After(deadline) {
				t.Fatal(message)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	waitUntil("the worker made no empty claim after the second task", func() bool {
		return slices.ContainsFunc(tracer.snapshot()[recoveryEnd:], func(claim pollCadenceClaim) bool { return !claim.found })
	})
	emptyIndex := slices.IndexFunc(tracer.snapshot()[recoveryEnd:], func(claim pollCadenceClaim) bool { return !claim.found })
	emptyEnd := tracer.snapshot()[recoveryEnd+emptyIndex].returned
	waitUntil("the worker did not wait at the notification base after the second task", func() bool {
		wait := emptyWait()
		return wait.Wakeable && !wait.Deadline.Before(emptyEnd.Add(notificationWaitMinimum))
	})
	holdListen()
	tracer.mu.Lock()
	listenerPID := tracer.listenerPID
	// The loss starts when the runner ends the session. The tracer holds the first empty claim
	// after that moment, which is the claim that the loss wakes. The worker thus cannot advance
	// its backoff before the runner enqueues the third task.
	waitEnd := emptyWait()
	lostAt := time.Now()
	tracer.holdFrom = lostAt
	tracer.mu.Unlock()
	if _, err := pool.Exec(ctx, "SELECT pg_terminate_backend($1)", listenerPID); err != nil {
		t.Fatal(err)
	}
	select {
	case <-tracer.reached:
	case <-time.After(7 * time.Second):
		t.Fatal("the worker made no claim after the subscription was lost")
	}
	enqueuedAfterLoss := time.Now()
	if _, err := queue.Enqueue(ctx, fixture.TaskType, map[string]any{"task": "third"}); err != nil {
		t.Fatal(err)
	}
	releaseClaim()
	waitForHandled("third", 7*time.Second)
	tracer.mu.Lock()
	tracer.recording = false
	tracer.mu.Unlock()
	stopWorker()
	tracer.mu.Lock()
	holdExpired := tracer.holdExpired
	tracer.mu.Unlock()
	if holdExpired {
		t.Fatal("the held claim was never released")
	}

	claims := tracer.snapshot()
	recovered := slices.Clone(claims[:recoveryEnd])
	byStart := func(a, b pollCadenceClaim) int { return a.started.Compare(b.started) }
	slices.SortFunc(claims, byStart)
	slices.SortFunc(recovered, byStart)
	var found []int
	for index, claim := range claims {
		if claim.found {
			found = append(found, index)
		}
	}
	if len(found) != 3 {
		t.Fatalf("%d claims found a task, want 3", len(found))
	}
	first, third := found[0], found[2]
	if first == 0 {
		t.Fatal("no empty claim came before the claim that found the first task")
	}
	// Without a live subscription, the worker polls at the polling-only base.
	delay := claims[first].started.Sub(claims[first-1].returned)
	if delay > time.Duration(fixture.ExpectedMaximumClaimDelayMS)*time.Millisecond {
		t.Fatalf("the claim that found the first task waited %s without a live subscription, want at most %d ms",
			delay, fixture.ExpectedMaximumClaimDelayMS)
	}
	// With a live subscription, the worker waits the notification base after an empty claim.
	// Count the empty claims at and after the last claim that found a task before recoveryEnd.
	empty := 0
	for _, claim := range slices.Backward(recovered) {
		if claim.found {
			break
		}
		empty++
	}
	if empty > fixture.MaximumEmptyAfterRecovery {
		t.Fatalf("%d empty claims after the second task with a live subscription, want at most %d",
			empty, fixture.MaximumEmptyAfterRecovery)
	}
	// After the loss, the worker claims at once and then polls at the polling-only base again. The
	// bounds start at events that the runner controls, not at the moment the runner sees them. A
	// loaded runner sees an event late, and the worker's backoff grows in that time.
	maximumAfterLoss := time.Duration(fixture.MaximumClaimDelayAfterLossMS) * time.Millisecond
	afterLoss := slices.IndexFunc(claims, func(claim pollCadenceClaim) bool { return !claim.started.Before(lostAt) })
	if afterLoss < 1 {
		t.Fatal("no claim after the subscription was lost had a claim before it")
	}
	if delay := claims[afterLoss].started.Sub(lostAt); delay > maximumAfterLoss {
		t.Fatalf("the first claim after the subscription was lost waited %s, want at most %s", delay, maximumAfterLoss)
	}
	// When the runner ended the session, the claim before the woken one had installed a wait at
	// the notification base. The woken claim started before that wait ended, so the loss started it.
	before := claims[afterLoss-1]
	if !waitEnd.Wakeable || waitEnd.Deadline.Before(before.returned.Add(notificationWaitMinimum)) {
		t.Fatal("the claim before the loss did not install a wait at the notification base")
	}
	if !claims[afterLoss].started.Before(waitEnd.Deadline) {
		t.Fatalf("the first claim after the subscription was lost started %s after the end of its wait, "+
			"so the wait, not the loss, started it", claims[afterLoss].started.Sub(waitEnd.Deadline))
	}
	if delay := claims[third].started.Sub(enqueuedAfterLoss); delay > maximumAfterLoss {
		t.Fatalf("the claim that found the third task waited %s after the subscription was lost, want at most %s",
			delay, maximumAfterLoss)
	}
}

func assertRuntimeManifestCompatibility(t *testing.T, manifest protocolFixtureManifest) {
	t.Helper()
	if manifest.FormatVersion != 1 {
		t.Fatalf("unsupported runtime fixture format %d", manifest.FormatVersion)
	}
	if manifest.ProtocolVersion != workhorse.ProtocolVersion {
		t.Fatalf("fixture protocol %d differs from Go protocol %d", manifest.ProtocolVersion, workhorse.ProtocolVersion)
	}
	installed := manifest.Schema.InstalledVersion
	if err := workhorse.CheckCompatibility(&installed, manifest.ProtocolVersion, []int{manifest.ProtocolVersion}); err != nil {
		t.Fatalf("runtime fixture manifest is incompatible: %v", err)
	}
	if installed < manifest.Schema.MinimumVersion || installed > manifest.Schema.MaximumVersion ||
		manifest.ProtocolVersion < manifest.SupportedClientProtocol.MinimumVersion ||
		manifest.ProtocolVersion > manifest.SupportedClientProtocol.MaximumVersion {
		t.Fatal("runtime fixture manifest declares incompatible schema or client bounds")
	}
}

func executeWorkerGracefulDrainFixture(t *testing.T, fixture workerRuntimeFixture) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "worker-graceful-drain-fixture")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	queueName := "runtime-" + fixture.ID
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName)
	taskIDs := make([]string, 0, fixture.TaskCount)
	for sequence := range fixture.TaskCount {
		taskID, err := queue.Enqueue(ctx, fixture.TaskType, map[string]any{"sequence": sequence})
		if err != nil {
			t.Fatal(err)
		}
		taskIDs = append(taskIDs, taskID)
	}
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new("go-" + fixture.ID), Concurrency: fixture.Concurrency,
		LeaseDuration: time.Second, PollInterval: 5 * time.Millisecond,
		ShutdownGracePeriod: time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	started := make(chan struct{}, fixture.TaskCount)
	release := make(chan struct{})
	worker.Handle(fixture.TaskType, func(_ context.Context, _ any, _ *workhorse.HandlerContext) (any, error) {
		started <- struct{}{}
		<-release
		return nil, nil
	})
	runContext, stop := context.WithCancel(ctx)
	runResult := make(chan error, 1)
	go func() { runResult <- worker.Run(runContext) }()
	for range fixture.ExpectedActiveAtStop {
		select {
		case <-started:
		case <-time.After(5 * time.Second):
			t.Fatal("worker did not fill its active slots")
		}
	}
	stop()
	select {
	case <-runResult:
		t.Fatal("worker returned before active handlers drained")
	case <-time.After(time.Duration(fixture.SettleCheckMS) * time.Millisecond):
	}
	close(release)
	if err := awaitSignal(t, runResult, "Run to return after the release"); err != nil {
		t.Fatal(err)
	}
	states := map[string]int{}
	for _, taskID := range taskIDs {
		state := workerFixtureTaskStateFor(t, ctx, pool, taskID)
		states[state.State]++
	}
	if states["succeeded"] != fixture.ExpectedSucceeded || states["ready"] != fixture.ExpectedReady {
		t.Fatalf("unexpected drained states: %v", states)
	}
}

func assertWorkerFixtureTaskState(
	t *testing.T,
	ctx context.Context,
	pool *pgxpool.Pool,
	taskID string,
	expected workerFixtureTaskState,
) {
	t.Helper()
	actual := workerFixtureTaskStateFor(t, ctx, pool, taskID)
	if actual.State != expected.State || actual.Attempt != expected.Attempt ||
		(expected.ErrorName != "" && actual.ErrorName != expected.ErrorName) {
		t.Fatalf("expected task state %#v, received %#v", expected, actual)
	}
}

func workerFixtureTaskStateFor(
	t *testing.T,
	ctx context.Context,
	pool *pgxpool.Pool,
	taskID string,
) workerFixtureTaskState {
	t.Helper()
	var state workerFixtureTaskState
	if err := pool.QueryRow(ctx, `SELECT state, current_attempt, coalesce(error->>'name', '')
		FROM workhorse.task_runtime WHERE task_id = $1::uuid
		UNION ALL
		SELECT state, current_attempt, coalesce(error->>'name', '')
		FROM workhorse.task_outcome WHERE task_id = $1::uuid`, taskID).Scan(
		&state.State,
		&state.Attempt,
		&state.ErrorName,
	); err != nil {
		t.Fatal(err)
	}
	return state
}

func assertWorkerFixtureAttemptOutcomes(
	t *testing.T,
	ctx context.Context,
	pool *pgxpool.Pool,
	taskID string,
	expected []string,
) {
	t.Helper()
	rows, err := pool.Query(ctx, `SELECT outcome FROM workhorse.attempt_history
		WHERE task_id = $1::uuid ORDER BY attempt`, taskID)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	actual := make([]string, 0, len(expected))
	for rows.Next() {
		var outcome string
		if err := rows.Scan(&outcome); err != nil {
			t.Fatal(err)
		}
		actual = append(actual, outcome)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(actual, expected) {
		t.Fatalf("expected attempt outcomes %v, received %v", expected, actual)
	}
}

func lifecycleCauseName(err error) string {
	var cancellation *workhorse.CancellationRequestedError
	var deadline *workhorse.DeadlineExceededError
	var timeout *workhorse.ExecutionTimeoutError
	var leaseLost *workhorse.LeaseLostError
	switch {
	case errors.As(err, &cancellation):
		return "CancellationRequestedError"
	case errors.As(err, &deadline):
		return "DeadlineExceededError"
	case errors.As(err, &timeout):
		return "ExecutionTimeoutError"
	case errors.As(err, &leaseLost):
		return "LeaseLostError"
	default:
		return fmt.Sprintf("%T", err)
	}
}

func containsString(values []string, expected string) bool {
	for _, value := range values {
		if value == expected {
			return true
		}
	}
	return false
}

const budgetRaceClaimStatement = "SELECT * FROM workhorse.claim_v1($1::text, $2::text, $3::integer)"

// executeBudgetAdmissionRaceFixture commits a budgeted task on one queue while that queue's
// claim is already past its first read, and holds a second claim of the same budget open on
// another queue until the first claim has admitted or started waiting. The first claim's queue
// carries a rate policy so a test session can park it on the queue's admission shards, which
// every claim locks after it has sampled its ready rows.
func executeBudgetAdmissionRaceFixture(t *testing.T, fixture workerRuntimeFixture) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "budget-admission-race-fixture")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	name := "runtime-" + fixture.ID
	budget := name
	lateQueue := name + "-late"
	holderQueue := name + "-holder"
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), name)
	maxActive := fixture.MaxActive
	if _, err := queue.SyncBudgets(ctx, name, []workhorse.BudgetDefinition{
		{Name: budget, MaxActive: &maxActive},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := queue.SyncRateLimitPolicies(ctx, name, []workhorse.RateLimitPolicyDefinition{
		{Queue: lateQueue, Rate: fixture.QueueRate},
	}); err != nil {
		t.Fatal(err)
	}
	// One unbudgeted start proves the late queue admits before the blocker parks its claim.
	if _, err := queue.Enqueue(ctx, fixture.TaskType, map[string]any{"role": "bucket"}, workhorse.EnqueueOptions{
		Queue: lateQueue,
	}); err != nil {
		t.Fatal(err)
	}
	if started := countBudgetRaceClaims(t, ctx, pool, lateQueue, name+"-bucket", fixture.LeaseMS); started != 1 {
		t.Fatal("the late queue did not admit its unbudgeted start")
	}
	if _, err := queue.Enqueue(ctx, fixture.TaskType, map[string]any{"role": "holder"}, workhorse.EnqueueOptions{
		Queue: holderQueue, Budget: budget,
	}); err != nil {
		t.Fatal(err)
	}

	blocker := acquireBudgetRaceConnection(t, ctx, pool)
	late := acquireBudgetRaceConnection(t, ctx, pool)
	holder := acquireBudgetRaceConnection(t, ctx, pool)
	var lateClaim chan budgetRaceClaimResult
	// A timeout cancels the late claim, so its connection is free before the release.
	lateContext, cancelLateClaim := context.WithCancel(ctx)
	defer cancelLateClaim()
	defer func() {
		// The releases are deferred, so they run also when the wait for the late claim fails.
		defer holder.Release()
		defer late.Release()
		defer blocker.Release()
		_, _ = blocker.Exec(ctx, "ROLLBACK")
		_, _ = holder.Exec(ctx, "ROLLBACK")
		if lateClaim != nil {
			awaitSignal(t, lateClaim, "the late claim to return after the rollback", cancelLateClaim)
		}
	}()

	var latePID uint32
	if err := late.QueryRow(ctx, "SELECT pg_backend_pid()").Scan(&latePID); err != nil {
		t.Fatal(err)
	}
	if _, err := blocker.Exec(ctx, "BEGIN"); err != nil {
		t.Fatal(err)
	}
	if _, err := blocker.Exec(ctx, `SELECT pg_advisory_xact_lock(
		hashtextextended('workhorse:admission-shard:' || $1 || ':' || shard, 0))
		FROM generate_series(0, 7) AS shard`, lateQueue); err != nil {
		t.Fatal(err)
	}

	lateClaim = make(chan budgetRaceClaimResult, 1)
	var lateSettled atomic.Bool
	go func() {
		claims, err := countClaimRows(lateContext, late.Conn(), lateQueue, name+"-late", fixture.LeaseMS)
		lateSettled.Store(true)
		lateClaim <- budgetRaceClaimResult{claims: claims, err: err}
	}()
	waitForBudgetRace(t, name+": the late claim never reached the admission shards", func() bool {
		return backendWaitsOnLock(t, ctx, pool, latePID, nil)
	})

	if _, err := queue.Enqueue(ctx, fixture.TaskType, map[string]any{"role": "late"}, workhorse.EnqueueOptions{
		Queue: lateQueue, Budget: budget,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := holder.Exec(ctx, "BEGIN"); err != nil {
		t.Fatal(err)
	}
	holderClaims, err := countClaimRows(ctx, holder.Conn(), holderQueue, name+"-holder", fixture.LeaseMS)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := blocker.Exec(ctx, "COMMIT"); err != nil {
		t.Fatal(err)
	}
	advisory := "advisory"
	waitForBudgetRace(t, name+": the late claim neither finished nor waited for the budget", func() bool {
		return lateSettled.Load() || backendWaitsOnLock(t, ctx, pool, latePID, &advisory)
	})
	if _, err := holder.Exec(ctx, "COMMIT"); err != nil {
		t.Fatal(err)
	}
	result := awaitSignal(t, lateClaim, "the late claim to return after the commit", cancelLateClaim)
	lateClaim = nil
	if result.err != nil {
		t.Fatal(result.err)
	}

	var active int
	if err := pool.QueryRow(ctx, `SELECT count(*)::integer FROM workhorse.task_runtime
		WHERE state = 'active' AND budget_name = $1`, budget).Scan(&active); err != nil {
		t.Fatal(err)
	}
	if holderClaims != fixture.ExpectedHolderClaims || result.claims != fixture.ExpectedLateClaims ||
		active != fixture.ExpectedActive {
		t.Fatalf(
			"budget admission race: expected holder=%d late=%d active=%d, received holder=%d late=%d active=%d",
			fixture.ExpectedHolderClaims, fixture.ExpectedLateClaims, fixture.ExpectedActive,
			holderClaims, result.claims, active,
		)
	}
}

type budgetRaceClaimResult struct {
	claims int
	err    error
}

func acquireBudgetRaceConnection(t *testing.T, ctx context.Context, pool *pgxpool.Pool) *pgxpool.Conn {
	t.Helper()
	connection, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	return connection
}

func countBudgetRaceClaims(
	t *testing.T,
	ctx context.Context,
	pool *pgxpool.Pool,
	queueName string,
	workerID string,
	leaseMS int,
) int {
	t.Helper()
	connection := acquireBudgetRaceConnection(t, ctx, pool)
	defer connection.Release()
	claims, err := countClaimRows(ctx, connection.Conn(), queueName, workerID, leaseMS)
	if err != nil {
		t.Fatal(err)
	}
	return claims
}

func countClaimRows(ctx context.Context, connection *pgx.Conn, queueName string, workerID string, leaseMS int) (int, error) {
	rows, err := connection.Query(ctx, budgetRaceClaimStatement, queueName, workerID, leaseMS)
	if err != nil {
		return 0, err
	}
	defer rows.Close()
	claims := 0
	for rows.Next() {
		claims++
	}
	return claims, rows.Err()
}

// backendWaitsOnLock reports whether a backend waits on a heavyweight lock, optionally of one kind.
func backendWaitsOnLock(t *testing.T, ctx context.Context, pool *pgxpool.Pool, pid uint32, lock *string) bool {
	t.Helper()
	var waiting bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS (
		SELECT 1 FROM pg_stat_activity
		 WHERE pid = $1 AND wait_event_type = 'Lock' AND ($2::text IS NULL OR wait_event = $2)
	)`, int32(pid), lock).Scan(&waiting); err != nil {
		t.Fatal(err)
	}
	return waiting
}

func waitForBudgetRace(t *testing.T, message string, predicate func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if predicate() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal(message)
}

// withInjectedFunctionFailure replaces one installed function with a raising body for the duration
// of observe, and restores the definition the database reports afterwards.
func withInjectedFunctionFailure(
	t *testing.T,
	ctx context.Context,
	pool *pgxpool.Pool,
	injection workerFixtureInjection,
	observe func(failedCalls func() int),
) {
	t.Helper()
	var original string
	if err := pool.QueryRow(
		ctx,
		"SELECT pg_get_functiondef($1::regprocedure)",
		injection.Function,
	).Scan(&original); err != nil {
		t.Fatal(err)
	}
	count := ""
	if injection.CounterSequence != "" {
		if _, err := pool.Exec(
			ctx,
			fmt.Sprintf("CREATE SEQUENCE %s MINVALUE 0 START 0", injection.CounterSequence),
		); err != nil {
			t.Fatal(err)
		}
		// The exception rolls the call back, so only a sequence carries the count out of it.
		count = fmt.Sprintf("PERFORM nextval('%s');", injection.CounterSequence)
	}
	if _, err := pool.Exec(ctx, fmt.Sprintf(
		`CREATE OR REPLACE FUNCTION %s LANGUAGE plpgsql AS $injected$
		 BEGIN
		   %s
		   RAISE EXCEPTION '%s' USING ERRCODE = '%s';
		 END;
		 $injected$`,
		injection.Header, count, injection.Message, injection.ErrorCode,
	)); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if _, err := pool.Exec(context.WithoutCancel(ctx), original); err != nil {
			t.Error(err)
		}
		if injection.CounterSequence != "" {
			if _, err := pool.Exec(
				context.WithoutCancel(ctx),
				fmt.Sprintf("DROP SEQUENCE IF EXISTS %s", injection.CounterSequence),
			); err != nil {
				t.Error(err)
			}
		}
	}()
	observe(func() int {
		if injection.CounterSequence == "" {
			return 0
		}
		var calls int
		if err := pool.QueryRow(
			ctx,
			fmt.Sprintf("SELECT last_value::integer FROM %s", injection.CounterSequence),
		).Scan(&calls); err != nil {
			t.Fatal(err)
		}
		return calls
	})
}

// decodeFixtureJSON re-reads a fixture value with the standard decoder, so numbers arrive as the
// float64 an SDK payload carries rather than the json.Number the fixture reader keeps.
func decodeFixtureJSON(t *testing.T, value any) any {
	t.Helper()
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	var decoded any
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatal(err)
	}
	return decoded
}

func releaseEvidenceFor(
	t *testing.T,
	ctx context.Context,
	pool *pgxpool.Pool,
	taskID string,
) (attempts int, releases int) {
	t.Helper()
	if err := pool.QueryRow(ctx, `SELECT
		(SELECT count(*)::integer FROM workhorse.attempt_history WHERE task_id = $1::uuid),
		(SELECT count(*)::integer FROM workhorse.task_event
		   WHERE task_id = $1::uuid AND event_type = 'released')`, taskID).
		Scan(&attempts, &releases); err != nil {
		t.Fatal(err)
	}
	return attempts, releases
}

func executeWorkerMissingHandlerFixture(t *testing.T, fixture workerRuntimeFixture) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "worker-missing-handler")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	defer installUnfilteredClaim(t, ctx, pool, fixture.UnfilteredClaim)()

	queueName := "runtime-" + fixture.ID
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName)
	taskID, err := queue.Enqueue(ctx, fixture.TaskType, map[string]any{"index": 1})
	if err != nil {
		t.Fatal(err)
	}
	older, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new("go-" + fixture.ID + "-older"),
		LeaseDuration: time.Duration(fixture.LeaseMS) * time.Millisecond,
		PollInterval:  time.Duration(fixture.PollMS) * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	older.Handle(fixture.RegisteredTaskType, func(context.Context, any, *workhorse.HandlerContext) (any, error) {
		return nil, nil
	})
	// A pass that released each task that it claimed made no progress, so it returns false.
	expectedProgress := fixture.ExpectedReleasedPassOutcome != "unprocessed"
	if processed, err := older.RunOnce(ctx); err != nil || processed != expectedProgress {
		t.Fatalf("the released-only pass reported processed=%t err=%v", processed, err)
	}
	assertWorkerFixtureTaskState(t, ctx, pool, taskID, fixture.ExpectedAfterRelease)

	attempts, releases := releaseEvidenceFor(t, ctx, pool, taskID)
	// The refusal belongs to no attempt, so the task keeps the attempt it was enqueued with.
	if attempts != fixture.ExpectedAttempts || releases != fixture.ExpectedReleaseEvents {
		t.Fatalf("released task carried attempts=%d releases=%d", attempts, releases)
	}

	// The worker keeps no state between calls. The next call claims the ready task again at once,
	// inside the poll interval, releases it, and returns false again.
	if processed, err := older.RunOnce(ctx); err != nil || processed != expectedProgress {
		t.Fatalf("the pass after the release reported processed=%t err=%v", processed, err)
	}
	attempts, releases = releaseEvidenceFor(t, ctx, pool, taskID)
	if attempts != fixture.ExpectedAttempts || releases != fixture.ExpectedReleaseEventsAfterNextPass {
		t.Fatalf("after the next pass the task carried attempts=%d releases=%d", attempts, releases)
	}
	assertWorkerFixtureTaskState(t, ctx, pool, taskID, fixture.ExpectedAfterRelease)

	newer, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new("go-" + fixture.ID + "-newer"),
		LeaseDuration: time.Duration(fixture.LeaseMS) * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	handled := make(chan any, 1)
	newer.Handle(fixture.TaskType, func(_ context.Context, payload any, _ *workhorse.HandlerContext) (any, error) {
		handled <- payload
		return nil, nil
	})
	if processed, err := newer.RunOnce(ctx); err != nil || !processed {
		t.Fatalf("the registered worker did not handle the released task: processed=%t err=%v", processed, err)
	}
	if received := awaitSignal(t, handled, "the payload from the handler"); !reflect.DeepEqual(received, map[string]any{"index": float64(1)}) {
		t.Fatalf("unexpected payload %#v", received)
	}
	assertWorkerFixtureTaskState(t, ctx, pool, taskID, fixture.ExpectedAfterHandled)
}

// executeWorkerReleaseWaitFixture runs a listening worker that has no handler for the one ready
// task. Each release wakes the worker, so the gap between two releases shows its bound.
func executeWorkerReleaseWaitFixture(t *testing.T, fixture workerRuntimeFixture) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "worker-release-wait")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	defer installUnfilteredClaim(t, ctx, pool, fixture.UnfilteredClaim)()

	queueName := "runtime-" + fixture.ID
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName)
	taskID, err := queue.Enqueue(ctx, fixture.TaskType, map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new("go-" + fixture.ID), Concurrency: fixture.Concurrency,
		LeaseDuration: time.Duration(fixture.LeaseMS) * time.Millisecond,
		PollInterval:  time.Duration(fixture.PollMS) * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	worker.Handle(fixture.RegisteredTaskType, func(context.Context, any, *workhorse.HandlerContext) (any, error) {
		return nil, nil
	})
	runContext, stop := context.WithCancel(ctx)
	defer stop()
	runResult := make(chan error, 1)
	go func() { runResult <- worker.Run(runContext) }()
	time.Sleep(time.Duration(fixture.RunMS) * time.Millisecond)
	// Without a listener, the worker gets no notification, and the fixture proves nothing.
	var listeners int
	listenErr := pool.QueryRow(ctx, `SELECT count(*)::integer FROM pg_stat_activity
		WHERE datname = current_database() AND query = 'LISTEN workhorse_tasks'`).Scan(&listeners)
	stop()
	if err := awaitSignal(t, runResult, "Run to return after the stop"); err != nil {
		t.Fatal(err)
	}
	if listenErr != nil {
		t.Fatal(listenErr)
	}
	if listeners == 0 {
		t.Fatal("no session listened while the worker ran")
	}

	rows, err := pool.Query(ctx, `SELECT (extract(epoch FROM occurred_at) * 1000)::float8
		FROM workhorse.task_event
		WHERE task_id = $1::uuid AND event_type = 'released'
		ORDER BY occurred_at`, taskID)
	if err != nil {
		t.Fatal(err)
	}
	times, err := pgx.CollectRows(rows, pgx.RowTo[float64])
	if err != nil {
		t.Fatal(err)
	}
	// A gap of at least the least wait is a release wait. The releases between two waits are one
	// release run: the claim that released the task and the claim that got it back.
	var runs [][]float64
	for index, time := range times {
		if index == 0 || time-times[index-1] >= fixture.ExpectedMinimumReleaseGapMS {
			runs = append(runs, nil)
		}
		runs[len(runs)-1] = append(runs[len(runs)-1], time)
	}
	if len(runs) < fixture.ExpectedMinimumWaits || len(runs) > fixture.ExpectedMaximumWaits {
		t.Fatalf("the worker made %d release runs while it ran: %v", len(runs), runs)
	}
	// The end of the window can cut the last run short.
	for index, run := range runs {
		if len(run) > fixture.ExpectedReleasesPerWait ||
			(index < len(runs)-1 && len(run) != fixture.ExpectedReleasesPerWait) {
			t.Fatalf("release run %d has %d releases: %v", index, len(run), runs)
		}
	}
}

// executeWorkerReleaseRunFixture runs a worker with one slot that has no handler for the tasks
// ahead of the one task that it can run. Each release puts its task behind the others, so the
// worker claims again at once until the release run reaches its limit.
func executeWorkerReleaseRunFixture(t *testing.T, fixture workerRuntimeFixture) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "worker-release-run")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	defer installUnfilteredClaim(t, ctx, pool, fixture.UnfilteredClaim)()

	queueName := "runtime-" + fixture.ID
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName)
	unhandled := make([]string, 0, fixture.UnhandledTasks)
	for index := range fixture.UnhandledTasks {
		taskID, err := queue.Enqueue(ctx, fixture.TaskType, map[string]any{"index": index})
		if err != nil {
			t.Fatal(err)
		}
		unhandled = append(unhandled, taskID)
	}
	handled, err := queue.Enqueue(ctx, fixture.RegisteredTaskType, map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new("go-" + fixture.ID), Concurrency: fixture.Concurrency,
		LeaseDuration: time.Duration(fixture.LeaseMS) * time.Millisecond,
		PollInterval:  time.Duration(fixture.PollMS) * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	worker.Handle(fixture.RegisteredTaskType, func(context.Context, any, *workhorse.HandlerContext) (any, error) {
		return nil, nil
	})
	runContext, stop := context.WithCancel(ctx)
	defer stop()
	runResult := make(chan error, 1)
	go func() { runResult <- worker.Run(runContext) }()
	deadline := time.Now().Add(10 * time.Second)
	for workerFixtureTaskStateFor(t, ctx, pool, handled).State != fixture.ExpectedAfterHandled.State {
		if time.Now().After(deadline) {
			stop()
			<-runResult
			t.Fatal("the handled task did not succeed")
		}
		time.Sleep(20 * time.Millisecond)
	}
	stop()
	if err := awaitSignal(t, runResult, "Run to return after the stop"); err != nil {
		t.Fatal(err)
	}

	// The releases before the handled task succeeded. The worker claims again after it, and the
	// runner ignores those releases.
	rows, err := pool.Query(ctx, `SELECT event.task_id::text,
			(extract(epoch FROM event.occurred_at) * 1000)::float8
		FROM workhorse.task_event event
		WHERE event.task_id = ANY($1::uuid[]) AND event.event_type = 'released'
			AND event.occurred_at < (
				SELECT succeeded.occurred_at FROM workhorse.task_event succeeded
				WHERE succeeded.task_id = $2::uuid AND succeeded.event_type = 'succeeded'
			)
		ORDER BY event.occurred_at, event.task_id`, unhandled, handled)
	if err != nil {
		t.Fatal(err)
	}
	type release struct {
		TaskID string
		AtMS   float64
	}
	releases, err := pgx.CollectRows(rows, pgx.RowToStructByPos[release])
	if err != nil {
		t.Fatal(err)
	}
	// Each release put its task behind the others, so the worker released each task once.
	released := make([]string, 0, len(releases))
	for _, row := range releases {
		released = append(released, row.TaskID)
	}
	slices.Sort(released)
	expected := slices.Clone(unhandled)
	slices.Sort(expected)
	if !slices.Equal(released, expected) {
		t.Fatalf("the worker released %v before the handled task, want each of %v once", released, expected)
	}
	limit := fixture.ExpectedReleasesBeforeWait
	for index := 1; index < len(releases); index++ {
		gap := releases[index].AtMS - releases[index-1].AtMS
		if index < limit && gap >= fixture.ExpectedMaximumRunGapMS {
			t.Fatalf("release %d of the run came %.0f ms after the one before", index+1, gap)
		}
		if index == limit && gap < fixture.ExpectedMinimumReleaseGapMS {
			t.Fatalf("the release wait after the run lasted only %.0f ms", gap)
		}
	}
	for _, taskID := range unhandled {
		assertWorkerFixtureTaskState(t, ctx, pool, taskID, fixture.ExpectedAfterRelease)
	}
	assertWorkerFixtureTaskState(t, ctx, pool, handled, fixture.ExpectedAfterHandled)
}

// executeWorkerTypeFilteredClaimFixture puts higher-priority tasks that the worker has no handler
// for ahead of tasks that it can run, on each tier. The worker names its handled task types in
// each claim (SM-2085), so it runs the lower-priority tasks without a claim or a release of the
// others.
func executeWorkerTypeFilteredClaimFixture(t *testing.T, fixture workerRuntimeFixture) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "worker-type-filtered-claim")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	executor := workhorse.NewPGXExecutor(pool)
	admin := workhorse.NewAdmin(executor)
	for _, tier := range fixture.Tiers {
		t.Run(tier, func(t *testing.T) {
			queueName := "runtime-" + fixture.ID + "-" + tier
			if tier == "fast" {
				audit := workhorse.AdminAudit{Actor: "runtime-fixture", Reason: fixture.ID, RequestID: fixture.ID}
				if _, err := admin.SetQueueTier(ctx, queueName, workhorse.QueueTierFast, audit); err != nil {
					t.Fatal(err)
				}
			}
			queue := workhorse.NewQueue(executor, queueName)
			for index := range fixture.UnhandledTasks {
				if _, err := queue.Enqueue(ctx, fixture.TaskType, map[string]any{"index": index},
					workhorse.EnqueueOptions{Priority: fixture.UnhandledPriority}); err != nil {
					t.Fatal(err)
				}
			}
			for index := range fixture.HandledTasks {
				if _, err := queue.Enqueue(ctx, fixture.RegisteredTaskType, map[string]any{"index": index},
					workhorse.EnqueueOptions{Priority: fixture.HandledPriority}); err != nil {
					t.Fatal(err)
				}
			}
			succeeded := func() int {
				var count int
				if err := pool.QueryRow(ctx, fixture.SucceededQuery, queueName, fixture.RegisteredTaskType).
					Scan(&count); err != nil {
					t.Fatal(err)
				}
				return count
			}
			worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
				Queue: queueName, WorkerName: new("go-" + fixture.ID + "-" + tier),
				Concurrency:     fixture.Concurrency,
				LeaseDuration:   time.Duration(fixture.LeaseMS) * time.Millisecond,
				PollInterval:    time.Duration(fixture.PollMS) * time.Millisecond,
				DisableRegistry: true,
			})
			if err != nil {
				t.Fatal(err)
			}
			worker.Handle(fixture.RegisteredTaskType, func(context.Context, any, *workhorse.HandlerContext) (any, error) {
				return nil, nil
			})
			runContext, stop := context.WithCancel(ctx)
			runResult := make(chan error, 1)
			go func() { runResult <- worker.Run(runContext) }()
			func() {
				defer func() {
					stop()
					if err := awaitSignal(t, runResult, "Run to return after the stop"); err != nil {
						t.Error(err)
					}
				}()
				deadline := time.Now().Add(time.Duration(fixture.ExpectedHandledWithinMS) * time.Millisecond)
				for succeeded() < fixture.HandledTasks {
					if time.Now().After(deadline) {
						t.Fatalf("the handled tasks of the %s tier did not succeed in %d ms", tier, fixture.ExpectedHandledWithinMS)
					}
					time.Sleep(20 * time.Millisecond)
				}
				time.Sleep(time.Duration(fixture.ObserveAfterHandledMS) * time.Millisecond)
			}()
			var claims, ready int
			if err := pool.QueryRow(ctx, fixture.UnhandledQuery, queueName, fixture.TaskType).
				Scan(&claims, &ready); err != nil {
				t.Fatal(err)
			}
			if claims != fixture.ExpectedUnhandledClaims || ready != fixture.ExpectedUnhandledReady {
				t.Fatalf("the unhandled tasks of the %s tier have claims=%d ready=%d, want claims=%d ready=%d",
					tier, claims, ready, fixture.ExpectedUnhandledClaims, fixture.ExpectedUnhandledReady)
			}
		})
	}
}

// executeWorkerOversizedCheckpointFixture checkpoints an array of zeros whose jsonb text is above
// the checkpoint limit. The worker fails the task without a retry, so the operation runs one time.
func executeWorkerOversizedCheckpointFixture(t *testing.T, fixture workerRuntimeFixture) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "worker-oversized-checkpoint")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	queueName := "runtime-" + fixture.ID
	executor := workhorse.NewPGXExecutor(pool)
	admin := workhorse.NewAdmin(executor)
	taskID, err := workhorse.NewQueue(executor, queueName).Enqueue(ctx, fixture.TaskType, fixture.OversizedZeros, workhorse.EnqueueOptions{
		MaxAttempts: fixture.MaxAttempts,
		RetryPolicy: map[string]any{"type": "fixed", "delayMs": 0},
	})
	if err != nil {
		t.Fatal(err)
	}
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new("go-" + fixture.ID),
	})
	if err != nil {
		t.Fatal(err)
	}
	var operations, handlerRuns int
	worker.Handle(fixture.TaskType, func(_ context.Context, payload any, handler *workhorse.HandlerContext) (any, error) {
		handlerRuns++
		if _, err := handler.Checkpoint(fixture.CheckpointName, func() (any, error) {
			operations++
			return make([]int, int(payload.(float64))), nil
		}); err != nil {
			return nil, err
		}
		return map[string]any{}, nil
	})
	settled := fixture.ExpectedSettled
	for pass := 0; pass < fixture.MaxAttempts; pass++ {
		task, err := admin.GetTask(ctx, taskID)
		if err != nil || task == nil {
			t.Fatalf("read task %s: task=%v err=%v", taskID, task, err)
		}
		if string(task.State) == settled.State {
			break
		}
		if processed, err := worker.RunOnce(ctx); err != nil || !processed {
			t.Fatalf("pass %d did not process the checkpoint task: processed=%t err=%v", pass, processed, err)
		}
	}
	if operations != fixture.ExpectedCheckpointOperations || handlerRuns != fixture.ExpectedHandlerRuns {
		t.Fatalf("the operation ran %d times and the handler %d times, want %d and %d",
			operations, handlerRuns, fixture.ExpectedCheckpointOperations, fixture.ExpectedHandlerRuns)
	}
	task, err := admin.GetTask(ctx, taskID)
	if err != nil || task == nil {
		t.Fatalf("read task %s: task=%v err=%v", taskID, task, err)
	}
	if failure, _ := task.Error.(map[string]any); failure["name"] != fixture.ExpectedErrorNames["go"] {
		t.Fatalf("the task records the error %v, want the name %s", task.Error, fixture.ExpectedErrorNames["go"])
	}
	var stored int
	if err := pool.QueryRow(ctx, "SELECT count(*)::int FROM workhorse.task_checkpoint WHERE task_id = $1", taskID).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if stored != fixture.ExpectedStoredCheckpoints {
		t.Fatalf("the task stores %d checkpoints, want %d", stored, fixture.ExpectedStoredCheckpoints)
	}
	assertWorkerFixtureTaskState(t, ctx, pool, taskID, settled)
	assertWorkerFixtureAttemptOutcomes(t, ctx, pool, taskID, fixture.ExpectedAttemptOutcomes)
}

// executeWorkerOversizedResultFixture returns an array of zeros, whose jsonb text is longer than its
// compact JSON. One pass may also run the immediate retry, so the runner passes until the task
// settles.
func executeWorkerOversizedResultFixture(t *testing.T, fixture workerRuntimeFixture) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "worker-oversized-"+fixture.Tier)
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	queueName := "runtime-" + fixture.ID
	executor := workhorse.NewPGXExecutor(pool)
	admin := workhorse.NewAdmin(executor)
	if fixture.Tier == "fast" {
		audit := workhorse.AdminAudit{Actor: "runtime-fixture", Reason: fixture.ID, RequestID: fixture.ID}
		if _, err := admin.SetQueueTier(ctx, queueName, workhorse.QueueTierFast, audit); err != nil {
			t.Fatal(err)
		}
	}
	queue := workhorse.NewQueue(executor, queueName)
	taskID, err := queue.Enqueue(ctx, fixture.TaskType, fixture.OversizedZeros, workhorse.EnqueueOptions{
		MaxAttempts: fixture.MaxAttempts,
		RetryPolicy: map[string]any{"type": "fixed", "delayMs": 0},
	})
	if err != nil {
		t.Fatal(err)
	}
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new("go-" + fixture.ID),
	})
	if err != nil {
		t.Fatal(err)
	}
	worker.Handle(fixture.TaskType, func(_ context.Context, payload any, _ *workhorse.HandlerContext) (any, error) {
		return make([]int, int(payload.(float64))), nil
	})
	snapshot := func(id string) *workhorse.TaskSnapshot {
		task, err := admin.GetTask(ctx, id)
		if err != nil || task == nil {
			t.Fatalf("read task %s: task=%v err=%v", id, task, err)
		}
		return task
	}
	settled := fixture.ExpectedSettled
	for pass := 0; pass < fixture.MaxAttempts && string(snapshot(taskID).State) != settled.State; pass++ {
		if processed, err := worker.RunOnce(ctx); err != nil || !processed {
			t.Fatalf("pass %d did not process the oversized task: processed=%t err=%v", pass, processed, err)
		}
	}
	task := snapshot(taskID)
	failure, _ := task.Error.(map[string]any)
	if string(task.State) != settled.State || task.CurrentAttempt != settled.Attempt ||
		failure["name"] != fixture.ExpectedErrorNames["go"] {
		t.Fatalf("the oversized task is %s/%d with error %v, expected %s/%d with %s",
			task.State, task.CurrentAttempt, task.Error, settled.State, settled.Attempt, fixture.ExpectedErrorNames["go"])
	}

	fittingID, err := queue.Enqueue(ctx, fixture.TaskType, fixture.FittingZeros)
	if err != nil {
		t.Fatal(err)
	}
	if processed, err := worker.RunOnce(ctx); err != nil || !processed {
		t.Fatalf("the worker did not process the fitting task: processed=%t err=%v", processed, err)
	}
	if fitting := snapshot(fittingID); string(fitting.State) != fixture.ExpectedFitting.State ||
		fitting.CurrentAttempt != fixture.ExpectedFitting.Attempt {
		t.Fatalf("the fitting task is %s/%d with error %v, expected %s/%d",
			fitting.State, fitting.CurrentAttempt, fitting.Error, fixture.ExpectedFitting.State, fixture.ExpectedFitting.Attempt)
	}
}

// executeWorkerResultContractFailureFixture syncs a result contract, and the handler returns its
// payload. A payload that the result schema refuses fails each attempt through the retry policy.
func executeWorkerResultContractFailureFixture(t *testing.T, fixture workerRuntimeFixture) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "worker-result-contract")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	definitions, err := json.Marshal([]json.RawMessage{fixture.Contract})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, "SELECT workhorse.sync_contract_definitions_v1($1::jsonb)", string(definitions)); err != nil {
		t.Fatal(err)
	}

	queueName := "runtime-" + fixture.ID
	executor := workhorse.NewPGXExecutor(pool)
	admin := workhorse.NewAdmin(executor)
	queue := workhorse.NewQueue(executor, queueName)
	taskID, err := queue.Enqueue(ctx, fixture.TaskType, fixture.RejectedResult, workhorse.EnqueueOptions{
		MaxAttempts: fixture.MaxAttempts,
		RetryPolicy: map[string]any{"type": "fixed", "delayMs": 0},
	})
	if err != nil {
		t.Fatal(err)
	}
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new("go-" + fixture.ID),
	})
	if err != nil {
		t.Fatal(err)
	}
	worker.Handle(fixture.TaskType, func(_ context.Context, payload any, _ *workhorse.HandlerContext) (any, error) {
		return payload, nil
	})
	snapshot := func(id string) *workhorse.TaskSnapshot {
		task, err := admin.GetTask(ctx, id)
		if err != nil || task == nil {
			t.Fatalf("read task %s: task=%v err=%v", id, task, err)
		}
		return task
	}
	settled := fixture.ExpectedSettled
	for pass := 0; pass < fixture.MaxAttempts && string(snapshot(taskID).State) != settled.State; pass++ {
		if processed, err := worker.RunOnce(ctx); err != nil || !processed {
			t.Fatalf("pass %d did not process the rejected task: processed=%t err=%v", pass, processed, err)
		}
	}
	task := snapshot(taskID)
	failure, _ := task.Error.(map[string]any)
	if string(task.State) != settled.State || task.CurrentAttempt != settled.Attempt ||
		failure["name"] != fixture.ExpectedErrorNames["go"] {
		t.Fatalf("the rejected task is %s/%d with error %v, expected %s/%d with %s",
			task.State, task.CurrentAttempt, task.Error, settled.State, settled.Attempt, fixture.ExpectedErrorNames["go"])
	}

	acceptedID, err := queue.Enqueue(ctx, fixture.TaskType, fixture.AcceptedResult)
	if err != nil {
		t.Fatal(err)
	}
	if processed, err := worker.RunOnce(ctx); err != nil || !processed {
		t.Fatalf("the worker did not process the accepted task: processed=%t err=%v", processed, err)
	}
	if accepted := snapshot(acceptedID); string(accepted.State) != fixture.ExpectedAccepted.State ||
		accepted.CurrentAttempt != fixture.ExpectedAccepted.Attempt ||
		!reflect.DeepEqual(accepted.Result, fixture.AcceptedResult) {
		t.Fatalf("the accepted task is %s/%d with result %v and error %v, expected %s/%d with %v",
			accepted.State, accepted.CurrentAttempt, accepted.Result, accepted.Error,
			fixture.ExpectedAccepted.State, fixture.ExpectedAccepted.Attempt, fixture.AcceptedResult)
	}
}

// executeWorkerShutdownCancellationFixture stops the worker while its handler runs. Once the
// shutdown grace cancels its context, the handler returns the cancellation, a value, an error of
// its own, a value the task cannot store, or panics, as HandlerResult says. One attempt makes a
// charged attempt fail the task, either at once or when lease recovery settles an abandoned lease.
func executeWorkerShutdownCancellationFixture(t *testing.T, fixture workerRuntimeFixture) {
	behavior, ok := fixture.ShutdownBehavior["go"]
	if !ok {
		t.Skipf("the fixture %s names no Go shutdown behavior", fixture.ID)
	}
	if behavior != "cancel" {
		t.Fatalf("the fixture expects Go shutdown behavior %q, want cancel", behavior)
	}
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "worker-shutdown-cancellation")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	queueName := "runtime-" + fixture.ID
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName)
	taskID, err := queue.Enqueue(ctx, fixture.TaskType, nil, workhorse.EnqueueOptions{
		MaxAttempts: fixture.MaxAttempts,
	})
	if err != nil {
		t.Fatal(err)
	}
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new("go-" + fixture.ID), PollInterval: 5 * time.Millisecond,
		ShutdownGracePeriod: time.Duration(fixture.ShutdownGraceMS) * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	started := make(chan struct{})
	worker.Handle(fixture.TaskType, func(
		handlerContext context.Context,
		_ any,
		_ *workhorse.HandlerContext,
	) (any, error) {
		close(started)
		<-handlerContext.Done()
		switch fixture.HandlerResult {
		case "value":
			return map[string]bool{"finished": true}, nil
		case "application-error":
			return nil, errors.New("the cleanup timed out")
		case "oversized-value":
			return make([]int, fixture.ResultZeros), nil
		case "panic":
			panic("the unwind failed")
		case "error":
			return nil, context.Cause(handlerContext)
		default:
			return nil, fmt.Errorf("unknown handler result %q", fixture.HandlerResult)
		}
	})
	runContext, stop := context.WithCancel(ctx)
	runResult := make(chan error, 1)
	go func() { runResult <- worker.Run(runContext) }()
	awaitSignal(t, started, "the handler to start", stop)
	stop()
	select {
	case err := <-runResult:
		if err != nil && !errors.Is(err, context.Canceled) {
			t.Fatalf("Run returned %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("Run never returned after the shutdown grace")
	}

	expected := fixture.ExpectedCancelled
	expectedState := expected.workerFixtureTaskState
	expectedState.ErrorName = expected.ErrorNames["go"]
	assertWorkerFixtureTaskState(t, ctx, pool, taskID, expectedState)
	rows, err := pool.Query(ctx, `SELECT event_type FROM workhorse.task_event WHERE task_id = $1
		ORDER BY occurred_at, event_id`, taskID)
	if err != nil {
		t.Fatal(err)
	}
	events, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(events, expected.Events) {
		t.Fatalf("the stopped task recorded events %v, want %v", events, expected.Events)
	}
}

func executeWorkerJSONRoundTripFixture(t *testing.T, fixture workerRuntimeFixture) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "worker-json-round-trip")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	// The fixture reader keeps numbers as json.Number, and the SDK hands the handler float64, so
	// the expectation is normalized through the same decoding the SDK uses.
	payload := decodeFixtureJSON(t, fixture.Payload)
	queueName := "runtime-" + fixture.ID
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName)
	taskID, err := queue.Enqueue(ctx, fixture.TaskType, fixture.Payload)
	if err != nil {
		t.Fatal(err)
	}
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new("go-" + fixture.ID),
	})
	if err != nil {
		t.Fatal(err)
	}
	received := make(chan any, 1)
	worker.Handle(fixture.TaskType, func(_ context.Context, payload any, _ *workhorse.HandlerContext) (any, error) {
		received <- payload
		return payload, nil
	})
	if processed, err := worker.RunOnce(ctx); err != nil || !processed {
		t.Fatalf("worker did not process the round-trip task: processed=%t err=%v", processed, err)
	}
	if handled := awaitSignal(t, received, "the payload from the handler"); !reflect.DeepEqual(handled, payload) {
		t.Fatalf("the handler received %#v, expected %#v", handled, payload)
	}

	var storedPayload, storedResult []byte
	if err := pool.QueryRow(ctx, `SELECT task.payload, outcome.result
		FROM workhorse.task task
		JOIN workhorse.task_outcome outcome ON outcome.task_id = task.id
		WHERE task.id = $1::uuid`, taskID).Scan(&storedPayload, &storedResult); err != nil {
		t.Fatal(err)
	}
	for label, stored := range map[string][]byte{"payload": storedPayload, "result": storedResult} {
		var decoded any
		if err := json.Unmarshal(stored, &decoded); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(decoded, payload) {
			t.Fatalf("the stored %s is %#v, expected %#v", label, decoded, payload)
		}
	}
	assertWorkerFixtureTaskState(t, ctx, pool, taskID, fixture.ExpectedState)
	assertWorkerFixtureAttemptOutcomes(t, ctx, pool, taskID, []string{fixture.ExpectedAttemptOutcome})

	// Go has one "no value", nil, so both result cases return it.
	for _, resultCase := range loadNoValueRuntimeFixture(t, fixture.ID).ResultCases {
		worker.Handle(resultCase.TaskType, func(context.Context, any, *workhorse.HandlerContext) (any, error) {
			return nil, nil
		})
		caseID, err := queue.Enqueue(ctx, resultCase.TaskType, map[string]any{})
		if err != nil {
			t.Fatal(err)
		}
		if processed, err := worker.RunOnce(ctx); err != nil || !processed {
			t.Fatalf("worker did not process the %s task: processed=%t err=%v", resultCase.HandlerReturns, processed, err)
		}
		if stored := storedJSONType(t, ctx, pool, "result", caseID); stored != resultCase.ExpectedResultJSONType {
			t.Fatalf("the %s result is stored as JSON type %q, want %q", resultCase.HandlerReturns, stored, resultCase.ExpectedResultJSONType)
		}
		assertWorkerFixtureTaskState(t, ctx, pool, caseID, fixture.ExpectedState)
		assertWorkerFixtureAttemptOutcomes(t, ctx, pool, caseID, []string{fixture.ExpectedAttemptOutcome})
	}
}

// The fields of the "no value" fixtures that workerRuntimeFixture does not read.
type noValueRuntimeFixture struct {
	ID          string `json:"id"`
	ResultCases []struct {
		TaskType               string `json:"taskType"`
		HandlerReturns         string `json:"handlerReturns"`
		ExpectedResultJSONType string `json:"expectedResultJsonType"`
	} `json:"resultCases"`
	ExpectedCheckpointValueJSONType string `json:"expectedCheckpointValueJsonType"`
}

func loadNoValueRuntimeFixture(t *testing.T, id string) noValueRuntimeFixture {
	t.Helper()
	for _, fixture := range readFixture[[]noValueRuntimeFixture](t, "runtime.json") {
		if fixture.ID == id {
			return fixture
		}
	}
	t.Fatalf("runtime fixture %s was not found", id)
	return noValueRuntimeFixture{}
}

// storedJSONType reads the jsonb_typeof of a stored value, so that JSON null differs from SQL NULL.
func storedJSONType(t *testing.T, ctx context.Context, pool *pgxpool.Pool, value string, taskID string) string {
	t.Helper()
	statement := `SELECT jsonb_typeof(result) FROM workhorse.task_outcome WHERE task_id = $1::uuid`
	if value == "checkpoint" {
		statement = `SELECT jsonb_typeof(checkpoint_value) FROM workhorse.task_checkpoint WHERE task_id = $1::uuid`
	}
	var stored *string
	if err := pool.QueryRow(ctx, statement, taskID).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if stored == nil {
		return ""
	}
	return *stored
}

func executeWorkerCheckpointNoValueFixture(t *testing.T, fixture workerRuntimeFixture) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "worker-checkpoint-no-value")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	queueName := "runtime-" + fixture.ID
	executor := workhorse.NewPGXExecutor(pool)
	admin := workhorse.NewAdmin(executor)
	taskID, err := workhorse.NewQueue(executor, queueName).Enqueue(ctx, fixture.TaskType, map[string]any{}, workhorse.EnqueueOptions{
		MaxAttempts: fixture.MaxAttempts,
		RetryPolicy: map[string]any{"type": "fixed", "delayMs": 0},
	})
	if err != nil {
		t.Fatal(err)
	}
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new("go-" + fixture.ID),
	})
	if err != nil {
		t.Fatal(err)
	}
	var operations, handlerRuns int
	var checkpointValues []any
	worker.Handle(fixture.TaskType, func(_ context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
		handlerRuns++
		value, err := handler.Checkpoint(fixture.CheckpointName, func() (any, error) {
			operations++
			return nil, nil
		})
		if err != nil {
			return nil, err
		}
		checkpointValues = append(checkpointValues, value)
		if handlerRuns == 1 {
			return nil, errors.New("fail the first attempt after the checkpoint")
		}
		return map[string]any{}, nil
	})
	settled := fixture.ExpectedSettled
	for pass := 0; pass < fixture.MaxAttempts; pass++ {
		task, err := admin.GetTask(ctx, taskID)
		if err != nil || task == nil {
			t.Fatalf("read task %s: task=%v err=%v", taskID, task, err)
		}
		if string(task.State) == settled.State {
			break
		}
		if processed, err := worker.RunOnce(ctx); err != nil || !processed {
			t.Fatalf("pass %d did not process the checkpoint task: processed=%t err=%v", pass, processed, err)
		}
	}
	if operations != fixture.ExpectedCheckpointOperations || handlerRuns != fixture.ExpectedHandlerRuns {
		t.Fatalf("the operation ran %d times and the handler %d times, want %d and %d",
			operations, handlerRuns, fixture.ExpectedCheckpointOperations, fixture.ExpectedHandlerRuns)
	}
	for run, value := range checkpointValues {
		if value != nil {
			t.Fatalf("handler run %d received the checkpoint value %#v, want nil", run+1, value)
		}
	}
	want := loadNoValueRuntimeFixture(t, fixture.ID).ExpectedCheckpointValueJSONType
	if stored := storedJSONType(t, ctx, pool, "checkpoint", taskID); stored != want {
		t.Fatalf("the checkpoint value is stored as JSON type %q, want %q", stored, want)
	}
	assertWorkerFixtureTaskState(t, ctx, pool, taskID, settled)
	assertWorkerFixtureAttemptOutcomes(t, ctx, pool, taskID, fixture.ExpectedAttemptOutcomes)
}

func executeWorkerHeartbeatFailureFixture(t *testing.T, fixture workerRuntimeFixture) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "worker-heartbeat-failure")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	observer := observeDatabase(t, ctx, databaseURL)

	queueName := "runtime-" + fixture.ID
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName)
	taskID, err := queue.Enqueue(ctx, fixture.TaskType, nil)
	if err != nil {
		t.Fatal(err)
	}
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new("go-" + fixture.ID),
		LeaseDuration:     time.Duration(fixture.LeaseMS) * time.Millisecond,
		HeartbeatInterval: time.Duration(fixture.HeartbeatMS) * time.Millisecond,
		PollInterval:      5 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	started := make(chan struct{})
	release := make(chan struct{})
	cancellations := make(chan struct{}, 1)
	worker.Handle(fixture.TaskType, func(handlerContext context.Context, _ any, _ *workhorse.HandlerContext) (any, error) {
		close(started)
		<-release
		if handlerContext.Err() != nil {
			cancellations <- struct{}{}
		}
		return nil, nil
	})
	workerResult := make(chan error, 1)
	go func() {
		processed, err := worker.RunOnce(ctx)
		if err == nil && !processed {
			err = errors.New("the worker did not process the heartbeat-failure task")
		}
		workerResult <- err
	}()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("the worker did not start the handler")
	}
	within := time.Duration(fixture.RenewalTimeoutMS) * time.Millisecond
	renewed := waitForLeaseRenewal(t, ctx, observer, taskID, leaseExpiry(t, ctx, observer, taskID), within)

	withInjectedFunctionFailure(t, ctx, pool, fixture.Injection, func(failedCalls func() int) {
		deadline := time.Now().Add(within)
		for failedCalls() < fixture.ExpectedMinimumFailedRounds {
			if time.Now().After(deadline) {
				t.Fatalf("only %d heartbeat rounds failed", failedCalls())
			}
			time.Sleep(5 * time.Millisecond)
		}
		renewed = leaseExpiry(t, ctx, observer, taskID)
	})
	// Once the rounds answer again the lease renews, so the failures cost the attempt nothing.
	waitForLeaseRenewal(t, ctx, observer, taskID, renewed, within)

	close(release)
	if err := awaitSignal(t, workerResult, "RunOnce to return after the release"); err != nil {
		t.Fatal(err)
	}
	if len(cancellations) != fixture.ExpectedCancellations {
		t.Fatalf("a failed heartbeat round cancelled %d handlers", len(cancellations))
	}
	assertWorkerFixtureTaskState(t, ctx, pool, taskID, fixture.ExpectedState)
	assertWorkerFixtureAttemptOutcomes(t, ctx, pool, taskID, []string{fixture.ExpectedAttemptOutcome})
}

// withInjectedFunctionBody replaces one installed function with the fixture's body for the
// duration of observe. It restores the definition the database reports afterwards, and then runs
// the fixture's teardown, whatever observe does.
func withInjectedFunctionBody(
	t *testing.T,
	ctx context.Context,
	pool *pgxpool.Pool,
	injection workerFixtureInjection,
	observe func(),
) {
	t.Helper()
	defer installInjectedFunctionBody(t, ctx, pool, injection)()
	observe()
}

// installInjectedFunctionBody reads the definition of the injection's function, runs its setup,
// and replaces the function with the injected body. The returned function restores the original
// definition and then runs the teardown, so defer it. If a step fails, the install runs the
// teardown of the steps that ran before it stops the test.
func installInjectedFunctionBody(
	t *testing.T,
	ctx context.Context,
	pool *pgxpool.Pool,
	injection workerFixtureInjection,
) func() {
	t.Helper()
	var original string
	if err := pool.QueryRow(
		ctx,
		"SELECT pg_get_functiondef($1::regprocedure)",
		injection.Function,
	).Scan(&original); err != nil {
		t.Fatal(err)
	}
	replaced := false
	restore := func() {
		if replaced {
			if _, err := pool.Exec(context.WithoutCancel(ctx), original); err != nil {
				t.Error(err)
			}
		}
		for _, statement := range injection.Teardown {
			if _, err := pool.Exec(context.WithoutCancel(ctx), statement); err != nil {
				t.Error(err)
			}
		}
	}
	for _, statement := range injection.Setup {
		if _, err := pool.Exec(ctx, statement); err != nil {
			restore()
			t.Fatal(err)
		}
	}
	if _, err := pool.Exec(ctx, fmt.Sprintf(
		"CREATE OR REPLACE FUNCTION %s LANGUAGE plpgsql AS $injected$ %s $injected$",
		injection.Header, injection.Body,
	)); err != nil {
		restore()
		t.Fatal(err)
	}
	replaced = true
	return restore
}

// installUnfilteredClaim applies the unfilteredClaim injection of a release fixture, if it has one.
// A worker names its handled task types in each claim (SM-2085), so it never claims a task without
// a handler. The injection makes the claim ignore that list, so the worker reaches the release
// path of ADR 0126. The returned function restores the claim and runs the teardown.
func installUnfilteredClaim(
	t *testing.T,
	ctx context.Context,
	pool *pgxpool.Pool,
	injection workerFixtureInjection,
) func() {
	t.Helper()
	if injection.Function == "" {
		return func() {}
	}
	return installInjectedFunctionBody(t, ctx, pool, injection)
}

// heartbeatBusyRound is one row of the fixture's roundsQuery: when an injected busy round ran and
// how many leases it named.
type heartbeatBusyRound struct {
	roundAtMS  float64
	leaseCount int
}

func readHeartbeatBusyRounds(t *testing.T, ctx context.Context, pool *pgxpool.Pool, query string) []heartbeatBusyRound {
	t.Helper()
	rows, err := pool.Query(ctx, query)
	if err != nil {
		t.Fatal(err)
	}
	rounds, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (heartbeatBusyRound, error) {
		var round heartbeatBusyRound
		err := row.Scan(&round.roundAtMS, &round.leaseCount)
		return round, err
	})
	if err != nil {
		t.Fatal(err)
	}
	return rounds
}

func executeWorkerHeartbeatBusyFixture(t *testing.T, fixture workerRuntimeFixture) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "worker-heartbeat-busy-fixture")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	observer := observeDatabase(t, ctx, databaseURL)
	// The fixture checks the retry schedule, not durability. On a shared server, the other databases
	// can make a WAL flush take seconds. A COMMIT that waits for that flush can make a round fail.
	// So the worker connections of this fixture do not wait for the flush.
	workerConfig, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	workerConfig.ConnConfig.RuntimeParams["synchronous_commit"] = "off"
	workerPool, err := pgxpool.NewWithConfig(ctx, workerConfig)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(workerPool.Close)
	var commit string
	if err := workerPool.QueryRow(ctx, "SHOW synchronous_commit").Scan(&commit); err != nil {
		t.Fatal(err)
	}
	if commit != "off" {
		t.Fatalf("the worker pool has synchronous_commit %q; want off", commit)
	}

	queueName := "runtime-" + fixture.ID
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName)
	taskID, err := queue.Enqueue(ctx, fixture.TaskType, nil)
	if err != nil {
		t.Fatal(err)
	}
	worker, err := workhorse.NewWorker(workerPool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new("go-" + fixture.ID),
		LeaseDuration:     time.Duration(fixture.LeaseMS) * time.Millisecond,
		HeartbeatInterval: time.Duration(fixture.HeartbeatMS) * time.Millisecond,
		PollInterval:      5 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	sent := workhorse.RecordHeartbeatRoundsForTest(worker)
	started := make(chan struct{})
	release, closeRelease := releaseOnce(t)
	cancellations := make(chan struct{}, 1)
	worker.Handle(fixture.TaskType, func(handlerContext context.Context, _ any, _ *workhorse.HandlerContext) (any, error) {
		close(started)
		<-release
		if handlerContext.Err() != nil {
			cancellations <- struct{}{}
		}
		return nil, nil
	})
	workerResult := make(chan error, 1)
	go func() {
		processed, err := worker.RunOnce(ctx)
		if err == nil && !processed {
			err = errors.New("the worker did not process the heartbeat-busy task")
		}
		workerResult <- err
	}()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		closeRelease()
		t.Fatal("the worker did not start the handler")
	}
	within := time.Duration(fixture.RenewalTimeoutMS) * time.Millisecond
	var rounds []heartbeatBusyRound
	func() {
		defer closeRelease()
		waitForLeaseRenewal(t, ctx, observer, taskID, leaseExpiry(t, ctx, observer, taskID), within)
		withInjectedFunctionBody(t, ctx, pool, fixture.Injection, func() {
			deadline := time.Now().Add(within)
			for {
				rounds = readHeartbeatBusyRounds(t, ctx, pool, fixture.Injection.RoundsQuery)
				if len(rounds) >= fixture.ExpectedBusyRounds {
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("%s saw %d busy heartbeat rounds", fixture.ID, len(rounds))
				}
				time.Sleep(5 * time.Millisecond)
			}
			// The busy rounds renewed nothing. The next round reaches the real function and renews.
			waitForLeaseRenewal(t, ctx, observer, taskID, leaseExpiry(t, ctx, observer, taskID), within)
		})
	}()
	if err := awaitSignal(t, workerResult, "RunOnce to return after the release"); err != nil {
		t.Fatal(err)
	}

	busy := rounds[:fixture.ExpectedBusyRounds]
	// Each retry sent only the busy lease.
	for index, round := range busy {
		if round.leaseCount != 1 {
			t.Fatalf("busy round %d named %d leases; want 1", index+1, round.leaseCount)
		}
	}
	// Each retry came sooner than the next regular round.
	assertBusyRetryGaps(t, sent(), fixture)
	if len(cancellations) != fixture.ExpectedCancellations {
		t.Fatalf("busy heartbeat rounds cancelled %d handlers", len(cancellations))
	}
	assertWorkerFixtureTaskState(t, ctx, pool, taskID, fixture.ExpectedState)
	assertWorkerFixtureAttemptOutcomes(t, ctx, pool, taskID, []string{fixture.ExpectedAttemptOutcome})
}

// assertBusyRetryGaps checks the retry after each busy round at the worker's stamps. The gap runs
// from the return of a busy round to the start of the worker's next round. That span is the
// worker's own retry schedule. It excludes the latency of both rounds, so a round that a loaded
// host stalls or fails is not charged to the schedule. A worker that waits for the next regular
// round still fails.
func assertBusyRetryGaps(t *testing.T, sent []workhorse.HeartbeatRoundForTest, fixture workerRuntimeFixture) {
	t.Helper()
	var answers []int
	for index, round := range sent {
		if round.Busy {
			answers = append(answers, index)
		}
	}
	if len(answers) < fixture.ExpectedBusyRounds {
		t.Fatalf("the worker saw %d busy rounds; want %d", len(answers), fixture.ExpectedBusyRounds)
	}
	var gaps []int64
	late := false
	for _, index := range answers[:fixture.ExpectedBusyRounds-1] {
		if index+1 >= len(sent) {
			t.Fatalf("the worker sent no round after busy round %d", index+1)
		}
		gap := sent[index+1].Started.Sub(sent[index].Returned)
		gaps = append(gaps, gap.Milliseconds())
		late = late || float64(gap.Microseconds())/1000 >= fixture.MaximumRetryGapMS
	}
	if late {
		t.Fatalf("the worker started the next round %v ms after a busy round; want less than %.0f ms",
			gaps, fixture.MaximumRetryGapMS)
	}
}

func executeWorkerMaintenancePhaseErrorFixture(t *testing.T, fixture workerRuntimeFixture) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "worker-maintenance-phase-error")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	queueName := "runtime-" + fixture.ID
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName)
	var logs lockedBuffer
	// tick_v1 catches a phase failure and returns it as data, so a raising promote_v1 models a
	// lock timeout inside the promote phase.
	withInjectedFunctionFailure(t, ctx, pool, fixture.Injection, func(func() int) {
		var phase string
		var phaseError []byte
		if err := pool.QueryRow(ctx, `SELECT phase, error FROM workhorse.tick_v1()
			WHERE phase = $1`, fixture.ExpectedPhase).Scan(&phase, &phaseError); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(phaseError), fixture.Injection.Message) {
			t.Fatalf("the %s phase reported %s", phase, string(phaseError))
		}

		taskID, err := queue.Enqueue(ctx, fixture.TaskType, nil)
		if err != nil {
			t.Fatal(err)
		}
		worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
			Queue: queueName, WorkerName: new("go-" + fixture.ID),
			MaintenanceInterval: 100 * time.Millisecond,
			Logger:              slog.New(slog.NewTextHandler(&logs, nil)),
		})
		if err != nil {
			t.Fatal(err)
		}
		worker.Handle(fixture.TaskType, func(context.Context, any, *workhorse.HandlerContext) (any, error) {
			return nil, nil
		})
		// The failing phase runs on this pass, and the pass still claims and settles the task.
		if processed, err := worker.RunOnce(ctx); err != nil || !processed {
			t.Fatalf("a maintenance phase error stopped the pass: processed=%t err=%v", processed, err)
		}
		// The warning has a fixed body and the SQLSTATE. The error message can hold data of a row, so
		// the record never holds it (ADR 0131 section 6.2).
		text := logs.String()
		if !strings.Contains(text, `msg="Maintenance phase failed; the next tick retries it"`) ||
			!strings.Contains(text, "db.response.status_code="+fixture.Injection.ErrorCode) {
			t.Fatalf("the worker logged no phase failure: %s", text)
		}
		if strings.Contains(text, fixture.Injection.Message) {
			t.Fatalf("the phase failure record holds the error message: %s", text)
		}
		assertWorkerFixtureTaskState(t, ctx, pool, taskID, fixture.ExpectedState)
	})
}

type slotRefillClaimContextKey struct{}

// slotRefillQueryTracer records the limit of every claim, tracks how many claims are in flight,
// and can hold a claim before it reaches PostgreSQL so the next one is observed while the first is
// still in flight.
type slotRefillQueryTracer struct {
	mu              sync.Mutex
	limits          []int
	inFlight        int
	maximumInFlight int
	claimsWithTasks int
	holding         bool
	held            []chan struct{}
}

func (tracer *slotRefillQueryTracer) TraceQueryStart(
	ctx context.Context,
	_ *pgx.Conn,
	data pgx.TraceQueryStartData,
) context.Context {
	if !strings.Contains(data.SQL, "claim_many_v2") {
		return ctx
	}
	limit, _ := data.Args[2].(int)
	tracer.mu.Lock()
	tracer.limits = append(tracer.limits, limit)
	tracer.inFlight++
	tracer.maximumInFlight = max(tracer.maximumInFlight, tracer.inFlight)
	var hold chan struct{}
	if tracer.holding {
		hold = make(chan struct{})
		tracer.held = append(tracer.held, hold)
	}
	tracer.mu.Unlock()
	if hold != nil {
		<-hold
	}
	return context.WithValue(ctx, slotRefillClaimContextKey{}, true)
}

func (tracer *slotRefillQueryTracer) TraceQueryEnd(
	ctx context.Context,
	_ *pgx.Conn,
	data pgx.TraceQueryEndData,
) {
	if ctx.Value(slotRefillClaimContextKey{}) != true {
		return
	}
	tracer.mu.Lock()
	defer tracer.mu.Unlock()
	tracer.inFlight--
	if data.Err == nil && data.CommandTag.RowsAffected() > 0 {
		tracer.claimsWithTasks++
	}
}

func (tracer *slotRefillQueryTracer) claimCount() int {
	tracer.mu.Lock()
	defer tracer.mu.Unlock()
	return len(tracer.limits)
}

func (tracer *slotRefillQueryTracer) release() {
	tracer.mu.Lock()
	defer tracer.mu.Unlock()
	tracer.holding = false
	for _, hold := range tracer.held {
		close(hold)
	}
	tracer.held = nil
}

func executeWorkerSlotRefillFixture(t *testing.T, fixture workerRuntimeFixture) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "worker-slot-refill-fixture")
	ctx := context.Background()
	tracer := &slotRefillQueryTracer{}
	config, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	config.ConnConfig.Tracer = tracer
	// Held claims keep their connections while every handler still settles.
	config.MaxConns = int32(fixture.Concurrency*2 + 8)
	pool, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	queueName := "runtime-" + fixture.ID
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName)
	taskIDs := make([]string, 0, fixture.TaskCount)
	for sequence := range fixture.TaskCount {
		taskID, err := queue.Enqueue(ctx, fixture.TaskType, map[string]any{"sequence": sequence})
		if err != nil {
			t.Fatal(err)
		}
		taskIDs = append(taskIDs, taskID)
	}
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new("go-" + fixture.ID), Concurrency: fixture.Concurrency,
		DisableRegistry: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	// Handlers block until the fixture finishes them in the order they started.
	var handlersMu sync.Mutex
	var started []chan struct{}
	openHandlers := false
	worker.Handle(fixture.TaskType, func(_ context.Context, _ any, _ *workhorse.HandlerContext) (any, error) {
		handlersMu.Lock()
		if openHandlers {
			handlersMu.Unlock()
			return nil, nil
		}
		finish := make(chan struct{})
		started = append(started, finish)
		handlersMu.Unlock()
		<-finish
		return nil, nil
	})
	startedCount := func() int {
		handlersMu.Lock()
		defer handlersMu.Unlock()
		return len(started)
	}
	finishNext := func() {
		handlersMu.Lock()
		finish := started[0]
		started = started[1:]
		handlersMu.Unlock()
		close(finish)
	}
	openAll := func() {
		handlersMu.Lock()
		openHandlers = true
		for _, finish := range started {
			close(finish)
		}
		started = nil
		handlersMu.Unlock()
	}

	runContext, stop := context.WithCancel(ctx)
	runResult := make(chan error, 1)
	go func() { runResult <- worker.Run(runContext) }()
	stopped := false
	stopWorker := func() {
		if stopped {
			return
		}
		stopped = true
		tracer.release()
		openAll()
		stop()
		if err := awaitSignal(t, runResult, "Run to return after the stop"); err != nil {
			t.Error(err)
		}
	}
	defer stopWorker()

	waitForBudgetRace(t, fixture.ID+" did not fill its slots", func() bool {
		return startedCount() == fixture.Concurrency
	})
	tracer.mu.Lock()
	tracer.holding = true
	tracer.mu.Unlock()
	for finished := 1; finished <= 3; finished++ {
		finishNext()
		if finished == 2 {
			// One more free slot is below the refill batch while the first refill is held.
			time.Sleep(time.Duration(fixture.SettleCheckMS) * time.Millisecond)
			if count := tracer.claimCount(); count != 2 {
				t.Fatalf("a slot below the refill batch started a claim: %d claims", count)
			}
			continue
		}
		expected := 2
		if finished == 3 {
			expected = 3
		}
		waitForBudgetRace(t, fmt.Sprintf("%s did not start claim %d", fixture.ID, expected), func() bool {
			return tracer.claimCount() >= expected
		})
	}
	tracer.mu.Lock()
	limits := append([]int(nil), tracer.limits...)
	maximumInFlight := tracer.maximumInFlight
	tracer.mu.Unlock()
	if !reflect.DeepEqual(limits, fixture.ExpectedClaimLimits) {
		t.Fatalf("claim limits: got %v, want %v", limits, fixture.ExpectedClaimLimits)
	}
	if maximumInFlight != fixture.ExpectedOverlappingClaims {
		t.Fatalf("overlapping claims: got %d, want %d", maximumInFlight, fixture.ExpectedOverlappingClaims)
	}

	tracer.release()
	openAll()
	waitForBudgetRace(t, fixture.ID+" did not settle every task", func() bool {
		var succeeded int
		if err := pool.QueryRow(
			ctx,
			"SELECT count(*) FROM workhorse.task_outcome WHERE task_id = ANY($1::uuid[]) AND state = 'succeeded'",
			taskIDs,
		).Scan(&succeeded); err != nil {
			t.Fatal(err)
		}
		return succeeded == fixture.TaskCount
	})
	stopWorker()
	tracer.mu.Lock()
	claimsPerTask := float64(tracer.claimsWithTasks) / float64(fixture.TaskCount)
	tracer.mu.Unlock()
	if claimsPerTask > fixture.ExpectedMaximumClaimsPerTask {
		t.Fatalf("claims per task: got %.3f, want at most %.3f", claimsPerTask, fixture.ExpectedMaximumClaimsPerTask)
	}
}

func executeReplayConflictFixture(t *testing.T, fixture workerRuntimeFixture) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "worker-replay-conflict")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	for _, entry := range decodeWorkerFixtureCases[replayConflictCase](t, fixture) {
		t.Run(entry.ErrorKind, func(t *testing.T) {
			queueName := "runtime-" + fixture.ID + "-" + entry.ErrorKind
			queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName)
			opts := workhorse.EnqueueOptions{MaxAttempts: fixture.MaxAttempts}
			id, err := queue.Enqueue(ctx, fixture.TaskType, map[string]any{}, opts)
			if err != nil {
				t.Fatal(err)
			}
			if entry.RedactErrorDetails {
				if _, err := pool.Exec(ctx, "UPDATE workhorse.task SET payload_redact_keys=ARRAY['secret'] WHERE id=$1", id); err != nil {
					t.Fatal(err)
				}
			}
			delayCalls := 0
			subject, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{Queue: queueName, DisableRegistry: true,
				RetryDelay: func(int, workhorse.ClaimedTask) *time.Duration { delayCalls++; delay := time.Minute; return &delay },
			})
			if err != nil {
				t.Fatal(err)
			}
			subject.Handle(fixture.TaskType, func(_ context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
				var failure error
				switch entry.ErrorKind {
				case "checkpoint-input":
					// The second call replays the saved checkpoint with another input, so the SDK
					// returns its own input conflict.
					saved := func() (any, error) { return map[string]any{"saved": true}, nil }
					if _, err := handler.Checkpoint("saved", saved, workhorse.CheckpointOptions{Input: map[string]any{"version": 1}}); err != nil {
						return nil, err
					}
					if _, err := handler.Checkpoint("saved", saved, workhorse.CheckpointOptions{Input: map[string]any{"version": 2}}); err != nil {
						return nil, err
					}
					return nil, errors.New("the second checkpoint did not conflict")
				case "checkpoint", "wrapped-checkpoint":
					failure = &workhorse.CheckpointConflictError{TaskID: id, CheckpointName: "saved"}
				case "wait":
					failure = &workhorse.WaitConflictError{TaskID: id, WaitName: "saved"}
				case "child", "redacted-child":
					failure = &workhorse.ChildConflictError{ParentTaskID: id, ChildName: "saved"}
				case "child-set":
					failure = &workhorse.ChildConflictError{ParentTaskID: id, ChildName: "child set"}
				case "human":
					failure = &workhorse.HumanWaitConflictError{TaskID: id, WaitName: "saved"}
				case "child-limit":
					failure = &workhorse.ChildLimitExceededError{ParentTaskID: id}
				case "child-result-limit":
					failure = &workhorse.ChildResultLimitExceededError{ParentTaskID: id, ResultBytes: 2048, ResultLimitBytes: 1024}
				case "signal-wait":
					failure = &workhorse.SignalWaitConflictError{TaskID: id, WaitName: "saved"}
				default:
					failure = errors.New("transient")
				}
				if entry.ExpectedState == "failed" {
					return nil, fmt.Errorf("handler: %w", failure)
				}
				return nil, failure
			})
			if processed, err := subject.RunOnce(ctx); err != nil || !processed {
				t.Fatalf("processed=%t err=%v", processed, err)
			}
			var state, name string
			var attempt int
			err = pool.QueryRow(ctx, "SELECT state, current_attempt, error->>'name' FROM workhorse.task_runtime WHERE task_id=$1 UNION ALL SELECT state, current_attempt, error->>'name' FROM workhorse.task_outcome WHERE task_id=$1", id).Scan(&state, &attempt, &name)
			if err != nil {
				t.Fatal(err)
			}
			if state != entry.ExpectedState || attempt != entry.ExpectedAttempt || name != entry.ExpectedErrorNames["go"] {
				t.Fatalf("state=%s attempt=%d name=%s", state, attempt, name)
			}
			expectedCalls := 1
			expectedOutcome := "retry"
			if entry.ExpectedState == "failed" {
				expectedCalls = 0
				expectedOutcome = "failed"
			}
			if delayCalls != expectedCalls {
				t.Fatalf("retry callback called %d times, want %d", delayCalls, expectedCalls)
			}
			var outcomes []string
			rows, err := pool.Query(ctx, "SELECT outcome FROM workhorse.attempt_history WHERE task_id=$1", id)
			if err != nil {
				t.Fatal(err)
			}
			for rows.Next() {
				var outcome string
				if err := rows.Scan(&outcome); err != nil {
					t.Fatal(err)
				}
				outcomes = append(outcomes, outcome)
			}
			rows.Close()
			if err := rows.Err(); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(outcomes, []string{expectedOutcome}) {
				t.Fatalf("outcomes=%v", outcomes)
			}
		})
	}
}

// queueFairnessQueues puts the hot and the cold queue of a queue-fairness fixture on the fast tier
// and enqueues the hot backlog.
func queueFairnessQueues(
	t *testing.T,
	ctx context.Context,
	pool *pgxpool.Pool,
	fixture workerRuntimeFixture,
) (*workhorse.Queue, string, string) {
	t.Helper()
	hot := "runtime-" + fixture.ID + "-hot"
	cold := "runtime-" + fixture.ID + "-cold"
	executor := workhorse.NewPGXExecutor(pool)
	admin := workhorse.NewAdmin(executor)
	for _, queueName := range []string{hot, cold} {
		audit := workhorse.AdminAudit{Actor: "runtime-fixture", Reason: fixture.ID, RequestID: fixture.ID + "-" + queueName}
		if _, err := admin.SetQueueTier(ctx, queueName, workhorse.QueueTierFast, audit); err != nil {
			t.Fatal(err)
		}
	}
	queue := workhorse.NewQueue(executor, hot)
	for sequence := range fixture.HotTaskCount {
		if _, err := queue.Enqueue(ctx, fixture.TaskType, map[string]any{"sequence": sequence}); err != nil {
			t.Fatal(err)
		}
	}
	return queue, hot, cold
}

// executeWorkerQueueFairnessFixture gives one fast-tier queue a backlog and another fast-tier queue
// one task. The fused claims of the hot queue must not keep the cold queue from a claim until the
// backlog is empty (ADR 0076, rule 17).
func executeWorkerQueueFairnessFixture(t *testing.T, fixture workerRuntimeFixture) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "worker-queue-fairness-fixture")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	queue, hot, cold := queueFairnessQueues(t, ctx, pool, fixture)
	// The hot queue comes first in the worker's queues.
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queues:          []string{hot, cold},
		WorkerName:      new("go-" + fixture.ID),
		Concurrency:     fixture.Concurrency,
		DisableRegistry: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	var startedMu sync.Mutex
	var started []string
	worker.Handle(fixture.TaskType, func(_ context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
		startedMu.Lock()
		started = append(started, handler.Task.Queue)
		startedMu.Unlock()
		if handler.Task.Queue == hot {
			time.Sleep(time.Duration(fixture.HotHandlerMS) * time.Millisecond)
		}
		return nil, nil
	})
	startedCount := func() int {
		startedMu.Lock()
		defer startedMu.Unlock()
		return len(started)
	}
	coldAt := func() int {
		startedMu.Lock()
		defer startedMu.Unlock()
		return slices.Index(started, cold)
	}

	runContext, stop := context.WithCancel(ctx)
	runResult := make(chan error, 1)
	go func() { runResult <- worker.Run(runContext) }()
	defer func() {
		stop()
		if err := awaitSignal(t, runResult, "Run to return after the stop"); err != nil {
			t.Error(err)
		}
	}()

	deadline := time.Now().Add(7 * time.Second)
	for startedCount() < fixture.ColdEnqueueAfterHotStarts && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if count := startedCount(); count < fixture.ColdEnqueueAfterHotStarts {
		t.Fatalf("%s started %d hot tasks, want %d before the cold enqueue", fixture.ID, count, fixture.ColdEnqueueAfterHotStarts)
	}
	// The cold task arrives while fused refills already hold the slots, so the result does not
	// depend on which queue the first plain claim asks.
	if _, err := queue.Enqueue(ctx, fixture.TaskType, map[string]any{"cold": true}, workhorse.EnqueueOptions{
		Queue: cold,
	}); err != nil {
		t.Fatal(err)
	}
	deadline = time.Now().Add(7 * time.Second)
	for coldAt() < 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	position := coldAt()
	if position < 0 {
		t.Fatalf("%s never ran the cold task", fixture.ID)
	}
	t.Logf("the cold task started after %d hot tasks", position)
	if position > fixture.ExpectedMaximumHotTasksBeforeCold {
		t.Fatalf("the cold task started after %d hot tasks, want at most %d",
			position, fixture.ExpectedMaximumHotTasksBeforeCold)
	}
}

// executeWorkerQueueFairnessCostFixture runs a worker with a refill batch above 1 on a hot backlog
// and an empty cold queue. The injection records and delays each plain claim. A completion during
// that delay must still refill its own slot, or each plain claim after a fairness skip leaves free
// slots for the next one, and the worker stays in plain claims (ADR 0076, SM-1833 amendment).
func executeWorkerQueueFairnessCostFixture(t *testing.T, fixture workerRuntimeFixture) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "worker-queue-fairness-cost-fixture")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	_, hot, cold := queueFairnessQueues(t, ctx, pool, fixture)
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queues:          []string{hot, cold},
		WorkerName:      new("go-" + fixture.ID),
		Concurrency:     fixture.Concurrency,
		PollInterval:    time.Duration(fixture.PollMS) * time.Millisecond,
		DisableRegistry: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	var hotStarts atomic.Int64
	worker.Handle(fixture.TaskType, func(context.Context, any, *workhorse.HandlerContext) (any, error) {
		hotStarts.Add(1)
		time.Sleep(time.Duration(fixture.HotHandlerMS) * time.Millisecond)
		return nil, nil
	})
	var total, plainClaims, zeroLimitCompletions int
	withInjectedFunctionBody(t, ctx, pool, fixture.Injection, func() {
		counts := func() (int, int) {
			var plain, zero int
			if err := pool.QueryRow(ctx, fixture.CountsQuery).Scan(&plain, &zero); err != nil {
				t.Fatal(err)
			}
			return plain, zero
		}
		runContext, stop := context.WithCancel(ctx)
		runResult := make(chan error, 1)
		go func() { runResult <- worker.Run(runContext) }()
		defer func() {
			stop()
			if err := awaitSignal(t, runResult, "Run to return after the stop"); err != nil {
				t.Error(err)
			}
		}()
		// A slow start must not count: the window starts once every slot ran a hot task.
		deadline := time.Now().Add(7 * time.Second)
		for hotStarts.Load() < int64(fixture.Concurrency) {
			if time.Now().After(deadline) {
				t.Fatalf("%s did not start the hot tasks", fixture.ID)
			}
			time.Sleep(5 * time.Millisecond)
		}
		plainBefore, zeroBefore := counts()
		startsBefore := hotStarts.Load()
		time.Sleep(time.Duration(fixture.MeasureMS) * time.Millisecond)
		// A completion after the stop claims nothing, so the counts come before it.
		plainAfter, zeroAfter := counts()
		total, plainClaims, zeroLimitCompletions = plainAfter, plainAfter-plainBefore, zeroAfter-zeroBefore
		if started := hotStarts.Load(); started <= startsBefore {
			t.Fatalf("%s started no hot task during the measurement", fixture.ID)
		}
		// The hot backlog must outlast the run, or the plain claims at its end would count too.
		if started := hotStarts.Load(); started >= int64(fixture.HotTaskCount) {
			t.Fatalf("%s started all %d hot tasks before the counts", fixture.ID, started)
		}
	})
	t.Logf("%d plain claims and %d limit-0 completions", plainClaims, zeroLimitCompletions)
	// The injection recorded the first claim at least.
	if total == 0 {
		t.Fatal("the injection recorded no plain claim")
	}
	if plainClaims > fixture.ExpectedMaximumPlainClaims {
		t.Fatalf("%d plain claims, want at most %d", plainClaims, fixture.ExpectedMaximumPlainClaims)
	}
	if zeroLimitCompletions > fixture.ExpectedMaximumZeroLimitCompletions {
		t.Fatalf("%d limit-0 completions, want at most %d", zeroLimitCompletions, fixture.ExpectedMaximumZeroLimitCompletions)
	}
}
