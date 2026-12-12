package workhorse_test

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	workhorse "github.com/stablemates/workhorse/go"
	"go.opentelemetry.io/otel/codes"
)

// jsonLogRecords returns each JSON record in logs whose event.name is event.
func jsonLogRecords(t *testing.T, logs string, event string) []map[string]any {
	t.Helper()
	var records []map[string]any
	scanner := bufio.NewScanner(strings.NewReader(logs))
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for scanner.Scan() {
		var record map[string]any
		if err := json.Unmarshal(scanner.Bytes(), &record); err != nil {
			t.Fatalf("a log line is not JSON: %v: %s", err, scanner.Text())
		}
		if record["event.name"] == event {
			records = append(records, record)
		}
	}
	if err := scanner.Err(); err != nil {
		t.Fatal(err)
	}
	return records
}

// SM-2013: the Go worker logged a failed expiry request without event.name and error.type, so an
// alert on workhorse.worker.expiration_request_failed did not see it. The first expire_owned
// request fails with lock_not_available, as in the shared fixture
// deadline-settles-after-a-failed-expiry-request.
func TestWorkerLogsTheEventOfAFailedExpiryRequest(t *testing.T) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "worker-expiry-request-log")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	for _, statement := range []string{
		`CREATE SEQUENCE workhorse.test_expiry_calls`,
		`DO $copy$ BEGIN EXECUTE replace(
			pg_get_functiondef('workhorse.expire_owned_telemetry_v1(uuid,text,bigint)'::regprocedure),
			'FUNCTION workhorse.expire_owned_telemetry_v1(',
			'FUNCTION workhorse.test_original_expire_owned_telemetry_v1('); END $copy$`,
		`CREATE OR REPLACE FUNCTION workhorse.expire_owned_telemetry_v1(
			p_task_id uuid, p_worker_id text, p_fence_token bigint)
			RETURNS TABLE (status text, retry_state text) LANGUAGE plpgsql AS $body$
			BEGIN
				IF nextval('workhorse.test_expiry_calls') = 1 THEN
					RAISE EXCEPTION 'injected expiry request failure' USING ERRCODE = '55P03';
				END IF;
				RETURN QUERY SELECT * FROM workhorse.test_original_expire_owned_telemetry_v1(
					p_task_id, p_worker_id, p_fence_token);
			END $body$`,
	} {
		if _, err := pool.Exec(ctx, statement); err != nil {
			t.Fatal(err)
		}
	}
	queueName := "go-expiry-request-log"
	deadline := time.Now().Add(300 * time.Millisecond)
	taskID, err := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName).Enqueue(
		ctx, "deadline", nil, workhorse.EnqueueOptions{MaxAttempts: 1, Deadline: &deadline},
	)
	if err != nil {
		t.Fatal(err)
	}
	var logs lockedBuffer
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: queueName, WorkerName: new(queueName), PollingOnly: true,
		Logger: slog.New(slog.NewJSONHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug})),
	})
	if err != nil {
		t.Fatal(err)
	}
	worker.Handle("deadline", func(handlerContext context.Context, _ any, _ *workhorse.HandlerContext) (any, error) {
		<-handlerContext.Done()
		return nil, context.Cause(handlerContext)
	})
	runContext, cancel := context.WithTimeout(ctx, workerRunDeadline)
	defer cancel()
	if processed, err := worker.RunOnce(runContext); !processed || err != nil {
		t.Fatalf("RunOnce returned %t, %v", processed, err)
	}
	var state, errorName string
	if err := pool.QueryRow(ctx, `SELECT state, coalesce(error->>'name', '') FROM workhorse.task_outcome
		WHERE task_id = $1::uuid`, taskID).Scan(&state, &errorName); err != nil {
		t.Fatal(err)
	}
	if state != "failed" || errorName != "DeadlineExceeded" {
		t.Fatalf("the task is %s with %q, want failed with DeadlineExceeded", state, errorName)
	}
	records := jsonLogRecords(t, logs.String(), "workhorse.worker.expiration_request_failed")
	if len(records) != 1 {
		t.Fatalf("got %d expiry request failure records, want 1: %s", len(records), logs.String())
	}
	record := records[0]
	for key, want := range map[string]any{
		"level":                "WARN",
		"workhorse.task.id":    taskID,
		"workhorse.queue.name": queueName,
		"workhorse.worker.id":  worker.WorkerID(),
	} {
		if record[key] != want {
			t.Errorf("%s is %v, want %v: %v", key, record[key], want, record)
		}
	}
	if errorType, _ := record["error.type"].(string); errorType == "" {
		t.Errorf("the record has no error.type: %v", record)
	}
	// docs/architecture/telemetry.md, "Log content limits": a record never holds the error message.
	if _, ok := record["error"]; ok || strings.Contains(logs.String(), "injected expiry request failure") {
		t.Errorf("the record holds the error message: %v", record)
	}
}

