//! The worker's metrics and handler span.
//!
//! Logs and the span go through `tracing`. Without a `tracing` subscriber, a worker record goes to
//! standard output instead (`crate::stdout_log`). With the `opentelemetry` feature, metrics go to
//! the global meter provider and the span continues the trace stored with the task.
use crate::worker::ClaimedTask;

/// Writes one log record through `tracing` at `$level` (`trace`, `debug`, `info`, `warn`, or
/// `error`). The other arguments are the arguments of that `tracing` macro.
///
/// A `tracing` subscriber can panic. This macro stops that panic, so a failing subscriber never
/// changes the result of a queue, admin, dashboard, or worker operation, and never stops a handler.
/// Each record of a `Queue`, `Admin`, or dashboard goes through this macro. A worker record goes
/// through `crate::stdout_log::worker_log!`, which also writes to standard output (ADR 0131).
macro_rules! log_event {
    ($level:ident, $($arguments:tt)+) => {
        $crate::telemetry::contain(|| ::tracing::$level!($($arguments)+))
    };
}
pub(crate) use log_event;

/// Runs `step` and discards a panic from it. The payload of that panic can also panic when it
/// drops. The SDK drops the payload inside a second guard, and leaks only the payload of that
/// second panic. Thus a meter that panics on each value does not keep each payload in memory.
pub(crate) fn contain(step: impl FnOnce()) {
    if let Err(payload) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(step)) {
        let dropped = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || drop(payload)));
        if let Err(again) = dropped {
            std::mem::forget(again);
        }
    }
}

#[derive(Clone, Copy)]
pub(crate) enum Counter {
    Claimed,
    Completed,
    Failed,
    Retried,
    LeasesExpired,
    HandlerExecutions,
    HeartbeatFailures,
    HeartbeatRoundFailures,
    HeartbeatLateRenewals,
    MaintenanceRuns,
    MaintenanceRows,
    MaintenanceErrors,
    SchedulesFired,
    /// A millisecond counter, so it is the one fractional counter.
    HandlerRuntime,
}

#[derive(Clone, Copy)]
pub(crate) enum Histogram {
    ClaimDuration,
    HandlerDuration,
    BatchLinger,
    MaintenanceDuration,
    MaintenanceDrift,
    /// A value in seconds, as in TypeScript.
    ScheduleLag,
    /// A task count, so it is the one integer histogram.
    BatchSize,
}

#[derive(Clone, Copy)]
#[cfg_attr(not(feature = "opentelemetry"), allow(dead_code))]
pub(crate) enum Attribute<'a> {
    Text(&'a str),
    Bool(bool),
}

pub(crate) type Attributes<'a> = [(&'static str, Attribute<'a>)];

/// The instruments one worker records to; without the feature every call is a no-op.
pub(crate) struct Metrics {
    #[cfg(feature = "opentelemetry")]
    instruments: otel::Instruments,
}

impl Metrics {
    pub(crate) fn new() -> Self {
        Self {
            #[cfg(feature = "opentelemetry")]
            instruments: otel::Instruments::new(),
        }
    }

    /// Instruments on `meter` instead of the global meter provider, so a test reads only its own
    /// worker.
    #[cfg(all(test, feature = "opentelemetry"))]
    pub(crate) fn with_meter(meter: &opentelemetry::metrics::Meter) -> Self {
        let instruments = otel::Instruments::new();
        instruments.meter.get_or_init(|| meter.clone());
        Self { instruments }
    }

    /// Adds `value` to `counter`. If the meter panics, the value is lost, and the worker step
    /// keeps its own result: a heartbeat round still settles its leases and continues, and a
    /// committed write stays committed (SM-2110). Each call has its own guard, so a panic loses
    /// only that value.
    #[cfg_attr(not(feature = "opentelemetry"), allow(unused_variables))]
    pub(crate) fn add(&self, counter: Counter, value: f64, attributes: &Attributes<'_>) {
        #[cfg(feature = "opentelemetry")]
        contain(|| self.instruments.add(counter, value, attributes));
    }

    /// Records `value` in `histogram`, with the guard of [`Metrics::add`].
    #[cfg_attr(not(feature = "opentelemetry"), allow(unused_variables))]
    pub(crate) fn record(&self, histogram: Histogram, value: f64, attributes: &Attributes<'_>) {
        #[cfg(feature = "opentelemetry")]
        contain(|| self.instruments.record(histogram, value, attributes));
    }
}

