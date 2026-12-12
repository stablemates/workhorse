package workhorse

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"reflect"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"github.com/stablemates/workhorse/go/internal/otelglobal"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	otelmetric "go.opentelemetry.io/otel/metric"
	"go.opentelemetry.io/otel/propagation"
	"go.opentelemetry.io/otel/trace"
)

type discardLogHandler struct{}

func (discardLogHandler) Enabled(context.Context, slog.Level) bool   { return false }
func (discardLogHandler) Handle(context.Context, slog.Record) error  { return nil }
func (handler discardLogHandler) WithAttrs([]slog.Attr) slog.Handler { return handler }
func (handler discardLogHandler) WithGroup(string) slog.Handler      { return handler }

// recoveringLogHandler runs the slog.Handler of the caller and drops a record if that handler
// panics. The worker logs on its execution, heartbeat, and maintenance goroutines, so a panic in
// the logger would otherwise end the process. It also must not change the settlement of an
// attempt, because the worker logs some records after PostgreSQL settled the attempt.
type recoveringLogHandler struct{ handler slog.Handler }

func newRecoveringLogger(logger *slog.Logger) *slog.Logger {
	if _, ok := logger.Handler().(recoveringLogHandler); ok {
		return logger
	}
	return slog.New(recoveringLogHandler{handler: logger.Handler()})
}

func (handler recoveringLogHandler) Enabled(ctx context.Context, level slog.Level) (enabled bool) {
	defer func() {
		if recover() != nil {
			enabled = false
		}
	}()
	return handler.handler.Enabled(ctx, level)
}

func (handler recoveringLogHandler) Handle(ctx context.Context, record slog.Record) (err error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			err = fmt.Errorf(logHandlerPanicFormat, recovered)
		}
	}()
	return handler.handler.Handle(ctx, record)
}

func (handler recoveringLogHandler) WithAttrs(attributes []slog.Attr) (derived slog.Handler) {
	defer func() {
		if recover() != nil {
			derived = handler
		}
	}()
	return recoveringLogHandler{handler: handler.handler.WithAttrs(attributes)}
}

func (handler recoveringLogHandler) WithGroup(name string) (derived slog.Handler) {
	defer func() {
		if recover() != nil {
			derived = handler
		}
	}()
	return recoveringLogHandler{handler: handler.handler.WithGroup(name)}
}

type workerMetrics struct {
	enabled           bool
	claimed           metricCounter[int64]
	completed         metricCounter[int64]
	failed            metricCounter[int64]
	retried           metricCounter[int64]
	expiredLeases     metricCounter[int64]
	claimDuration     metricHistogram[float64]
	handlerDuration   metricHistogram[float64]
	handlerRuntime    metricCounter[float64]
	handlerExecutions metricCounter[int64]
	batchSize         metricHistogram[int64]
	batchLinger       metricHistogram[float64]
	heartbeatFailures metricCounter[int64]
	// heartbeatRoundFailures counts the rounds that failed before PostgreSQL gave a verdict.
	heartbeatRoundFailures metricCounter[int64]
	// heartbeatLateRenewals counts the accepted renewals that found less than one interval left.
	heartbeatLateRenewals metricCounter[int64]
	// The maintenance and schedule instruments of TypeScript (SM-2107).
	maintenanceRuns     metricCounter[int64]
	maintenanceRows     metricCounter[int64]
	maintenanceDuration metricHistogram[float64]
	maintenanceErrors   metricCounter[int64]
	maintenanceDrift    metricHistogram[float64]
	schedulesFired      metricCounter[int64]
	scheduleLag         metricHistogram[float64]
}

const maxTraceContextBytes = 1_024

func injectTraceContext(ctx context.Context) map[string]string {
	carrier := propagation.MapCarrier{}
	propagation.TraceContext{}.Inject(ctx, carrier)
	if carrier[traceParentField] == emptyString {
		return nil
	}
	encoded, err := json.Marshal(carrier)
	if err != nil || len(encoded) > maxTraceContextBytes {
		return nil
	}
	return carrier
}

