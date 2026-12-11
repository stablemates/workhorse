//! The enqueue counters of the Rust queue, against a real PostgreSQL schema (SM-2106).
//!
//! TypeScript and the JVM count each `enqueue_many_v1` result in
//! `workhorse.tasks.enqueue.outcomes`, by queue and outcome, and each accepted request in
//! `workhorse.tasks.enqueued`, by queue and task type. This file is its own test binary with one
//! test, so no other test changes the global meter provider while it runs.
#![cfg(feature = "opentelemetry")]

#[path = "support/panicking_meter.rs"]
mod panicking_meter;
mod support;

use std::collections::BTreeMap;

use opentelemetry_sdk::metrics::data::{AggregatedMetrics, MetricData};
use opentelemetry_sdk::metrics::{InMemoryMetricExporter, PeriodicReader, SdkMeterProvider};
use serde_json::json;
use workhorse::{
    Debounce, DebounceSchedule, EnqueueOptions, EnqueueOutcome, EnqueueRequest, Idempotency, Queue,
    Throttle,
};

#[tokio::test]
async fn the_queue_counts_each_enqueue_outcome() {
    let Some(database) = support::scratch_database("enqueue_metrics").await else { return };
    let queue_name = "rust-enqueue-metrics";
    let queue = Queue::connect(database.url(), queue_name).await.unwrap();

    // The queue is built before the provider is registered, so it reads the provider on use.
    let metrics = InMemoryMetricExporter::default();
    let meter_provider = SdkMeterProvider::builder()
        .with_reader(PeriodicReader::builder(metrics.clone()).build())
        .build();
    opentelemetry::global::set_meter_provider(meter_provider.clone());

    let mut idempotent = EnqueueOptions::default();
    idempotent.idempotency = Some(Idempotency::new("order-1"));
    let mut debounced = EnqueueOptions::default();
    debounced.queue = Some("typing".into());
    debounced.debounce = Some(Debounce::new("index", 60_000, DebounceSchedule::Reset));
    let mut throttled = EnqueueOptions::default();
    throttled.throttle = Some(Throttle::new("digest", 60_000));
    // A debounce on the key of a throttle cannot replace the throttled task.
    let mut other_mode = EnqueueOptions::default();
    other_mode.debounce = Some(Debounce::new("digest", 60_000, DebounceSchedule::Reset));
    for (task_type, options) in [
        ("mail.send", &idempotent),
        ("mail.send", &idempotent),
        ("index.build", &debounced),
        ("index.build", &debounced),
        ("digest.send", &throttled),
        ("digest.send", &throttled),
        ("digest.send", &other_mode),
    ] {
        queue.enqueue(task_type, &json!({}), options.clone()).await.unwrap();
    }
    queue
        .enqueue_many(vec![
            EnqueueRequest::new("batch", json!({})),
            EnqueueRequest::new("batch", json!({})),
        ])
        .await
        .unwrap();
    // An empty queue name goes to the default queue, and the counters name that queue.
    let mut empty_queue = EnqueueOptions::default();
    empty_queue.queue = Some(String::new());
    queue.enqueue("empty.queue", &json!({}), empty_queue).await.unwrap();

    meter_provider.force_flush().unwrap();
    let outcome = |name: &str, queue: &str| {
        (format!("workhorse.enqueue.outcome={name},workhorse.queue.name={queue}"), 1)
    };
    let mut want_outcomes = BTreeMap::from([
        outcome("replayed", queue_name),
        outcome("coalesced", queue_name),
        outcome("non_replaceable", queue_name),
        outcome("accepted", "typing"),
        outcome("replaced", "typing"),
    ]);
    want_outcomes.insert(outcome("accepted", queue_name).0, 5);
    assert_eq!(
        counts(
            &metrics,
            "workhorse.tasks.enqueue.outcomes",
            "{request}",
            "Enqueue requests by PostgreSQL acceptance outcome"
        ),
        want_outcomes
    );
    let enqueued = |queue: &str, task_type: &str, count: u64| {
        (format!("workhorse.queue.name={queue},workhorse.task.type={task_type}"), count)
    };
    assert_eq!(
        counts(
            &metrics,
            "workhorse.tasks.enqueued",
            "{task}",
            "Tasks accepted for durable execution"
        ),
        BTreeMap::from([
            enqueued(queue_name, "mail.send", 1),
            enqueued("typing", "index.build", 1),
            enqueued(queue_name, "digest.send", 1),
            enqueued(queue_name, "batch", 2),
            enqueued(queue_name, "empty.queue", 1),
        ])
    );

    // A meter that panics at each value does not change the result of an enqueue.
    opentelemetry::global::set_meter_provider(panicking_meter::PanickingMeterProvider);
    let result = queue.enqueue("mail.send", &json!({}), EnqueueOptions::default()).await.unwrap();
    assert_eq!(result.outcome, EnqueueOutcome::Accepted);
}

/// The value of each series of the counter `name` in the last collection, which holds the
/// cumulative values, keyed by the sorted attributes as `key=value,key=value`. It also checks the
/// unit and the description against TypeScript.
fn counts(
    exporter: &InMemoryMetricExporter,
    name: &str,
    unit: &str,
    description: &str,
) -> BTreeMap<String, u64> {
    let mut found = BTreeMap::new();
    let finished = exporter.get_finished_metrics().unwrap();
    let Some(resource) = finished.last() else { return found };
    for scope in resource.scope_metrics() {
        for metric in scope.metrics().filter(|metric| metric.name() == name) {
            assert_eq!(metric.unit(), unit);
            assert_eq!(metric.description(), description);
            let AggregatedMetrics::U64(MetricData::Sum(sum)) = metric.data() else {
                panic!("{name} is not an integer sum");
            };
            assert!(sum.is_monotonic());
            for point in sum.data_points() {
                let mut parts: Vec<String> = point
                    .attributes()
                    .map(|value| format!("{}={}", value.key.as_str(), value.value.as_str()))
                    .collect();
                parts.sort();
                *found.entry(parts.join(",")).or_default() += point.value();
            }
        }
    }
    found
}