/// A meter whose instruments panic on each value of an instrument that `panics_on` names. A test
/// gives it to a worker through [`Metrics::with_meter`]. Each value goes to `seen` first.
#[cfg(all(test, feature = "opentelemetry"))]
pub(crate) fn panicking_meter(
    panics_on: &'static [&'static str],
    seen: std::sync::Arc<std::sync::Mutex<Vec<String>>>,
) -> opentelemetry::metrics::Meter {
    use std::borrow::Cow;
    use std::sync::Arc;

    use opentelemetry::metrics::{
        Counter as OtelCounter, Histogram as OtelHistogram, HistogramBuilder, InstrumentBuilder,
        InstrumentProvider, Meter, SyncInstrument,
    };
    use opentelemetry::KeyValue;

    struct Instrument {
        name: Cow<'static, str>,
        panics: bool,
        seen: Arc<std::sync::Mutex<Vec<String>>>,
    }

    impl<T> SyncInstrument<T> for Instrument {
        fn measure(&self, _measurement: T, _attributes: &[KeyValue]) {
            self.seen.lock().unwrap().push(self.name.to_string());
            assert!(!self.panics, "the meter panics on {}", self.name);
        }
    }

    struct Provider {
        panics_on: &'static [&'static str],
        seen: Arc<std::sync::Mutex<Vec<String>>>,
    }

    impl Provider {
        fn instrument(&self, name: Cow<'static, str>) -> Arc<Instrument> {
            let panics = self.panics_on.contains(&name.as_ref());
            Arc::new(Instrument { name, panics, seen: Arc::clone(&self.seen) })
        }
    }

    impl InstrumentProvider for Provider {
        fn u64_counter(
            &self,
            builder: InstrumentBuilder<'_, OtelCounter<u64>>,
        ) -> OtelCounter<u64> {
            OtelCounter::new(self.instrument(builder.name))
        }

        fn f64_counter(
            &self,
            builder: InstrumentBuilder<'_, OtelCounter<f64>>,
        ) -> OtelCounter<f64> {
            OtelCounter::new(self.instrument(builder.name))
        }

        fn f64_histogram(
            &self,
            builder: HistogramBuilder<'_, OtelHistogram<f64>>,
        ) -> OtelHistogram<f64> {
            OtelHistogram::new(self.instrument(builder.name))
        }

        fn u64_histogram(
            &self,
            builder: HistogramBuilder<'_, OtelHistogram<u64>>,
        ) -> OtelHistogram<u64> {
            OtelHistogram::new(self.instrument(builder.name))
        }
    }

    Meter::new(Arc::new(Provider { panics_on, seen }))
}

/// Counts one `cancel_v1` result in `workhorse.tasks.cancellation`, by its durable status.
///
/// A worker selects its provider when it is built. A queue and the dashboard backend have no such
/// moment that every caller passes after it registers a meter provider, so this reads the global
/// meter provider on each call. A cancellation is an operator action, so the lookup costs little.
/// If the provider panics, the count is lost and the cancel result does not change.
#[cfg_attr(not(feature = "opentelemetry"), allow(unused_variables))]
pub(crate) fn record_cancellation(status: &str) {
    #[cfg(feature = "opentelemetry")]
    contain(|| {
        opentelemetry::global::meter("workhorse")
            .u64_counter("workhorse.tasks.cancellation")
            .with_description("Task cancellation requests by durable result")
            .with_unit("{request}")
            .build()
            .add(
                1,
                &[opentelemetry::KeyValue::new("workhorse.cancellation.status", status.to_owned())],
            );
    });
}

/// Adds `count` results of one durable status to `workhorse.tasks.redrive`.
///
/// The admin reads the global meter provider on each call, as `record_cancellation` does, because
/// an admin has no build step that each caller passes after it registers a provider. A count of
/// zero adds nothing, as in TypeScript. If the provider panics, the count is lost and the redrive
/// result does not change.
#[cfg_attr(not(feature = "opentelemetry"), allow(unused_variables))]
pub(crate) fn record_redrive(status: &str, count: u64) {
    #[cfg(feature = "opentelemetry")]
    if count > 0 {
        contain(|| {
            opentelemetry::global::meter("workhorse")
                .u64_counter("workhorse.tasks.redrive")
                .with_description("Task redrive requests by durable result")
                .with_unit("{request}")
                .build()
                .add(
                    count,
                    &[opentelemetry::KeyValue::new("workhorse.redrive.status", status.to_owned())],
                );
        });
    }
}

