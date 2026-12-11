package workhorse

import (
	"context"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	otelmetric "go.opentelemetry.io/otel/metric"
	metricnoop "go.opentelemetry.io/otel/metric/noop"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
)

// metricPoint is the sum and the count of the points of one series. A counter point has count 1.
type metricPoint struct {
	sum         float64
	count       uint64
	unit        string
	description string
}

// collectSeries returns each series of each instrument, keyed by the instrument name and then by
// the sorted attributes, as "key=value,key=value".
func collectSeries(t *testing.T, reader *sdkmetric.ManualReader) map[string]map[string]metricPoint {
	t.Helper()
	var collected metricdata.ResourceMetrics
	if err := reader.Collect(context.Background(), &collected); err != nil {
		t.Fatal(err)
	}
	series := map[string]map[string]metricPoint{}
	key := func(set attribute.Set) string {
		parts := make([]string, 0, set.Len())
		for _, value := range set.ToSlice() {
			parts = append(parts, fmt.Sprintf("%s=%s", value.Key, value.Value.String()))
		}
		sort.Strings(parts)
		return strings.Join(parts, ",")
	}
	add := func(instrument metricdata.Metrics, attributes string, sum float64, count uint64) {
		name := instrument.Name
		if series[name] == nil {
			series[name] = map[string]metricPoint{}
		}
		point := series[name][attributes]
		point.sum += sum
		point.count += count
		point.unit = instrument.Unit
		point.description = instrument.Description
		series[name][attributes] = point
	}
	for _, scope := range collected.ScopeMetrics {
		for _, instrument := range scope.Metrics {
			switch data := instrument.Data.(type) {
			case metricdata.Sum[int64]:
				for _, point := range data.DataPoints {
					add(instrument, key(point.Attributes), float64(point.Value), 1)
				}
			case metricdata.Sum[float64]:
				for _, point := range data.DataPoints {
					add(instrument, key(point.Attributes), point.Value, 1)
				}
			case metricdata.Histogram[float64]:
				for _, point := range data.DataPoints {
					add(instrument, key(point.Attributes), point.Sum, point.Count)
				}
			}
		}
	}
	return series
}

func maintenanceMetricWorker(t *testing.T, options WorkerOptions) (*Worker, *sdkmetric.ManualReader) {
	t.Helper()
	reader := lateRenewalMeter(t)
	worker, err := NewWorker(unconnectedPool(t), options)
	if err != nil {
		t.Fatal(err)
	}
	return worker, reader
}

func maintenanceRow(phase string, rows, durationMS int32, skipped bool, failure any) Row {
	return Row{
		rowPhaseField:        phase,
		rowRowsAffectedField: rows,
		rowDurationMSField:   durationMS,
		rowSkippedLockField:  skipped,
		rowErrorField:        failure,
	}
}

