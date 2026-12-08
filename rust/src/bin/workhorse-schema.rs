//! `workhorse-schema install` and `workhorse-schema migrate`: the schema step without Node.js
//! (ADR 0128).
//!
//! The binary builds only with the `cli` feature: `cargo install workhorse --features cli`. It
//! copies `workhorse schema install` and `workhorse schema migrate` of the Node.js CLI in
//! `typescript/core/src/cli/workhorse.ts`: the options, the usage errors, the report lines, the
//! `Cause:` lines, and the exit codes 0, 1, and 64. It prints no stack trace. It never prints the
//! database URL, a positional argument, or the value of an option. A failed connection gives a
//! fixed sentence, because a server or a proxy can quote the password in a startup error.
//! `schema status` and `schema contract` stay in the Node.js CLI.
//!
//! The feature turns on the `tls` feature, so the command reads `sslmode` and `sslrootcert` of
//! the URL as libpq does. See the TLS section of `workhorse::schema`. If the connection uses TLS
//! and does not verify the server certificate, the command writes a warning on standard error.
use std::io::{ErrorKind, Write};
use std::net::IpAddr;
use std::process::ExitCode;

use workhorse::schema::{cli, SchemaError, SchemaErrorKind};

/// The exit code of a usage error, `USAGE_EXIT_CODE` of the Node.js CLI.
const USAGE_EXIT_CODE: u8 = 64;

/// The line on standard error for a connection that uses TLS and does not verify the certificate
/// of the server. The Python and Go `workhorse-schema` commands write the same line. The Node.js
/// CLI reads `sslmode=require` as `verify-full`, and this command does not, so the line tells an
/// operator who moves a deployment step from the Node.js CLI to this command.
const UNVERIFIED_TLS_WARNING: &str = "Warning: The connection to PostgreSQL uses TLS, but the command does not verify the server certificate. Set sslmode=verify-full in the database URL to verify it.\n";

const SCHEMA_HELP: &str = "Usage:
  workhorse-schema install [options]
  workhorse-schema migrate [options]

Commands:
  install  Install the Workhorse schema into a clean database.
  migrate  Apply the ordered forward-only migrations to an installed schema.

The \"schema contract\" and \"schema status\" commands are in the Node.js CLI of
@stablemates/workhorse: \"workhorse schema contract\" and \"workhorse schema status\".

Use \"workhorse-schema <command> --help\" for command options.
";

const DATABASE_HELP: &str =
    "  --database-url <url>  Database URL. This takes precedence over all other sources.

The fallback order is WORKHORSE_DATABASE_URL, then DATABASE_URL.
";

const MIGRATE_HELP_TAIL: &str = "
Run this from a deployment step before processes from the new release start. Each migration commits
one version step in its own transaction behind the workhorse:schema-migration advisory lock. An
already-current schema is left unchanged.

The run applies additive steps and stops before a contract step, which only \"workhorse schema
contract\" of the Node.js CLI applies. The stop is reported, not an error: the schema still serves
every protocol it served.

If a step fails, the first line of the error names the step. The lines after it show the PostgreSQL
message, SQLSTATE, DETAIL, and HINT of the cause, when PostgreSQL gives them. For a SQLSTATE that
starts with 22 or 23, a field that can quote the values of a row or an input is withheld.
";

fn install_help() -> String {
    format!(
        "Usage: workhorse-schema install [options]\n\nOptions:\n{DATABASE_HELP}  --help, -h              Show this help.\n"
    )
}

fn migrate_help() -> String {
    format!(
        "Usage: workhorse-schema migrate [options]\n\nOptions:\n{DATABASE_HELP}  --help, -h              Show this help.\n{MIGRATE_HELP_TAIL}"
    )
}

/// The usage error of a command that is not `install` or `migrate`, as the Python and Go runners
/// give it. The Node.js CLI names the command.
const UNKNOWN_COMMAND: &str =
    "Unknown schema command. Use \"workhorse-schema --help\" for the commands.";

/// A usage error: `Error: <message>` on standard error, and exit code 64.
#[derive(Debug, PartialEq, Eq)]
struct Usage(String);

/// Which of the three inputs gave the database URL, named as the reader sets it again.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum UrlSource {
    Option,
    WorkhorseDatabaseUrl,
    DatabaseUrl,
}

