//! The standard output writer in a child process (ADR 0131 sections 5.3 and 5.7).
//!
//! Each test starts this test binary again as a child that runs one test, `child_process`, with
//! the mode in `WORKHORSE_STDOUT_LOG_CHILD`. Without that variable, `child_process` does nothing.
//! The child writes through the real standard output of the process, and ends with
//! `std::process::exit(0)` as its path ends, so the test harness writes no summary after the
//! records. The harness writes only its header (`HEADER`) before the child test starts. The child
//! needs the writer of this crate to keep a copy of each line, so these tests are crate tests.

use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio_postgres::NoTls;

use crate::stdout_log::{worker_log, Output, ProcessStdout, Resource, WorkerLog, Writer};
use crate::{EnqueueOptions, HandlerContext, Queue, Worker, WorkerOptions};

use super::support::scratch_database;

const MODE: &str = "WORKHORSE_STDOUT_LOG_CHILD";
const URL: &str = "WORKHORSE_STDOUT_LOG_CHILD_URL";
const COPY: &str = "WORKHORSE_STDOUT_LOG_CHILD_COPY";
const TASK: &str = "WORKHORSE_STDOUT_LOG_CHILD_TASK";
const QUEUE: &str = "rust-stdout-log";
const CHILD: &str = "crate_private_tests::stdout_log_process::child_process";
/// The lines that the terse test harness writes before the child test starts.
const HEADER: &str = "\nrunning 1 test\n";
/// The lines of the `[real pipe]` child. Their size is much more than the buffer of a pipe.
const PIPE_LINES: usize = 5_000;
const CLOSED_REPORT: &str =
    "Workhorse stopped writing log records because standard output is closed";

/// Starts the child for `mode` with piped standard output and standard error.
fn child(mode: &str, environment: &[(&str, &str)]) -> std::process::Child {
    let mut command = Command::new(std::env::current_exe().unwrap());
    command
        .args([CHILD, "--exact", "--nocapture", "--test-threads=1", "-q"])
        .env(MODE, mode)
        .env_remove("WORKHORSE_LOG_LEVEL")
        .env_remove("OTEL_SERVICE_NAME")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (name, value) in environment {
        command.env(name, value);
    }
    command.spawn().unwrap()
}

/// The longest time that a child of a test can run.
const CHILD_DEADLINE: Duration = Duration::from_secs(120);

/// A child that a thread kills at [`CHILD_DEADLINE`]. A killed child closes its pipes, so a read of
/// the test returns and the test fails. A writer that waits forever thus does not hang the job.
struct Watched {
    child: Arc<Mutex<std::process::Child>>,
    deadline: Instant,
}