/// Counts the results of one enqueue batch, as TypeScript and the JVM do: each result in
/// `workhorse.tasks.enqueue.outcomes`, by queue and outcome, and each accepted result in
/// `workhorse.tasks.enqueued`, by queue and task type. Each item is the queue, the task type, and
/// the outcome of one request.
///
/// A queue has no build step that each caller passes after it registers a meter provider, so this
/// reads the global meter provider once for each batch, as `record_cancellation` does. If the
/// provider panics, the values are lost and the enqueue result does not change. Each value has its
/// own guard, so a panic loses only that value.
#[cfg_attr(not(feature = "opentelemetry"), allow(unused_variables))]
pub(crate) fn record_enqueue<'a>(results: impl IntoIterator<Item = (&'a str, &'a str, &'a str)>) {
    #[cfg(feature = "opentelemetry")]
    {
        use opentelemetry::KeyValue;
        let mut meter = None;
        let mut outcomes = None;
        let mut enqueued = None;
        for (queue, task_type, outcome) in results {
            contain(|| {
                outcomes
                    .get_or_insert_with(|| {
                        meter
                            .get_or_insert_with(|| opentelemetry::global::meter("workhorse"))
                            .u64_counter("workhorse.tasks.enqueue.outcomes")
                            .with_description("Enqueue requests by PostgreSQL acceptance outcome")
                            .with_unit("{request}")
                            .build()
                    })
                    .add(
                        1,
                        &[
                            KeyValue::new("workhorse.queue.name", queue.to_owned()),
                            KeyValue::new("workhorse.enqueue.outcome", outcome.to_owned()),
                        ],
                    );
            });
            if outcome == "accepted" {
                contain(|| {
                    enqueued
                        .get_or_insert_with(|| {
                            meter
                                .get_or_insert_with(|| opentelemetry::global::meter("workhorse"))
                                .u64_counter("workhorse.tasks.enqueued")
                                .with_description("Tasks accepted for durable execution")
                                .with_unit("{task}")
                                .build()
                        })
                        .add(
                            1,
                            &[
                                KeyValue::new("workhorse.queue.name", queue.to_owned()),
                                KeyValue::new("workhorse.task.type", task_type.to_owned()),
                            ],
                        );
                });
            }
        }
    }
}

/// The `workhorse.handler` consumer span, parented on the task's stored W3C trace context.
///
/// The worker records `workhorse.handler.outcome` when the attempt settles (SM-2109).
///
/// The `tracing` span keeps its contextual parent, so its log events still nest under the caller's
/// span. Its OpenTelemetry parent is only the stored context: a task descends from the trace its
/// enqueue stored, and a task without one starts a new trace.
pub(crate) fn handler_span(task: &ClaimedTask) -> tracing::Span {
    let span = tracing::info_span!(
        "workhorse.handler",
        otel.kind = "consumer",
        otel.status_code = tracing::field::Empty,
        workhorse.queue.name = %task.queue,
        workhorse.task.id = %task.id,
        workhorse.task.type = %task.task_type,
        workhorse.task.attempt = task.attempt,
        workhorse.handler.outcome = tracing::field::Empty,
    );
    #[cfg(feature = "opentelemetry")]
    {
        use tracing_opentelemetry::OpenTelemetrySpanExt;
        let parent = task.trace_context.as_ref().and_then(otel::remote_parent);
        let _ = span.set_parent(parent.unwrap_or_default());
    }
    span
}

/// The `workhorse.retry` span of one settlement that can start another attempt.
///
/// Its parent is the current span, which is the handler span during a settlement. It carries the
/// task attributes of the TypeScript span. The caller records `workhorse.retry.outcome`.
pub(crate) fn retry_span(task: &ClaimedTask) -> tracing::Span {
    tracing::info_span!(
        "workhorse.retry",
        otel.status_code = tracing::field::Empty,
        otel.status_message = tracing::field::Empty,
        workhorse.task.id = %task.id,
        workhorse.task.type = %task.task_type,
        workhorse.task.attempt = task.attempt,
        workhorse.retry.outcome = tracing::field::Empty,
    )
}

