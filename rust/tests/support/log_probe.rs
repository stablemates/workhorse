//! The Rust probe of the log format gate (ADR 0131 section 8, `scripts/log-format-gate.ts`).
//!
//! The probe runs the gate scenario with no `tracing` subscriber, so the worker writes its records
//! to standard output as JSON lines. The probe itself writes nothing to standard output. A failure
//! goes to standard error, and the probe exits 1. The operations page explains the records:
//! https://workhorse.run/docs/operations
//!
//! The probe is a test program, so `rust/Cargo.toml` names it as an example outside `examples/`.
//!
//!   WORKHORSE_LOG_PROBE_DATABASE_URL=<test database> cargo run -p workhorse --example log_probe
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use workhorse::deadpool_postgres::tokio_postgres::NoTls;
use workhorse::deadpool_postgres::{Manager, Pool};
use workhorse::{
    Admin, EnqueueOptions, HandlerContext, HandlerError, Queue, TaskState, Worker, WorkerOptions,
};

const QUEUE: &str = "log-probe";
const WORKER_NAME: &str = "log-probe-worker";
const SETTLE_TIMEOUT: Duration = Duration::from_secs(30);

#[tokio::main]
async fn main() {
    if let Err(error) = probe().await {
        eprintln!("log probe failed: {error}");
        std::process::exit(1);
    }
}

async fn probe() -> Result<(), Box<dyn std::error::Error>> {
    let url = std::env::var("WORKHORSE_LOG_PROBE_DATABASE_URL")
        .ok()
        .filter(|url| !url.is_empty())
        .ok_or("WORKHORSE_LOG_PROBE_DATABASE_URL is required")?;
    // The worker reports this maximum as workhorse.worker.pool_max_size.
    let pool = Pool::builder(Manager::new(url.parse()?, NoTls)).max_size(4).build()?;
    let queue = Queue::new(pool.clone(), QUEUE);
    let succeed = queue.enqueue("log-probe.succeed", &json!({}), EnqueueOptions::default()).await?;
    let mut no_retry = EnqueueOptions::default();
    no_retry.max_attempts = 1;
    let fail = queue.enqueue("log-probe.fail", &json!({}), no_retry).await?;

    let mut options = WorkerOptions::default();
    options.queues = vec![QUEUE.into()];
    options.concurrency = 1;
    options.polling_only = true;
    options.worker_name = Some(WORKER_NAME.into());
    let worker = Worker::new(pool.clone(), options)?;
    worker.handle("log-probe.succeed", |_: Value, _: HandlerContext| async { Ok(json!({})) });
    worker.handle("log-probe.fail", |_: Value, _: HandlerContext| async {
        Err::<Value, _>(HandlerError::new("log probe failure"))
    });

    // An Admin record is not a worker record, so these reads write nothing to standard output.
    let admin = Admin::new(pool.clone());
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let running = tokio::spawn({
        let worker = worker.clone();
        async move {
            worker
                .run(async move {
                    let _ = stopped.await;
                })
                .await
        }
    });
    let deadline = Instant::now() + SETTLE_TIMEOUT;
    let settled = loop {
        let mut done = true;
        for task in [succeed.task_id, fail.task_id] {
            let state = admin.get_task(task).await?.map(|task| task.state);
            done &= matches!(
                state,
                Some(TaskState::Succeeded | TaskState::Failed | TaskState::Canceled)
            );
        }
        if done {
            break true;
        }
        if Instant::now() > deadline {
            break false;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    let _ = stop.send(());
    running.await??;
    if !settled {
        return Err("the probe tasks did not reach a final state".into());
    }
    pool.close();
    Ok(())
}