func newWorkerMetrics() *workerMetrics {
	provider := otel.GetMeterProvider()
	if otelglobal.NoMeterProvider(provider) {
		return &workerMetrics{}
	}
	int64Counter := func(name, description, unit string) metricCounter[int64] {
		return &lazyCounter[int64]{create: func() (metricCounter[int64], error) {
			return provider.Meter(telemetryInstrumentationName).Int64Counter(name, otelmetric.WithDescription(description), otelmetric.WithUnit(unit))
		}}
	}
	float64Counter := func(name, description, unit string) metricCounter[float64] {
		return &lazyCounter[float64]{create: func() (metricCounter[float64], error) {
			return provider.Meter(telemetryInstrumentationName).Float64Counter(name, otelmetric.WithDescription(description), otelmetric.WithUnit(unit))
		}}
	}
	int64Histogram := func(name, description, unit string) metricHistogram[int64] {
		return &lazyHistogram[int64]{create: func() (metricHistogram[int64], error) {
			return provider.Meter(telemetryInstrumentationName).Int64Histogram(name, otelmetric.WithDescription(description), otelmetric.WithUnit(unit))
		}}
	}
	float64Histogram := func(name, description, unit string) metricHistogram[float64] {
		return &lazyHistogram[float64]{create: func() (metricHistogram[float64], error) {
			return provider.Meter(telemetryInstrumentationName).Float64Histogram(name, otelmetric.WithDescription(description), otelmetric.WithUnit(unit))
		}}
	}
	return &workerMetrics{
		enabled:                true,
		claimed:                int64Counter(tasksClaimedInstrument, tasksClaimedDescription, telemetryTaskUnit),
		completed:              int64Counter(tasksCompletedInstrument, tasksCompletedDescription, telemetryTaskUnit),
		failed:                 int64Counter(tasksFailedInstrument, tasksFailedDescription, telemetryTaskUnit),
		retried:                int64Counter(tasksRetriedInstrument, tasksRetriedDescription, telemetryTaskUnit),
		expiredLeases:          int64Counter(expiredLeasesInstrument, expiredLeasesDescription, telemetryLeaseUnit),
		claimDuration:          float64Histogram(claimDurationInstrument, claimDurationDescription, telemetryMillisecondsUnit),
		handlerDuration:        float64Histogram(handlerDurationInstrument, handlerDurationDescription, telemetryMillisecondsUnit),
		handlerRuntime:         float64Counter(handlerRuntimeInstrument, handlerRuntimeDescription, telemetryMillisecondsUnit),
		handlerExecutions:      int64Counter(handlerExecutionsInstrument, handlerExecutionsDescription, telemetryExecutionUnit),
		batchSize:              int64Histogram(handlerBatchSizeInstrument, handlerBatchSizeDescription, telemetryTaskUnit),
		batchLinger:            float64Histogram(handlerBatchLingerInstrument, handlerBatchLingerDescription, telemetryMillisecondsUnit),
		heartbeatFailures:      int64Counter(heartbeatFailuresInstrument, heartbeatFailuresDescription, telemetryHeartbeatUnit),
		heartbeatRoundFailures: int64Counter(heartbeatRoundFailuresInstrument, heartbeatRoundFailuresDescription, telemetryRoundUnit),
		heartbeatLateRenewals:  int64Counter(heartbeatLateRenewalsInstrument, heartbeatLateRenewalsDescription, telemetryRenewalUnit),
		maintenanceRuns:        int64Counter(maintenanceRunsInstrument, maintenanceRunsDescription, telemetryRunUnit),
		maintenanceRows:        int64Counter(maintenanceRowsInstrument, maintenanceRowsDescription, telemetryRowUnit),
		maintenanceDuration:    float64Histogram(maintenanceDurationInstrument, maintenanceDurationDescription, telemetryMillisecondsUnit),
		maintenanceErrors:      int64Counter(maintenanceErrorsInstrument, maintenanceErrorsDescription, telemetryErrorUnit),
		maintenanceDrift:       float64Histogram(maintenanceDriftInstrument, maintenanceDriftDescription, telemetryMillisecondsUnit),
		schedulesFired:         int64Counter(schedulesFiredInstrument, schedulesFiredDescription, telemetryOccurrenceUnit),
		scheduleLag:            float64Histogram(scheduleLagInstrument, scheduleLagDescription, telemetrySecondsUnit),
	}
}

