//! The maintenance and schedule metrics of the Rust worker, against a real PostgreSQL schema
//! (SM-2107).
//!
//! The worker records `workhorse.maintenance.runs`, `.rows`, `.duration`, `.errors`, and `.drift`,
//! and `workhorse.schedule.fired` and `.lag`, with the names, units, and attributes of TypeScript.
//! The test replaces `tick_v1`, `run_maintenance_v1`, and `fire_due_schedules_v2` with functions
//! that return fixed rows, so each value is known. This file is its own test binary with one test,
//! so no other test changes the global meter provider while it runs.
#![cfg(feature = "opentelemetry")]

#[path = "support/panicking_meter.rs"]
mod panicking_meter;
mod support;

use std::collections::BTreeMap;
use std::time::Duration;

use opentelemetry::KeyValue;
use opentelemetry_sdk::metrics::data::{AggregatedMetrics, MetricData};
use opentelemetry_sdk::metrics::{InMemoryMetricExporter, PeriodicReader, SdkMeterProvider};
use serde_json::{json, Value};
use tokio_postgres::NoTls;
use workhorse::{Worker, WorkerOptions};

/// The sum, the count, and the unit of the points of one series.
#[derive(Debug, Default, PartialEq)]
struct Series {
    sum: f64,
    count: u64,
    unit: String,
    description: String,
}