impl Watched {
    fn new(child: std::process::Child) -> Self {
        let child = Arc::new(Mutex::new(child));
        let deadline = Instant::now() + CHILD_DEADLINE;
        let watched = Arc::clone(&child);
        std::thread::spawn(move || loop {
            {
                let mut child = watched.lock().unwrap();
                if !matches!(child.try_wait(), Ok(None)) {
                    return;
                }
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    return;
                }
            }
            std::thread::sleep(Duration::from_millis(50));
        });
        Self { child, deadline }
    }

    /// The exit status. It fails the test if the child did not exit before the deadline.
    fn wait(&self) -> std::process::ExitStatus {
        loop {
            if let Some(status) = self.child.lock().unwrap().try_wait().unwrap() {
                assert!(Instant::now() < self.deadline, "the child ran past its deadline");
                return status;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

impl Drop for Watched {
    /// Kills and reaps the child also when an assertion of the test panics before [`Watched::wait`],
    /// so no child stays as a zombie until the test binary exits.
    fn drop(&mut self) {
        let mut child = self.child.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// Reads all of `source` on its own thread.
fn read_all(mut source: impl Read + Send + 'static) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        source.read_to_end(&mut bytes).unwrap();
        bytes
    })
}

/// The role of the child process. Each mode ends the process when its path ends.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn child_process() {
    let Ok(mode) = std::env::var(MODE) else { return };
    match mode.as_str() {
        "pipe" => {
            let log = WorkerLog::from_values(None, None).unwrap();
            let pad = "x".repeat(200);
            for index in 0..PIPE_LINES {
                worker_log!(
                    log,
                    info,
                    "workhorse.example.line",
                    "Line",
                    workhorse.example.index = index,
                    workhorse.example.pad = %pad
                );
            }
        }
        "once-default" | "once-debug" | "run-default" => one_shot(&mode).await,
        other => panic!("unknown child mode {other}"),
    }
    std::process::exit(0);
}

/// The real standard output, with a copy of each line that it gets in a file.
struct Recording {
    copy: Mutex<std::fs::File>,
}

impl Output for Recording {
    fn write_line(&self, line: &[u8]) -> std::io::Result<()> {
        self.copy.lock().unwrap().write_all(line)?;
        ProcessStdout.write_line(line)
    }
}

/// Runs one public run path on the one task of the database of the parent.
async fn one_shot(mode: &str) {
    let copy = std::fs::File::create(std::env::var(COPY).unwrap()).unwrap();
    let writer = Arc::new(Writer::new(
        Box::new(Recording { copy: Mutex::new(copy) }),
        Box::new(|message| eprintln!("{message}")),
    ));
    let threshold = if mode == "once-debug" { Some(5) } else { Some(9) };
    let log = WorkerLog::new(threshold, Resource::new("unknown_service:rust".into()), writer);
    let url = std::env::var(URL).unwrap();
    let manager = deadpool_postgres::Manager::new(url.parse().unwrap(), NoTls);
    let pool = deadpool_postgres::Pool::builder(manager).max_size(4).build().unwrap();
    let options = WorkerOptions {
        queues: vec![QUEUE.into()],
        worker_name: Some("rust-stdout-log-child".into()),
        polling_only: true,
        poll_interval: Some(Duration::from_millis(20)),
        ..WorkerOptions::default()
    };
    let worker = Worker::with_log(pool, options, Ok(log)).unwrap();
    worker.handle("log.succeed", |_: Value, _: HandlerContext| async { Ok(json!({})) });
    if mode == "run-default" {
        let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
        let task: uuid::Uuid = std::env::var(TASK).unwrap().parse().unwrap();
        let waiter = tokio::spawn(async move {
            let admin = crate::Admin::connect(&url).await.unwrap();
            while admin.get_task(task).await.unwrap().map(|task| task.state)
                != Some(crate::TaskState::Succeeded)
            {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            let _ = stop.send(());
        });
        worker
            .run(async move {
                let _ = stopped.await;
            })
            .await
            .unwrap();
        waiter.await.unwrap();
    } else {
        assert!(worker.run_once().await.unwrap(), "the child ran no task");
    }
}

// [real pipe] With a slow reader, each line arrives complete and in order. When the parent closes
// the read end, the next write gets EPIPE, the writer turns off its route with one report, and the
// child exits with status 0.
#[test]
fn a_real_pipe_gets_complete_lines_and_a_closed_reader_ends_nothing() {
    let mut child = child("pipe", &[]);
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let stderr = child.stderr.take().unwrap();
    let child = Watched::new(child);
    let mut header = String::new();
    for _ in 0..HEADER.lines().count() {
        stdout.read_line(&mut header).unwrap();
    }
    assert_eq!(header, HEADER);
    let mut line = Vec::new();
    for index in 0..500 {
        line.clear();
        stdout.read_until(b'\n', &mut line).unwrap();
        assert_eq!(line.last(), Some(&b'\n'), "line {index} is not complete");
        let record: Value = serde_json::from_slice(&line).expect("each line is one JSON object");
        assert_eq!(record["attributes"]["workhorse.example.index"], index);
        if index % 100 == 0 {
            std::thread::sleep(Duration::from_millis(20));
        }
    }
    drop(stdout);
    let stderr = String::from_utf8(read_all(stderr).join().unwrap()).unwrap();
    let status = child.wait();
    assert!(status.success(), "{status:?}: {stderr}");
    assert_eq!(stderr.matches(CLOSED_REPORT).count(), 1, "{stderr}");
}

/// The lines of the standard output of a one-shot child, after the header of the harness, and the
/// lines of its copy file.
async fn one_shot_output(mode: &str) -> Option<(Vec<Value>, Vec<String>)> {
    let database = scratch_database(&format!("stdout_log_{}", mode.replace('-', "_"))).await?;
    let queue = Queue::connect(database.url(), QUEUE).await.unwrap();
    let task =
        queue.enqueue("log.succeed", &json!({}), EnqueueOptions::default()).await.unwrap().task_id;
    let directory =
        std::env::temp_dir().join(format!("workhorse-stdout-log-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&directory).unwrap();
    let copy = directory.join("copy.ndjson");
    let output = tokio::task::spawn_blocking({
        let (url, copy, mode, task) = (
            database.url().to_owned(),
            copy.to_str().unwrap().to_owned(),
            mode.to_owned(),
            task.to_string(),
        );
        move || {
            let environment = [(URL, url.as_str()), (COPY, copy.as_str()), (TASK, task.as_str())];
            let mut child = child(&mode, &environment);
            let stdout = read_all(child.stdout.take().unwrap());
            let stderr = read_all(child.stderr.take().unwrap());
            let status = Watched::new(child).wait();
            std::process::Output {
                status,
                stdout: stdout.join().unwrap(),
                stderr: stderr.join().unwrap(),
            }
        }
    })
    .await
    .unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{mode}: {:?}: {stderr}", output.status);
    let stdout = String::from_utf8(output.stdout).unwrap();
    let records = stdout.strip_prefix(HEADER).unwrap_or_else(|| panic!("{mode}: {stdout:?}"));
    assert!(records.ends_with('\n'), "{mode}: standard output does not end with a line end");
    let copied = std::fs::read_to_string(&copy).unwrap();
    std::fs::remove_dir_all(&directory).unwrap();
    assert_eq!(records, copied, "{mode}: standard output is not the copy of the writer");
    let lines: Vec<String> = copied.lines().map(str::to_owned).collect();
    let parsed = lines.iter().map(|line| serde_json::from_str(line).unwrap()).collect();
    Some((parsed, lines))
}

fn names(records: &[Value]) -> Vec<&str> {
    records.iter().filter_map(|record| record["eventName"].as_str()).collect()
}

// [one-shot exit] `run_once` at the default threshold: the last eligible record of the path is
// complete when the process ends, and no DEBUG record is written.
#[tokio::test]
async fn a_one_shot_run_ends_with_its_complete_records() {
    let Some((records, _)) = one_shot_output("once-default").await else { return };
    let finished: Vec<&Value> = records
        .iter()
        .filter(|record| record["eventName"] == "workhorse.task.execution_finished")
        .collect();
    assert_eq!(finished.len(), 1, "{:?}", names(&records));
    assert_eq!(finished[0]["attributes"]["workhorse.handler.outcome"], "succeeded");
    assert!(records.iter().all(|record| record["severityText"] != "DEBUG"), "{records:?}");

    // At debug, `workhorse.handler.finished` follows the execution record. Other debug records
    // can follow it.
    let Some((records, _)) = one_shot_output("once-debug").await else { return };
    let events = names(&records);
    let finished = events.iter().position(|name| *name == "workhorse.task.execution_finished");
    let handler = events.iter().position(|name| *name == "workhorse.handler.finished");
    assert!(
        matches!((finished, handler), (Some(finished), Some(handler)) if finished < handler),
        "{events:?}"
    );

    // A long run ends with `workhorse.worker.stopped`.
    let Some((records, _)) = one_shot_output("run-default").await else { return };
    assert!(names(&records).contains(&"workhorse.worker.stopped"), "{:?}", names(&records));
}