// SM-2016: a handler can catch the suspension of a durable call and return. The task still
// suspends. The other five SDKs then emit workhorse.handler.signal_swallowed, and the Go worker
// emitted nothing. A handler that returns the suspension error does not swallow it.
func TestWorkerWarnsWhenAHandlerSwallowsItsSuspension(t *testing.T) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "worker-signal-swallowed")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	for _, test := range []struct {
		name     string
		swallows bool
	}{
		{name: "swallows", swallows: true},
		{name: "returns-the-suspension", swallows: false},
	} {
		t.Run(test.name, func(t *testing.T) {
			queueName := "go-signal-swallowed-" + test.name
			taskID, err := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName).Enqueue(
				ctx, "sleeping", nil, workhorse.EnqueueOptions{},
			)
			if err != nil {
				t.Fatal(err)
			}
			var logs lockedBuffer
			worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
				Queue: queueName, WorkerName: new(queueName), PollingOnly: true,
				Logger: slog.New(slog.NewJSONHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug})),
			})
			if err != nil {
				t.Fatal(err)
			}
			worker.Handle("sleeping", func(_ context.Context, _ any, durability *workhorse.HandlerContext) (any, error) {
				err := durability.Sleep("pause", time.Hour)
				if test.swallows {
					return "caught", nil
				}
				return nil, err
			})
			runContext, cancel := context.WithTimeout(ctx, workerRunDeadline)
			defer cancel()
			if processed, err := worker.RunOnce(runContext); !processed || err != nil {
				t.Fatalf("RunOnce returned %t, %v", processed, err)
			}
			var state string
			if err := pool.QueryRow(ctx, `SELECT state FROM workhorse.task_runtime WHERE task_id = $1::uuid`,
				taskID).Scan(&state); err != nil {
				t.Fatal(err)
			}
			if state != "scheduled" {
				t.Fatalf("the task is %s, want scheduled", state)
			}
			records := jsonLogRecords(t, logs.String(), "workhorse.handler.signal_swallowed")
			if !test.swallows {
				if len(records) != 0 {
					t.Fatalf("got %d signal_swallowed records, want 0: %v", len(records), records)
				}
				return
			}
			if len(records) != 1 {
				t.Fatalf("got %d signal_swallowed records, want 1: %s", len(records), logs.String())
			}
			for key, want := range map[string]any{
				"level":                     "WARN",
				"msg":                       "Task handler swallowed its abort signal",
				"workhorse.handler.outcome": "suspended",
				"workhorse.task.id":         taskID,
				"workhorse.queue.name":      queueName,
				"workhorse.worker.id":       worker.WorkerID(),
			} {
				if records[0][key] != want {
					t.Errorf("%s is %v, want %v: %v", key, records[0][key], want, records[0])
				}
			}
		})
	}
}

func TestWorkerReportsContinuationBeforeShutdown(t *testing.T) {
	exporter := installSpanExporter(t)
	pool := outcomeTestPool(t, "continuation-shutdown")
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), "default")
	taskID, err := queue.Enqueue(t.Context(), "report", nil)
	if err != nil {
		t.Fatal(err)
	}
	var logs lockedBuffer
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: "default", WorkerName: new("go-continued"),
		Logger: slog.New(slog.NewJSONHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug})),
	})
	if err != nil {
		t.Fatal(err)
	}
	run, stop := context.WithCancel(t.Context())
	defer stop()
	worker.Handle("report", func(_ context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
		defer func() {
			stop()
			workhorse.WaitForUnregistered(t, worker)
		}()
		return nil, handler.ContinueAsNew("next")
	})
	if _, err := worker.RunOnce(run); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected the caller's cancellation, got %v", err)
	}
	assertWorkerFixtureAttemptOutcomes(t, t.Context(), pool, taskID, []string{"succeeded"})
	var successors int
	if err := pool.QueryRow(t.Context(), `SELECT count(*) FROM workhorse.task_continuation
		WHERE predecessor_task_id = $1`, taskID).Scan(&successors); err != nil || successors != 1 {
		t.Fatalf("expected one successor, got %d: %v", successors, err)
	}
	finished := jsonLogRecords(t, logs.String(), "workhorse.task.execution_finished")
	if len(finished) != 1 || finished[0]["workhorse.handler.outcome"] != "succeeded" || finished[0]["workhorse.task.id"] != taskID {
		t.Errorf("expected one successful execution: %v", finished)
	}
	if len(jsonLogRecords(t, logs.String(), "workhorse.task.completed")) != 0 {
		t.Error("the worker tried to complete the source again")
	}
	handlerSpans := 0
	for _, span := range exporter.GetSpans() {
		if span.Name == "workhorse.handler" {
			handlerSpans++
		}
	}
	if handlerSpans != 1 {
		t.Fatalf("expected one handler span, got %d", handlerSpans)
	}
	span := spanOfTask(t, exporter, "workhorse.handler", taskID)
	if spanAttribute(span, "workhorse.handler.outcome") != "succeeded" || span.Status.Code == codes.Error || len(recordedExceptionTypes(span)) != 0 {
		t.Fatalf("expected a successful handler span: %v %v %v", span.Attributes, span.Status, span.Events)
	}
}

