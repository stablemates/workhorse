//! Registers one handler without a `tracing` subscriber. The worker writes
//! `workhorse.handler.registered` to standard output, also though `tracing` removes each event.

use workhorse::deadpool_postgres::tokio_postgres::NoTls;
use workhorse::deadpool_postgres::{Config, PoolConfig, Runtime};
use workhorse::{HandlerContext, Worker, WorkerOptions};

fn main() {
    // The feature reaches this build: `tracing` removes each event at compile time.
    assert_eq!(tracing::level_filters::STATIC_MAX_LEVEL, tracing::level_filters::LevelFilter::OFF);
    let mut config = Config::new();
    config.dbname = Some("unused".into());
    config.pool = Some(PoolConfig::new(4));
    let pool = config.create_pool(Some(Runtime::Tokio1), NoTls).unwrap();
    let worker = Worker::new(pool, WorkerOptions::default()).unwrap();
    worker.handle("feature.task", |_: serde_json::Value, _: HandlerContext| async {
        Ok(serde_json::Value::Null)
    });
}