#[tokio::test]
async fn the_worker_records_the_maintenance_and_schedule_metrics() {
    let Some(database) = support::scratch_database("maintenance_metrics").await else { return };
    let (client, connection) = tokio_postgres::connect(database.url(), NoTls).await.unwrap();
    tokio::spawn(connection);
    client
        .batch_execute(
            r#"
            CREATE OR REPLACE FUNCTION workhorse.tick_v1(
              p_promote_limit integer DEFAULT 1000, p_recover_limit integer DEFAULT 1000
            ) RETURNS TABLE (
              phase text, rows_affected integer, duration_ms integer, skipped_lock boolean,
              error jsonb, expired_leases integer, retried integer, retry_dimensions jsonb
            ) LANGUAGE sql AS $body$
              VALUES
                ('promote', 0, 3, false, '{"code":"55P03","message":"x"}'::jsonb,
                 NULL::integer, NULL::integer, NULL::jsonb),
                ('recover', 2, 7, false, NULL, 2, 0, '[]'::jsonb),
                ('dispatch', 0, 1, true, NULL, NULL, NULL, NULL)
            $body$;
            CREATE OR REPLACE FUNCTION workhorse.run_maintenance_v1(
              p_now timestamptz DEFAULT clock_timestamp()
            ) RETURNS TABLE (
              phase text, rows_affected integer, duration_ms integer, skipped_lock boolean,
              error jsonb
            ) LANGUAGE sql AS $body$
              VALUES
                ('worker_registry', 4, 11, false, NULL::jsonb),
                ('stat_rollup', 5, 13, false, '{"code":"57014"}'::jsonb)
            $body$;
            CREATE OR REPLACE FUNCTION workhorse.fire_due_schedules_v2(
              p_namespaces text[], p_now timestamptz, p_catchup_limit integer,
              p_evaluation_window_ms bigint
            ) RETURNS TABLE (
              namespace text, schedule_name text, occurrence_at timestamptz, task_id uuid
            ) LANGUAGE sql AS $body$
              VALUES
                ('billing', 'invoice', clock_timestamp() - interval '90 seconds',
                 gen_random_uuid()),
                ('billing', 'invoice', clock_timestamp() - interval '30 seconds', NULL),
                ('billing', 'reminder', clock_timestamp() + interval '1 hour', gen_random_uuid())
            $body$;
            "#,
        )
        .await
        .unwrap();

    let metrics = InMemoryMetricExporter::default();
    let meter_provider = SdkMeterProvider::builder()
        .with_reader(PeriodicReader::builder(metrics.clone()).build())
        .build();
    opentelemetry::global::set_meter_provider(meter_provider.clone());
    let worker = worker_on(database.url(), "rust-maintenance-metrics");

    let started = std::time::Instant::now();
    assert!(!worker.run_once().await.unwrap(), "the pass ran a handler");
    let first_elapsed = started.elapsed().as_secs_f64();
    meter_provider.force_flush().unwrap();
    let series = collect(&metrics);
    for (maintenance_loop, phase, skipped, rows, duration, errors) in [
        ("tick", "promote", false, 0.0, 3.0, 1.0),
        ("tick", "recover", false, 2.0, 7.0, 0.0),
        ("tick", "dispatch", true, 0.0, 1.0, 0.0),
        ("background_routines", "worker_registry", false, 4.0, 11.0, 0.0),
        ("statistics_rollup", "stat_rollup", false, 5.0, 13.0, 1.0),
    ] {
        let key = format!(
            "workhorse.maintenance.loop={maintenance_loop},workhorse.maintenance.phase={phase},\
             workhorse.maintenance.skipped_lock={skipped}"
        );
        let point = |name: &str| series.get(&(name.to_owned(), key.clone()));
        assert_eq!(
            point("workhorse.maintenance.runs").map(|s| (s.sum, s.unit.as_str())),
            Some((1.0, "{run}"))
        );
        assert_eq!(
            point("workhorse.maintenance.rows").map(|s| (s.sum, s.unit.as_str())),
            Some((rows, "{row}"))
        );
        assert_eq!(
            point("workhorse.maintenance.duration").map(|s| (s.sum, s.count, s.unit.as_str())),
            Some((duration, 1, "ms")),
            "{key}"
        );
        assert_eq!(point("workhorse.maintenance.errors").map_or(0.0, |s| s.sum), errors, "{key}");
    }
    assert_eq!(
        series.keys().filter(|(name, _)| name == "workhorse.maintenance.runs").count(),
        5,
        "{series:?}"
    );
    assert_eq!(
        series.get(&("workhorse.leases.expired".to_owned(), String::new())).map(|s| s.sum),
        Some(2.0)
    );
    assert!(
        !series.keys().any(|(name, _)| name == "workhorse.maintenance.drift"),
        "the first pass records drift: {series:?}"
    );

    // Each occurrence with a new task ID counts once. Its lag reads the clock after the statement,
    // and an occurrence after that reading records zero.
    let invoice = "workhorse.schedule.name=invoice,workhorse.schedule.namespace=billing";
    let reminder = "workhorse.schedule.name=reminder,workhorse.schedule.namespace=billing";
    let fired = |key: &str| series.get(&("workhorse.schedule.fired".to_owned(), key.to_owned()));
    let lag = |key: &str| series.get(&("workhorse.schedule.lag".to_owned(), key.to_owned()));
    assert_eq!(fired(invoice).map(|s| (s.sum, s.unit.as_str())), Some((1.0, "{occurrence}")));
    assert_eq!(fired(reminder).map(|s| s.sum), Some(1.0));
    assert_eq!(series.keys().filter(|(name, _)| name == "workhorse.schedule.fired").count(), 2);
    let invoice_lag = lag(invoice).unwrap();
    assert_eq!((invoice_lag.count, invoice_lag.unit.as_str()), (1, "s"));
    assert!(
        (90.0..=90.0 + first_elapsed + 1.0).contains(&invoice_lag.sum),
        "invoice lag {invoice_lag:?}"
    );
    assert_eq!(lag(reminder).map(|s| (s.sum, s.count)), Some((0.0, 1)));

    // The second pass comes at least 350 ms after the first. Both cadences are 100 ms, so each
    // loop records one drift of at least 250 ms.
    tokio::time::sleep(Duration::from_millis(350)).await;
    let before_second = std::time::Instant::now();
    assert!(!worker.run_once().await.unwrap());
    let between = before_second.duration_since(started).as_secs_f64() * 1_000.0;
    meter_provider.force_flush().unwrap();
    let series = collect(&metrics);
    for maintenance_loop in ["tick", "background_routines"] {
        let drift = series
            .get(&(
                "workhorse.maintenance.drift".to_owned(),
                format!("workhorse.maintenance.loop={maintenance_loop}"),
            ))
            .unwrap_or_else(|| panic!("no {maintenance_loop} drift: {series:?}"));
        assert_eq!((drift.count, drift.unit.as_str()), (1, "ms"), "{maintenance_loop}");
        assert!(
            drift.sum >= 250.0 && drift.sum <= between + 1_000.0,
            "{maintenance_loop} drift {drift:?}, {between} ms between the passes"
        );
    }

    // As in TypeScript, the routine marker moves only after the routine statement succeeds. A
    // `run_once` caller can call again after a failed routine statement. With a routine cadence of
    // one hour, the next pass offers the routines again only if the failed pass left the marker.
    let mut retrying = worker_options("rust-maintenance-routine-retry");
    retrying.maintenance_routine_interval = Duration::from_secs(3600);
    let retrying = worker_with(database.url(), retrying);
    let runs = |series: &BTreeMap<(String, String), Series>| {
        series
            .get(&(
                "workhorse.maintenance.runs".to_owned(),
                "workhorse.maintenance.loop=background_routines,workhorse.maintenance.phase=\
                 worker_registry,workhorse.maintenance.skipped_lock=false"
                    .to_owned(),
            ))
            .map_or(0.0, |series| series.sum)
    };
    let routine_drift = |series: &BTreeMap<(String, String), Series>| {
        series
            .get(&(
                "workhorse.maintenance.drift".to_owned(),
                "workhorse.maintenance.loop=background_routines".to_owned(),
            ))
            .map_or(0, |series| series.count)
    };
    let before = collect(&metrics);
    let routines = client
        .query_one(
            "SELECT pg_get_functiondef('workhorse.run_maintenance_v1(timestamptz)'::regprocedure)",
            &[],
        )
        .await
        .unwrap()
        .get::<_, String>(0);
    client
        .batch_execute(
            r"
            CREATE OR REPLACE FUNCTION workhorse.run_maintenance_v1(
              p_now timestamptz DEFAULT clock_timestamp()
            ) RETURNS TABLE (
              phase text, rows_affected integer, duration_ms integer, skipped_lock boolean,
              error jsonb
            ) LANGUAGE plpgsql AS $body$
              BEGIN RAISE EXCEPTION 'injected routine failure'; END $body$;
            ",
        )
        .await
        .unwrap();
    assert!(retrying.run_once().await.is_err(), "the failed routine statement gave no error");
    client.batch_execute(&routines).await.unwrap();
    assert!(!retrying.run_once().await.unwrap());
    meter_provider.force_flush().unwrap();
    let after = collect(&metrics);
    assert_eq!(
        runs(&after) - runs(&before),
        1.0,
        "the pass after a failed routine statement did not offer the routines again"
    );
    assert_eq!(
        routine_drift(&after),
        routine_drift(&before),
        "a routine drift before a routine statement succeeded"
    );

    // The worker runs the tick on each `run_once` call. A pass before the tick cadence records no
    // tick drift, as in the SDKs that run a loop only when it is due.
    let tick_drift = |series: &BTreeMap<(String, String), Series>| {
        series
            .get(&(
                "workhorse.maintenance.drift".to_owned(),
                "workhorse.maintenance.loop=tick".to_owned(),
            ))
            .map_or(0, |series| series.count)
    };
    let mut early = worker_options("rust-maintenance-early-tick");
    early.maintenance_interval = Duration::from_secs(3600);
    let early = worker_with(database.url(), early);
    let before = collect(&metrics);
    assert!(!early.run_once().await.unwrap());
    assert!(!early.run_once().await.unwrap());
    meter_provider.force_flush().unwrap();
    assert_eq!(
        tick_drift(&collect(&metrics)),
        tick_drift(&before),
        "an early pass recorded tick drift"
    );

    // Each new instrument has the unit and the description of api/telemetry.txt, which the
    // TypeScript source generates.
    let contract = contract_instruments();
    let series = collect(&metrics);
    for name in [
        "workhorse.maintenance.runs",
        "workhorse.maintenance.rows",
        "workhorse.maintenance.duration",
        "workhorse.maintenance.errors",
        "workhorse.maintenance.drift",
        "workhorse.schedule.fired",
        "workhorse.schedule.lag",
    ] {
        let points: Vec<_> = series.iter().filter(|((metric, _), _)| metric == name).collect();
        assert!(!points.is_empty(), "{name} has no point");
        for (_, point) in points {
            assert_eq!(
                Some(&(point.unit.clone(), point.description.clone())),
                contract.get(name),
                "{name}"
            );
        }
    }

    // A meter that panics at each value does not stop the pass. The schedule firing and the
    // routine statement still run, and the pass returns no error.
    opentelemetry::global::set_meter_provider(panicking_meter::PanickingMeterProvider);
    let panicking = worker_on(database.url(), "rust-maintenance-metrics-panic");
    assert!(!panicking.run_once().await.unwrap());
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert!(!panicking.run_once().await.unwrap());

    struct RefusingProvider;
    impl opentelemetry::metrics::MeterProvider for RefusingProvider {
        fn meter_with_scope(
            &self,
            _: opentelemetry::InstrumentationScope,
        ) -> opentelemetry::metrics::Meter {
            panic!("meter creation failed");
        }
    }

    opentelemetry::global::set_meter_provider(RefusingProvider);
    let refusing = worker_on(database.url(), "rust-maintenance-meter-panic");
    assert!(!refusing.run_once().await.unwrap());
}