#[cfg(feature = "opentelemetry")]
mod otel {
    use std::sync::{Arc, OnceLock};

    use opentelemetry::metrics::{
        Counter as OtelCounter, Histogram as OtelHistogram, Meter, MeterProvider,
    };
    use opentelemetry::trace::{
        SpanContext, SpanId, TraceContextExt, TraceFlags, TraceId, TraceState,
    };
    use opentelemetry::{Context, KeyValue};

    use super::{Attribute, Attributes, Counter, Histogram};

    struct Instrument<T> {
        name: &'static str,
        description: &'static str,
        unit: &'static str,
        value: OnceLock<T>,
    }

    impl<T> Instrument<T> {
        fn new(name: &'static str, description: &'static str, unit: &'static str) -> Self {
            Self { name, description, unit, value: OnceLock::new() }
        }
    }

    pub(super) struct Instruments {
        provider: Arc<dyn MeterProvider + Send + Sync>,
        pub(super) meter: OnceLock<Meter>,
        counters: Vec<Instrument<OtelCounter<u64>>>,
        runtime: OnceLock<OtelCounter<f64>>,
        histograms: Vec<Instrument<OtelHistogram<f64>>>,
        batch_size: OnceLock<OtelHistogram<u64>>,
    }

    impl Instruments {
        pub(super) fn new() -> Self {
            Self {
                provider: opentelemetry::global::meter_provider(),
                meter: OnceLock::new(),
                counters: vec![
                    Instrument::new(
                        "workhorse.tasks.claimed",
                        "Tasks claimed for handler execution",
                        "{task}",
                    ),
                    Instrument::new(
                        "workhorse.tasks.completed",
                        "Tasks completed under a valid lease",
                        "{task}",
                    ),
                    Instrument::new(
                        "workhorse.tasks.failed",
                        "Handler failures submitted to PostgreSQL",
                        "{task}",
                    ),
                    Instrument::new(
                        "workhorse.tasks.retried",
                        "Failed or expired tasks returned to live work",
                        "{task}",
                    ),
                    Instrument::new(
                        "workhorse.leases.expired",
                        "Expired leases recovered by maintenance",
                        "{lease}",
                    ),
                    Instrument::new(
                        "workhorse.handler.executions",
                        "Worker handler activations by outcome",
                        "{execution}",
                    ),
                    Instrument::new(
                        "workhorse.worker.heartbeat.failure",
                        "Worker heartbeats rejected by PostgreSQL ownership or timing checks",
                        "{heartbeat}",
                    ),
                    Instrument::new(
                        "workhorse.worker.heartbeat.round_failure",
                        "Worker heartbeat rounds that failed before PostgreSQL gave a verdict",
                        "{round}",
                    ),
                    Instrument::new(
                        "workhorse.worker.heartbeat.late_renewal",
                        "Accepted lease renewals that found less than one heartbeat interval left",
                        "{renewal}",
                    ),
                    Instrument::new(
                        "workhorse.maintenance.runs",
                        "Workhorse maintenance phase executions",
                        "{run}",
                    ),
                    Instrument::new(
                        "workhorse.maintenance.rows",
                        "Rows affected by Workhorse maintenance phases",
                        "{row}",
                    ),
                    Instrument::new(
                        "workhorse.maintenance.errors",
                        "Workhorse maintenance phase failures",
                        "{error}",
                    ),
                    Instrument::new(
                        "workhorse.schedule.fired",
                        "Recurring schedule occurrences durably fired",
                        "{occurrence}",
                    ),
                ],
                runtime: OnceLock::new(),
                histograms: vec![
                    Instrument::new(
                        "workhorse.claim.duration",
                        "PostgreSQL claim operation latency",
                        "ms",
                    ),
                    Instrument::new(
                        "workhorse.handler.duration",
                        "Handler execution latency",
                        "ms",
                    ),
                    Instrument::new(
                        "workhorse.handler.batch.linger",
                        "Time from the first batch member arriving until dispatch",
                        "ms",
                    ),
                    Instrument::new(
                        "workhorse.maintenance.duration",
                        "Workhorse maintenance phase duration",
                        "ms",
                    ),
                    Instrument::new(
                        "workhorse.maintenance.drift",
                        "Delay beyond a worker maintenance loop's configured cadence",
                        "ms",
                    ),
                    Instrument::new(
                        "workhorse.schedule.lag",
                        "Delay between a scheduled occurrence and its durable firing",
                        "s",
                    ),
                ],
                batch_size: OnceLock::new(),
            }
        }

