package workhorse_test

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net"
	"os"
	"os/exec"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	workhorse "github.com/stablemates/workhorse/go"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/propagation"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	"go.opentelemetry.io/otel/trace"
)

func TestGoWorkerMetricsMatchTypeScriptInstrumentCatalog(t *testing.T) {
	reader := sdkmetric.NewManualReader()
	provider := sdkmetric.NewMeterProvider(sdkmetric.WithReader(reader))
	previousProvider := otel.GetMeterProvider()
	otel.SetMeterProvider(provider)
	t.Cleanup(func() {
		otel.SetMeterProvider(previousProvider)
		_ = provider.Shutdown(context.Background())
	})

	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "go-worker-metrics")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	queueName := "go-worker-metrics"
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName)
	if _, err := queue.Enqueue(ctx, "metric-task", nil); err != nil {
		t.Fatal(err)
	}
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new("go-metric-worker"), LeaseDuration: time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	worker.Handle("metric-task", func(context.Context, any, *workhorse.HandlerContext) (any, error) {
		return nil, nil
	})
	if worked, err := worker.RunOnce(ctx); err != nil || !worked {
		t.Fatalf("RunOnce() = %v, %v", worked, err)
	}
	emitGoFailureMetrics(t, ctx, pool)
	emitGoBatchMetrics(t, ctx, pool)
	emitGoRecoveryMetrics(t, ctx, pool)
	emitGoHeartbeatFailureMetric(t, ctx, pool, reader)
	emitGoHeartbeatRoundFailureMetric(t, ctx, pool, reader)
	emitGoHeartbeatLateRenewalMetric(t, ctx, pool, reader)

	var collected metricdata.ResourceMetrics
	if err := reader.Collect(ctx, &collected); err != nil {
		t.Fatal(err)
	}
	metrics := make(map[string]metricdata.Metrics)
	for _, scope := range collected.ScopeMetrics {
		for _, instrument := range scope.Metrics {
			// The catalog holds the instruments of a handler activation. The maintenance pass, the
			// schedule firing, and the enqueue of the queue record the others (SM-2107, SM-2106).
			if strings.HasPrefix(instrument.Name, "workhorse.maintenance.") ||
				strings.HasPrefix(instrument.Name, "workhorse.schedule.") ||
				strings.HasPrefix(instrument.Name, "workhorse.tasks.enqueue") {
				continue
			}
			metrics[instrument.Name] = instrument
		}
	}
	expected := typeScriptWorkerMetricCatalog(t)
	for name, expectation := range expected {
		instrument, ok := metrics[name]
		if !ok {
			t.Errorf("Go worker did not emit %s", name)
			continue
		}
		if instrument.Unit != expectation.Unit {
			t.Errorf("%s unit = %q, expected %q", name, instrument.Unit, expectation.Unit)
		}
		actualAttributes := metricAttributeKeys(instrument.Data)
		if !slices.Equal(actualAttributes, expectation.Attributes) {
			t.Errorf("%s attributes = %v, TypeScript emits %v", name, actualAttributes, expectation.Attributes)
		}
	}
	if len(metrics) != len(expected) {
		t.Errorf("Go emitted %d worker metrics, TypeScript catalog contains %d: %v", len(metrics), len(expected), metrics)
	}
}

type metricCatalogEntry struct {
	Unit       string   `json:"unit"`
	Attributes []string `json:"attributes"`
}

func typeScriptWorkerMetricCatalog(t *testing.T) map[string]metricCatalogEntry {
	t.Helper()
	command := exec.Command(
		"pnpm", "exec", "tsx", "--conditions=workhorse-source",
		"typescript/core/test/worker-telemetry-catalog.ts",
	)
	command.Dir = ".."
	output, err := command.Output()
	if err != nil {
		if exitError, ok := err.(*exec.ExitError); ok {
			t.Fatalf("TypeScript metric catalog failed: %v\n%s", err, exitError.Stderr)
		}
		t.Fatal(err)
	}
	var catalog map[string]metricCatalogEntry
	if err := json.Unmarshal(output, &catalog); err != nil {
		t.Fatalf("decode TypeScript metric catalog: %v\n%s", err, output)
	}
	return catalog
}