// SM-2107: the Go worker records the maintenance metrics of each phase with the names, units, and
// attributes of TypeScript. A tick phase has the loop tick. A routine phase has the loop
// background_routines, or statistics_rollup for a stat_ phase, as recordMaintenance in
// typescript/core/src/worker.ts labels it.
func TestMaintenancePassRecordsEachPhaseByLoop(t *testing.T) {
	worker, reader := maintenanceMetricWorker(t, WorkerOptions{WorkerID: "maintenance-metrics"})
	recovered := maintenanceRow("recover", 2, 7, false, nil)
	recovered[rowExpiredLeasesField] = int32(2)
	recovered[rowRetriedField] = int32(0)
	executor := &answeringExecutor{answers: []executorAnswer{
		{rows: []Row{
			maintenanceRow("promote", 0, 3, false, map[string]any{"code": "55P03", "message": "x"}),
			recovered,
			maintenanceRow("dispatch", 0, 1, true, nil),
		}},
		{rows: []Row{
			maintenanceRow("worker_registry", 4, 11, false, nil),
			maintenanceRow("stat_rollup", 5, 13, false, map[string]any{"code": "57014"}),
		}},
	}}
	if err := worker.runMaintenanceOn(context.Background(), executor); err != nil {
		t.Fatal(err)
	}

	series := collectSeries(t, reader)
	attributes := func(loop, phase string, skipped bool) string {
		return fmt.Sprintf(
			"workhorse.maintenance.loop=%s,workhorse.maintenance.phase=%s,workhorse.maintenance.skipped_lock=%t",
			loop, phase, skipped,
		)
	}
	type want struct {
		loop, phase      string
		skipped          bool
		rows, durationMS float64
		errors           float64
	}
	for _, phase := range []want{
		{"tick", "promote", false, 0, 3, 1},
		{"tick", "recover", false, 2, 7, 0},
		{"tick", "dispatch", true, 0, 1, 0},
		{"background_routines", "worker_registry", false, 4, 11, 0},
		{"statistics_rollup", "stat_rollup", false, 5, 13, 1},
	} {
		key := attributes(phase.loop, phase.phase, phase.skipped)
		if got := series["workhorse.maintenance.runs"][key]; got.sum != 1 || got.unit != "{run}" {
			t.Errorf("runs %s = %+v, want 1 {run}", key, got)
		}
		if got := series["workhorse.maintenance.rows"][key]; got.sum != phase.rows || got.unit != "{row}" {
			t.Errorf("rows %s = %+v, want %v {row}", key, got, phase.rows)
		}
		if got := series["workhorse.maintenance.duration"][key]; got.sum != phase.durationMS ||
			got.count != 1 || got.unit != "ms" {
			t.Errorf("duration %s = %+v, want one point of %v ms", key, got, phase.durationMS)
		}
		if got := series["workhorse.maintenance.errors"][key]; got.sum != phase.errors ||
			(phase.errors > 0 && got.unit != "{error}") {
			t.Errorf("errors %s = %+v, want %v {error}", key, got, phase.errors)
		}
	}
	if got := len(series["workhorse.maintenance.runs"]); got != 5 {
		t.Errorf("runs has %d series, want 5: %v", got, series["workhorse.maintenance.runs"])
	}
	if got := series["workhorse.leases.expired"][""].sum; got != 2 {
		t.Errorf("leases expired = %v, want 2", got)
	}
	assertContractInstruments(t, series, "workhorse.maintenance.runs", "workhorse.maintenance.rows",
		"workhorse.maintenance.duration", "workhorse.maintenance.errors")
}

// assertContractInstruments checks the unit and the description of each named instrument against
// api/telemetry.txt, which the TypeScript source generates.
func assertContractInstruments(t *testing.T, series map[string]map[string]metricPoint, names ...string) {
	t.Helper()
	contract, err := os.ReadFile(filepath.Join("..", "api", "telemetry.txt"))
	if err != nil {
		t.Fatal(err)
	}
	section := strings.SplitN(strings.SplitN(string(contract), "## Instruments", 2)[1], "## Spans", 2)[0]
	want := map[string][2]string{}
	for _, line := range strings.Split(section, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 4 || !strings.HasPrefix(fields[0], "workhorse.") {
			continue
		}
		want[fields[0]] = [2]string{fields[2], strings.Join(fields[3:], " ")}
	}
	for _, name := range names {
		points := series[name]
		if len(points) == 0 {
			t.Errorf("%s has no point", name)
			continue
		}
		for _, point := range points {
			if got := [2]string{point.unit, point.description}; got != want[name] {
				t.Errorf("%s unit and description = %q, want %q", name, got, want[name])
			}
		}
	}
}