        fn meter(&self) -> &Meter {
            self.meter.get_or_init(|| self.provider.meter("workhorse"))
        }

        pub(super) fn add(&self, counter: Counter, value: f64, attributes: &Attributes<'_>) {
            let attributes = key_values(attributes);
            match counter {
                Counter::HandlerRuntime => self
                    .runtime
                    .get_or_init(|| {
                        self.meter()
                            .f64_counter("workhorse.handler.runtime")
                            .with_description("Cumulative handler execution time")
                            .with_unit("ms")
                            .build()
                    })
                    .add(value, &attributes),
                counter => {
                    let instrument = &self.counters[counter as usize];
                    instrument
                        .value
                        .get_or_init(|| {
                            self.meter()
                                .u64_counter(instrument.name)
                                .with_description(instrument.description)
                                .with_unit(instrument.unit)
                                .build()
                        })
                        .add(value as u64, &attributes);
                }
            }
        }

        pub(super) fn record(&self, histogram: Histogram, value: f64, attributes: &Attributes<'_>) {
            let attributes = key_values(attributes);
            match histogram {
                Histogram::BatchSize => self
                    .batch_size
                    .get_or_init(|| {
                        self.meter()
                            .u64_histogram("workhorse.handler.batch.size")
                            .with_description("Tasks delivered in one batch handler invocation")
                            .with_unit("{task}")
                            .build()
                    })
                    .record(value as u64, &attributes),
                histogram => {
                    let instrument = &self.histograms[histogram as usize];
                    instrument
                        .value
                        .get_or_init(|| {
                            self.meter()
                                .f64_histogram(instrument.name)
                                .with_description(instrument.description)
                                .with_unit(instrument.unit)
                                .build()
                        })
                        .record(value, &attributes);
                }
            }
        }
    }

    fn key_values(attributes: &Attributes<'_>) -> Vec<KeyValue> {
        attributes
            .iter()
            .map(|(key, value)| match *value {
                Attribute::Text(text) => KeyValue::new(*key, text.to_owned()),
                Attribute::Bool(flag) => KeyValue::new(*key, flag),
            })
            .collect()
    }

    /// Parses a stored `traceparent` and `tracestate` into a remote parent context.
    pub(super) fn remote_parent(stored: &serde_json::Value) -> Option<Context> {
        let parent = stored.get("traceparent")?.as_str()?;
        let mut parts = parent.split('-');
        let (Some("00"), Some(trace), Some(span), Some(flags), None) =
            (parts.next(), parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return None;
        };
        let state = stored
            .get("tracestate")
            .and_then(serde_json::Value::as_str)
            .and_then(|state| state.parse::<TraceState>().ok())
            .unwrap_or_default();
        let context = SpanContext::new(
            TraceId::from_hex(trace).ok()?,
            SpanId::from_hex(span).ok()?,
            TraceFlags::new(u8::from_str_radix(flags, 16).ok()?),
            true,
            state,
        );
        context.is_valid().then(|| Context::new().with_remote_span_context(context))
    }
}

#[cfg(test)]
mod contain_tests {
    use std::sync::Arc;

    use super::contain;

    // A meter can panic on each value. The guard drops each payload, so no payload stays in memory.
    #[test]
    fn a_contained_panic_drops_its_payload() {
        let payload = Arc::new(());
        contain(|| std::panic::panic_any(Arc::clone(&payload)));
        assert_eq!(Arc::strong_count(&payload), 1);
    }

    // A payload whose drop panics again is the one payload that the guard leaks.
    #[test]
    fn a_payload_that_panics_when_it_drops_does_not_escape() {
        struct PanicsOnDrop;
        impl Drop for PanicsOnDrop {
            fn drop(&mut self) {
                panic!("the payload panics when it drops");
            }
        }
        contain(|| std::panic::panic_any(PanicsOnDrop));
    }
}

#[cfg(all(test, feature = "opentelemetry"))]
mod tests {
    use std::sync::{Arc, Mutex};