func TestWorkerSwallowedContinuationReportsSuccess(t *testing.T) {
	ctx := t.Context()
	pool := outcomeTestPool(t, "swallowed-continuation")
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), "default")
	taskID, err := queue.Enqueue(ctx, "report", nil)
	if err != nil {
		t.Fatal(err)
	}
	var logs lockedBuffer
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue: "default", WorkerName: new("go-continued"),
		Logger: slog.New(slog.NewJSONHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug})),
	})
	if err != nil {
		t.Fatal(err)
	}
	worker.Handle("report", func(_ context.Context, _ any, handler *workhorse.HandlerContext) (any, error) {
		_ = handler.ContinueAsNew("next")
		return "ignored", nil
	})
	if _, err := worker.RunOnce(ctx); err != nil {
		t.Fatal(err)
	}
	for _, event := range []string{"workhorse.handler.signal_swallowed", "workhorse.task.execution_finished"} {
		records := jsonLogRecords(t, logs.String(), event)
		if len(records) != 1 || records[0]["workhorse.handler.outcome"] != "succeeded" || records[0]["workhorse.task.id"] != taskID || records[0]["workhorse.worker.id"] != worker.WorkerID() {
			t.Fatalf("%s: %v", event, records)
		}
	}
	if len(jsonLogRecords(t, logs.String(), "workhorse.task.completed")) != 0 {
		t.Fatal("the worker tried to complete the source again")
	}
}

// stdoutRecords returns each standard output line in text whose eventName is event.
func stdoutRecords(t *testing.T, text string, event string) []map[string]any {
	t.Helper()
	var records []map[string]any
	scanner := bufio.NewScanner(strings.NewReader(text))
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for scanner.Scan() {
		var record map[string]any
		if err := json.Unmarshal(scanner.Bytes(), &record); err != nil {
			t.Fatalf("a standard output line is not JSON: %v: %s", err, scanner.Text())
		}
		if record["eventName"] == event {
			records = append(records, record)
		}
	}
	return records
}

// [no logger] and [application queue]: a worker without WorkerOptions.Logger writes its records to
// standard output, also after slog.SetDefault, and writes nothing to slog.Default() (ADR 0131
// section 3.1). A Queue that a handler calls is not part of the worker, so its records do not go to
// standard output.
func TestWorkerLogWithoutALoggerGoesToStandardOutput(t *testing.T) {
	databaseURL := createConformanceDatabase(t, testDatabaseURL(t), "worker-log-standard-output")
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	t.Setenv("WORKHORSE_LOG_LEVEL", "debug")
	var stdout lockedBuffer
	t.Cleanup(workhorse.UseStdoutLogOutputForTest(&stdout))
	var defaultLogs lockedBuffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&defaultLogs, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(previous) })

	const queueName = "go-worker-log-standard-output"
	const workerName = "standard-output-worker"
	applicationQueue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName)
	taskID, err := applicationQueue.Enqueue(ctx, "outer", map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
		Queue:       queueName,
		WorkerName:  new(workerName),
		PollingOnly: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	workerID := worker.WorkerID()
	worker.Handle("outer", func(ctx context.Context, _ any, _ *workhorse.HandlerContext) (any, error) {
		_, err := applicationQueue.Enqueue(ctx, "inner", map[string]any{}, workhorse.EnqueueOptions{Queue: "go-elsewhere"})
		return nil, err
	})
	processed, err := worker.RunOnce(ctx)
	if err != nil || !processed {
		t.Fatalf("RunOnce = %t, %v", processed, err)
	}

	text := stdout.String()
	finished := stdoutRecords(t, text, "workhorse.task.execution_finished")
	if len(finished) != 1 {
		t.Fatalf("standard output has %d execution records:\n%s", len(finished), text)
	}
	attributes := finished[0]["attributes"].(map[string]any)
	if attributes["workhorse.task.id"] != taskID || attributes["workhorse.queue.name"] != queueName ||
		attributes["workhorse.worker.id"] != workerID || attributes["workhorse.handler.outcome"] != "succeeded" {
		t.Fatalf("execution record = %v", finished[0])
	}
	if len(stdoutRecords(t, text, "workhorse.task.completed")) != 1 {
		t.Fatalf("no debug completion record on standard output:\n%s", text)
	}
	if enqueued := stdoutRecords(t, text, "workhorse.task.enqueued"); len(enqueued) != 0 {
		t.Fatalf("the application queue wrote to standard output: %v", enqueued)
	}
	if logs := defaultLogs.String(); logs != "" {
		t.Fatalf("the worker wrote to slog.Default():\n%s", logs)
	}
}