func emitGoFailureMetrics(t *testing.T, ctx context.Context, pool *pgxpool.Pool) {
	t.Helper()
	queueName := "go-worker-catalog-failure"
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName)
	if _, err := queue.Enqueue(ctx, "catalog-retry", nil, workhorse.EnqueueOptions{
		Priority: 10, MaxAttempts: 2,
		RetryPolicy: map[string]any{"type": "fixed", "delayMs": 60_000},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := queue.Enqueue(ctx, "catalog-failure", nil, workhorse.EnqueueOptions{MaxAttempts: 1}); err != nil {
		t.Fatal(err)
	}
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new("go-catalog-failure"), LeaseDuration: time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	failure := fmt.Errorf("catalog handler failure")
	worker.Handle("catalog-retry", func(context.Context, any, *workhorse.HandlerContext) (any, error) {
		return nil, failure
	})
	worker.Handle("catalog-failure", func(context.Context, any, *workhorse.HandlerContext) (any, error) {
		return nil, failure
	})
	for range 2 {
		if worked, err := worker.RunOnce(ctx); err != nil || !worked {
			t.Fatalf("failure metric RunOnce() = %v, %v", worked, err)
		}
	}
}

func emitGoBatchMetrics(t *testing.T, ctx context.Context, pool *pgxpool.Pool) {
	t.Helper()
	queueName := "go-worker-catalog-batch"
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName)
	if _, err := queue.Enqueue(ctx, "catalog-batch", nil); err != nil {
		t.Fatal(err)
	}
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new("go-catalog-batch"), Concurrency: 1, LeaseDuration: time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	worker.HandleBatch(
		"catalog-batch",
		workhorse.BatchHandlerOptions{MaxSize: 1},
		func([]workhorse.BatchHandlerItem) []workhorse.BatchHandlerOutcome {
			return []workhorse.BatchHandlerOutcome{workhorse.BatchSucceeded{}}
		},
	)
	if worked, err := worker.RunOnce(ctx); err != nil || !worked {
		t.Fatalf("batch metric RunOnce() = %v, %v", worked, err)
	}
}

