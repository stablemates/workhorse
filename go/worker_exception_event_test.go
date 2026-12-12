package workhorse_test

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	workhorse "github.com/stablemates/workhorse/go"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
)

// exceptionEventAttributes returns the attributes of each exception event of span.
func exceptionEventAttributes(span tracetest.SpanStub) []map[string]any {
	var events []map[string]any
	for _, event := range span.Events {
		if event.Name != "exception" {
			continue
		}
		fields := make(map[string]any, len(event.Attributes))
		for _, value := range event.Attributes {
			fields[string(value.Key)] = value.Value.AsInterface()
		}
		events = append(events, fields)
	}
	return events
}

// An error can hold any text, also a value of a task. Thus each exception event of the Go worker
// carries only exception.type and exception.escaped, and the span status has no description, as in
// the Python, Ruby, JVM, and .NET SDKs (SM-2116). The handler error and the error of a failed
// fail_v2 write both hold the secret, and neither a span event nor a span status may hold it. A task
// whose contract has a sensitive payload key redacts its error details, so its handler error gives
// the type RedactedTaskError, as in the other SDKs.
func TestTheExceptionEventsHoldOnlyTheErrorType(t *testing.T) {
	const secret = "exception-event-secret"
	exporter := installSpanExporter(t)
	pool := outcomeTestPool(t, "exception-event-fields")
	ctx := context.Background()
	if _, err := pool.Exec(ctx, `
		CREATE OR REPLACE FUNCTION workhorse.fail_v2(
		  p_task_id uuid, p_worker_id text, p_fence_token bigint, p_error jsonb,
		  p_retry_delay_ms integer DEFAULT NULL
		) RETURNS text LANGUAGE plpgsql AS $body$
		BEGIN RAISE EXCEPTION 'injected failure write `+secret+`'; END $body$`); err != nil {
		t.Fatal(err)
	}
	for _, testCase := range []struct {
		name, handlerType string
		redact            bool
	}{
		{name: "plain", handlerType: "*errors.errorString"},
		{name: "redacted", handlerType: "RedactedTaskError", redact: true},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			queueName := "go-exception-event-" + testCase.name
			queue := workhorse.NewQueue(workhorse.NewPGXExecutor(pool), queueName)
			payload := map[string]any{}
			if testCase.redact {
				syncChildContract(t, queue, queueName, "v1", map[string]workhorse.TaskContractVersion{
					"v1": {PayloadSchema: true, SensitivePayloadKeys: []string{"secret"}},
				})
				payload["secret"] = secret
			}
			taskID, err := queue.Enqueue(ctx, queueName, payload)
			if err != nil {
				t.Fatal(err)
			}
			worker, err := workhorse.NewWorker(pool, workhorse.WorkerOptions{
				Queue: queueName, WorkerName: new(queueName), PollingOnly: true, DisableRegistry: true,
				MaintenanceInterval: time.Hour, LeaseDuration: 10 * time.Second, HeartbeatInterval: 5 * time.Second,
			})
			if err != nil {
				t.Fatal(err)
			}
			worker.Handle(queueName, func(context.Context, any, *workhorse.HandlerContext) (any, error) {
				return nil, errors.New("the handler failed " + secret)
			})
			runContext, stop := context.WithTimeout(ctx, 30*time.Second)
			defer stop()
			// The failed write is an error of the run.
			if _, err := worker.RunOnce(runContext); err == nil || !strings.Contains(err.Error(), secret) {
				t.Fatalf("RunOnce() error = %v, want the failed fail_v2 write", err)
			}
			checkExceptionEvents(t, exporter, taskID, secret, testCase.handlerType)
		})
	}
}

// checkExceptionEvents checks the handler and retry spans of taskID. The handler span records the
// handler error first and the error of the write second.
func checkExceptionEvents(t *testing.T, exporter *tracetest.InMemoryExporter, taskID, secret, handlerType string) {
	t.Helper()
	handler := spanOfTask(t, exporter, "workhorse.handler", taskID)
	retry := spanOfTask(t, exporter, "workhorse.retry", taskID)
	for _, check := range []struct {
		span  tracetest.SpanStub
		types []string
	}{
		{handler, []string{handlerType, "*pgconn.PgError"}},
		{retry, []string{"*pgconn.PgError"}},
	} {
		events := exceptionEventAttributes(check.span)
		if len(events) != len(check.types) {
			t.Fatalf("the %s span has the exception events %v, want the types %v", check.span.Name, events, check.types)
		}
		for index, event := range events {
			want := map[string]any{"exception.type": check.types[index], "exception.escaped": false}
			if len(event) != len(want) || event["exception.type"] != want["exception.type"] ||
				event["exception.escaped"] != want["exception.escaped"] {
				t.Errorf("the %s span has the exception event %v, want %v", check.span.Name, event, want)
			}
		}
		if check.span.Status.Code != codes.Error || check.span.Status.Description != "" {
			t.Errorf("the %s span has the status %v %q, want an error without a description",
				check.span.Name, check.span.Status.Code, check.span.Status.Description)
		}
		for _, value := range check.span.Attributes {
			if strings.Contains(value.Value.String(), secret) {
				t.Errorf("the %s span attribute %s holds the error text", check.span.Name, value.Key)
			}
		}
	}
}
