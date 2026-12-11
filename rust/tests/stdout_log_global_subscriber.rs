//! A global `tracing` subscriber gets each worker record, and standard output gets none
//! (ADR 0131 section 3.1).
//!
//! A process can set the global default subscriber one time only, so this test binary has its
//! own file. The test starts this binary again as a child that runs one test, `child_process`. The
//! child sets the global default, runs a worker on a multi-thread runtime, and checks that the
//! subscriber got the records of the run. The parent reads the standard output of the child, which
//! must hold no Workhorse record. Without `WORKHORSE_GLOBAL_SUBSCRIBER_CHILD_URL`, `child_process`
//! does nothing.

mod support;

use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use support::scratch_database;
use tokio_postgres::NoTls;
use tracing::field::{Field, Visit};
use tracing_subscriber::layer::{Context, SubscriberExt};
use tracing_subscriber::Layer;
use workhorse::{EnqueueOptions, HandlerContext, Queue, Worker, WorkerOptions};

const URL: &str = "WORKHORSE_GLOBAL_SUBSCRIBER_CHILD_URL";
const QUEUE: &str = "rust-global-subscriber";

/// Keeps the event name of each event.
#[derive(Clone, Default)]
struct Names(Arc<Mutex<Vec<String>>>);

impl<S: tracing::Subscriber> Layer<S> for Names {
    fn on_event(&self, event: &tracing::Event<'_>, _: Context<'_, S>) {
        struct Name(Option<String>);
        impl Visit for Name {
            fn record_str(&mut self, field: &Field, value: &str) {
                if field.name() == "event.name" {
                    self.0 = Some(value.to_owned());
                }
            }
            fn record_debug(&mut self, _: &Field, _: &dyn std::fmt::Debug) {}
        }
        let mut name = Name(None);
        event.record(&mut name);
        if let Some(name) = name.0 {
            self.0.lock().unwrap().push(name);
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn child_process() {
    let Ok(url) = std::env::var(URL) else { return };
    let names = Names::default();
    tracing::subscriber::set_global_default(tracing_subscriber::registry().with(names.clone()))
        .unwrap();
    let manager = deadpool_postgres::Manager::new(url.parse().unwrap(), NoTls);
    let pool = deadpool_postgres::Pool::builder(manager).max_size(4).build().unwrap();
    let mut options = WorkerOptions::default();
    options.queues = vec![QUEUE.into()];
    options.polling_only = true;
    let worker = Worker::new(pool, options).unwrap();
    worker.handle("log.succeed", |_: Value, _: HandlerContext| async { Ok(json!({})) });
    assert!(worker.run_once().await.unwrap(), "the child ran no task");
    let names = names.0.lock().unwrap().clone();
    for event in [
        "workhorse.handler.registered",
        "workhorse.task.claimed",
        "workhorse.task.completed",
        "workhorse.task.execution_finished",
        "workhorse.handler.finished",
    ] {
        assert!(names.iter().any(|name| name == event), "{event} is missing from {names:?}");
    }
}

#[tokio::test]
async fn a_global_subscriber_gets_each_worker_record_and_stdout_gets_none() {
    let Some(database) = scratch_database("stdout_log_global_subscriber").await else { return };
    let queue = Queue::connect(database.url(), QUEUE).await.unwrap();
    queue.enqueue("log.succeed", &json!({}), EnqueueOptions::default()).await.unwrap();
    let url = database.url().to_owned();
    let output = tokio::time::timeout(
        Duration::from_secs(60),
        tokio::task::spawn_blocking(move || {
            Command::new(std::env::current_exe().unwrap())
                .args(["child_process", "--exact", "--nocapture", "--test-threads=1"])
                .env(URL, url)
                // The level must not hide a record from standard output: every record is eligible.
                .env("WORKHORSE_LOG_LEVEL", "debug")
                .stdin(Stdio::null())
                .output()
                .unwrap()
        }),
    )
    .await
    .unwrap()
    .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{:?}\n{stdout}\n{stderr}", output.status);
    assert!(stdout.contains("test child_process ... ok"), "{stdout}");
    assert!(!stdout.contains("\"scope\":{\"name\":\"workhorse\"}"), "{stdout}");
}
