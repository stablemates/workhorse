//! The `workhorse-schema` binary of the `cli` feature: its output and exit codes for `install` and
//! `migrate`, which copy those of `workhorse schema install` and `workhorse schema migrate` of the
//! Node.js CLI.
//!
//! The database tests run in a scratch database created beside `DATABASE_URL_TEST`. Without that
//! variable a local run skips them and says so on standard error.

mod support;

use std::process::{Command, Output};

use serde_json::Value;
use support::scratch_database;

fn repository_json(relative: &str) -> Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join(relative);
    serde_json::from_str(&std::fs::read_to_string(&path).expect("read")).expect("parse")
}

fn current_version() -> i64 {
    repository_json("sql/schema-plan.json")["currentVersion"].as_i64().expect("currentVersion")
}

/// Run the binary with no database URL in the environment, apart from `env`.
fn workhorse(args: &[&str], env: &[(&str, &str)]) -> Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_workhorse-schema"));
    command.args(args).env_remove("WORKHORSE_DATABASE_URL").env_remove("DATABASE_URL");
    for (key, value) in env {
        command.env(key, value);
    }
    command.output().expect("run the workhorse binary")
}

fn outcome(output: &Output) -> (Option<i32>, String, String) {
    (
        output.status.code(),
        String::from_utf8_lossy(&output.stdout).into_owned(),
        String::from_utf8_lossy(&output.stderr).into_owned(),
    )
}

#[test]
fn a_usage_error_exits_64() {
    let missing = "Error: No database URL. Pass --database-url, or set WORKHORSE_DATABASE_URL or DATABASE_URL.\n";
    assert_eq!(
        outcome(&workhorse(&["migrate"], &[])),
        (Some(64), String::new(), missing.to_owned())
    );
    assert_eq!(
        outcome(&workhorse(&["install"], &[("WORKHORSE_DATABASE_URL", "")])),
        (Some(64), String::new(), missing.to_owned())
    );
    assert_eq!(
        outcome(&workhorse(&["install", "--bogus"], &[])),
        (Some(64), String::new(), "Error: Unknown schema install option: --bogus\n".to_owned())
    );
    assert_eq!(
        outcome(&workhorse(&["status"], &[])),
        (
            Some(64),
            String::new(),
            "Error: The schema status command is only in the Node.js CLI. Run \"workhorse schema status\" from @stablemates/workhorse.\n"
                .to_owned()
        )
    );
    assert_eq!(
        outcome(&workhorse(&[""], &[])),
        (Some(64), String::new(), "Error: Unexpected schema argument: argument\n".to_owned())
    );
}

#[test]
fn help_exits_0_without_a_database() {
    let (code, stdout, stderr) = outcome(&workhorse(&["migrate", "--help"], &[]));
    assert_eq!((code, stderr.as_str()), (Some(0), ""));
    assert!(stdout.starts_with("Usage: workhorse-schema migrate [options]\n"), "{stdout}");
    let (code, stdout, _) = outcome(&workhorse(&[], &[]));
    assert_eq!(code, Some(0));
    assert!(stdout.starts_with("Usage:\n  workhorse-schema install [options]\n"), "{stdout}");
}

#[test]
fn an_unreachable_server_names_the_source_of_the_url() {
    assert_eq!(
        outcome(&workhorse(
            &["migrate", "--database-url", "postgres://workhorse:secret@127.0.0.1:1/none"],
            &[]
        )),
        (
            Some(1),
            String::new(),
            "Error: Could not reach PostgreSQL at 127.0.0.1:1 (ECONNREFUSED). The database URL came from the --database-url option.\n"
                .to_owned()
        )
    );
}

