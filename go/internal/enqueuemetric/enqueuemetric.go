// Package enqueuemetric counts the enqueue_many_v1 results of the queue.
//
// It follows the cancellationmetric package. A worker selects its provider when it is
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
	provider := otel.GetMeterProvider()
	if otelglobal.NoMeterProvider(provider) {
		return
	}
	outcomes := counter{name: outcomesName, description: outcomesDescription, unit: outcomesUnit}
	enqueued := counter{name: enqueuedName, description: enqueuedDescription, unit: enqueuedUnit}
	for _, result := range results {
		outcomes.add(ctx, provider, attribute.String(queueNameAttribute, result.Queue),
			attribute.String(outcomeAttribute, result.Outcome))
		if result.Outcome == acceptedOutcome {
			enqueued.add(ctx, provider, attribute.String(queueNameAttribute, result.Queue),
				attribute.String(taskTypeAttribute, result.TaskType))
		}
	}
}

type counter struct {
	name, description, unit string
	instrument              otelmetric.Int64Counter
}

func (counter *counter) add(ctx context.Context, provider otelmetric.MeterProvider, attributes ...attribute.KeyValue) {
	defer func() { _ = recover() }()
	if counter.instrument == nil {
		instrument, err := provider.Meter(instrumentationName).Int64Counter(counter.name,
			otelmetric.WithDescription(counter.description), otelmetric.WithUnit(counter.unit))
		if err != nil {
			return
		}
		counter.instrument = instrument
	}
	counter.instrument.Add(ctx, 1, otelmetric.WithAttributes(attributes...))
}