func emitGoRecoveryMetrics(t *testing.T, ctx context.Context, pool *pgxpool.Pool) {
	t.Helper()
	queueName := "go-worker-catalog-recovery"
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName)
	if _, err := queue.Enqueue(ctx, "catalog-recovery", nil, workhorse.EnqueueOptions{
		MaxAttempts: 2, RetryPolicy: map[string]any{"type": "fixed", "delayMs": 0},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(
		ctx,
		"SELECT * FROM workhorse.claim_v1($1::text, $2::text, $3::integer)",
		queueName,
		"go-catalog-crashed-peer",
		100,
	); err != nil {
		t.Fatal(err)
	}
	time.Sleep(125 * time.Millisecond)
	// An earlier pass in this test ran the expired-lease scan, so this tick would leave it to the next.
	if _, err := pool.Exec(
		ctx,
		"UPDATE workhorse.maintenance_state SET lease_recovery_started_at = NULL WHERE routine_name = 'tick'",
	); err != nil {
		t.Fatal(err)
	}
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new("go-catalog-recovery"), LeaseDuration: time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	worker.Handle("catalog-recovery", func(context.Context, any, *workhorse.HandlerContext) (any, error) {
		return nil, nil
	})
	if worked, err := worker.RunOnce(ctx); err != nil || !worked {
		t.Fatalf("recovery metric RunOnce() = %v, %v", worked, err)
	}
}

// heartbeatMetricWait bounds each wait of emitGoHeartbeatFailureMetric. A wait that reaches it fails
// the test with a clear message.
const heartbeatMetricWait = 10 * time.Second

// emitGoHeartbeatFailureMetric makes PostgreSQL reject a heartbeat. Then it waits for the worker to
// record workhorse.worker.heartbeat.failure. The lease is much longer than the heartbeat interval.
// Thus the lease watchdog does not end the attempt first. The watchdog records no heartbeat status.
// If the lease is short, the watchdog can end the attempt on a loaded host before a rejection.
// Then the metric does not come.
func emitGoHeartbeatFailureMetric(
	t *testing.T,
	ctx context.Context,
	pool *pgxpool.Pool,
	reader *sdkmetric.ManualReader,
) {
	t.Helper()
	queueName := "go-worker-catalog-heartbeat"
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName)
	taskID, err := queue.Enqueue(ctx, "catalog-heartbeat", nil, workhorse.EnqueueOptions{
		MaxAttempts: 2, RetryPolicy: map[string]any{"type": "fixed", "delayMs": 0},
	})
	if err != nil {
		t.Fatal(err)
	}
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new("go-catalog-heartbeat"), LeaseDuration: 30 * time.Second,
		HeartbeatInterval: 100 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	started := make(chan struct{})
	worker.Handle("catalog-heartbeat", func(handlerContext context.Context, _ any, _ *workhorse.HandlerContext) (any, error) {
		close(started)
		<-handlerContext.Done()
		return nil, nil
	})
	result := make(chan error, 1)
	go func() {
		_, err := worker.RunOnce(ctx)
		result <- err
	}()
	select {
	case <-started:
	case <-time.After(heartbeatMetricWait):
		t.Fatalf("heartbeat metric handler did not start within %s", heartbeatMetricWait)
	}
	// One transaction expires the lease and recovers the task, so no heartbeat can renew the lease
	// between the two statements. The next heartbeat then gets a stale status.
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(
		ctx,
		"UPDATE workhorse.task_runtime SET expires_at = clock_timestamp() - interval '1 millisecond' WHERE task_id = $1::uuid",
		taskID,
	); err != nil {
		_ = tx.Rollback(ctx)
		t.Fatal(err)
	}
	if _, err := tx.Exec(
		ctx,
		"SELECT * FROM workhorse.recover_expired_telemetry_v1($1::integer, $2::integer)",
		100,
		nil,
	); err != nil {
		_ = tx.Rollback(ctx)
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-result:
		if err != nil {
			t.Fatalf("heartbeat metric worker: %v", err)
		}
	case <-time.After(heartbeatMetricWait):
		t.Fatalf("heartbeat metric worker did not observe the lease loss within %s", heartbeatMetricWait)
	}
	deadline := time.Now().Add(heartbeatMetricWait)
	for !collectedMetric(t, ctx, reader, "workhorse.worker.heartbeat.failure") {
		if time.Now().After(deadline) {
			t.Fatalf("Go worker did not record workhorse.worker.heartbeat.failure within %s", heartbeatMetricWait)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// emitGoHeartbeatRoundFailureMetric makes the first heartbeat round of a worker fail with a socket
// error. The handler waits until the worker counts the round, and the next round renews the lease.
func emitGoHeartbeatRoundFailureMetric(
	t *testing.T,
	ctx context.Context,
	pool *pgxpool.Pool,
	reader *sdkmetric.ManualReader,
) {
	t.Helper()
	queueName := "go-worker-catalog-heartbeat-round"
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName)
	if _, err := queue.Enqueue(ctx, "catalog-heartbeat-round", nil); err != nil {
		t.Fatal(err)
	}
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new("go-catalog-heartbeat-round"), LeaseDuration: 30 * time.Second,
		HeartbeatInterval: 100 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	workhorse.FailNextHeartbeatRoundForTest(worker, &net.OpError{
		Op: "read", Net: "tcp", Err: os.NewSyscallError("read", syscall.ECONNRESET),
	})
	worker.Handle("catalog-heartbeat-round", func(context.Context, any, *workhorse.HandlerContext) (any, error) {
		deadline := time.Now().Add(heartbeatMetricWait)
		for !collectedMetric(t, ctx, reader, "workhorse.worker.heartbeat.round_failure") {
			if time.Now().After(deadline) {
				return nil, fmt.Errorf("go worker did not record workhorse.worker.heartbeat.round_failure within %s", heartbeatMetricWait)
			}
			time.Sleep(10 * time.Millisecond)
		}
		return nil, nil
	})
	if worked, err := worker.RunOnce(ctx); err != nil || !worked {
		t.Fatalf("RunOnce() = %v, %v", worked, err)
	}
	if !collectedMetric(t, ctx, reader, "workhorse.worker.heartbeat.round_failure") {
		t.Fatal("Go worker did not record workhorse.worker.heartbeat.round_failure")
	}
}

// emitGoHeartbeatLateRenewalMetric runs a worker whose heartbeat interval is more than half of its
// lease. Its first round leaves two thirds into the lease window of the claim, so PostgreSQL accepts
// the renewal with less than one interval left, and the worker counts a late renewal (SM-2103).
func emitGoHeartbeatLateRenewalMetric(
	t *testing.T,
	ctx context.Context,
	pool *pgxpool.Pool,
	reader *sdkmetric.ManualReader,
) {
	t.Helper()
	queueName := "go-worker-catalog-heartbeat-late"
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName)
	if _, err := queue.Enqueue(ctx, "catalog-heartbeat-late", nil); err != nil {
		t.Fatal(err)
	}
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new("go-catalog-heartbeat-late"), LeaseDuration: 3 * time.Second,
		HeartbeatInterval: 2 * time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	worker.Handle("catalog-heartbeat-late", func(context.Context, any, *workhorse.HandlerContext) (any, error) {
		deadline := time.Now().Add(heartbeatMetricWait)
		for !collectedMetric(t, ctx, reader, "workhorse.worker.heartbeat.late_renewal") {
			if time.Now().After(deadline) {
				return nil, fmt.Errorf("go worker did not record workhorse.worker.heartbeat.late_renewal within %s", heartbeatMetricWait)
			}
			time.Sleep(10 * time.Millisecond)
		}
		return nil, nil
	})
	if worked, err := worker.RunOnce(ctx); err != nil || !worked {
		t.Fatalf("RunOnce() = %v, %v", worked, err)
	}
}

// collectedMetric reports whether reader has a value for the instrument name.
func collectedMetric(t *testing.T, ctx context.Context, reader *sdkmetric.ManualReader, name string) bool {
	t.Helper()
	var collected metricdata.ResourceMetrics
	if err := reader.Collect(ctx, &collected); err != nil {
		t.Fatal(err)
	}
	for _, scope := range collected.ScopeMetrics {
		for _, instrument := range scope.Metrics {
			if instrument.Name == name {
				return true
			}
		}
	}
	return false
}

func TestGoWorkerMetricsDistinguishRetryFromTerminalFailure(t *testing.T) {
	reader := sdkmetric.NewManualReader()
	provider := sdkmetric.NewMeterProvider(sdkmetric.WithReader(reader))
	previousProvider := otel.GetMeterProvider()
	otel.SetMeterProvider(provider)
	t.Cleanup(func() {
		otel.SetMeterProvider(previousProvider)
		_ = provider.Shutdown(context.Background())
	})

	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "go-worker-failure-metrics")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	queueName := "go-worker-failure-metrics"
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName)
	if _, err := queue.Enqueue(ctx, "retry-metric", nil, workhorse.EnqueueOptions{Priority: 10}); err != nil {
		t.Fatal(err)
	}
	if _, err := queue.Enqueue(ctx, "failure-metric", nil, workhorse.EnqueueOptions{MaxAttempts: 1}); err != nil {
		t.Fatal(err)
	}
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new("go-failure-metric-worker"), LeaseDuration: time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	handlerError := fmt.Errorf("expected handler failure")
	worker.Handle("retry-metric", func(context.Context, any, *workhorse.HandlerContext) (any, error) {
		return nil, handlerError
	})
	worker.Handle("failure-metric", func(context.Context, any, *workhorse.HandlerContext) (any, error) {
		return nil, handlerError
	})
	for range 2 {
		if worked, err := worker.RunOnce(ctx); err != nil || !worked {
			t.Fatalf("RunOnce() = %v, %v", worked, err)
		}
	}

	var collected metricdata.ResourceMetrics
	if err := reader.Collect(ctx, &collected); err != nil {
		t.Fatal(err)
	}
	metrics := make(map[string]metricdata.Metrics)
	for _, scope := range collected.ScopeMetrics {
		for _, instrument := range scope.Metrics {
			metrics[instrument.Name] = instrument
		}
	}
	failed := metrics["workhorse.tasks.failed"].Data.(metricdata.Sum[int64])
	if !hasMetricPoint(failed.DataPoints, "workhorse.task.type", "retry-metric", "workhorse.attempt.outcome", "scheduled") {
		t.Errorf("failure counter does not carry retry outcome: %#v", failed.DataPoints)
	}
	if !hasMetricPoint(failed.DataPoints, "workhorse.task.type", "failure-metric", "workhorse.attempt.outcome", "failed") {
		t.Errorf("failure counter does not carry terminal outcome: %#v", failed.DataPoints)
	}
	retried := metrics["workhorse.tasks.retried"].Data.(metricdata.Sum[int64])
	if len(retried.DataPoints) != 1 || retried.DataPoints[0].Value != 1 {
		t.Errorf("retried counter = %#v, expected one retried task", retried.DataPoints)
	}
	executions := metrics["workhorse.handler.executions"].Data.(metricdata.Sum[int64])
	if !hasMetricPoint(executions.DataPoints, "workhorse.task.type", "retry-metric", "workhorse.handler.outcome", "retry") {
		t.Errorf("handler executions do not carry retry: %#v", executions.DataPoints)
	}
	if !hasMetricPoint(executions.DataPoints, "workhorse.task.type", "failure-metric", "workhorse.handler.outcome", "failed") {
		t.Errorf("handler executions do not carry terminal failure: %#v", executions.DataPoints)
	}
}

