package workhorse_test

import (
	"context"
	"maps"
	"sort"
	"strings"
	"testing"

	workhorse "github.com/stablemates/workhorse/go"
	"go.opentelemetry.io/otel"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
)

// enqueueCounts returns the value of the counter name for each set of attributes, as
// "key=value,key=value". It also checks the unit and the description against TypeScript.
func enqueueCounts(t *testing.T, reader *sdkmetric.ManualReader, name, unit, description string) map[string]int64 {
	t.Helper()
	var collected metricdata.ResourceMetrics
	if err := reader.Collect(context.Background(), &collected); err != nil {
		t.Fatal(err)
	}
	counts := map[string]int64{}
	for _, scope := range collected.ScopeMetrics {
		for _, instrument := range scope.Metrics {
			if instrument.Name != name {
				continue
			}
			if instrument.Unit != unit || instrument.Description != description {
				t.Errorf("%s: unit = %q, description = %q", name, instrument.Unit, instrument.Description)
			}
			data, ok := instrument.Data.(metricdata.Sum[int64])
			if !ok || !data.IsMonotonic {
				t.Fatalf("%s data = %T, want a monotonic int64 sum", name, instrument.Data)
			}
			for _, point := range data.DataPoints {
				parts := []string{}
				for _, value := range point.Attributes.ToSlice() {
					parts = append(parts, string(value.Key)+"="+value.Value.String())
				}
				sort.Strings(parts)
				counts[strings.Join(parts, ",")] += point.Value
			}
		}
	}
	return counts
}

// SM-2106: the queue counts each enqueue_many_v1 result by queue and outcome, and each accepted
// request by queue and task type, as TypeScript and the JVM do. The meter provider is registered
// after the queue is constructed, so the queue reads it on use.
func TestQueueEnqueueCountsEachOutcome(t *testing.T) {
	ctx, queue := cancellationQueue(t, "go-enqueue-metric")
	reader := installMetricReader(t)

	idempotency := workhorse.EnqueueOptions{Idempotency: &workhorse.Idempotency{Key: "order-1", TTLMS: 60_000}}
	debounce := workhorse.EnqueueOptions{Queue: "typing", Debounce: &workhorse.Debounce{
		Key: "typing", WindowMS: 60_000, Schedule: workhorse.DebounceReset,
	}}
	throttle := workhorse.EnqueueOptions{Throttle: &workhorse.Throttle{Key: "rate", WindowMS: 60_000}}
	incompatible := workhorse.EnqueueOptions{
		Idempotency: &workhorse.Idempotency{Key: "incompatible", Scope: "debounce", TTLMS: 60_000},
	}
	rejected := workhorse.EnqueueOptions{Debounce: &workhorse.Debounce{
		Key: "incompatible", Scope: "debounce", WindowMS: 60_000, Schedule: workhorse.DebounceReset,
	}}
	for _, request := range []struct {
		taskType string
		options  workhorse.EnqueueOptions
	}{
		{"send-email", idempotency}, {"send-email", idempotency},
		{"debounce", debounce}, {"debounce", debounce},
		{"throttle", throttle}, {"throttle", throttle},
		{"incompatible", incompatible}, {"incompatible", rejected},
	} {
		if _, err := queue.EnqueueWithResult(ctx, request.taskType, nil, request.options); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := queue.EnqueueMany(ctx, []workhorse.EnqueueRequest{{Type: "batch"}, {Type: "batch"}}); err != nil {
		t.Fatal(err)
	}
	// An empty queue name goes to the default queue, and the counters name that queue.
	if _, err := queue.EnqueueWithResult(ctx, "empty.queue", nil, workhorse.EnqueueOptions{Queue: ""}); err != nil {
		t.Fatal(err)
	}

	queueName := "go-enqueue-metric"
	outcomes := enqueueCounts(t, reader, "workhorse.tasks.enqueue.outcomes", "{request}",
		"Enqueue requests by PostgreSQL acceptance outcome")
	wantOutcomes := map[string]int64{
		"workhorse.enqueue.outcome=accepted,workhorse.queue.name=" + queueName:        6,
		"workhorse.enqueue.outcome=replayed,workhorse.queue.name=" + queueName:        1,
		"workhorse.enqueue.outcome=coalesced,workhorse.queue.name=" + queueName:       1,
		"workhorse.enqueue.outcome=non_replaceable,workhorse.queue.name=" + queueName: 1,
		"workhorse.enqueue.outcome=accepted,workhorse.queue.name=typing":              1,
		"workhorse.enqueue.outcome=replaced,workhorse.queue.name=typing":              1,
	}
	if !maps.Equal(outcomes, wantOutcomes) {
		t.Fatalf("workhorse.tasks.enqueue.outcomes = %v, want %v", outcomes, wantOutcomes)
	}
	enqueued := enqueueCounts(t, reader, "workhorse.tasks.enqueued", "{task}", "Tasks accepted for durable execution")
	wantEnqueued := map[string]int64{
		"workhorse.queue.name=" + queueName + ",workhorse.task.type=send-email":   1,
		"workhorse.queue.name=typing,workhorse.task.type=debounce":                1,
		"workhorse.queue.name=" + queueName + ",workhorse.task.type=throttle":     1,
		"workhorse.queue.name=" + queueName + ",workhorse.task.type=incompatible": 1,
		"workhorse.queue.name=" + queueName + ",workhorse.task.type=batch":        2,
		"workhorse.queue.name=" + queueName + ",workhorse.task.type=empty.queue":  1,
	}
	if !maps.Equal(enqueued, wantEnqueued) {
		t.Fatalf("workhorse.tasks.enqueued = %v, want %v", enqueued, wantEnqueued)
	}
}

// SM-2106: a meter that panics at each value does not change the result of an enqueue.
func TestQueueEnqueueKeepsItsResultWhenTheMeterPanics(t *testing.T) {
	ctx, queue := cancellationQueue(t, "go-enqueue-metric-panic")
	previous := otel.GetMeterProvider()
	otel.SetMeterProvider(panickingMeterProvider{})
	t.Cleanup(func() { otel.SetMeterProvider(previous) })

	result, err := queue.EnqueueWithResult(ctx, "send-email", nil)
	if err != nil {
		t.Fatal(err)
	}
	if result.Outcome != workhorse.EnqueueAccepted || result.TaskID == "" {
		t.Fatalf("result = %+v, want an accepted task", result)
	}
}
