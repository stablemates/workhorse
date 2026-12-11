//! Installs a `log` logger and no `tracing` subscriber, then registers one handler. The worker
//! writes `workhorse.handler.registered` to standard output one time. The `log` logger gets no
//! record of the worker. The process exits with status 1 if it does.

use std::sync::atomic::{AtomicUsize, Ordering};

use workhorse::deadpool_postgres::tokio_postgres::NoTls;
use workhorse::deadpool_postgres::{Config, PoolConfig, Runtime};
use workhorse::{HandlerContext, Worker, WorkerOptions};

static RECORDS: AtomicUsize = AtomicUsize::new(0);

struct Counting;

impl log::Log for Counting {
    fn enabled(&self, _: &log::Metadata<'_>) -> bool {
        true
    }

    fn log(&self, record: &log::Record<'_>) {
        RECORDS.fetch_add(1, Ordering::SeqCst);
        eprintln!("log record: {}", record.args());
    }

    fn flush(&self) {}
}

fn main() {
    log::set_logger(&Counting).unwrap();
    log::set_max_level(log::LevelFilter::Trace);
    // The feature reaches this build: a `tracing` event without a subscriber goes to `log`.
    tracing::info!("feature check");
    assert_eq!(RECORDS.load(Ordering::SeqCst), 1, "log-always is not active");
    let mut config = Config::new();
    config.dbname = Some("unused".into());
    config.pool = Some(PoolConfig::new(4));
    let pool = config.create_pool(Some(Runtime::Tokio1), NoTls).unwrap();
    let worker = Worker::new(pool, WorkerOptions::default()).unwrap();
    worker.handle("feature.task", |_: serde_json::Value, _: HandlerContext| async {
        Ok(serde_json::Value::Null)
    });
    let records = RECORDS.load(Ordering::SeqCst) - 1;
    if records != 0 {
        eprintln!("the log logger got {records} worker records");
        std::process::exit(1);
    }
}