// maintenanceLoop is the workhorse.maintenance.loop of a phase. A tick phase has the loop tick. A
// routine phase has background_routines, or statistics_rollup for a stat_ phase, as
// recordMaintenance in typescript/core/src/worker.ts labels it.
func maintenanceLoop(operation, phase string) string {
	if operation == maintenanceTickOperation {
		return maintenanceTickOperation
	}
	if strings.HasPrefix(phase, maintenanceStatisticsPrefix) {
		return maintenanceStatisticsLoop
	}
	return maintenanceRoutinesOperation
}

// recordMaintenance records one phase result of tick_v1 or run_maintenance_v1: one run, its rows,
// its SQL-reported duration, and one error if the phase returned one. Each instrument has its own
// guard, so a meter that panics loses only that value.
func (metrics *workerMetrics) recordMaintenance(ctx context.Context, operation, phase string, skipped bool, row Row) {
	if !metrics.enabled {
		return
	}
	rowsAffected, _ := integer(row[rowRowsAffectedField])
	durationMS, _ := integer(row[rowDurationMSField])
	attributes := otelmetric.WithAttributes(
		attribute.String(maintenanceLoopAttribute, maintenanceLoop(operation, phase)),
		attribute.String(maintenancePhaseAttribute, phase),
		attribute.Bool(maintenanceSkippedLockAttr, skipped),
	)
	metrics.maintenanceRuns.Add(ctx, 1, attributes)
	metrics.maintenanceRows.Add(ctx, int64(rowsAffected), attributes)
	metrics.maintenanceDuration.Record(ctx, float64(durationMS), attributes)
	if row[rowErrorField] != nil {
		metrics.maintenanceErrors.Add(ctx, 1, attributes)
	}
}

// recordMaintenanceDrift records the delay of loop beyond its cadence: the time since the start of
// the last pass of the loop, minus the cadence. A loop without an earlier pass (last is 0) records
// nothing. The worker runs the tick on each pass, also on each RunOnce call. The other SDKs run a
// loop only when it is due, so a pass before the cadence records nothing here either.
func (metrics *workerMetrics) recordMaintenanceDrift(ctx context.Context, loop string, now, last, cadence time.Duration) {
	if !metrics.enabled || last == 0 || now-last < cadence {
		return
	}
	drift := now - last - cadence
	metrics.maintenanceDrift.Record(
		ctx,
		float64(drift)/float64(time.Millisecond),
		otelmetric.WithAttributes(attribute.String(maintenanceLoopAttribute, loop)),
	)
}

// recordScheduleFired counts one occurrence that fired with a new task ID, and records its lag: the
// time from the planned occurrence to now, never below zero.
func (metrics *workerMetrics) recordScheduleFired(ctx context.Context, namespace, name string, occurrence, now time.Time) {
	if !metrics.enabled {
		return
	}
	attributes := otelmetric.WithAttributes(
		attribute.String(scheduleNamespaceAttribute, namespace),
		attribute.String(scheduleNameAttribute, name),
	)
	metrics.schedulesFired.Add(ctx, 1, attributes)
	metrics.scheduleLag.Record(ctx, max(0, now.Sub(occurrence)).Seconds(), attributes)
}

// The meter and tracer providers belong to the caller. The worker records metrics and spans on its
// execution, dispatch, heartbeat, and maintenance goroutines, so a panic in a provider would end the
// process or leave a resource of the worker held. The recovering types below drop the measurement
// or the span operation instead, as recoveringLogHandler drops a log record.

// discardTelemetryPanic is deferred directly, so its recover stops a panic of the provider.
func discardTelemetryPanic() { _ = recover() }

type metricCounter[T int64 | float64] interface {
	Add(context.Context, T, ...otelmetric.AddOption)
}

type metricHistogram[T int64 | float64] interface {
	Record(context.Context, T, ...otelmetric.RecordOption)
}

func resolveInstrument[T any](cached *atomic.Pointer[T], create func() (T, error)) (T, error) {
	if existing := cached.Load(); existing != nil {
		return *existing, nil
	}
	instrument, err := create()
	if err == nil && !cached.CompareAndSwap(nil, &instrument) {
		return *cached.Load(), nil
	}
	return instrument, err
}