func TestGoWorkerContinuesTypeScriptTraceAndEmitsStructuredLogs(t *testing.T) {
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

	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "go-worker-telemetry")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	queueName := "go-worker-telemetry"
	typeScriptEnqueue := enqueueTracedTaskFromTypeScript(t, databaseURL, queueName)

	var logs lockedBuffer
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new("go-telemetry-worker"),
		LeaseDuration: time.Second,
		Logger: slog.New(slog.NewJSONHandler(&logs, &slog.HandlerOptions{
			Level: slog.LevelDebug,
		})),
	})
	if err != nil {
		t.Fatal(err)
	}
	worker.Handle("telemetry", func(handlerContext context.Context, _ any, _ *workhorse.HandlerContext) (any, error) {
		if got := trace.SpanContextFromContext(handlerContext); got.TraceID().String() != typeScriptEnqueue.TraceID {
			t.Fatalf("handler trace %s does not continue TypeScript trace %s", got.TraceID(), typeScriptEnqueue.TraceID)
		}
		return nil, nil
	})

	worked, err := worker.RunOnce(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !worked {
		t.Fatal("worker did not claim the traced task")
	}
	var handlerSpan tracetest.SpanStub
	for _, span := range exporter.GetSpans() {
		if span.Name == "workhorse.handler" {
			handlerSpan = span
			break
		}
	}
	if handlerSpan.Name == "" {
		t.Fatal("worker did not export a workhorse.handler span")
	}
	if handlerSpan.SpanKind != trace.SpanKindConsumer {
		t.Fatalf("handler span kind is %s, expected consumer", handlerSpan.SpanKind)
	}
	if handlerSpan.SpanContext.TraceID().String() != typeScriptEnqueue.TraceID || handlerSpan.Parent.SpanID().String() != typeScriptEnqueue.SpanID {
		t.Fatalf("handler span parent is %s/%s, expected %s/%s", handlerSpan.SpanContext.TraceID(), handlerSpan.Parent.SpanID(), typeScriptEnqueue.TraceID, typeScriptEnqueue.SpanID)
	}
	assertSpanAttribute(t, handlerSpan.Attributes, "workhorse.task.id", typeScriptEnqueue.TaskID)
	assertSpanAttribute(t, handlerSpan.Attributes, "workhorse.task.type", "telemetry")
	assertSpanAttribute(t, handlerSpan.Attributes, "workhorse.queue.name", queueName)
	assertSpanAttribute(t, handlerSpan.Attributes, "workhorse.handler.outcome", "succeeded")

	logOutput := logs.String()
	for _, event := range []string{
		"workhorse.task.claimed",
		"workhorse.handler.started",
		"workhorse.task.execution_finished",
		"workhorse.handler.finished",
	} {
		if !containsJSONLogEvent(logOutput, event) {
			t.Fatalf("structured logs do not contain event %q: %s", event, logOutput)
		}
	}
	if containsJSONLogValue(logOutput, "never log this") {
		t.Fatalf("structured logs contain the task payload: %s", logOutput)
	}
	// TypeScript writes the handler duration on workhorse.handler.finished, and the outcome only on
	// workhorse.task.execution_finished.
	finished := jsonLogRecords(t, logOutput, "workhorse.handler.finished")
	if len(finished) != 1 {
		t.Fatalf("got %d handler.finished records, want 1: %s", len(finished), logOutput)
	}
	if _, ok := finished[0]["workhorse.handler.duration_ms"].(float64); !ok {
		t.Fatalf("handler.finished has no duration_ms: %v", finished[0])
	}
	if _, ok := finished[0]["workhorse.handler.outcome"]; ok {
		t.Fatalf("handler.finished holds the outcome: %v", finished[0])
	}
}