    use opentelemetry::metrics::{
        Counter as OtelCounter, InstrumentBuilder, InstrumentProvider, Meter,
    };
    use opentelemetry::trace::{SpanId, TraceId, TracerProvider};
    use opentelemetry_sdk::trace::{InMemorySpanExporter, SdkTracerProvider};
    use serde_json::json;
    use tracing_subscriber::layer::SubscriberExt;

    use super::{handler_span, Counter, Metrics};
    use crate::worker::ClaimedTask;

    #[test]
    fn a_failed_counter_creation_loses_only_its_first_value() {
        #[derive(Default)]
        struct Provider(Mutex<Vec<String>>);

        impl InstrumentProvider for Provider {
            fn u64_counter(
                &self,
                builder: InstrumentBuilder<'_, OtelCounter<u64>>,
            ) -> OtelCounter<u64> {
                let mut attempts = self.0.lock().unwrap();
                attempts.push(builder.name.to_string());
                let first = attempts.len() == 1;
                drop(attempts);
                assert!(!first, "counter creation failed");
                OtelCounter::new(Arc::new(Recorder))
            }
        }

        struct Recorder;
        impl opentelemetry::metrics::SyncInstrument<u64> for Recorder {
            fn measure(&self, _: u64, _: &[opentelemetry::KeyValue]) {}
        }

        let provider = Arc::new(Provider::default());
        let metrics = Metrics::with_meter(&Meter::new(provider.clone()));
        assert!(provider.0.lock().unwrap().is_empty());
        for counter in [Counter::Failed, Counter::Retried, Counter::Failed, Counter::Failed] {
            metrics.add(counter, 1.0, &[]);
        }
        assert_eq!(
            *provider.0.lock().unwrap(),
            ["workhorse.tasks.failed", "workhorse.tasks.retried", "workhorse.tasks.failed"]
        );
    }

    fn task(trace_context: Option<serde_json::Value>) -> ClaimedTask {
        ClaimedTask {
            id: uuid::Uuid::new_v4(),
            task_type: "trace.parent".into(),
            queue: "trace-parent".into(),
            priority: 0,
            payload: json!({}),
            contract_version: None,
            result_max_bytes: None,
            redact_error_details: false,
            trace_context,
            attempt: 1,
            max_attempts: 1,
            retry_policy: json!({}),
            deadline_at: None,
            execution_timeout: None,
            attempt_timeout_at: None,
            fence_token: 1,
            lease_expires_at: chrono::Utc::now(),
            claim_sent_at: tokio::time::Instant::now(),
            fast_tier: false,
        }
    }

    #[test]
    fn a_handler_span_descends_only_from_the_task_trace_context() {
        let exporter = InMemorySpanExporter::default();
        let provider = SdkTracerProvider::builder().with_simple_exporter(exporter.clone()).build();
        let layer = tracing_opentelemetry::layer().with_tracer(provider.tracer("workhorse"));
        let untraced = task(None);
        let traced = task(Some(json!({
            "traceparent": "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
        })));
        tracing::subscriber::with_default(tracing_subscriber::registry().with(layer), || {
            let unrelated = tracing::info_span!("unrelated");
            let _entered = unrelated.enter();
            drop(handler_span(&untraced));
            drop(handler_span(&traced));
        });

        let spans = exporter.get_finished_spans().unwrap();
        let unrelated = spans.iter().find(|span| span.name == "unrelated").unwrap();
        let handler = |task: &ClaimedTask| {
            spans
                .iter()
                .find(|span| {
                    span.name == "workhorse.handler"
                        && span.attributes.iter().any(|attribute| {
                            attribute.key.as_str() == "workhorse.task.id"
                                && attribute.value.as_str() == task.id.to_string()
                        })
                })
                .unwrap()
        };
        let untraced = handler(&untraced);
        assert_eq!(untraced.parent_span_id, SpanId::INVALID);
        assert_ne!(untraced.span_context.trace_id(), unrelated.span_context.trace_id());
        let traced = handler(&traced);
        assert_eq!(
            traced.span_context.trace_id(),
            TraceId::from_hex("4bf92f3577b34da6a3ce929d0e0e4736").unwrap()
        );
        assert_eq!(traced.parent_span_id, SpanId::from_hex("00f067aa0ba902b7").unwrap());
    }
}