impl UrlSource {
    fn sentence(self) -> &'static str {
        match self {
            Self::Option => " The database URL came from the --database-url option.",
            Self::WorkhorseDatabaseUrl => " The database URL came from $WORKHORSE_DATABASE_URL.",
            Self::DatabaseUrl => " The database URL came from $DATABASE_URL.",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Action {
    Install,
    Migrate,
}

/// What the arguments ask for.
#[derive(Debug, PartialEq, Eq)]
enum Command {
    Print(String),
    Run { action: Action, url: String, source: UrlSource },
}

#[derive(Default)]
struct Parsed {
    help: bool,
    database_url: Option<String>,
}

/// Whether a character is in the class `[\w-]` of a JavaScript regular expression.
fn word_or_dash(character: char) -> bool {
    character.is_ascii_alphanumeric() || character == '_' || character == '-'
}

/// The option that `parseCommandArgs` of the Node.js CLI names: the match of `'(--?[\w-]+)` in
/// the `parseArgs` message, which quotes `token`. With no match, the word `option`. The match
/// stops at `=`, so it never holds the value of the option.
fn named_option(token: &str) -> String {
    let Some(rest) = token.strip_prefix('-') else { return "option".to_owned() };
    let run: String = rest.chars().take_while(|character| word_or_dash(*character)).collect();
    if run.is_empty() {
        "option".to_owned()
    } else {
        format!("-{run}")
    }
}

/// Parse the options of `command` as the strict `parseArgs` of Node.js does, with the messages of
/// `parseCommandArgs` in `typescript/core/src/cli/arguments.ts`. The first problem stops the parse.
/// A positional argument is never named, because it can be a database URL in the wrong place. The
/// Node.js CLI names it.
fn parse_options(command: &str, args: &[String], database_url: bool) -> Result<Parsed, Usage> {
    let unknown = |token: &str| Usage(format!("Unknown {command} option: {}", named_option(token)));
    let unexpected = || Usage(format!("Unexpected {command} argument: argument"));
    let mut parsed = Parsed::default();
    let mut index = 0;
    while let Some(token) = args.get(index) {
        index += 1;
        if token == "--" {
            return match args.get(index) {
                Some(_) => Err(unexpected()),
                None => Ok(parsed),
            };
        }
        if let Some(long) = token.strip_prefix("--") {
            let (name, inline) = match long.split_once('=') {
                Some((name, value)) => (name, Some(value)),
                None => (long, None),
            };
            match name {
                // `parseArgs` quotes the option as `-h, --help`.
                "help" if inline.is_some() => return Err(Usage("-h requires a value".to_owned())),
                "help" => parsed.help = true,
                "database-url" if database_url => {
                    let value = match inline {
                        Some(value) => value.to_owned(),
                        None => match args.get(index) {
                            Some(value) if !(value.len() > 1 && value.starts_with('-')) => {
                                index += 1;
                                value.clone()
                            }
                            _ => return Err(Usage("--database-url requires a value".to_owned())),
                        },
                    };
                    parsed.database_url = Some(value);
                }
                _ => return Err(unknown(&format!("--{name}"))),
            }
            continue;
        }
        if token.len() > 1 && token.starts_with('-') {
            for short in token[1..].chars() {
                if short != 'h' {
                    return Err(unknown(&format!("-{short}")));
                }
                parsed.help = true;
            }
            continue;
        }
        return Err(unexpected());
    }
    Ok(parsed)
}

/// The database URL: `--database-url`, then `WORKHORSE_DATABASE_URL`, then `DATABASE_URL`. A
/// `WORKHORSE_DATABASE_URL` that is set but empty wins, and then fails.
fn resolve_url(
    option: Option<String>,
    env: &dyn Fn(&str) -> Option<String>,
) -> Result<(String, UrlSource), Usage> {
    if let Some(url) = option {
        if url.is_empty() {
            return Err(Usage("--database-url requires a value".to_owned()));
        }
        return Ok((url, UrlSource::Option));
    }
    let (url, source) = match env("WORKHORSE_DATABASE_URL") {
        Some(url) => (url, UrlSource::WorkhorseDatabaseUrl),
        None => (env("DATABASE_URL").unwrap_or_default(), UrlSource::DatabaseUrl),
    };
    if url.is_empty() {
        return Err(Usage(
            "No database URL. Pass --database-url, or set WORKHORSE_DATABASE_URL or DATABASE_URL."
                .to_owned(),
        ));
    }
    Ok((url, source))
}

/// The arguments as `runSchemaCommand` of the Node.js CLI reads the arguments after `schema`.
fn parse(args: &[String], env: &dyn Fn(&str) -> Option<String>) -> Result<Command, Usage> {
    let action = args.first().map(String::as_str);
    // An empty first argument reads as no command, as `!action` in the Node.js CLI does. The parse
    // then refuses it as a positional argument.
    if matches!(action, None | Some("" | "--help" | "-h")) {
        let parsed = parse_options("schema", args, false)?;
        if parsed.help || args.is_empty() {
            return Ok(Command::Print(SCHEMA_HELP.to_owned()));
        }
    }
    let action = match action {
        Some("install") => Action::Install,
        Some("migrate") => Action::Migrate,
        Some(node_only @ ("status" | "contract")) => {
            return Err(Usage(format!(
                "The schema {node_only} command is only in the Node.js CLI. Run \"workhorse schema {node_only}\" from @stablemates/workhorse."
            )));
        }
        // The command is not named, because it can be a database URL in the wrong place.
        _ => return Err(Usage(UNKNOWN_COMMAND.to_owned())),
    };
    let command = match action {
        Action::Install => "schema install",
        Action::Migrate => "schema migrate",
    };
    let parsed = parse_options(command, &args[1..], true)?;
    if parsed.help {
        return Ok(Command::Print(match action {
            Action::Install => install_help(),
            Action::Migrate => migrate_help(),
        }));
    }
    let (url, source) = resolve_url(parsed.database_url, env)?;
    Ok(Command::Run { action, url, source })
}

/// Whether a character is a terminal control character that the output must not hold: each C0
/// and C1 control character, apart from the tab and the line break.
fn control(character: char) -> bool {
    matches!(character as u32, 0x00..=0x08 | 0x0b..=0x1f | 0x7f..=0x9f)
}

/// Remove terminal control characters from each line of the output. A server message can quote
/// data, and a control sequence in that data must not change the terminal.
fn without_control(text: &str) -> String {
    text.chars().filter(|character| !control(*character)).collect()
}

/// Text that the server sent, as a field of a `Cause:` line: no control characters, no trailing
/// space, and each continuation line indented.
fn printable(text: &str) -> String {
    without_control(text).trim_end().replace('\n', "\n  ")
}

/// The text that takes the place of a field that can quote stored data.
const WITHHELD: &str = "withheld, because it can quote the values of a row or an input";

/// The socket error under a driver error, if there is one.
fn socket_error(error: &tokio_postgres::Error) -> Option<&std::io::Error> {
    let mut source = std::error::Error::source(error);
    while let Some(current) = source {
        if let Some(io) = current.downcast_ref::<std::io::Error>() {
            return Some(io);
        }
        source = current.source();
    }
    None
}

/// The Node.js error code of a socket failure, when the failure is one that the Node.js CLI names.
fn socket_code(io: &std::io::Error) -> Option<&'static str> {
    match io.kind() {
        ErrorKind::ConnectionRefused => Some("ECONNREFUSED"),
        ErrorKind::ConnectionReset => Some("ECONNRESET"),
        ErrorKind::HostUnreachable => Some("EHOSTUNREACH"),
        ErrorKind::NetworkUnreachable => Some("ENETUNREACH"),
        ErrorKind::BrokenPipe => Some("EPIPE"),
        ErrorKind::TimedOut => Some("ETIMEDOUT"),
        _ if io.to_string().contains("failed to lookup address") => Some("ENOTFOUND"),
        _ => None,
    }
}

/// The sentence of a socket failure, or `None` for an error that is not of the socket, such as a
/// message that the driver cannot parse. A failure that the Node.js CLI names gives its code. Each
/// other error of the operating system gives a fixed sentence without its text, as the Go runner
/// does. Socket text can name the address with its IPv6 zone, and the zone comes from the URL.
fn socket_failure(io: &std::io::Error, url: &str, source: UrlSource) -> Option<String> {
    let Some(code) = socket_code(io) else {
        return io
            .raw_os_error()
            .map(|_| format!("Could not reach PostgreSQL.{}", source.sentence()));
    };
    let at = if code == "ENOTFOUND" { None } else { address(url) };
    let at = at.map(|address| format!(" at {address}")).unwrap_or_default();
    Some(format!("Could not reach PostgreSQL{at} ({code}).{}", source.sentence()))
}

/// `address:port` of a URL with one host that is an IP address. The Node.js CLI names the address
/// of the socket, which is that IP address. A host name is not named, because the CLI does not know
/// the address that it resolved to. The text holds only the numeric address and the port: an IPv6
/// zone is left out, and an IPv6 address has no brackets, as in the Python runner.
fn address(url: &str) -> Option<String> {
    let config: tokio_postgres::Config = url.parse().ok()?;
    let [tokio_postgres::config::Host::Tcp(host)] = config.get_hosts() else { return None };
    let numeric = if host.contains(':') { host.split('%').next()? } else { host.as_str() };
    let ip: IpAddr = numeric.parse().ok()?;
    let port = config.get_ports().first().copied().unwrap_or(5432);
    Some(format!("{ip}:{port}"))
}

/// One sentence for a connection that failed after it opened, as `describeDatabaseFailure` of the
/// Node.js CLI gives it, or `None`. The sentence never holds the URL, because a URL can hold a
/// password. A failure to open the connection is [`SchemaErrorKind::Connection`] with a fixed
/// sentence. Thus the text of a startup error never gets to this function.
fn database_failure(error: &tokio_postgres::Error, url: &str, source: UrlSource) -> Option<String> {
    if let Some(sentence) = socket_error(error).and_then(|io| socket_failure(io, url, source)) {
        return Some(sentence);
    }
    let database = error.as_db_error()?;
    let code = database.code().code();
    (code.starts_with("08") || code.starts_with("28") || code == "3D000").then(|| {
        format!(
            "PostgreSQL refused the connection: {} ({code}).{}",
            database.message(),
            source.sentence()
        )
    })
}

/// The `Cause:`, `Detail:`, and `Hint:` lines of the PostgreSQL error under a failure, as
/// `describeDatabaseCause` of the Node.js CLI gives them.
fn database_cause(error: &tokio_postgres::Error) -> Option<String> {
    let database = error.as_db_error()?;
    let state = database.code().code();
    let data_exception = state.starts_with("22");
    let detail_and_hint = data_exception || state.starts_with("23");
    let message = if data_exception { WITHHELD.to_owned() } else { printable(database.message()) };
    let mut lines = vec![format!("Cause: {message} (SQLSTATE {})", printable(state))];
    if let Some(detail) = database.detail().filter(|detail| !detail.is_empty()) {
        let detail = if detail_and_hint { WITHHELD.to_owned() } else { printable(detail) };
        lines.push(format!("Detail: {detail}"));
    }
    if let Some(hint) = database.hint().filter(|hint| !hint.is_empty()) {
        let hint = if detail_and_hint { WITHHELD.to_owned() } else { printable(hint) };
        lines.push(format!("Hint: {hint}"));
    }
    Some(format!("{}\n", lines.join("\n")))
}

/// The `Cause:` line of a failed step whose cause is not a PostgreSQL error, as
/// `describeStepCause` of the Node.js CLI gives it.
fn step_cause(cause: &tokio_postgres::Error, url: &str, source: UrlSource) -> String {
    if let Some(sentence) = database_failure(cause, url, source) {
        return sentence;
    }
    let message = cause.to_string();
    let first: String = message
        .split('\n')
        .next()
        .unwrap_or_default()
        .chars()
        .filter(|character| !matches!(*character as u32, 0x00..=0x1f | 0x7f..=0x9f))
        .collect();
    let first = first.trim();
    if first.is_empty() {
        "Error".to_owned()
    } else {
        first.to_owned()
    }
}

/// The standard error text of a failed run, as the top-level handler of the Node.js CLI writes
/// it, without the stack trace.
fn describe_failure(error: &SchemaError, url: &str, source: UrlSource) -> String {
    // The library gives a fixed sentence for each of these. It never quotes the URL or a startup
    // error of the server.
    if matches!(error.kind(), SchemaErrorKind::InvalidDatabaseUrl | SchemaErrorKind::Connection) {
        return format!("Error: {}{}\n", error.message(), source.sentence());
    }
    let step_failure = error.is_step_failure();
    let driver = error.database_error();
    if !step_failure {
        if let Some(sentence) = driver.and_then(|driver| database_failure(driver, url, source)) {
            return format!("Error: {sentence}\n");
        }
    }
    // The first line of the stack trace of the Node.js CLI. The PostgreSQL driver of Node.js
    // names its own errors `error`.
    let first = match (error.kind(), driver.and_then(tokio_postgres::Error::as_db_error)) {
        (SchemaErrorKind::Database, Some(database)) => format!("error: {}", database.message()),
        _ => format!("Error: {}", error.message()),
    };
    let mut text = format!("{first}\n");
    // A driver error that the run gives unchanged has no cause of its own.
    let cause = driver.filter(|_| error.kind() != SchemaErrorKind::Database);
    if let Some(cause) = cause {
        if let Some(lines) = database_cause(cause) {
            text.push_str(&lines);
        } else if step_failure {
            text.push_str(&format!("Cause: {}\n", step_cause(cause, url, source)));
        }
    }
    text
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args_os()
        .skip(1)
        .map(|argument| argument.to_string_lossy().into_owned())
        .collect();
    let env = |key: &str| std::env::var_os(key).map(|value| value.to_string_lossy().into_owned());
    let (text, code) = run(&args, &env);
    let written = match code {
        0 => std::io::stdout().write_all(without_control(&text).as_bytes()),
        _ => std::io::stderr().write_all(without_control(&text).as_bytes()),
    };
    if written.is_err() && code == 0 {
        return ExitCode::FAILURE;
    }
    ExitCode::from(code)
}

/// Run one command line, and give its output and its exit code. Exit code 0 writes the output to
/// standard output, and each other code writes it to standard error.
///
/// If the connection uses TLS and does not verify the certificate of the server, the run writes
/// the TLS warning on standard error when the connection opens, before the first step. Thus the
/// warning comes before the output, also for a long run or a run that a signal stops.
fn run(args: &[String], env: &dyn Fn(&str) -> Option<String>) -> (String, u8) {
    let (action, url, source) = match parse(args, env) {
        Ok(Command::Print(text)) => return (text, 0),
        Ok(Command::Run { action, url, source }) => (action, url, source),
        Err(Usage(message)) => return (format!("Error: {message}\n"), USAGE_EXIT_CODE),
    };
    let runtime = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
        Ok(runtime) => runtime,
        Err(error) => return (format!("Error: {error}\n"), 1),
    };
    let mut warn = || {
        // The warning does not change the exit code, also if standard error is closed.
        let _ = std::io::stderr().write_all(UNVERIFIED_TLS_WARNING.as_bytes());
    };
    let outcome = runtime.block_on(async {
        match action {
            Action::Install => {
                cli::install_url(&url, &mut warn).await.map(|report| report.to_string())
            }
            Action::Migrate => {
                cli::migrate_url(&url, &mut warn).await.map(|report| report.to_string())
            }
        }
    });
    match outcome {
        Ok(report) => (format!("{report}\n"), 0),
        Err(error) => (describe_failure(&error, &url, source), 1),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(text: &[&str]) -> Vec<String> {
        text.iter().map(|argument| (*argument).to_owned()).collect()
    }

    fn no_env(_: &str) -> Option<String> {
        None
    }

    fn usage(text: &[&str]) -> String {
        match parse(&args(text), &no_env) {
            Err(Usage(message)) => message,
            Ok(command) => panic!("expected a usage error, parsed {command:?}"),
        }
    }

    #[test]
    fn the_command_prints_its_help() {
        let help = Ok(Command::Print(SCHEMA_HELP.to_owned()));
        assert_eq!(parse(&[], &no_env), help);
        assert_eq!(parse(&args(&["--help"]), &no_env), help);
        assert_eq!(parse(&args(&["-h"]), &no_env), help);
        assert_eq!(parse(&args(&["install", "-h"]), &no_env), Ok(Command::Print(install_help())));
        assert_eq!(parse(&args(&["migrate", "-hh"]), &no_env), Ok(Command::Print(migrate_help())));
    }

    /// Each usage error and the text that `workhorse schema <arguments>` of the Node.js CLI gives
    /// for it, recorded from the Node.js CLI. `NAMELESS_USAGE_ERRORS` holds the errors whose text
    /// differs, because the Node.js CLI names a positional argument there.
    const NODE_USAGE_ERRORS: &[(&[&str], &str)] = &[
        (&["migrate", "--help=yes"], "-h requires a value"),
        (&["migrate", "--help="], "-h requires a value"),
        (&["migrate", "-h=yes"], "Unknown schema migrate option: option"),
        (&["migrate", "--database-url"], "--database-url requires a value"),
        (&["migrate", "--database-url", "--help"], "--database-url requires a value"),
        (&["migrate", "--database-url="], "--database-url requires a value"),
        (&["migrate", "--database-url=x", "--database-url="], "--database-url requires a value"),
        (&["migrate", "--bogus"], "Unknown schema migrate option: --bogus"),
        (&["migrate", "--bogus=1"], "Unknown schema migrate option: --bogus"),
        (&["migrate", "-x"], "Unknown schema migrate option: -x"),
        (&["migrate", "-hx"], "Unknown schema migrate option: -x"),
        (&["migrate", "-xh"], "Unknown schema migrate option: -x"),
        (
            &["migrate", "--"],
            "No database URL. Pass --database-url, or set WORKHORSE_DATABASE_URL or DATABASE_URL.",
        ),
        (&["migrate", "--help", "--bogus"], "Unknown schema migrate option: --bogus"),
        (&["migrate", "--version"], "Unknown schema migrate option: --version"),
        (&["migrate", "-d"], "Unknown schema migrate option: -d"),
        (&["install", "--Help"], "Unknown schema install option: --Help"),
        (&["install", "---x"], "Unknown schema install option: ---x"),
        (&["install", "--=x"], "Unknown schema install option: --"),
        (&["-h", "-x"], "Unknown schema option: -x"),
        (&[""], "Unexpected schema argument: argument"),
        (&["", "x"], "Unexpected schema argument: argument"),
        (&["", "--help"], "Unexpected schema argument: argument"),
        (&["migrate", ""], "Unexpected schema migrate argument: argument"),
        (
            &["install"],
            "No database URL. Pass --database-url, or set WORKHORSE_DATABASE_URL or DATABASE_URL.",
        ),
    ];

    /// The usage errors whose text names no positional argument, with the text of the Node.js
    /// CLI after `//`.
    const NAMELESS_USAGE_ERRORS: &[(&[&str], &str)] = &[
        // Unexpected schema migrate argument: extra
        (&["migrate", "extra"], "Unexpected schema migrate argument: argument"),
        // Unexpected schema migrate argument: x
        (&["migrate", "--", "x"], "Unexpected schema migrate argument: argument"),
        // Unexpected schema migrate argument: -
        (&["migrate", "-"], "Unexpected schema migrate argument: argument"),
        // Unexpected schema argument: extra
        (&["--help", "extra"], "Unexpected schema argument: argument"),
        // Unknown schema command: --bogus, and so on
        (&["--bogus"], UNKNOWN_COMMAND),
        (&["--version"], UNKNOWN_COMMAND),
        (&["frob"], UNKNOWN_COMMAND),
        (&["init"], UNKNOWN_COMMAND),
    ];

    #[test]
    fn each_usage_error_has_the_text_of_the_node_cli() {
        for (arguments, expected) in NODE_USAGE_ERRORS {
            assert_eq!(usage(arguments), *expected, "{arguments:?}");
        }
        for (arguments, expected) in NAMELESS_USAGE_ERRORS {
            assert_eq!(usage(arguments), *expected, "{arguments:?}");
        }
    }

    #[test]
    fn a_usage_error_never_repeats_a_database_url() {
        const URL: &str = "postgres://user:Pw-Marker-77b2@db.example/app";
        let option_value = format!("--bogus={URL}");
        let joined = format!("--database_url={URL}");
        for arguments in [
            vec![URL],
            vec![URL, "migrate"],
            vec!["migrate", URL],
            vec!["install", "--database-url", "postgres://a", URL],
            vec!["migrate", "--", URL],
            vec!["--help", URL],
            vec!["-h", URL],
            vec!["migrate", "--bogus", URL],
            vec!["migrate", &option_value],
            vec!["install", &joined],
        ] {
            let message = usage(&arguments);
            assert!(!message.contains("Pw-Marker-77b2"), "{arguments:?}: {message}");
            assert!(!message.contains("postgres"), "{arguments:?}: {message}");
        }
    }

    #[test]
    fn status_and_contract_name_the_node_cli() {
        assert_eq!(
            usage(&["status", "--json"]),
            "The schema status command is only in the Node.js CLI. Run \"workhorse schema status\" from @stablemates/workhorse."
        );
        assert_eq!(
            usage(&["contract"]),
            "The schema contract command is only in the Node.js CLI. Run \"workhorse schema contract\" from @stablemates/workhorse."
        );
    }

    #[test]
    fn an_option_is_named_as_the_node_cli_names_it() {
        assert_eq!(named_option("-="), "option");
        assert_eq!(named_option("--"), "--");
        assert_eq!(named_option("--b.c"), "--b");
    }

    #[test]
    fn the_database_url_comes_from_the_option_then_the_environment() {
        let both = |key: &str| match key {
            "WORKHORSE_DATABASE_URL" => Some("postgres://workhorse".to_owned()),
            "DATABASE_URL" => Some("postgres://database".to_owned()),
            _ => None,
        };
        let only_database =
            |key: &str| (key == "DATABASE_URL").then(|| "postgres://database".to_owned());
        let empty_workhorse = |key: &str| match key {
            "WORKHORSE_DATABASE_URL" => Some(String::new()),
            "DATABASE_URL" => Some("postgres://database".to_owned()),
            _ => None,
        };
        let run = |url: &str, source| {
            Ok(Command::Run { action: Action::Migrate, url: url.to_owned(), source })
        };
        assert_eq!(
            parse(&args(&["migrate", "--database-url", "postgres://option"]), &both),
            run("postgres://option", UrlSource::Option)
        );
        assert_eq!(
            parse(
                &args(&[
                    "migrate",
                    "--database-url=postgres://a",
                    "--database-url",
                    "postgres://b"
                ]),
                &both
            ),
            run("postgres://b", UrlSource::Option)
        );
        assert_eq!(
            parse(&args(&["migrate"]), &both),
            run("postgres://workhorse", UrlSource::WorkhorseDatabaseUrl)
        );
        assert_eq!(
            parse(&args(&["migrate"]), &only_database),
            run("postgres://database", UrlSource::DatabaseUrl)
        );
        let missing =
            "No database URL. Pass --database-url, or set WORKHORSE_DATABASE_URL or DATABASE_URL.";
        assert_eq!(parse(&args(&["install"]), &empty_workhorse), Err(Usage(missing.to_owned())));
    }

    #[test]
    fn control_characters_leave_each_line() {
        assert_eq!(without_control("a\u{1b}[31mb\tc\nd\u{9b}e\u{7}"), "a[31mb\tc\nde");
        // As `trimEnd` of the Node.js CLI, only the end of the whole text loses its spaces.
        assert_eq!(printable("a\u{1b}b  \nc \n"), "ab  \n  c");
    }

    #[test]
    fn only_an_ip_address_is_named() {
        assert_eq!(
            address("postgres://user:secret@127.0.0.1:1/db").as_deref(),
            Some("127.0.0.1:1")
        );
        assert_eq!(address("postgres://user@[::1]/db").as_deref(), Some("::1:5432"));
        assert_eq!(address("postgres://db.example/db"), None);
        assert_eq!(address("postgres://a,b/db"), None);
        let zoned = address("postgres://u:p@[fe80::1%25Zone-Marker]:1/db");
        assert_eq!(zoned.as_deref(), Some("fe80::1:1"));
    }

    // The errno values of libc are Unix values. Windows gives other codes to these failures.
    #[cfg(unix)]
    #[test]
    fn a_socket_failure_that_has_no_code_gives_no_socket_text() {
        let url = "postgres://u:p@[fe80::1%25Zone-Marker]:5432/db";
        let source = UrlSource::DatabaseUrl;
        let fixed = "Could not reach PostgreSQL. The database URL came from $DATABASE_URL.";
        for errno in [libc::ENOBUFS, libc::ECONNABORTED, libc::EADDRNOTAVAIL] {
            let io = std::io::Error::from_raw_os_error(errno);
            assert_eq!(socket_failure(&io, url, source).as_deref(), Some(fixed), "{io}");
        }
        let reset = std::io::Error::from_raw_os_error(libc::ECONNRESET);
        assert_eq!(
            socket_failure(&reset, url, source).as_deref(),
            Some("Could not reach PostgreSQL at fe80::1:5432 (ECONNRESET). The database URL came from $DATABASE_URL.")
        );
        // An error that is not of the operating system keeps the sentence of the driver error,
        // whose display holds no text of its cause.
        let parse = std::io::Error::new(ErrorKind::InvalidInput, "unknown message tag `x`");
        assert_eq!(socket_failure(&parse, url, source), None);
    }
}