// SM-2107: the drift of a loop is the time since the start of its last pass, minus its cadence.
// The first pass of a loop records no value, and the worker reads the clock once for each pass.
func TestMaintenancePassRecordsTheDriftOfEachLoop(t *testing.T) {
	worker, reader := maintenanceMetricWorker(t, WorkerOptions{
		WorkerID:                   "maintenance-drift",
		MaintenanceInterval:        time.Second,
		MaintenanceRoutineInterval: 2 * time.Second,
	})
	now := 10 * time.Second
	worker.routineClock = func() time.Duration { return now }
	pass := func(routines bool) {
		t.Helper()
		answers := []executorAnswer{{rows: []Row{maintenanceRow("promote", 0, 1, false, nil)}}}
		if routines {
			answers = append(answers, executorAnswer{})
		}
		if err := worker.runMaintenanceOn(context.Background(), &answeringExecutor{answers: answers}); err != nil {
			t.Fatal(err)
		}
	}

	pass(true)
	if got := collectSeries(t, reader)["workhorse.maintenance.drift"]; len(got) != 0 {
		t.Fatalf("the first pass records drift %v", got)
	}

	now += 1250 * time.Millisecond
	pass(false)
	drift := collectSeries(t, reader)["workhorse.maintenance.drift"]
	if got := drift["workhorse.maintenance.loop=tick"]; got.count != 1 || math.Abs(got.sum-250) > 1e-9 ||
		got.unit != "ms" {
		t.Fatalf("tick drift = %+v, want one point of 250 ms", got)
	}
	if got := drift["workhorse.maintenance.loop=background_routines"]; got.count != 0 {
		t.Fatalf("a pass before the routine cadence records routine drift %+v", got)
	}

	// 1,250 ms after the last tick and 2,500 ms after the last routine offer.
	now += 1250 * time.Millisecond
	pass(true)
	drift = collectSeries(t, reader)["workhorse.maintenance.drift"]
	if got := drift["workhorse.maintenance.loop=tick"]; got.count != 2 || math.Abs(got.sum-500) > 1e-9 {
		t.Fatalf("tick drift = %+v, want two points of 250 ms", got)
	}
	if got := drift["workhorse.maintenance.loop=background_routines"]; got.count != 1 ||
		math.Abs(got.sum-500) > 1e-9 {
		t.Fatalf("routine drift = %+v, want one point of 500 ms", got)
	}

	// A pass before the tick cadence records no tick drift, as in the SDKs that run a loop only
	// when it is due. The pass still runs the tick, so the next drift starts from it.
	now += 400 * time.Millisecond
	pass(false)
	drift = collectSeries(t, reader)["workhorse.maintenance.drift"]
	if got := drift["workhorse.maintenance.loop=tick"]; got.count != 2 || math.Abs(got.sum-500) > 1e-9 {
		t.Fatalf("tick drift = %+v, want no point for an early pass", got)
	}
	now += 1100 * time.Millisecond
	pass(false)
	drift = collectSeries(t, reader)["workhorse.maintenance.drift"]
	if got := drift["workhorse.maintenance.loop=tick"]; got.count != 3 || math.Abs(got.sum-600) > 1e-9 {
		t.Fatalf("tick drift = %+v, want a third point of 100 ms", got)
	}
	assertContractInstruments(t, collectSeries(t, reader), "workhorse.maintenance.drift")
}

