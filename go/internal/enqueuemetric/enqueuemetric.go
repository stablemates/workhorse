// Package enqueuemetric counts the enqueue_many_v1 results of the queue.
//
// It follows the cancellationmetric package. A worker binds its instruments when it is
// constructed. A queue has no such moment that every caller passes before it registers a meter
// provider. Thus Record reads the global meter provider on each call, once for each batch.
package enqueuemetric

import (
	"context"

	"github.com/stablemates/workhorse/go/internal/otelglobal"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	otelmetric "go.opentelemetry.io/otel/metric"
)

const (
	instrumentationName = "github.com/stablemates/workhorse/go"
	enqueuedName        = "workhorse.tasks.enqueued"
	enqueuedDescription = "Tasks accepted for durable execution"
	enqueuedUnit        = "{task}"
	outcomesName        = "workhorse.tasks.enqueue.outcomes"
	outcomesDescription = "Enqueue requests by PostgreSQL acceptance outcome"
	outcomesUnit        = "{request}"
	queueNameAttribute  = "workhorse.queue.name"
	taskTypeAttribute   = "workhorse.task.type"
	outcomeAttribute    = "workhorse.enqueue.outcome"
	acceptedOutcome     = "accepted"
)

// Result is one request of a batch and the outcome that PostgreSQL returned for it.
type Result struct {
	Queue    string
	TaskType string
	Outcome  string
}

// Record counts each result in workhorse.tasks.enqueue.outcomes, by queue and outcome, and each
// accepted result in workhorse.tasks.enqueued, by queue and task type, as TypeScript does. The
// provider belongs to the caller. If it panics or refuses an instrument, those counts are lost and
// the enqueue result does not change. Each value has its own guard, so the other values still count.
func Record(ctx context.Context, results []Result) {
	if len(results) == 0 {
		return
	}
	outcomes, enqueued := instruments()
	for _, result := range results {
		if outcomes != nil {
			add(ctx, outcomes, attribute.String(queueNameAttribute, result.Queue),
				attribute.String(outcomeAttribute, result.Outcome))
		}
		if enqueued != nil && result.Outcome == acceptedOutcome {
			add(ctx, enqueued, attribute.String(queueNameAttribute, result.Queue),
				attribute.String(taskTypeAttribute, result.TaskType))
		}
	}
}

// instruments returns the two counters of the global meter provider. A counter is nil if the
// process registered no meter provider, or if the provider panics or refuses it.
func instruments() (outcomes, enqueued otelmetric.Int64Counter) {
	defer func() { _ = recover() }()
	provider := otel.GetMeterProvider()
	// If the process registered no meter provider, Record builds no instrument.
	if otelglobal.NoMeterProvider(provider) {
		return nil, nil
	}
	meter := provider.Meter(instrumentationName)
	outcomes = counter(meter, outcomesName, outcomesDescription, outcomesUnit)
	enqueued = counter(meter, enqueuedName, enqueuedDescription, enqueuedUnit)
	return outcomes, enqueued
}

func counter(meter otelmetric.Meter, name, description, unit string) (instrument otelmetric.Int64Counter) {
	defer func() {
		if recover() != nil {
			instrument = nil
		}
	}()
	instrument, err := meter.Int64Counter(name, otelmetric.WithDescription(description), otelmetric.WithUnit(unit))
	if err != nil {
		return nil
	}
	return instrument
}

func add(ctx context.Context, counter otelmetric.Int64Counter, attributes ...attribute.KeyValue) {
	defer func() { _ = recover() }()
	counter.Add(ctx, 1, otelmetric.WithAttributes(attributes...))
}