type lazyCounter[T int64 | float64] struct {
	cached atomic.Pointer[metricCounter[T]]
	create func() (metricCounter[T], error)
}

func (counter *lazyCounter[T]) Add(ctx context.Context, value T, options ...otelmetric.AddOption) {
	defer discardTelemetryPanic()
	if instrument, err := resolveInstrument(&counter.cached, counter.create); err == nil {
		instrument.Add(ctx, value, options...)
	}
}

type lazyHistogram[T int64 | float64] struct {
	cached atomic.Pointer[metricHistogram[T]]
	create func() (metricHistogram[T], error)
}

func (histogram *lazyHistogram[T]) Record(ctx context.Context, value T, options ...otelmetric.RecordOption) {
	defer discardTelemetryPanic()
	if instrument, err := resolveInstrument(&histogram.cached, histogram.create); err == nil {
		instrument.Record(ctx, value, options...)
	}
}

type recoveringSpan struct{ trace.Span }

func (span recoveringSpan) End(options ...trace.SpanEndOption) {
	defer discardTelemetryPanic()
	span.Span.End(options...)
}

func (span recoveringSpan) AddEvent(name string, options ...trace.EventOption) {
	defer discardTelemetryPanic()
	span.Span.AddEvent(name, options...)
}

func (span recoveringSpan) RecordError(err error, options ...trace.EventOption) {
	defer discardTelemetryPanic()
	span.Span.RecordError(err, options...)
}

func (span recoveringSpan) SetStatus(code codes.Code, description string) {
	defer discardTelemetryPanic()
	span.Span.SetStatus(code, description)
}

func (span recoveringSpan) SetAttributes(attributes ...attribute.KeyValue) {
	defer discardTelemetryPanic()
	span.Span.SetAttributes(attributes...)
}

// startWorkerSpan starts a span of the worker. If the provider panics, it returns ctx and a span
// that records nothing, so the caller's span is not ended.
func startWorkerSpan(
	ctx context.Context,
	name string,
	options ...trace.SpanStartOption,
) (started context.Context, span trace.Span) {
	defer func() {
		if recover() != nil {
			started, span = ctx, trace.SpanFromContext(context.Background())
		}
	}()
	started, span = otel.Tracer(telemetryInstrumentationName).Start(ctx, name, options...)
	return started, recoveringSpan{span}
}

func taskMetricOptions(task ClaimedTask) otelmetric.MeasurementOption {
	return otelmetric.WithAttributes(
		attribute.String(queueNameAttribute, task.Queue),
		attribute.String(taskTypeAttribute, task.Type),
	)
}

func (metrics *workerMetrics) recordHandler(
	ctx context.Context,
	task ClaimedTask,
	outcome handlerOutcome,
	duration time.Duration,
) {
	if !metrics.enabled {
		return
	}
	durationMS := float64(duration) / float64(time.Millisecond)
	attributes := otelmetric.WithAttributes(
		attribute.String(queueNameAttribute, task.Queue),
		attribute.String(taskTypeAttribute, task.Type),
		attribute.String(handlerOutcomeAttribute, string(outcome)),
	)
	// An attempt without an outcome has a duration, but TypeScript does not count it as an
	// execution.
	if outcome != handlerOutcomeUnknown {
		metrics.handlerExecutions.Add(ctx, 1, attributes)
	}
	metrics.handlerDuration.Record(ctx, durationMS, attributes)
	metrics.handlerRuntime.Add(ctx, durationMS, taskMetricOptions(task))
}

type handlerOutcome string

const (
	handlerOutcomeCanceled         handlerOutcome = telemetryCanceledValue
	handlerOutcomeDeadlineExceeded handlerOutcome = workerFailureDeadline
	handlerOutcomeFailed           handlerOutcome = workerFailureFailed
	handlerOutcomeLeaseLost        handlerOutcome = telemetryLeaseLostValue
	handlerOutcomeReleased         handlerOutcome = telemetryReleasedValue
	handlerOutcomeRetry            handlerOutcome = telemetryRetryValue
	handlerOutcomeSucceeded        handlerOutcome = telemetrySucceededValue
	handlerOutcomeSuspended        handlerOutcome = telemetrySuspendedValue
	handlerOutcomeTimeout          handlerOutcome = telemetryTimeoutValue
	handlerOutcomeUnknown          handlerOutcome = telemetryUnknownValue
)