type workerContextKey struct{}

func TestGoHandlerSpanDescendsOnlyFromTheTaskTraceContext(t *testing.T) {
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

	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "go-handler-trace-parent")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	queueName := "go-handler-trace-parent"
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName)
	untracedID, err := queue.Enqueue(ctx, "trace-parent", nil)
	if err != nil {
		t.Fatal(err)
	}
	enqueueContext, enqueueSpan := provider.Tracer("producer").Start(ctx, "producer")
	tracedID, err := queue.Enqueue(enqueueContext, "trace-parent", nil)
	enqueueSpan.End()
	if err != nil {
		t.Fatal(err)
	}

	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new("go-trace-parent-worker"), LeaseDuration: time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	workerContext, cancel := context.WithCancel(context.WithValue(ctx, workerContextKey{}, "worker value"))
	defer cancel()
	workerContext, unrelated := provider.Tracer("unrelated").Start(workerContext, "unrelated")
	defer unrelated.End()
	worker.Handle("trace-parent", func(handlerContext context.Context, _ any, _ *workhorse.HandlerContext) (any, error) {
		if got := handlerContext.Value(workerContextKey{}); got != "worker value" {
			return nil, fmt.Errorf("handler context value is %v", got)
		}
		if handlerContext.Done() == nil {
			return nil, fmt.Errorf("handler context cannot be canceled")
		}
		return nil, nil
	})
	for {
		worked, err := worker.RunOnce(workerContext)
		if err != nil {
			t.Fatal(err)
		}
		if !worked {
			break
		}
	}

	handlerSpans := map[string]tracetest.SpanStub{}
	for _, span := range exporter.GetSpans() {
		if span.Name != "workhorse.handler" {
			continue
		}
		assertSpanAttribute(t, span.Attributes, "workhorse.handler.outcome", "succeeded")
		for _, value := range span.Attributes {
			if value.Key == "workhorse.task.id" {
				handlerSpans[value.Value.AsString()] = span
			}
		}
	}
	untraced, ok := handlerSpans[untracedID]
	if !ok {
		t.Fatal("worker did not export the untraced task's handler span")
	}
	if untraced.Parent.IsValid() {
		t.Fatalf("untraced handler span has parent %s/%s", untraced.Parent.TraceID(), untraced.Parent.SpanID())
	}
	if untraced.SpanContext.TraceID() == unrelated.SpanContext().TraceID() {
		t.Fatal("untraced handler span joined the worker context's trace")
	}
	traced, ok := handlerSpans[tracedID]
	if !ok {
		t.Fatal("worker did not export the traced task's handler span")
	}
	if traced.Parent.TraceID() != enqueueSpan.SpanContext().TraceID() || traced.Parent.SpanID() != enqueueSpan.SpanContext().SpanID() {
		t.Fatalf("traced handler span parent is %s/%s, expected %s/%s", traced.Parent.TraceID(), traced.Parent.SpanID(), enqueueSpan.SpanContext().TraceID(), enqueueSpan.SpanContext().SpanID())
	}
}