// SM-2107: each occurrence that fire_due_schedules_v2 fires with a new task ID counts once, and its
// lag is the time from the planned occurrence to a clock reading after the statement. A replayed
// occurrence records nothing, and an occurrence after the reading records zero.
func TestMaintenancePassRecordsTheFiredSchedules(t *testing.T) {
	worker, reader := maintenanceMetricWorker(t, WorkerOptions{
		WorkerID:           "schedule-metrics",
		ScheduleNamespaces: []string{"billing"},
	})
	before := time.Now()
	executor := &answeringExecutor{answers: []executorAnswer{
		{rows: []Row{maintenanceRow("promote", 0, 1, false, nil)}},
		{rows: []Row{
			{
				rowNamespaceField:    "billing",
				rowScheduleNameField: "invoice",
				rowOccurrenceAtField: before.Add(-90 * time.Second),
				rowTaskIDField:       "4b1f2c0e-8f41-4a5c-9c1e-0d7a3c5b2e11",
			},
			{
				rowNamespaceField:    "billing",
				rowScheduleNameField: "invoice",
				rowOccurrenceAtField: before.Add(-30 * time.Second),
				rowTaskIDField:       nil,
			},
			{
				rowNamespaceField:    "billing",
				rowScheduleNameField: "reminder",
				rowOccurrenceAtField: before.Add(time.Hour),
				rowTaskIDField:       "7c2d9e41-1b6a-4f0e-8d3c-5a9b2e7f1c04",
			},
		}},
		{},
	}}
	if err := worker.runMaintenanceOn(context.Background(), executor); err != nil {
		t.Fatal(err)
	}
	elapsed := time.Since(before).Seconds()

	series := collectSeries(t, reader)
	invoice := "workhorse.schedule.name=invoice,workhorse.schedule.namespace=billing"
	reminder := "workhorse.schedule.name=reminder,workhorse.schedule.namespace=billing"
	fired := series["workhorse.schedule.fired"]
	if fired[invoice].sum != 1 || fired[reminder].sum != 1 || len(fired) != 2 || fired[invoice].unit != "{occurrence}" {
		t.Fatalf("schedule fired = %v, want one occurrence of each schedule", fired)
	}
	lag := series["workhorse.schedule.lag"]
	if got := lag[invoice]; got.count != 1 || got.sum < 90 || got.sum > 90+elapsed || got.unit != "s" {
		t.Fatalf("invoice lag = %+v, want one point of 90 s or a little more", got)
	}
	if got := lag[reminder]; got.count != 1 || got.sum != 0 {
		t.Fatalf("reminder lag = %+v, want one point of 0 s", got)
	}
	assertContractInstruments(t, series, "workhorse.schedule.fired", "workhorse.schedule.lag")
}

// meterFailingProvider gives instruments whose Add and Record panic, so each value fails after the
// worker built its instruments.
type meterFailingProvider struct{ metricnoop.MeterProvider }

func (meterFailingProvider) Meter(string, ...otelmetric.MeterOption) otelmetric.Meter {
	return meterFailingMeter{}
}

type meterFailingMeter struct{ metricnoop.Meter }

func (meterFailingMeter) Int64Counter(string, ...otelmetric.Int64CounterOption) (otelmetric.Int64Counter, error) {
	return meterFailingInt64Counter{}, nil
}

func (meterFailingMeter) Float64Counter(
	string,
	...otelmetric.Float64CounterOption,
) (otelmetric.Float64Counter, error) {
	return meterFailingFloat64Counter{}, nil
}

func (meterFailingMeter) Int64Histogram(
	string,
	...otelmetric.Int64HistogramOption,
) (otelmetric.Int64Histogram, error) {
	return meterFailingInt64Histogram{}, nil
}

func (meterFailingMeter) Float64Histogram(
	string,
	...otelmetric.Float64HistogramOption,
) (otelmetric.Float64Histogram, error) {
	return meterFailingFloat64Histogram{}, nil
}

type meterFailingInt64Counter struct{ metricnoop.Int64Counter }

func (meterFailingInt64Counter) Add(context.Context, int64, ...otelmetric.AddOption) {
	panic("the meter failed")
}

type meterFailingFloat64Counter struct{ metricnoop.Float64Counter }

func (meterFailingFloat64Counter) Add(context.Context, float64, ...otelmetric.AddOption) {
	panic("the meter failed")
}

type meterFailingInt64Histogram struct{ metricnoop.Int64Histogram }

func (meterFailingInt64Histogram) Record(context.Context, int64, ...otelmetric.RecordOption) {
	panic("the meter failed")
}

type meterFailingFloat64Histogram struct{ metricnoop.Float64Histogram }

func (meterFailingFloat64Histogram) Record(context.Context, float64, ...otelmetric.RecordOption) {
	panic("the meter failed")
}