/// A polling worker of `queue` that fires the `billing` schedules, with a maintenance and a
/// routine cadence of 100 ms and without a registry row.
fn worker_on(url: &str, queue: &str) -> Worker {
    worker_with(url, worker_options(queue))
}

/// The options of [`worker_on`].
fn worker_options(queue: &str) -> WorkerOptions {
    let mut options = WorkerOptions::default();
    options.queues = vec![queue.into()];
    options.worker_id = Some(queue.into());
    options.polling_only = true;
    options.disable_registry = true;
    options.maintenance_interval = Duration::from_millis(100);
    options.maintenance_routine_interval = Duration::from_millis(100);
    options.schedule_namespaces = vec!["billing".into()];
    options
}

/// A worker with `options` and a handler, so `run_once` can claim.
fn worker_with(url: &str, options: WorkerOptions) -> Worker {
    let manager = deadpool_postgres::Manager::new(url.parse().unwrap(), NoTls);
    let pool = deadpool_postgres::Pool::builder(manager).max_size(4).build().unwrap();
    let worker = Worker::new(pool, options).unwrap();
    worker.handle("unused", |_: Value, _| async { Ok(json!(null)) });
    worker
}

/// Each series of the last collection, which holds the cumulative values, keyed by the metric name
/// and the sorted attributes as `key=value,key=value`.
fn collect(exporter: &InMemoryMetricExporter) -> BTreeMap<(String, String), Series> {
    let mut found = BTreeMap::new();
    let finished = exporter.get_finished_metrics().unwrap();
    let Some(resource) = finished.last() else { return found };
    let key = |attributes: Vec<&KeyValue>| {
        let mut parts: Vec<String> = attributes
            .iter()
            .map(|value| format!("{}={}", value.key.as_str(), value.value.as_str()))
            .collect();
        parts.sort();
        parts.join(",")
    };
    for scope in resource.scope_metrics() {
        for metric in scope.metrics() {
            let mut add = |attributes: Vec<&KeyValue>, sum: f64, count: u64| {
                let series: &mut Series =
                    found.entry((metric.name().to_owned(), key(attributes))).or_default();
                series.sum += sum;
                series.count += count;
                series.unit = metric.unit().to_owned();
                series.description = metric.description().to_owned();
            };
            match metric.data() {
                AggregatedMetrics::U64(MetricData::Sum(sum)) => {
                    for point in sum.data_points() {
                        add(point.attributes().collect(), point.value() as f64, 1);
                    }
                }
                AggregatedMetrics::F64(MetricData::Sum(sum)) => {
                    for point in sum.data_points() {
                        add(point.attributes().collect(), point.value(), 1);
                    }
                }
                AggregatedMetrics::F64(MetricData::Histogram(histogram)) => {
                    for point in histogram.data_points() {
                        add(point.attributes().collect(), point.sum(), point.count());
                    }
                }
                _ => {}
            }
        }
    }
    found
}

/// The unit and the description of each instrument in `api/telemetry.txt`.
fn contract_instruments() -> BTreeMap<String, (String, String)> {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../api/telemetry.txt");
    let contract = std::fs::read_to_string(path).unwrap();
    let instruments = contract.split("## Instruments").nth(1).unwrap();
    let instruments = instruments.split("## Spans").next().unwrap();
    instruments
        .lines()
        .filter(|line| line.starts_with("workhorse."))
        .map(|line| {
            // A row is the name, the kind, the unit, and the description, split by spaces.
            let fields: Vec<&str> = line.split_whitespace().collect();
            (fields[0].to_owned(), (fields[2].to_owned(), fields[3..].join(" ")))
        })
        .collect()
}