type typeScriptEnqueueTrace struct {
	TaskID  string `json:"taskId"`
	TraceID string `json:"traceId"`
	SpanID  string `json:"spanId"`
}

func enqueueTracedTaskFromTypeScript(t *testing.T, databaseURL, queueName string) typeScriptEnqueueTrace {
	t.Helper()
	command := exec.Command(
		"pnpm",
		"exec",
		"tsx",
		"--conditions=workhorse-source",
		"typescript/core/test/go-interop-enqueue.ts",
		databaseURL,
		queueName,
	)
	command.Dir = ".."
	output, err := command.Output()
	if err != nil {
		if exitError, ok := err.(*exec.ExitError); ok {
			t.Fatalf("TypeScript enqueue failed: %s", exitError.Stderr)
		}
		t.Fatal(err)
	}
	var result typeScriptEnqueueTrace
	if err := json.Unmarshal(output, &result); err != nil {
		t.Fatalf("decode TypeScript enqueue result: %v: %s", err, output)
	}
	if result.TaskID == "" || result.TraceID == "" || result.SpanID == "" {
		t.Fatalf("TypeScript enqueue returned an incomplete trace: %#v", result)
	}
	return result
}

func assertSpanAttribute(t *testing.T, attributes []attribute.KeyValue, key, expected string) {
	t.Helper()
	for _, value := range attributes {
		if string(value.Key) == key && value.Value.AsString() == expected {
			return
		}
	}
	t.Fatalf("span attributes do not contain %s=%q: %#v", key, expected, attributes)
}