#[tokio::test]
async fn install_and_migrate_write_the_report_of_the_node_cli() {
    let Some(database) = scratch_database("schema_cli_reports").await else { return };
    let url = database.url();
    let version = current_version();
    let env = [("DATABASE_URL", url)];
    assert_eq!(
        outcome(&workhorse(&["migrate"], &env)),
        (Some(0), format!("Workhorse schema v{version} is already current.\n"), String::new())
    );
    let client = database.connect().await;
    client.batch_execute("DROP SCHEMA workhorse CASCADE").await.expect("drop the schema");
    assert_eq!(
        outcome(&workhorse(&["install"], &env)),
        (Some(0), format!("Installed Workhorse schema v{version}.\n"), String::new())
    );
    client
        .batch_execute("ALTER TABLE workhorse.schema_version RENAME COLUMN version TO renamed")
        .await
        .expect("rename the version column");
    assert_eq!(
        outcome(&workhorse(&["migrate"], &env)),
        (
            Some(1),
            String::new(),
            "Error: Unable to read the Workhorse schema version before migration.\nCause: column \"version\" does not exist (SQLSTATE 42703)\n"
                .to_owned()
        )
    );
    // The URL of a database that does not exist, from the variable that wins.
    let missing = url.replace(database.name(), "workhorse_schema_cli_missing");
    assert_eq!(
        outcome(&workhorse(&["migrate"], &[("WORKHORSE_DATABASE_URL", &missing), ("DATABASE_URL", url)])),
        (
            Some(1),
            String::new(),
            "Error: PostgreSQL refused the connection: the database does not exist (3D000). The database URL came from $WORKHORSE_DATABASE_URL.\n"
                .to_owned()
        )
    );
}

#[tokio::test]
async fn a_failed_step_names_the_step_then_the_cause() {
    let Some(database) = scratch_database("schema_cli_step").await else { return };
    // The state of the fixture scenario: an invalid index stops the non-transactional step 0102.
    let fixture = repository_json("protocol/v1/schema-runner.json");
    let scenario = fixture["scenarios"]
        .as_array()
        .expect("scenarios")
        .iter()
        .find(|scenario| scenario["id"] == "a-failed-non-transactional-step-recovers-on-rerun")
        .expect("the scenario");
    let client = database.connect().await;
    for action in scenario["actions"].as_array().expect("actions") {
        if action.get("run").is_some() && action.get("error").is_some() {
            break;
        }
        let Some(sql) = action["sql"].as_str() else { continue };
        let outcome = client.batch_execute(sql).await;
        assert_eq!(outcome.is_err(), action.get("errorContains").is_some(), "{sql}: {outcome:?}");
    }
    let (code, stdout, stderr) =
        outcome(&workhorse(&["migrate"], &[("DATABASE_URL", database.url())]));
    assert_eq!((code, stdout.as_str()), (Some(1), ""));
    let mut lines = stderr.lines();
    assert_eq!(
        lines.next(),
        Some("Error: Workhorse migration 0102-index-the-active-leases-of-each-admission-shard.sql failed part-way and rolled nothing back; the schema is still at its starting version and the body reruns from the beginning")
    );
    let cause = lines.next().expect("a cause line");
    assert!(cause.starts_with("Cause: "), "{stderr}");
    assert!(
        cause.contains("Run DROP INDEX CONCURRENTLY IF EXISTS workhorse.task_runtime_active_queue_shard_idx, then run the migration again.")
            && cause.ends_with(")")
            && cause.contains("(SQLSTATE "),
        "{stderr}"
    );
}

#[test]
fn a_failed_connection_never_prints_the_password() {
    const MARKER: &str = "Pw-Marker-5c1e";
    let urls = [
        // A bad percent escape, which the driver reads as text.
        format!("postgres://user:{MARKER}%zz@127.0.0.1:1/none"),
        // One slash, and no slash, after the scheme.
        format!("postgres:/user:{MARKER}@127.0.0.1:1/none"),
        format!("postgres:user:{MARKER}@127.0.0.1:1/none"),
        // A port that is not a number.
        format!("postgres://user:{MARKER}@127.0.0.1:port/none"),
        // No `@`, so the password reads as a port.
        format!("postgres://user:{MARKER}/none"),
        // A host that does not resolve.
        format!("postgres://user:{MARKER}@no-such-host.invalid/none?connect_timeout=5"),
        // A key-value string with an open quote.
        format!("host=127.0.0.1 port=1 password='{MARKER}"),
    ];
    for url in &urls {
        for output in [
            workhorse(&["migrate", "--database-url", url], &[]),
            workhorse(&["install"], &[("WORKHORSE_DATABASE_URL", url)]),
        ] {
            let (code, stdout, stderr) = outcome(&output);
            assert_eq!(code, Some(1), "{url}: {stderr}");
            assert!(stderr.starts_with("Error: "), "{url}: {stderr}");
            assert!(!stdout.contains(MARKER) && !stderr.contains(MARKER), "{url}: {stderr}");
        }
    }
    assert_eq!(
        outcome(&workhorse(&["migrate", "--database-url", &urls[3]], &[])),
        (
            Some(1),
            String::new(),
            "Error: The database URL is not a valid PostgreSQL connection string. The database URL came from the --database-url option.\n"
                .to_owned()
        )
    );
}

