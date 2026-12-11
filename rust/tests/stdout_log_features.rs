//! The stdout route of the worker under `tracing` features of the application (ADR 0131 section
//! 3.1).
//!
//! `max_level_off` and the other static level features remove each `tracing` event at compile
//! time, and `log-always` also sends each event to the `log` facade. Cargo unifies the features of
//! one build, so each case is a small crate with its own workspace under
//! `rust/tests/stdout_log_features/`. This test copies each crate into
//! `target/stdout-log-features/`, with an absolute path to this crate and the lock file of the
//! repository, builds it offline, and runs it without a `tracing` subscriber:
//!
//! - `[static max level off]`: standard output gets `workhorse.handler.registered`.
//! - `[log always]`: standard output gets the record one time, and the `log` logger gets nothing.

use std::path::{Path, PathBuf};
use std::process::Command;

fn repository() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_owned()
}

/// Copies the case crate `name` into a scratch directory and returns its manifest.
fn prepare(name: &str) -> PathBuf {
    let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/stdout_log_features").join(name);
    let scratch = repository().join("target/stdout-log-features").join(name);
    std::fs::create_dir_all(scratch.join("src")).unwrap();
    let manifest = std::fs::read_to_string(source.join("Cargo.toml")).unwrap();
    let crate_path = env!("CARGO_MANIFEST_DIR").replace('\\', "/");
    let manifest = manifest.replace(
        "workhorse = { path = \"../../..\" }",
        &format!("workhorse = {{ path = \"{crate_path}\" }}"),
    );
    assert!(manifest.contains(&crate_path), "{name}: the manifest has no path to workhorse");
    write_if_changed(&scratch.join("Cargo.toml"), manifest.as_bytes());
    let main = std::fs::read(source.join("src/main.rs")).unwrap();
    write_if_changed(&scratch.join("src/main.rs"), &main);
    // The lock file of the repository pins each dependency, so the offline build needs no
    // version that the workspace does not already use.
    if !scratch.join("Cargo.lock").exists() {
        std::fs::copy(repository().join("Cargo.lock"), scratch.join("Cargo.lock")).unwrap();
    }
    scratch.join("Cargo.toml")
}

fn write_if_changed(path: &Path, contents: &[u8]) {
    if std::fs::read(path).ok().as_deref() != Some(contents) {
        std::fs::write(path, contents).unwrap();
    }
}

/// Builds and runs the case crate `name` with `WORKHORSE_LOG_LEVEL=debug`, and returns its
/// standard output. The process must exit with status 0.
fn run(name: &str) -> String {
    let manifest = prepare(name);
    let output = Command::new(env!("CARGO"))
        .args(["run", "--quiet", "--offline", "--manifest-path"])
        .arg(&manifest)
        .env("CARGO_TARGET_DIR", repository().join("target/stdout-log-features/target"))
        .env("WORKHORSE_LOG_LEVEL", "debug")
        .env_remove("OTEL_SERVICE_NAME")
        .env_remove("RUSTFLAGS")
        .output()
        .unwrap();
    let stdout = String::from_utf8(output.stdout).unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{name}: {:?}\n{stdout}\n{stderr}", output.status);
    stdout
}

/// Checks that `stdout` is exactly one `workhorse.handler.registered` record.
fn assert_one_record(name: &str, stdout: &str) {
    let lines: Vec<&str> = stdout.lines().collect();
    assert_eq!(lines.len(), 1, "{name}: {stdout}");
    let record: serde_json::Value = serde_json::from_str(lines[0]).unwrap();
    assert_eq!(record["eventName"], "workhorse.handler.registered", "{name}: {stdout}");
    assert_eq!(record["attributes"]["workhorse.task.type"], "feature.task", "{name}: {stdout}");
    assert_eq!(record["resource"]["telemetry.sdk.language"], "rust", "{name}: {stdout}");
}

#[test]
fn a_static_max_level_off_build_still_writes_the_record() {
    assert_one_record("static_max_level_off", &run("static_max_level_off"));
}

#[test]
fn a_log_always_build_writes_the_record_once_and_nothing_to_log() {
    assert_one_record("log_always", &run("log_always"));
}