func containsJSONLogEvent(output, event string) bool {
	return containsJSONLogValue(output, event)
}

func containsJSONLogValue(output, value string) bool {
	encoded, _ := json.Marshal(value)
	return len(output) >= len(encoded) && stringContains(output, string(encoded))
}

func stringContains(value, substring string) bool {
	for index := 0; index+len(substring) <= len(value); index++ {
		if value[index:index+len(substring)] == substring {
			return true
		}
	}
	return false
}

func metricAttributes(aggregation metricdata.Aggregation) attribute.Set {
	switch data := aggregation.(type) {
	case metricdata.Sum[int64]:
		return data.DataPoints[0].Attributes
	case metricdata.Sum[float64]:
		return data.DataPoints[0].Attributes
	case metricdata.Histogram[int64]:
		return data.DataPoints[0].Attributes
	case metricdata.Histogram[float64]:
		return data.DataPoints[0].Attributes
	default:
		return attribute.NewSet()
	}
}

func metricAttributeKeys(aggregation metricdata.Aggregation) []string {
	set := metricAttributes(aggregation)
	attributes := set.ToSlice()
	keys := make([]string, len(attributes))
	for index, value := range attributes {
		keys[index] = string(value.Key)
	}
	slices.Sort(keys)
	return keys
}

func hasMetricPoint(
	points []metricdata.DataPoint[int64],
	firstKey, firstValue, secondKey, secondValue string,
) bool {
	for _, point := range points {
		first, firstExists := point.Attributes.Value(attribute.Key(firstKey))
		second, secondExists := point.Attributes.Value(attribute.Key(secondKey))
		if firstExists && secondExists && first.AsString() == firstValue && second.AsString() == secondValue {
			return true
		}
	}
	return false
}
