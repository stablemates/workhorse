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

/// `url` with `sslmode=disable`. A test that compares the standard error exactly uses it, because a
/// local server with TLS gives the TLS warning for the default `prefer`.
fn plain_text(url: &str) -> String {
    if url.starts_with("postgres://") || url.starts_with("postgresql://") {
        let separator = if url.contains('?') { '&' } else { '?' };
        format!("{url}{separator}sslmode=disable")
    } else {
        format!("{url} sslmode=disable")
    }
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
    let url = &plain_text(database.url());
    let version = current_version();
    let env = [("DATABASE_URL", url.as_str())];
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
        outcome(&workhorse(&["migrate"], &[("DATABASE_URL", &plain_text(database.url()))]));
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

/// The line on standard error for a connection that uses TLS and does not verify the server.
const UNVERIFIED_TLS_WARNING: &str = "Warning: The connection to PostgreSQL uses TLS, but the command does not verify the server certificate. Set sslmode=verify-full in the database URL to verify it.\n";

/// A TLS stub in front of the test database, with the root certificate of its certificate.
struct TlsProxy {
    port: u16,
    root: std::path::PathBuf,
    directory: std::path::PathBuf,
}

impl Drop for TlsProxy {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.directory);
    }
}

/// Start a TLS stub in front of the server of `upstream`. The stub accepts an SSLRequest, does the
/// TLS handshake with a certificate for 127.0.0.1 and localhost, and then copies the bytes of the
/// session to the server without TLS. It refuses a GSSENCRequest. A startup without TLS goes to
/// the server unchanged. Thus a run through the stub uses TLS whatever the TLS setting of the test
/// database is. Without `accept_tls`, the stub refuses each SSLRequest, as a server without TLS
/// does. The stub runs until the test runtime ends.
async fn tls_proxy(upstream: &tokio_postgres::Config, accept_tls: bool) -> TlsProxy {
    use std::sync::Arc;

    use rcgen::{BasicConstraints, CertificateParams, CertifiedIssuer, IsCa, KeyPair};
    use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let mut authority = CertificateParams::new(Vec::<String>::new()).expect("CA parameters");
    authority.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    let authority = CertifiedIssuer::self_signed(authority, KeyPair::generate().expect("a key"))
        .expect("a CA certificate");
    let key = KeyPair::generate().expect("a server key");
    let certificate = CertificateParams::new(vec!["127.0.0.1".to_owned(), "localhost".to_owned()])
        .expect("server parameters")
        .signed_by(&key, &authority)
        .expect("a server certificate");
    let directory = std::env::temp_dir().join(format!(
        "workhorse-schema-cli-tls-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&directory).expect("a test directory");
    let root = directory.join("root.pem");
    std::fs::write(&root, authority.pem()).expect("write the root certificate");
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .expect("TLS versions")
        .with_no_client_auth()
        .with_single_cert(
            vec![CertificateDer::from(certificate.der().to_vec())],
            PrivateKeyDer::from(PrivatePkcs8KeyDer::from(key.serialize_der())),
        )
        .expect("a server configuration");
    let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
    let tokio_postgres::config::Host::Tcp(host) = &upstream.get_hosts()[0] else {
        panic!("the test database must be reachable over TCP");
    };
    let address = (host.clone(), upstream.get_ports().first().copied().unwrap_or(5432));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("a listener");
    let port = listener.local_addr().expect("an address").port();
    tokio::spawn(async move {
        while let Ok((mut client, _)) = listener.accept().await {
            let (acceptor, address) = (acceptor.clone(), address.clone());
            tokio::spawn(async move {
                loop {
                    let mut header = [0u8; 8];
                    if client.read_exact(&mut header).await.is_err() {
                        return;
                    }
                    let size = u32::from_be_bytes(header[..4].try_into().expect("4 bytes"));
                    let code = u32::from_be_bytes(header[4..].try_into().expect("4 bytes"));
                    if !(8..=1 << 16).contains(&size) {
                        return;
                    }
                    // Refuse GSS encryption, and TLS when the stub does not accept it.
                    let refuse = code == 80877104 || (code == 80877103 && !accept_tls);
                    match code {
                        _ if refuse => {
                            if client.write_all(b"N").await.is_err() {
                                return;
                            }
                            continue;
                        }
                        80877103 => {
                            if client.write_all(b"S").await.is_err() {
                                return;
                            }
                            let Ok(mut encrypted) = acceptor.accept(client).await else { return };
                            let Ok(mut server) = tokio::net::TcpStream::connect(address).await
                            else {
                                return;
                            };
                            let _ =
                                tokio::io::copy_bidirectional(&mut encrypted, &mut server).await;
                        }
                        _ => {
                            let Ok(mut server) = tokio::net::TcpStream::connect(address).await
                            else {
                                return;
                            };
                            let mut rest = vec![0u8; size as usize - 8];
                            if client.read_exact(&mut rest).await.is_err()
                                || server.write_all(&header).await.is_err()
                                || server.write_all(&rest).await.is_err()
                            {
                                return;
                            }
                            let _ = tokio::io::copy_bidirectional(&mut client, &mut server).await;
                        }
                    }
                    return;
                }
            });
        }
    });
    TlsProxy { port, root, directory }
}

/// `text` as a value of a key-value connection string.
fn quoted(text: &str) -> String {
    format!("'{}'", text.replace('\\', "\\\\").replace('\'', "\\'"))
}

/// Run the binary with `url` as `--database-url`, off the threads of the runtime that runs the
/// stub.
async fn run_on(url: String, action: &'static str) -> (Option<i32>, String, String) {
    tokio::task::spawn_blocking(move || outcome(&workhorse(&[action, "--database-url", &url], &[])))
        .await
        .expect("the run")
}

/// A key-value connection string to the database of `upstream` through the stub at `port`.
fn through(upstream: &tokio_postgres::Config, database: &str, port: u16) -> String {
    let mut base = format!(
        "host=127.0.0.1 port={port} user={} dbname={}",
        quoted(upstream.get_user().expect("a user")),
        quoted(database)
    );
    if let Some(password) = upstream.get_password() {
        base.push_str(&format!(" password={}", quoted(&String::from_utf8_lossy(password))));
    }
    base
}

/// A connection that uses TLS and does not verify the server gives one warning before the report.
/// A verified connection, a connection without TLS, and a failed connection give no warning.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_tls_connection_that_does_not_verify_the_server_gives_one_warning() {
    let Some(database) = scratch_database("schema_cli_tls").await else { return };
    let upstream: tokio_postgres::Config = database.url().parse().expect("the scratch URL");
    let proxy = tls_proxy(&upstream, true).await;
    let report = format!("Workhorse schema v{} is already current.\n", current_version());
    let base = through(&upstream, database.name(), proxy.port);
    let root = quoted(&proxy.root.display().to_string());
    for (options, stderr) in [
        ("sslmode=require".to_owned(), UNVERIFIED_TLS_WARNING),
        (String::new(), UNVERIFIED_TLS_WARNING),
        (format!("sslmode=verify-full sslrootcert={root}"), ""),
        (format!("sslmode=verify-ca sslrootcert={root}"), ""),
        // As libpq does, a root certificate file makes require verify the chain.
        (format!("sslmode=require sslrootcert={root}"), ""),
        ("sslmode=disable".to_owned(), ""),
    ] {
        let got = run_on(format!("{base} {options}"), "migrate").await;
        assert_eq!(got, (Some(0), report.clone(), stderr.to_owned()), "{options}");
    }
    // A connection that failed gives no warning.
    let got =
        run_on(format!("{base} sslmode=require dbname=workhorse_schema_tls_missing"), "install")
            .await;
    assert_eq!(
        got,
        (
            Some(1),
            String::new(),
            "Error: PostgreSQL refused the connection: the database does not exist (3D000). The database URL came from the --database-url option.\n"
                .to_owned()
        )
    );
    // A prefer connection to a server that refuses TLS has no TLS, and gives no warning.
    let plain = tls_proxy(&upstream, false).await;
    let base = through(&upstream, database.name(), plain.port);
    let got = run_on(format!("{base} sslmode=prefer"), "migrate").await;
    assert_eq!(got, (Some(0), report.clone(), String::new()));
    let got = run_on(format!("{base} sslmode=require"), "migrate").await;
    assert_eq!(got.0, Some(1), "{got:?}");
}

/// The command writes the TLS warning when the connection opens, before the first step, as the
/// Python and Go commands do. Thus a long run shows the warning while it runs, and a run that a
/// signal stops also showed it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_tls_warning_comes_before_a_run_that_waits() {
    use std::io::BufRead;
    use std::process::Stdio;
    use std::time::{Duration, Instant};

    let Some(database) = scratch_database("schema_cli_tls_wait").await else { return };
    let upstream: tokio_postgres::Config = database.url().parse().expect("the scratch URL");
    let proxy = tls_proxy(&upstream, true).await;
    let admin = database.connect().await;
    let blocker = database.connect().await;
    blocker
        .batch_execute("BEGIN; LOCK TABLE workhorse.schema_version IN ACCESS EXCLUSIVE MODE")
        .await
        .expect("hold a lock on schema_version");
    let url = format!("{} sslmode=require", through(&upstream, database.name(), proxy.port));
    let mut child = Command::new(env!("CARGO_BIN_EXE_workhorse-schema"))
        .args(["migrate", "--database-url", &url])
        .env_remove("WORKHORSE_DATABASE_URL")
        .env_remove("DATABASE_URL")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("start the workhorse binary");
    let stderr = child.stderr.take().expect("standard error");
    let (lines, received) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for line in std::io::BufReader::new(stderr).lines() {
            if lines.send(line).is_err() {
                return;
            }
        }
    });
    // The run reads the schema version, so it waits for the lock of the blocker.
    let waiting =
        "SELECT count(*)::integer FROM pg_locks WHERE locktype = 'relation' AND NOT granted \
                   AND database = (SELECT oid FROM pg_database WHERE datname = current_database())";
    let deadline = Instant::now() + Duration::from_secs(30);
    let mut waiters = 0;
    while waiters == 0 && Instant::now() < deadline {
        waiters = admin.query_one(waiting, &[]).await.expect("poll").get::<_, i32>(0);
        if waiters == 0 {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }
    let first = tokio::task::spawn_blocking(move || received.recv_timeout(Duration::from_secs(5)))
        .await
        .expect("the reader");
    let running = child.try_wait().expect("the state of the run").is_none();
    let _ = child.kill();
    let _ = child.wait();
    blocker.batch_execute("ROLLBACK").await.expect("end the blocker");
    assert_eq!(waiters, 1, "the run waits for the lock");
    assert!(running, "the run waits when the test reads standard error");
    let first = first.expect("a line on standard error while the run waits").expect("a line");
    assert_eq!(format!("{first}\n"), UNVERIFIED_TLS_WARNING);
}

/// The warning reads the connection that the run uses. A first host that finishes the TLS
/// handshake and then fails gives no warning when the next host connects without TLS.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_tls_warning_reads_the_host_that_connects() {
    let Some(database) = scratch_database("schema_cli_tls_failover").await else { return };
    let upstream: tokio_postgres::Config = database.url().parse().expect("the scratch URL");
    // A stub whose server is a closed port: the TLS handshake succeeds, then the session ends.
    let closed = std::net::TcpListener::bind("127.0.0.1:0").expect("a port");
    let mut nowhere = tokio_postgres::Config::new();
    nowhere.host("127.0.0.1").port(closed.local_addr().expect("an address").port());
    drop(closed);
    let broken = tls_proxy(&nowhere, true).await;
    let plain = tls_proxy(&upstream, false).await;
    let report = format!("Workhorse schema v{} is already current.\n", current_version());
    let base = through(&upstream, database.name(), plain.port).replace(
        &format!("host=127.0.0.1 port={}", plain.port),
        &format!("host=127.0.0.1,127.0.0.1 port={},{}", broken.port, plain.port),
    );
    let got = run_on(format!("{base} sslmode=prefer"), "migrate").await;
    assert_eq!(got, (Some(0), report, String::new()));
}