// handlerSpanOutcomeKey marks the context of a handler span. Its value holds the handler span
// outcome that a settlement set, as TypeScript sets it with span.setAttribute.
type handlerSpanOutcomeKey struct{}

// setHandlerSpanOutcome sets the workhorse.handler.outcome of the handler span on ctx. A fail_v1
// or release_owned_v1 answer sets the status that PostgreSQL returned, such as ready or released,
// and a reconciliation sets the cause that it settled.
func setHandlerSpanOutcome(ctx context.Context, outcome string) {
	if holder, ok := ctx.Value(handlerSpanOutcomeKey{}).(*atomic.Pointer[string]); ok {
		holder.Store(&outcome)
	}
}

// handlerSpanOutcome is the workhorse.handler.outcome of the handler span on ctx: the value a
// settlement set, or else the span name of outcome. As in TypeScript, a lost lease is stale and an
// attempt timeout is timeout_exceeded on the span.
func handlerSpanOutcome(ctx context.Context, outcome handlerOutcome) string {
	if holder, ok := ctx.Value(handlerSpanOutcomeKey{}).(*atomic.Pointer[string]); ok {
		if set := holder.Load(); set != nil {
			return *set
		}
	}
	switch outcome {
	case handlerOutcomeLeaseLost:
		return workerFailureStale
	case handlerOutcomeTimeout:
		return workerFailureTimeout
	default:
		return string(outcome)
	}
}

func startHandlerSpan(ctx context.Context, task ClaimedTask) (context.Context, trace.Span) {
	if otelglobal.NoTracerProvider(otel.GetTracerProvider()) {
		// A span that records nothing. finishHandlerSpan sets attributes on the handler span and
		// ends it, so it must not get the span of the caller.
		return ctx, trace.SpanFromContext(context.Background())
	}
	parent := context.WithValue(
		extractTraceContext(ctx, task.TraceContext),
		handlerSpanOutcomeKey{},
		new(atomic.Pointer[string]),
	)
	return startWorkerSpan(
		parent,
		handlerSpanName,
		trace.WithSpanKind(trace.SpanKindConsumer),
		trace.WithAttributes(
			attribute.String(queueNameAttribute, task.Queue),
			attribute.String(taskIDAttribute, task.ID),
			attribute.String(taskTypeAttribute, task.Type),
			attribute.Int(taskAttemptAttribute, task.Attempt),
		),
	)
}

// startRetrySpan starts the workhorse.retry span of one settlement, as a child of the span on ctx,
// and returns ctx with the retry span active. It carries the task attributes of the TypeScript span.
// The caller sets workhorse.retry.outcome.
func startRetrySpan(ctx context.Context, task ClaimedTask) (context.Context, trace.Span) {
	if otelglobal.NoTracerProvider(otel.GetTracerProvider()) {
		// A span that records nothing, so End cannot end the caller's span.
		return ctx, trace.SpanFromContext(context.Background())
	}
	return startWorkerSpan(
		ctx,
		retrySpanName,
		trace.WithAttributes(
			attribute.String(taskIDAttribute, task.ID),
			attribute.String(taskTypeAttribute, task.Type),
			attribute.Int(taskAttemptAttribute, task.Attempt),
		),
	)
}

// extractTraceContext returns ctx with the task's stored trace context as its span parent. A task
// descends only from the trace its enqueue stored, so any span context on ctx is replaced, and a
// task without a stored context starts a new trace. Cancellation and values on ctx still reach the
// handler.
func extractTraceContext(ctx context.Context, stored any) context.Context {
	ctx = trace.ContextWithSpanContext(ctx, trace.SpanContext{})
	carrier := propagation.MapCarrier{}
	switch value := stored.(type) {
	case map[string]any:
		for _, key := range []string{traceParentField, traceStateField} {
			if field, ok := value[key].(string); ok {
				carrier[key] = field
			}
		}
	case map[string]string:
		for _, key := range []string{traceParentField, traceStateField} {
			if field := value[key]; field != emptyString {
				carrier[key] = field
			}
		}
	case []byte:
		_ = json.Unmarshal(value, &carrier)
	case string:
		_ = json.Unmarshal([]byte(value), &carrier)
	}
	if carrier[traceParentField] == emptyString {
		return ctx
	}
	return extractWithPropagator(ctx, carrier)
}