// SM-2107: a meter that panics at each value does not stop the pass. The schedule firing and the
// routine statement still run, and the pass returns no error ("Metric failures").
func TestAPanickingMeterDoesNotStopTheMaintenancePass(t *testing.T) {
	previous := otel.GetMeterProvider()
	otel.SetMeterProvider(meterFailingProvider{})
	t.Cleanup(func() { otel.SetMeterProvider(previous) })
	worker, err := NewWorker(unconnectedPool(t), WorkerOptions{
		WorkerID:           "panicking-meter",
		ScheduleNamespaces: []string{"billing"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !worker.metrics.enabled {
		t.Fatal("the worker built no instrument")
	}
	now := time.Hour
	worker.routineClock = func() time.Duration { return now }
	pass := func() *answeringExecutor {
		recovered := maintenanceRow("recover", 1, 2, false, nil)
		recovered[rowExpiredLeasesField] = int32(1)
		recovered[rowRetriedField] = int32(1)
		return &answeringExecutor{answers: []executorAnswer{
			{rows: []Row{maintenanceRow("promote", 0, 1, false, map[string]any{"code": "55P03"}), recovered}},
			{rows: []Row{{
				rowNamespaceField:    "billing",
				rowScheduleNameField: "invoice",
				rowOccurrenceAtField: time.Now().Add(-time.Second),
				rowTaskIDField:       "4b1f2c0e-8f41-4a5c-9c1e-0d7a3c5b2e11",
			}}},
			{rows: []Row{maintenanceRow("stat_rollup", 1, 2, false, nil)}},
		}}
	}
	for range 2 {
		executor := pass()
		if err := worker.runMaintenanceOn(context.Background(), executor); err != nil {
			t.Fatal(err)
		}
		if len(executor.answers) != 0 {
			t.Fatalf("the pass sent %d fewer statements", len(executor.answers))
		}
		// The second pass records drift for both loops.
		now += time.Minute
	}
}

// SM-2107 review: as in TypeScript, the routine marker moves only after the routine statement
// succeeds. A RunOnce caller can call again after a failed routine statement. The next pass then
// offers the routines again, and the routine drift starts from the pass that succeeded.
func TestAFailedRoutineStatementKeepsTheRoutineMarker(t *testing.T) {
	worker, reader := maintenanceMetricWorker(t, WorkerOptions{
		WorkerID:                   "routine-marker",
		MaintenanceInterval:        time.Second,
		MaintenanceRoutineInterval: 2 * time.Second,
	})
	now := 10 * time.Second
	worker.routineClock = func() time.Duration { return now }
	tick := executorAnswer{rows: []Row{maintenanceRow("promote", 0, 1, false, nil)}}

	failed := &answeringExecutor{answers: []executorAnswer{tick, {err: errors.New("routine statement failed")}}}
	if err := worker.runMaintenanceOn(context.Background(), failed); err == nil {
		t.Fatal("the failed routine statement gave no error")
	}

	now += 1100 * time.Millisecond
	retried := &answeringExecutor{answers: []executorAnswer{tick, {}}}
	if err := worker.runMaintenanceOn(context.Background(), retried); err != nil {
		t.Fatal(err)
	}
	if len(retried.answers) != 0 {
		t.Fatalf("the pass after a failed routine statement did not offer the routines again (%d answers left)", len(retried.answers))
	}
	if got := collectSeries(t, reader)["workhorse.maintenance.drift"]["workhorse.maintenance.loop=background_routines"]; got.count != 0 {
		t.Fatalf("routine drift = %+v, want no point before a routine statement succeeds", got)
	}

	// 2,400 ms after the pass whose routine statement succeeded.
	now += 2400 * time.Millisecond
	if err := worker.runMaintenanceOn(context.Background(), &answeringExecutor{answers: []executorAnswer{tick, {}}}); err != nil {
		t.Fatal(err)
	}
	got := collectSeries(t, reader)["workhorse.maintenance.drift"]["workhorse.maintenance.loop=background_routines"]
	if got.count != 1 || math.Abs(got.sum-400) > 1e-9 {
		t.Fatalf("routine drift = %+v, want one point of 400 ms", got)
	}
}
