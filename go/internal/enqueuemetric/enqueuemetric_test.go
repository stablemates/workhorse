package enqueuemetric

import (
	"context"
	"testing"

	"go.opentelemetry.io/otel"
	otelmetric "go.opentelemetry.io/otel/metric"
	metricnoop "go.opentelemetry.io/otel/metric/noop"
)

type failingProvider struct {
	metricnoop.MeterProvider
	meter otelmetric.Meter
}

func (provider failingProvider) Meter(string, ...otelmetric.MeterOption) otelmetric.Meter {
	return provider.meter
}

type refusingMeter struct{ metricnoop.Meter }

func (refusingMeter) Int64Counter(name string, _ ...otelmetric.Int64CounterOption) (otelmetric.Int64Counter, error) {
	if name == outcomesName {
		panic("the meter failed")
	}
	return countingCounter{}, nil
}

type panickingMeter struct{ metricnoop.Meter }

func (panickingMeter) Int64Counter(string, ...otelmetric.Int64CounterOption) (otelmetric.Int64Counter, error) {
	return panickingCounter{}, nil
}

type panickingCounter struct{ metricnoop.Int64Counter }

func (panickingCounter) Add(context.Context, int64, ...otelmetric.AddOption) {
	panic("the meter failed")
}

var counted int

type countingCounter struct{ metricnoop.Int64Counter }

func (countingCounter) Add(context.Context, int64, ...otelmetric.AddOption) { counted++ }

// SM-2106: a meter that panics when it makes one counter or takes a value does not reach the
// caller. The other counter still gets its values.
func TestRecordDiscardsTheValuesOfAFailingMeter(t *testing.T) {
	previous := otel.GetMeterProvider()
	t.Cleanup(func() { otel.SetMeterProvider(previous) })
	results := []Result{
		{Queue: "default", TaskType: "send-email", Outcome: "accepted"},
		{Queue: "default", TaskType: "send-email", Outcome: "replayed"},
	}

	otel.SetMeterProvider(failingProvider{meter: panickingMeter{}})
	Record(context.Background(), results)

	counted = 0
	otel.SetMeterProvider(failingProvider{meter: refusingMeter{}})
	Record(context.Background(), results)
	if counted != 1 {
		t.Fatalf("workhorse.tasks.enqueued got %d values, want 1", counted)
	}
}