// extractWithPropagator runs the propagator of the caller. If it panics, the task starts a new trace.
func extractWithPropagator(ctx context.Context, carrier propagation.MapCarrier) (extracted context.Context) {
	defer func() {
		if recover() != nil {
			extracted = ctx
		}
	}()
	return otel.GetTextMapPropagator().Extract(ctx, carrier)
}

func finishHandlerSpan(ctx context.Context, span trace.Span, outcome handlerOutcome, err error) {
	span.SetAttributes(attribute.String(handlerOutcomeAttribute, handlerSpanOutcome(ctx, outcome)))
	if err != nil {
		recordSpanError(span, spanErrorType(err))
	}
	span.End()
}

// recordSpanError gives span the error status and an exception event with only the type of the
// error. An error can hold any text, also a value of a task, so the event has no message and the
// status has no description. The Python, Ruby, JVM, and .NET workers write the same fields
// (SM-2116).
func recordSpanError(span trace.Span, errorType string) {
	span.AddEvent(exceptionEventName, trace.WithAttributes(
		attribute.String(exceptionTypeAttribute, errorType),
		attribute.Bool(exceptionEscapedAttribute, false),
	))
	span.SetStatus(codes.Error, emptyString)
}

// spanErrorType returns the exception.type that the RecordError of OpenTelemetry gives err, so a
// trace query on the type finds the same values as before.
func spanErrorType(err error) string {
	value := reflect.TypeOf(err)
	if value == nil {
		return emptyString
	}
	if value.PkgPath() == emptyString && value.Name() == emptyString {
		return value.String()
	}
	return value.PkgPath() + errorTypePathSeparator + value.Name()
}

// handlerSpanErrorType returns the exception.type of a handler error. A task that redacts its error
// details gives RedactedTaskError, as in the Python worker.
func handlerSpanErrorType(err error, redact bool) string {
	if redact {
		return redactedHandlerErrorNameValue
	}
	return spanErrorType(err)
}

func taskLogAttributes(task ClaimedTask, workerID string) []any {
	return []any{
		slog.String(taskIDAttribute, task.ID),
		slog.String(taskTypeAttribute, task.Type),
		slog.Int(taskAttemptAttribute, task.Attempt),
		slog.String(queueNameAttribute, task.Queue),
		slog.String(workerIDAttribute, workerID),
	}
}

// logWorkerEvent emits one structured worker event. Attributes are built lazily so the
// default discard logger costs no allocation on the per-task path.
func logWorkerEvent(
	ctx context.Context,
	logger *slog.Logger,
	level slog.Level,
	event string,
	message string,
	attributes func() []any,
) {
	if !logger.Enabled(ctx, level) {
		return
	}
	built := attributes()
	values := make([]any, 0, len(built)+1)
	values = append(values, slog.String(eventNameAttribute, event))
	values = append(values, built...)
	logger.Log(ctx, level, message, values...)
}

// discardLogger is the logger of a queue or an operator client without WithLogger.
var discardLogger = slog.New(slog.DiscardHandler)

// sdkLogger returns the logger of a queue or an operator client. A nil logger writes no record, as
// a queue without a logger in the other SDKs. The result drops a record whose handler panics, so a
// logger cannot change the result of an operation.
func sdkLogger(logger *slog.Logger) *slog.Logger {
	if logger == nil {
		return discardLogger
	}
	return newRecoveringLogger(logger)
}

// workerQueueAttributes returns the worker identity and the complete configured queue array that
// the TypeScript life-cycle records carry.
func (worker *Worker) workerQueueAttributes() []any {
	return []any{
		slog.Any(workerQueuesAttribute, slices.Clone(worker.queues)),
		slog.String(workerIDAttribute, worker.workerID),
	}
}