/// A server that answers one connection with a startup error whose message quotes `message`, as a
/// proxy can. It refuses a TLS request with `N`, reads the startup message, and sends an
/// `ErrorResponse`. Each read has a time limit, so the test cannot hang.
fn refusing_server(code: &'static str, message: String) -> (u16, std::thread::JoinHandle<()>) {
    use std::io::{Read, Write};
    use std::net::TcpStream;
    fn packet(socket: &mut TcpStream) -> std::io::Result<Vec<u8>> {
        let mut length = [0; 4];
        socket.read_exact(&mut length)?;
        let length = usize::try_from(u32::from_be_bytes(length)).expect("a length");
        let mut body = vec![0; length.saturating_sub(4)];
        socket.read_exact(&mut body)?;
        Ok(body)
    }
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind a stub server");
    let port = listener.local_addr().expect("the stub address").port();
    let thread = std::thread::spawn(move || {
        let Ok((mut socket, _)) = listener.accept() else { return };
        let _ = socket.set_read_timeout(Some(std::time::Duration::from_secs(5)));
        let Ok(body) = packet(&mut socket) else { return };
        if body == 80_877_103_u32.to_be_bytes() {
            let _ = socket.write_all(b"N");
            if packet(&mut socket).is_err() {
                return;
            }
        }
        let fields = format!("SFATAL\0VFATAL\0C{code}\0M{message}\0\0");
        let length = u32::try_from(fields.len() + 4).expect("a short message");
        let mut reply = vec![b'E'];
        reply.extend(length.to_be_bytes());
        reply.extend(fields.as_bytes());
        let _ = socket.write_all(&reply);
    });
    (port, thread)
}

#[test]
fn a_startup_error_of_a_proxy_never_prints_the_password() {
    const MARKER: &str = "PW-MARKER-1389";
    let refused = "Error: PostgreSQL refused the connection";
    let source = "The database URL came from the --database-url option.";
    for (code, expected) in [
        ("28P01", format!("{refused}: password authentication failed (28P01). {source}\n")),
        (
            "57P03",
            format!("{refused}: the server does not accept connections now (57P03). {source}\n"),
        ),
        ("XX000", format!("{refused}. {source}\n")),
    ] {
        let (port, server) =
            refusing_server(code, format!("proxy rejected password={MARKER}\u{1b}[31m"));
        let url = format!("postgres://u:{MARKER}@127.0.0.1:{port}/x");
        let output = workhorse(&["migrate", "--database-url", &url], &[]);
        server.join().expect("the stub server");
        let (status, stdout, stderr) = outcome(&output);
        assert!(!stdout.contains(MARKER) && !stderr.contains(MARKER), "{code}: {stderr}");
        assert_eq!((status, stdout, stderr), (Some(1), String::new(), expected), "{code}");
    }
}

/// A server that opens one session without TLS and then answers the first query with a message
/// of an unknown type that quotes `text`. Without `text`, it resets the connection instead. The
/// reset sets `SO_LINGER` on the file descriptor, so the server is only on Unix.
#[cfg(unix)]
fn breaking_server(text: Option<&'static str>) -> (u16, std::thread::JoinHandle<()>) {
    use std::io::{Read, Write};
    use std::net::TcpStream;
    fn packet(socket: &mut TcpStream, tagged: bool) -> std::io::Result<Vec<u8>> {
        if tagged {
            socket.read_exact(&mut [0; 1])?;
        }
        let mut length = [0; 4];
        socket.read_exact(&mut length)?;
        let length = usize::try_from(u32::from_be_bytes(length)).expect("a length");
        let mut body = vec![0; length.saturating_sub(4)];
        socket.read_exact(&mut body)?;
        Ok(body)
    }
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind a stub server");
    let port = listener.local_addr().expect("the stub address").port();
    let thread = std::thread::spawn(move || {
        let Ok((mut socket, _)) = listener.accept() else { return };
        let _ = socket.set_read_timeout(Some(std::time::Duration::from_secs(5)));
        let Ok(body) = packet(&mut socket, false) else { return };
        if body == 80_877_103_u32.to_be_bytes() {
            let _ = socket.write_all(b"N");
            if packet(&mut socket, false).is_err() {
                return;
            }
        }
        // AuthenticationOk, BackendKeyData, and ReadyForQuery.
        let mut reply = vec![b'R', 0, 0, 0, 8, 0, 0, 0, 0];
        reply.extend([b'K', 0, 0, 0, 12, 0, 0, 0, 7, 0, 0, 0, 9]);
        reply.extend([b'Z', 0, 0, 0, 5, b'I']);
        let Ok(()) = socket.write_all(&reply) else { return };
        let Ok(_) = packet(&mut socket, true) else { return };
        let Some(text) = text else {
            // A linger time of zero makes the close send a reset.
            use std::os::fd::AsRawFd;
            let linger = libc::linger { l_onoff: 1, l_linger: 0 };
            let size =
                libc::socklen_t::try_from(std::mem::size_of::<libc::linger>()).expect("size");
            // SAFETY: the descriptor is open, and `linger` is a valid value of its size.
            let set = unsafe {
                libc::setsockopt(
                    socket.as_raw_fd(),
                    libc::SOL_SOCKET,
                    libc::SO_LINGER,
                    std::ptr::from_ref(&linger).cast(),
                    size,
                )
            };
            assert_eq!(set, 0, "set SO_LINGER");
            return;
        };
        let length = u32::try_from(text.len() + 4).expect("a short text");
        let mut reply = vec![b'x'];
        reply.extend(length.to_be_bytes());
        reply.extend(text.as_bytes());
        let _ = socket.write_all(&reply);
    });
    (port, thread)
}

#[cfg(unix)]
#[test]
fn a_failure_after_the_connection_opens_prints_no_socket_text() {
    const MARKER: &str = "fe80::1%Zone-Marker-1389";
    for (text, expected) in [
        // The display of a driver error holds no text of its cause.
        (Some(MARKER), "Error: error parsing response from server\n"),
        // tokio-postgres keeps a socket error of an open connection in the connection task, and
        // gives the query `connection closed`.
        (None, "Error: connection closed\n"),
    ] {
        let (port, server) = breaking_server(text);
        let url = format!("postgres://u:p@127.0.0.1:{port}/x?sslmode=disable");
        let output = workhorse(&["migrate"], &[("DATABASE_URL", &url)]);
        server.join().expect("the stub server");
        let (status, stdout, stderr) = outcome(&output);
        assert!(!stderr.contains("Zone-Marker") && !stderr.contains("unknown message"), "{stderr}");
        assert_eq!((status, stdout.as_str(), stderr.as_str()), (Some(1), "", expected), "{text:?}");
    }
}

#[test]
fn a_usage_error_never_prints_a_database_url() {
    const MARKER: &str = "Pw-Marker-77b2";
    let url = format!("postgres://user:{MARKER}@db.example/app");
    let option_value = format!("--bogus={url}");
    for arguments in [
        vec![url.as_str()],
        vec!["migrate", url.as_str()],
        vec!["install", "--", url.as_str()],
        vec!["migrate", "--bogus", url.as_str()],
        vec!["migrate", option_value.as_str()],
    ] {
        let (status, stdout, stderr) = outcome(&workhorse(&arguments, &[]));
        assert_eq!(status, Some(64), "{arguments:?}: {stderr}");
        assert!(!stdout.contains(MARKER) && !stderr.contains(MARKER), "{arguments:?}: {stderr}");
    }
    assert_eq!(
        outcome(&workhorse(&[url.as_str()], &[])).2,
        "Error: Unknown schema command. Use \"workhorse-schema --help\" for the commands.\n"
    );
    assert_eq!(
        outcome(&workhorse(&["migrate", url.as_str()], &[])).2,
        "Error: Unexpected schema migrate argument: argument\n"
    );
    assert_eq!(
        outcome(&workhorse(&["migrate", option_value.as_str()], &[])).2,
        "Error: Unknown schema migrate option: --bogus\n"
    );
}
