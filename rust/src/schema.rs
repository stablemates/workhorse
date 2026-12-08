//! Install and migrate the Workhorse schema without the Node.js CLI
//! ([ADR 0128](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0128-drive-sdk-schema-runners-from-a-pre-rendered-schema-plan.md)).
//!
//! The crate embeds the schema plan, `sql/schema-plan.json`, at compile time. The runner sends
//! the SQL of that plan and reads no file at run time. It follows the procedure in the section
//! "Schema plan and schema runner fixture" of `protocol/README.md`.
//!
//! [`install`] installs the current schema into a clean database. [`migrate`] applies each
//! additive step from the installed version. It stops before a contract step and reports the stop.
//! It never applies a contract step: the Node.js CLI command `workhorse schema contract` does that.
//!
//! # The connection
//!
//! A run uses one connection from the first read to the report. [`install_url`] and
//! [`migrate_url`] open a dedicated connection and close it at the end of the run. To use other
//! connection settings, open a [`tokio_postgres::Client`] yourself and give it to [`install`] or
//! [`migrate`].
//!
//! The client that you give must not be inside a transaction. The plan scripts send their own
//! `BEGIN` and `COMMIT`, and migration 0102 sends `CREATE INDEX CONCURRENTLY`, which PostgreSQL
//! refuses inside a transaction block. If the client is inside a transaction, the run refuses with
//! [`SchemaErrorKind::ConnectionInTransaction`]. Thus the install script cannot commit the work of
//! your transaction. Do not share the client with another task during the run.
//!
//! The runner finds an open transaction with a probe that the schema plan does not hold. It sends
//! `SAVEPOINT workhorse_schema_probe` after the format check, and before each other query. Thus a
//! plan in another format is refused before any query, as the procedure requires. Outside a
//! transaction PostgreSQL refuses the probe with SQLSTATE `25P01`, and the run continues. Inside a
//! transaction the runner sends `ROLLBACK TO SAVEPOINT` and `RELEASE SAVEPOINT`, and then refuses.
//! The probe changes no data, and your transaction stays as it was. PostgreSQL can write the
//! refused `SAVEPOINT` to its log.
//!
//! # TLS
//!
//! With the `tls` feature, [`install_url`] and [`migrate_url`] read `sslmode` and `sslrootcert`
//! of the URL as libpq does. The table gives what each mode does.
//!
//! | `sslmode`          | TLS                      | Certificate check                         |
//! | ------------------ | ------------------------ | ----------------------------------------- |
//! | `disable`          | No TLS request           | None                                      |
//! | `prefer` (default) | When the server takes it | None, or the chain with `sslrootcert`     |
//! | `require`          | Always                   | None, or the chain with `sslrootcert`     |
//! | `verify-ca`        | Always                   | The chain to a root certificate           |
//! | `verify-full`      | Always                   | The chain, and the host name of the URL   |
//!
//! `sslrootcert` names a PEM file of root certificates. `verify-ca` and `verify-full` without
//! `sslrootcert` use the root certificates of the platform. `sslrootcert=system` also does that,
//! and it needs `verify-full`. Unlike libpq, the runner does not read `~/.postgresql/root.crt`. It
//! does not read `sslmode=allow`, a client certificate, or a revocation list. Such a URL is refused
//! with [`SchemaErrorKind::InvalidDatabaseUrl`].
//!
//! With `verify-full`, the certificate must name the host in a Subject Alternative Name: a DNS
//! name for a host name, or an IP address for an address. Unlike libpq, the runner does not use the
//! Common Name of a certificate without such a name.
//!
//! A Unix-domain socket uses no TLS. As libpq, the runner ignores `sslmode`, `sslrootcert`, and
//! `sslnegotiation` for a host that is a socket directory. A TCP host in the same URL keeps them.
//!
//! With `sslnegotiation=direct`, the client starts TLS without the PostgreSQL TLS request. Over
//! TCP, `sslmode` must then be `require`, `verify-ca`, or `verify-full`, as in libpq. Otherwise the
//! startup message could go to the server in plain text. Thus, with direct TLS, a run refuses
//! `disable` and `prefer` with [`SchemaErrorKind::Connection`] before it connects, if the URL gives
//! a TCP host or a `hostaddr`. A URL that gives only Unix sockets and no `hostaddr` uses no TLS, so
//! a run does not refuse it.
//!
//! The Node.js CLI reads `prefer`, `require`, and `verify-ca` as `verify-full`. Thus, to keep the
//! check that the Node.js CLI did, set `sslmode=verify-full`.
//!
//! Without the `tls` feature, the URL helpers connect without TLS. They refuse a URL that asks for
//! TLS before they connect, unless the URL gives only Unix sockets. The `cli` feature turns on
//! `tls`.
//!
//! # Connect timeout
//!
//! `connect_timeout` of the URL, in seconds, bounds the connection to each host of the URL. The
//! bound includes the TCP connection, the TLS handshake, and the startup and authentication
//! messages. If a host does not finish in that time, the runner tries the next host. If the last
//! host does not finish, the error is "Could not reach PostgreSQL (ETIMEDOUT).", as in the Python
//! and Go runners. Without `connect_timeout`, or with `0`, the runner sets no bound, as libpq does.
//! Then a server that accepts the connection and does not answer stops the run until the
//! operating system closes the connection.
//!
//! # Cancellation
//!
//! You can cancel a run on a dedicated connection. When you drop the future of [`install_url`] or
//! [`migrate_url`], the runner does two things on the Tokio runtime of the run. It sends a
//! PostgreSQL cancel request for the query that runs, and then it closes the connection. PostgreSQL
//! stops the query, rolls back its open transaction, and ends the session. Then the session holds
//! no lock, and another migrator can continue. A step commits as a whole or not at all, and the
//! next run starts from the version that it reads. A query that committed before the cancel
//! request arrived stays committed. A cancelled non-transactional step can leave an invalid index,
//! and the rerun of the step names it. If the runtime stops before the runner sends the request,
//! the session ends only when its query ends.
//!
//! A run on a client that you give is not safe to cancel. If you drop the future of [`install`] or
//! [`migrate`] after a script started, PostgreSQL continues the script. If the script then fails,
//! the session stays inside the failed transaction, and the runner cannot send its `ROLLBACK`.
//! Thus discard a client after a cancelled run.
//!
//! The runner sends each query with the simple query protocol and with no parameters, because a
//! plan script holds more than one statement.
//!
//! # Errors
//!
//! A [`SchemaError`] has the exact sentence of the plan as its message. When the procedure keeps
//! the error of the driver as the cause, [`std::error::Error::source`] gives that
//! [`tokio_postgres::Error`]. When a read after a step fails, or the driver fails outside a
//! refusal, the error has the kind [`SchemaErrorKind::Database`]. Its message and its source are
//! those of the driver error, unchanged.
//!
//! When [`install_url`] or [`migrate_url`] cannot open its connection, the error has the kind
//! [`SchemaErrorKind::Connection`]. Its message is a fixed sentence, and it has no source. A
//! server or a proxy can quote the password in a startup error, so the error keeps no server text.
//!
//! # Example
//!
//! ```no_run
//! # async fn example() -> Result<(), workhorse::schema::SchemaError> {
//! use workhorse::schema::{migrate_url, MigrateOptions};
//!
//! let report = migrate_url("postgres://localhost/app", MigrateOptions::default()).await?;
//! println!("{report}");
//! if let Some(stop) = &report.contract_stop {
//!     eprintln!("apply {} with the Node.js CLI when the fleet has moved", stop.file);
//! }
//! # Ok(())
//! # }
//! ```
use std::fmt;
use std::time::Duration;

mod database_url;
#[cfg(feature = "tls")]
mod tls;

use database_url::{SslMode, TlsOptions, UrlError};

use serde::Deserialize;
use serde_json::Value;
use tokio_postgres::config::{Host, LoadBalanceHosts, SslMode as DriverSslMode, SslNegotiation};
use tokio_postgres::tls::MakeTlsConnect;
use tokio_postgres::{CancelToken, Client, Config, NoTls, SimpleQueryMessage, Socket};

/// The schema plan that `pnpm sql-catalogues:generate` renders. The crate embeds it, so a run never
/// reads a repository path.
const SCHEMA_PLAN: &str = include_str!("../schema/schema-plan.json");

/// The one plan format that this runner reads.
const SUPPORTED_PLAN_FORMAT: i64 = 1;

/// The refusal of a plan in another format. The runner holds its own copy of this template,
/// because it cannot trust the messages of a format that it does not know. A test checks that the
/// copy equals `messages.planFormatUnsupported` of the embedded plan.
const PLAN_FORMAT_UNSUPPORTED: &str = "Workhorse schema plan format {formatVersion} is not supported. This runner reads format {supportedFormatVersion}.";

/// The largest lock timeout in milliseconds, the largest value of the PostgreSQL `integer` type
/// that the `lock_timeout` setting holds.
const MAXIMUM_LOCK_TIMEOUT_MS: u64 = i32::MAX as u64;

/// The message of a database URL that does not parse. It does not quote the URL, because a URL can
/// hold a password.
const INVALID_DATABASE_URL: &str = "The database URL is not a valid PostgreSQL connection string.";

/// The message of a URL whose `sslmode` the runner does not read, for example `allow`.
const UNSUPPORTED_SSLMODE: &str = "The database URL sets an sslmode that this runner does not read. It reads disable, prefer, require, verify-ca, and verify-full.";

/// The message of `sslrootcert=system` with a weaker `sslmode`. libpq refuses it too.
const SYSTEM_ROOTS_NEED_VERIFY_FULL: &str =
    "The database URL sets sslrootcert=system, which needs sslmode=verify-full.";

/// The refusal of a client that is inside a transaction.
const CONNECTION_IN_TRANSACTION: &str = "The connection is inside a transaction. A Workhorse schema run needs a connection outside a transaction, because each script sends its own BEGIN and COMMIT.";

/// The probe that finds a transaction of the caller. It is not in the schema plan. Outside a
/// transaction block, PostgreSQL refuses it with SQLSTATE `25P01`.
const TRANSACTION_PROBE: &str = "SAVEPOINT workhorse_schema_probe";

/// The query that undoes the probe inside the transaction of a caller.
const TRANSACTION_PROBE_UNDO: &str =
    "ROLLBACK TO SAVEPOINT workhorse_schema_probe; RELEASE SAVEPOINT workhorse_schema_probe";

/// How long a cancelled run waits for PostgreSQL to take its cancel request, before it closes the
/// connection.
const CANCEL_DEADLINE: Duration = Duration::from_secs(10);

/// How long a finished run waits for its connection task to end.
const CLOSE_DEADLINE: Duration = Duration::from_secs(5);

/// Options of [`migrate`] and [`migrate_url`].
///
/// A later release can add a field, so start from [`MigrateOptions::default`] or
/// [`MigrateOptions::new`], and set the fields that you need.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct MigrateOptions {
    /// How long a transactional step waits for a table lock before it fails. `None` uses
    /// `migrate.lockTimeout.defaultMs` of the schema plan, 5000 ms. `Some(Duration::ZERO)` sets no
    /// limit, as PostgreSQL reads `lock_timeout = 0`. The value must be a whole number of
    /// milliseconds, at most 2147483647 ms. The run refuses another value with
    /// [`SchemaErrorKind::InvalidLockTimeout`] before it connects or sends a query.
    pub lock_timeout: Option<Duration>,
}

impl MigrateOptions {
    /// The options of a run with the default lock timeout of the plan.
    pub fn new() -> Self {
        Self::default()
    }

    /// The same options with this lock timeout. `Duration::ZERO` sets no limit.
    pub fn with_lock_timeout(mut self, lock_timeout: Duration) -> Self {
        self.lock_timeout = Some(lock_timeout);
        self
    }
}

/// The lock timeout of a run in milliseconds, or `None` for the default of the plan.
fn lock_timeout_ms(lock_timeout: Option<Duration>) -> Result<Option<u64>, SchemaError> {
    let Some(timeout) = lock_timeout else { return Ok(None) };
    let whole = timeout.subsec_nanos() % 1_000_000 == 0;
    match u64::try_from(timeout.as_millis()) {
        Ok(ms) if whole && ms <= MAXIMUM_LOCK_TIMEOUT_MS => Ok(Some(ms)),
        _ => Err(invalid_lock_timeout(&format!("{timeout:?}"))),
    }
}

fn invalid_lock_timeout(value: &str) -> SchemaError {
    SchemaError::new(
        SchemaErrorKind::InvalidLockTimeout,
        format!(
            "The Workhorse schema migration lock timeout must be a whole number of milliseconds from 0 to {MAXIMUM_LOCK_TIMEOUT_MS}, not {value}."
        ),
    )
}

/// The outcome of [`install`]. Its `Display` is the line that `workhorse schema install` writes.
#[non_exhaustive]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InstallReport {
    /// The schema version that the installation gives.
    pub version: i32,
    message: String,
}

impl InstallReport {
    /// The report sentence, for example `Installed Workhorse schema v109.`
    pub fn message(&self) -> &str {
        &self.message
    }
}

impl fmt::Display for InstallReport {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

/// The contract step that [`migrate`] stopped before. Only `workhorse schema contract` of the
/// Node.js CLI applies it.
#[non_exhaustive]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ContractStop {
    /// The migration file of the step, for example `0025-add-a-fast-task-tier.sql`.
    pub file: String,
    pub from_version: i32,
    pub to_version: i32,
    /// The SQL protocol versions that the step retires.
    pub retires_protocol_versions: Vec<i32>,
    /// The stop sentence of the plan, which the report line ends with.
    pub message: String,
}

/// The outcome of [`migrate`]. Its `Display` is the line that `workhorse schema migrate` writes.
#[non_exhaustive]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MigrateReport {
    /// The version that the run read before the first step.
    pub start_version: i32,
    /// The version after the last step that the run applied.
    pub finished_version: i32,
    /// The contract step that the run stopped before, or `None`.
    pub contract_stop: Option<ContractStop>,
    message: String,
}

impl MigrateReport {
    /// The report sentence, for example `Migrated Workhorse schema v106 to v109.`
    pub fn message(&self) -> &str {
        &self.message
    }
}

impl fmt::Display for MigrateReport {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

/// Which rule of the procedure a [`SchemaError`] comes from. Each kind other than `Database` and
/// `UnexpectedResult` names the template of `messages` in the schema plan that gives the message.
#[non_exhaustive]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum SchemaErrorKind {
    /// `planFormatUnsupported`: the plan has a format that this runner does not read.
    PlanFormatUnsupported,
    /// `unsupportedPostgres`: the server is below the PostgreSQL floor.
    UnsupportedPostgres,
    /// `installUnversioned`: a `workhorse` schema with no `schema_version` table exists.
    InstallUnversioned,
    /// `installNotClean`: the existing schema is not the current version, or it is mixed.
    InstallNotClean,
    /// `migrateNotInstalled`: no schema is installed. The source is the driver error.
    MigrateNotInstalled,
    /// `migrateVersionUnreadable`: the version read failed. The source is the driver error.
    MigrateVersionUnreadable,
    /// `migrateVersionAmbiguous`: `schema_version` holds zero rows or more than one row.
    MigrateVersionAmbiguous,
    /// `belowBaseline`: the version is below the oldest version that the chain migrates.
    BelowBaseline,
    /// `newerThanRuntime`: the version is above the version of this crate.
    NewerThanRuntime,
    /// `noStepStarts`: no step of the plan starts at the version.
    NoStepStarts,
    /// `stepRolledBack`: a transactional step failed. The source is the driver error.
    StepRolledBack,
    /// `stepFailedPartWay`: a non-transactional step failed. The source is the driver error.
    StepFailedPartWay,
    /// `stepFinishedShort`: a step finished below its target version.
    StepFinishedShort,
    /// [`MigrateOptions::lock_timeout`] is not a whole number of milliseconds, or it is above
    /// 2147483647 ms. The run sent no query.
    InvalidLockTimeout,
    /// The database URL of [`install_url`] or [`migrate_url`] does not parse, or it sets an
    /// `sslmode` that the runner does not read. The message does not quote the URL, and the error
    /// has no source, because a URL can hold a password.
    InvalidDatabaseUrl,
    /// [`install_url`] or [`migrate_url`] could not open its connection. The message is a fixed
    /// sentence that names the class of the failure, and the error has no source. A server or a
    /// proxy can quote the password in a startup error, so the error keeps no text of the server.
    /// A certificate that does not verify, and an `sslrootcert` file that the runner cannot read,
    /// also give this kind.
    Connection,
    /// The client is inside a transaction, so the run sent no query of the plan. The transaction
    /// of the caller stays as it was.
    ConnectionInTransaction,
    /// A read gave a value that the procedure does not expect, for example a version that is not
    /// an integer. The message names the query and the value.
    UnexpectedResult,
    /// The driver failed outside a refusal, for example on the version read after a step. The
    /// message and the source are those of the driver error, unchanged.
    Database,
}

/// The failure of a schema run.
#[derive(Debug)]
pub struct SchemaError {
    kind: SchemaErrorKind,
    message: String,
    database: Option<tokio_postgres::Error>,
}

impl SchemaError {
    fn new(kind: SchemaErrorKind, message: String) -> Self {
        Self { kind, message, database: None }
    }

    fn caused(kind: SchemaErrorKind, message: String, cause: tokio_postgres::Error) -> Self {
        Self { kind, message, database: Some(cause) }
    }

    fn unexpected(query: &str, value: &str) -> Self {
        Self::new(
            SchemaErrorKind::UnexpectedResult,
            format!("the schema plan read {query} gave the unexpected value {value:?}"),
        )
    }

    pub fn kind(&self) -> SchemaErrorKind {
        self.kind
    }

    /// The sentence of the plan, or the message of the driver error for
    /// [`SchemaErrorKind::Database`].
    pub fn message(&self) -> &str {
        &self.message
    }

    /// The driver error: the cause that the procedure keeps, or the error itself for
    /// [`SchemaErrorKind::Database`].
    pub fn database_error(&self) -> Option<&tokio_postgres::Error> {
        self.database.as_ref()
    }

    /// Whether a migration step failed: [`SchemaErrorKind::StepRolledBack`] or
    /// [`SchemaErrorKind::StepFailedPartWay`]. The message then names the step file.
    pub fn is_step_failure(&self) -> bool {
        matches!(self.kind, SchemaErrorKind::StepRolledBack | SchemaErrorKind::StepFailedPartWay)
    }
}

impl fmt::Display for SchemaError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for SchemaError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match (&self.kind, &self.database) {
            // The driver error itself: its message is ours, so its source is the next link.
            (SchemaErrorKind::Database, Some(error)) => std::error::Error::source(error),
            (_, Some(error)) => Some(error),
            (_, None) => None,
        }
    }
}

impl From<tokio_postgres::Error> for SchemaError {
    fn from(error: tokio_postgres::Error) -> Self {
        Self { kind: SchemaErrorKind::Database, message: error.to_string(), database: Some(error) }
    }
}

/// Install the current schema into a clean database, on a client that the caller owns.
///
/// The client must not be inside a transaction, and no other task may use it during the run.
/// Discard the client if you cancel the run. See [the module documentation](self).
pub async fn install(client: &Client) -> Result<InstallReport, SchemaError> {
    let plan = embedded_plan();
    install_with(client, &plan).await
}

/// Install the current schema on a dedicated connection to `database_url`.
///
/// With the `tls` feature the connection reads `sslmode` of the URL. You can cancel the run: see
/// [the module documentation](self).
pub async fn install_url(database_url: &str) -> Result<InstallReport, SchemaError> {
    install_url_noting_tls(database_url, &mut || {}).await
}

/// [`install_url`]. The run calls `on_unverified_tls` one time, after the connection opens and
/// before the first schema query, if the connection uses TLS and does not verify the certificate
/// of the server.
async fn install_url_noting_tls(
    database_url: &str,
    on_unverified_tls: &mut (dyn FnMut() + Send),
) -> Result<InstallReport, SchemaError> {
    let plan = embedded_plan();
    // The format check comes before the connection, and so before each query.
    PlanOfRun::read(&plan)?;
    let connection = Dedicated::connect(database_url).await?;
    connection.note_unverified_tls(on_unverified_tls);
    let outcome = install_with(connection.client(), &plan).await;
    connection.close().await;
    outcome
}

/// Migrate an installed schema to the current version, on a client that the caller owns. The run
/// stops before a contract step and reports it.
///
/// The client must not be inside a transaction, and no other task may use it during the run.
/// Discard the client if you cancel the run. See [the module documentation](self).
pub async fn migrate(
    client: &Client,
    options: MigrateOptions,
) -> Result<MigrateReport, SchemaError> {
    let plan = embedded_plan();
    let lock_timeout_ms = lock_timeout_ms(options.lock_timeout)?;
    migrate_with(client, &plan, lock_timeout_ms).await
}

/// Migrate on a dedicated connection to `database_url`.
///
/// With the `tls` feature the connection reads `sslmode` of the URL. You can cancel the run: see
/// [the module documentation](self).
pub async fn migrate_url(
    database_url: &str,
    options: MigrateOptions,
) -> Result<MigrateReport, SchemaError> {
    let lock_timeout_ms = lock_timeout_ms(options.lock_timeout)?;
    migrate_url_with(database_url, &embedded_plan(), lock_timeout_ms, &mut || {}).await
}

/// Migrate with a plan as JSON on a dedicated connection. A test gives a fixture plan. The run
/// calls `on_unverified_tls` one time, after the connection opens and before the first schema
/// query, if the connection uses TLS and does not verify the certificate of the server.
pub(crate) async fn migrate_url_with(
    database_url: &str,
    plan: &Value,
    lock_timeout_ms: Option<u64>,
    on_unverified_tls: &mut (dyn FnMut() + Send),
) -> Result<MigrateReport, SchemaError> {
    // The format check and the lock timeout check come before the connection.
    PlanOfRun::read(plan)?;
    if let Some(ms) = lock_timeout_ms.filter(|ms| *ms > MAXIMUM_LOCK_TIMEOUT_MS) {
        return Err(invalid_lock_timeout(&format!("{ms}ms")));
    }
    let connection = Dedicated::connect(database_url).await?;
    connection.note_unverified_tls(on_unverified_tls);
    let outcome = migrate_with(connection.client(), plan, lock_timeout_ms).await;
    connection.close().await;
    outcome
}

/// The runs of the `workhorse-schema` binary. The module is not a part of the documented API, and
/// only the binary uses it.
///
/// Each function is the function of the same name in [`schema`](self). It also tells the binary
/// when the connection opens without a certificate check, so the binary can write a warning on
/// standard error before the first step.
#[cfg(feature = "cli")]
#[doc(hidden)]
pub mod cli {
    use super::{InstallReport, MigrateReport, SchemaError};

    /// [`install_url`](super::install_url). The run calls `on_unverified_tls` one time, after the
    /// connection opens and before the first schema query, if the connection uses TLS and does not
    /// verify the certificate of the server.
    pub async fn install_url(
        database_url: &str,
        on_unverified_tls: &mut (dyn FnMut() + Send),
    ) -> Result<InstallReport, SchemaError> {
        super::install_url_noting_tls(database_url, on_unverified_tls).await
    }

    /// [`migrate_url`](super::migrate_url) with the default options. The run calls
    /// `on_unverified_tls` one time, after the connection opens and before the first schema
    /// query, if the connection uses TLS and does not verify the certificate of the server.
    pub async fn migrate_url(
        database_url: &str,
        on_unverified_tls: &mut (dyn FnMut() + Send),
    ) -> Result<MigrateReport, SchemaError> {
        let plan = super::embedded_plan();
        super::migrate_url_with(database_url, &plan, None, on_unverified_tls).await
    }
}

/// The TLS connector of a dedicated connection. The runner reads `sslmode` and `sslrootcert` of
/// the URL, and the connector verifies what they ask for.
#[derive(Clone)]
enum Tls {
    /// No TLS: `sslmode=disable`, or `prefer` in a build without the `tls` feature.
    Plain,
    /// rustls, with the verifier of the mode.
    #[cfg(feature = "tls")]
    Rustls(tls::Connector),
}

impl Tls {
    /// The connector for the TLS options of the URL. `direct` is `sslnegotiation=direct`.
    fn for_options(options: &TlsOptions, direct: bool) -> Result<Self, SchemaError> {
        #[cfg(feature = "tls")]
        {
            if options.mode == SslMode::Disable {
                return Ok(Self::Plain);
            }
            tls::connector(&options.verification(), direct).map(Self::Rustls).map_err(|error| {
                let message = match error {
                    tls::SetupError::RootFile => ROOT_FILE_UNREADABLE,
                    tls::SetupError::NoSystemRoots => NO_SYSTEM_ROOTS,
                };
                SchemaError::new(SchemaErrorKind::Connection, message.to_owned())
            })
        }
        #[cfg(not(feature = "tls"))]
        {
            let _ = direct;
            // NoTls with `prefer` connects without TLS, as before. Each other mode, and a root
            // certificate, needs TLS, so the run says why before it connects.
            match (options.mode, options.verification()) {
                (SslMode::Disable, _) | (SslMode::Prefer, database_url::Verification::None) => {
                    Ok(Self::Plain)
                }
                _ => Err(SchemaError::new(SchemaErrorKind::Connection, NO_TLS.to_owned())),
            }
        }
    }

    /// Connect to each address of each host of the configuration, one at a time, in the order of
    /// the driver. With `connect_timeout`, each address has that time for the TCP connection, the
    /// TLS handshake, and the startup, as in libpq. tokio-postgres bounds only the TCP
    /// connection. The name resolution of a host also has that time.
    ///
    /// If no address connects, the error is the first refusal of PostgreSQL. If no address
    /// refused, it is the error of the last address. tokio-postgres keeps only the error of the
    /// last address, so a later socket failure hides a refusal. Thus the runner resolves a host
    /// name itself, and gives the driver one address at a time.
    ///
    /// After a refusal, such as 28P01, the runner tries the next address, as tokio-postgres does.
    /// libpq and pgx stop at a refusal and give it. Thus a later address that connects can make a
    /// run succeed where libpq fails.
    async fn connect(&self, config: &Config) -> Result<(Client, Task), OpenError> {
        let limit = config.get_connect_timeout().copied();
        let mut failure: Option<OpenError> = None;
        let mut keep = |error: OpenError| {
            if !failure.as_ref().is_some_and(OpenError::is_refusal) {
                failure = Some(error);
            }
        };
        for host in host_configs(config) {
            let addresses = match limit {
                None => address_configs(host).await,
                Some(limit) => match tokio::time::timeout(limit, address_configs(host)).await {
                    Ok(addresses) => addresses,
                    Err(_) => {
                        keep(OpenError::TimedOut);
                        continue;
                    }
                },
            };
            for address in addresses {
                match self.attempt(&address, limit).await {
                    Ok(open) => return Ok(open),
                    Err(error) => keep(error),
                }
            }
        }
        Err(failure.expect("a configuration gives at least one host"))
    }

    /// Connect to one host, in the time `limit` if the URL gives one.
    async fn attempt(
        &self,
        config: &Config,
        limit: Option<Duration>,
    ) -> Result<(Client, Task), OpenError> {
        let Some(limit) = limit else {
            return self.open(config).await.map_err(OpenError::Driver);
        };
        match tokio::time::timeout(limit, self.open(config)).await {
            Ok(outcome) => outcome.map_err(OpenError::Driver),
            Err(_) => Err(OpenError::TimedOut),
        }
    }

    async fn open(&self, config: &Config) -> Result<(Client, Task), tokio_postgres::Error> {
        // tokio-postgres sends an SSLRequest on a Unix-domain socket for each mode except
        // `disable`, and PostgreSQL refuses TLS there. libpq ignores `sslmode` for such a socket,
        // so the runner gives the driver `disable` for it. A TCP host of the same URL keeps the
        // mode of the URL. The connector of the run still makes the attempt, so it records that
        // the attempt has no TLS.
        let mut local;
        let config = if unix_sockets_only(config) {
            local = config.clone();
            local.ssl_mode(DriverSslMode::Disable);
            &local
        } else {
            config
        };
        match self {
            Self::Plain => open(config, NoTls).await,
            #[cfg(feature = "tls")]
            Self::Rustls(connector) => open(config, connector.clone()).await,
        }
    }

    /// Whether the connection that opened last uses TLS and does not verify the certificate of the
    /// server.
    fn unverified_session(&self) -> bool {
        match self {
            Self::Plain => false,
            #[cfg(feature = "tls")]
            Self::Rustls(connector) => connector.unverified_session(),
        }
    }

    async fn cancel(&self, token: &CancelToken) -> Result<(), tokio_postgres::Error> {
        match self {
            Self::Plain => token.cancel_query(NoTls).await,
            #[cfg(feature = "tls")]
            Self::Rustls(connector) => token.cancel_query(connector.clone()).await,
        }
    }
}

/// The message of a URL that asks for TLS in a build without the `tls` feature.
#[cfg(not(feature = "tls"))]
const NO_TLS: &str = "The database URL asks for TLS, but this build of the workhorse crate has no TLS. Build it with the tls feature.";

/// The message of an `sslrootcert` file that gives no root certificate. It does not name the path,
/// because the path is a part of the URL.
#[cfg(feature = "tls")]
const ROOT_FILE_UNREADABLE: &str =
    "The runner cannot read a PEM root certificate from the sslrootcert file of the database URL.";

/// The message of a verify mode without `sslrootcert` on a platform with no root certificate.
#[cfg(feature = "tls")]
const NO_SYSTEM_ROOTS: &str = "The platform has no root certificate for sslmode=verify-ca or verify-full. Set sslrootcert to a PEM file in the database URL.";

/// The task that drives one connection.
type Task = tokio::task::JoinHandle<()>;

/// Why a dedicated connection did not open.
#[derive(Debug)]
enum OpenError {
    /// The driver failed.
    Driver(tokio_postgres::Error),
    /// The last host did not finish its connection before `connect_timeout`.
    TimedOut,
}

impl OpenError {
    /// Whether PostgreSQL refused the connection with an error message.
    fn is_refusal(&self) -> bool {
        matches!(self, Self::Driver(error) if error.as_db_error().is_some())
    }
}

/// The message of a connection that `connect_timeout` ended. The Python and Go runners give the
/// same sentence.
const CONNECT_TIMED_OUT: &str = "Could not reach PostgreSQL (ETIMEDOUT).";

/// One configuration for each host of a configuration, in the order that the driver tries them.
/// A configuration with one host, or with lists that the driver refuses, stays as it is. Thus the
/// driver gives its own error for such lists.
fn host_configs(config: &Config) -> Vec<Config> {
    let hosts = config.get_hosts().len();
    let addresses = config.get_hostaddrs().len();
    let count = hosts.max(addresses);
    let ports = config.get_ports().len();
    let lists_agree =
        (hosts == 0 || addresses == 0 || hosts == addresses) && (ports <= 1 || ports == count);
    if count <= 1 || !lists_agree {
        return vec![config.clone()];
    }
    let mut indices: Vec<usize> = (0..count).collect();
    if config.get_load_balance_hosts() == LoadBalanceHosts::Random {
        shuffle(&mut indices);
    }
    indices.into_iter().map(|index| one_host(config, index)).collect()
}

/// Put `items` in a random order, as the driver does for `load_balance_hosts=random`. A new
/// `RandomState` has random keys, so its hashes give a random order without another dependency.
fn shuffle<T: std::hash::Hash>(items: &mut [T]) {
    use std::hash::BuildHasher;
    let state = std::hash::RandomState::new();
    items.sort_by_cached_key(|item| state.hash_one(item));
}

/// One configuration for each address of the host name of `config`, in the order that the
/// driver tries them. Each configuration keeps the host name, so TLS uses that name for the
/// server name and for the verification, and it gets one address as `hostaddr`.
///
/// A configuration that is not one TCP host name with one port stays as it is. It also stays as
/// it is if the name does not resolve to two or more addresses. Then the driver resolves the name
/// and gives its own error.
async fn address_configs(config: Config) -> Vec<Config> {
    let (Some(Host::Tcp(name)), 1, [], 0 | 1) = (
        config.get_hosts().first(),
        config.get_hosts().len(),
        config.get_hostaddrs(),
        config.get_ports().len(),
    ) else {
        return vec![config];
    };
    let port = config.get_ports().first().copied().unwrap_or(5432);
    let Ok(resolved) = tokio::net::lookup_host((name.as_str(), port)).await else {
        return vec![config];
    };
    let mut addresses: Vec<std::net::IpAddr> = resolved.map(|address| address.ip()).collect();
    if addresses.len() < 2 {
        return vec![config];
    }
    if config.get_load_balance_hosts() == LoadBalanceHosts::Random {
        shuffle(&mut addresses);
    }
    addresses
        .into_iter()
        .map(|address| {
            let mut one = config.clone();
            one.hostaddr(address);
            one
        })
        .collect()
}

/// The configuration of host `index` of `config`, with each other setting of `config`.
/// tokio-postgres has no way to remove a host from a configuration, so this makes a new one.
fn one_host(config: &Config, index: usize) -> Config {
    let mut one = Config::new();
    if let Some(user) = config.get_user() {
        one.user(user);
    }
    if let Some(password) = config.get_password() {
        one.password(password);
    }
    if let Some(dbname) = config.get_dbname() {
        one.dbname(dbname);
    }
    if let Some(options) = config.get_options() {
        one.options(options);
    }
    if let Some(name) = config.get_application_name() {
        one.application_name(name);
    }
    if let Some(&timeout) = config.get_connect_timeout() {
        one.connect_timeout(timeout);
    }
    if let Some(&timeout) = config.get_tcp_user_timeout() {
        one.tcp_user_timeout(timeout);
    }
    if let Some(interval) = config.get_keepalives_interval() {
        one.keepalives_interval(interval);
    }
    if let Some(retries) = config.get_keepalives_retries() {
        one.keepalives_retries(retries);
    }
    one.ssl_mode(config.get_ssl_mode())
        .ssl_negotiation(config.get_ssl_negotiation())
        .keepalives(config.get_keepalives())
        .keepalives_idle(config.get_keepalives_idle())
        .target_session_attrs(config.get_target_session_attrs())
        .channel_binding(config.get_channel_binding())
        .load_balance_hosts(config.get_load_balance_hosts());
    match config.get_hosts().get(index) {
        Some(Host::Tcp(host)) => {
            one.host(host);
        }
        #[cfg(unix)]
        Some(Host::Unix(path)) => {
            one.host_path(path);
        }
        None => {}
    }
    if let Some(&address) = config.get_hostaddrs().get(index) {
        one.hostaddr(address);
    }
    let ports = config.get_ports();
    if let Some(&port) = ports.get(index).or_else(|| ports.first()) {
        one.port(port);
    }
    one
}

/// Connect, and start the task that drives the connection.
async fn open<T>(config: &Config, tls: T) -> Result<(Client, Task), tokio_postgres::Error>
where
    T: MakeTlsConnect<Socket>,
    T::Stream: Send + 'static,
{
    let (client, connection) = config.connect(tls).await?;
    let task = tokio::spawn(async move {
        // The run sees a failed connection as the error of its next query.
        let _ = connection.await;
    });
    Ok((client, task))
}

/// A connection that one run opens and owns, with the task that drives it.
///
/// [`Dedicated::close`] ends a finished run. When a cancelled run drops the value instead, the
/// drop sends a cancel request for the query that runs, and then stops the task. Thus PostgreSQL
/// stops the query, rolls back its transaction, and ends the session.
struct Dedicated {
    client: Option<Client>,
    tls: Tls,
    task: Task,
    closed: bool,
}

impl Dedicated {
    async fn connect(database_url: &str) -> Result<Self, SchemaError> {
        let (mut config, options) = parse_url(database_url)?;
        if plaintext_direct_start(&config, options.mode) {
            return Err(SchemaError::new(
                SchemaErrorKind::Connection,
                WEAK_DIRECT_SSLMODE.to_owned(),
            ));
        }
        let direct = config.get_ssl_negotiation() == SslNegotiation::Direct;
        let local = unix_sockets_only(&config);
        // A Unix-domain socket uses no TLS, so the URL needs no TLS setup, as in libpq.
        let tls = if local { Tls::Plain } else { Tls::for_options(&options, direct)? };
        name_addresses(&mut config, options.mode)?;
        let (client, task) = tls.connect(&config).await.map_err(|error| match error {
            OpenError::Driver(error) => connection_failure(&config, options.mode, &error),
            OpenError::TimedOut => {
                SchemaError::new(SchemaErrorKind::Connection, CONNECT_TIMED_OUT.to_owned())
            }
        })?;
        Ok(Self { client: Some(client), tls, task, closed: false })
    }

    fn client(&self) -> &Client {
        self.client.as_ref().expect("the client of an open connection")
    }

    /// Call `on_unverified_tls` if this connection uses TLS and does not verify the certificate of
    /// the server. The connector records the attempt that opened this connection last, so a failed
    /// attempt on an earlier host or address does not count.
    fn note_unverified_tls(&self, on_unverified_tls: &mut (dyn FnMut() + Send)) {
        if self.tls.unverified_session() {
            on_unverified_tls();
        }
    }

    /// End the connection after a run. The task sends the terminate message and ends.
    async fn close(mut self) {
        self.closed = true;
        drop(self.client.take());
        if tokio::time::timeout(CLOSE_DEADLINE, &mut self.task).await.is_err() {
            self.task.abort();
        }
    }
}

impl Drop for Dedicated {
    fn drop(&mut self) {
        if self.closed {
            return;
        }
        let task = self.task.abort_handle();
        let Some(token) = self.client.as_ref().map(Client::cancel_token) else {
            task.abort();
            return;
        };
        let tls = self.tls.clone();
        match tokio::runtime::Handle::try_current() {
            Ok(runtime) => {
                runtime.spawn(async move {
                    // The request is sent when this returns. A failed request still closes the
                    // connection, so PostgreSQL ends the session when its query ends.
                    let _ = tokio::time::timeout(CANCEL_DEADLINE, tls.cancel(&token)).await;
                    task.abort();
                });
            }
            Err(_) => task.abort(),
        }
    }
}

/// Give each `hostaddr` of a URL without `host` its address as the host name. tokio-postgres
/// takes the TLS server name from `host`, and refuses TLS without one. libpq encrypts such a
/// connection, so the runner names the server by its IP address. `prefer`, `require` and
/// `verify-ca` do not check the host name, so the name weakens no check. `verify-full` needs a
/// real host name, as in libpq, so the runner refuses the URL before it connects.
fn name_addresses(config: &mut Config, mode: SslMode) -> Result<(), SchemaError> {
    if mode == SslMode::Disable || !config.get_hosts().is_empty() {
        return Ok(());
    }
    if mode == SslMode::VerifyFull && !config.get_hostaddrs().is_empty() {
        return Err(SchemaError::new(
            SchemaErrorKind::Connection,
            VERIFY_FULL_NEEDS_HOST.to_owned(),
        ));
    }
    for address in config.get_hostaddrs().to_vec() {
        config.host(address.to_string());
    }
    Ok(())
}

/// The refusal of `sslnegotiation=direct` with an `sslmode` that can start without TLS. Without
/// it, the startup message could go to the server in plain text. The startup message holds the
/// user name and the database.
const WEAK_DIRECT_SSLMODE: &str =
    "With sslnegotiation=direct, sslmode must be require, verify-ca or verify-full.";

/// Whether a direct TLS URL has a TCP host or a `hostaddr`, and an `sslmode` that can start
/// without TLS. With
/// `disable`, the driver sends the startup message in plain text. With `prefer`, a build without
/// the `tls` feature also does that, and tokio-postgres refuses it in a build with the feature.
/// The runner reads no `allow`. Thus the runner refuses `disable` and `prefer` before it connects.
///
/// A `hostaddr` is a TCP address, and tokio-postgres connects to it, also when `host` names a Unix
/// socket. A URL that gives only Unix sockets and no `hostaddr` is not refused here.
fn plaintext_direct_start(config: &Config, mode: SslMode) -> bool {
    config.get_ssl_negotiation() == SslNegotiation::Direct
        && matches!(mode, SslMode::Disable | SslMode::Prefer)
        && (!config.get_hostaddrs().is_empty()
            || config.get_hosts().iter().any(|host| matches!(host, Host::Tcp(_))))
}

/// Whether each endpoint of `config` is a Unix-domain socket: a host path with no `hostaddr`.
/// PostgreSQL has no TLS on a Unix-domain socket, and libpq ignores `sslmode` and
/// `sslnegotiation` there.
fn unix_sockets_only(config: &Config) -> bool {
    let hosts = config.get_hosts();
    config.get_hostaddrs().is_empty()
        && !hosts.is_empty()
        && hosts.iter().all(|host| !matches!(host, Host::Tcp(_)))
}

/// The message of a `verify-full` URL that gives `hostaddr` and no `host`.
const VERIFY_FULL_NEEDS_HOST: &str = "With sslmode=verify-full, the database URL must give a host name in host. The runner cannot verify a server that only hostaddr names.";

/// Parse a database URL and its TLS options. The parse error of the driver can quote the URL, so
/// the error keeps none of it.
fn parse_url(database_url: &str) -> Result<(Config, TlsOptions), SchemaError> {
    database_url::parse(database_url).map_err(|error| {
        let message = match error {
            UrlError::Invalid => INVALID_DATABASE_URL,
            UrlError::UnsupportedSslMode => UNSUPPORTED_SSLMODE,
            UrlError::SystemRootsNeedVerifyFull => SYSTEM_ROOTS_NEED_VERIFY_FULL,
        };
        SchemaError::new(SchemaErrorKind::InvalidDatabaseUrl, message.to_owned())
    })
}

/// The Node.js error code of a socket failure, when the failure is one that the Node.js CLI names.
fn socket_code(io: &std::io::Error) -> Option<&'static str> {
    use std::io::ErrorKind;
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

/// The socket error under a driver error, if there is one.
fn io_error(error: &tokio_postgres::Error) -> Option<&std::io::Error> {
    let mut source = std::error::Error::source(error);
    while let Some(current) = source {
        if let Some(io) = current.downcast_ref::<std::io::Error>() {
            return Some(io);
        }
        source = current.source();
    }
    None
}

/// `address:port` of a configuration with one `hostaddr`, or with one host that is an IP address.
/// The Node.js CLI names the address of the socket, which is that IP address. A host name is not
/// named, because the runner does not know the address that it resolved to. The text holds only the numeric address
/// and the port. An IPv6 zone, such as `%eth0`, is left out, because it is text of the URL. An
/// IPv6 address has no brackets, as in the Python runner.
fn address(config: &Config) -> Option<String> {
    let ip = match (config.get_hostaddrs(), config.get_hosts()) {
        ([ip], _) => *ip,
        ([], [Host::Tcp(host)]) => {
            let numeric = if host.contains(':') { host.split('%').next()? } else { host.as_str() };
            numeric.parse().ok()?
        }
        _ => return None,
    };
    let port = config.get_ports().first().copied().unwrap_or(5432);
    Some(format!("{ip}:{port}"))
}

/// The error of a connection that did not open: a fixed sentence for each class of failure. The
/// sentence never holds text that the server sent, because a server or a proxy can quote the
/// password in a startup error.
fn connection_failure(
    config: &Config,
    mode: SslMode,
    error: &tokio_postgres::Error,
) -> SchemaError {
    let handshake = || {
        match mode {
        SslMode::Disable | SslMode::Prefer => "The TLS handshake with PostgreSQL failed.".to_owned(),
        _ => format!(
            "The TLS handshake with PostgreSQL failed. With sslmode={}, the server must accept TLS.",
            mode.name()
        ),
    }
    };
    let message = if let Some(database) = error.as_db_error() {
        let reason = match database.code().code() {
            "28P01" => Some(("password authentication failed", "28P01")),
            "28000" => Some(("the role is not authorized to connect", "28000")),
            "3D000" => Some(("the database does not exist", "3D000")),
            "57P03" => Some(("the server does not accept connections now", "57P03")),
            _ => None,
        };
        match reason {
            Some((reason, code)) => {
                format!("PostgreSQL refused the connection: {reason} ({code}).")
            }
            None => "PostgreSQL refused the connection.".to_owned(),
        }
    } else if let Some(failure) = tls_failure(error) {
        failure.map_or_else(handshake, str::to_owned)
    } else if let Some(io) = io_error(error) {
        let code = socket_code(io);
        let at = address(config).filter(|_| code != Some("ENOTFOUND"));
        let at = at.map(|address| format!(" at {address}")).unwrap_or_default();
        match code {
            Some(code) => format!("Could not reach PostgreSQL{at} ({code})."),
            None => format!("Could not reach PostgreSQL{at}."),
        }
    } else if error.to_string() == "error performing TLS handshake" {
        // The display of a driver error names only its kind, never the text of the server.
        handshake()
    } else {
        "Could not open a connection to PostgreSQL.".to_owned()
    };
    SchemaError::new(SchemaErrorKind::Connection, message)
}

/// A TLS failure under a driver error: `Some(Some(sentence))` for a certificate that did not
/// verify or a direct server without the `postgresql` ALPN protocol, `Some(None)` for another TLS
/// failure, and `None` for a failure that is not of TLS.
fn tls_failure(error: &tokio_postgres::Error) -> Option<Option<&'static str>> {
    #[cfg(feature = "tls")]
    {
        tls::failure(io_error(error)?)
    }
    #[cfg(not(feature = "tls"))]
    {
        let _ = error;
        None
    }
}

fn embedded_plan() -> Value {
    serde_json::from_str(SCHEMA_PLAN).expect("the embedded schema plan is JSON")
}

/// The queries that a run sends. The runner uses only these two calls, so a unit test can record
/// what a run sends without a server.
pub(crate) trait Connection {
    /// Send one simple query and give its rows, each value as text.
    async fn rows(&self, sql: &str) -> Result<Vec<TextRow>, tokio_postgres::Error>;
    /// Send one simple query that can hold more than one statement.
    async fn execute(&self, sql: &str) -> Result<(), tokio_postgres::Error>;
    /// Whether the connection is inside a transaction block, with the probe that the plan does
    /// not hold. A failed transaction of the caller counts as a transaction.
    async fn in_transaction(&self) -> Result<bool, tokio_postgres::Error>;
}

impl Connection for Client {
    async fn rows(&self, sql: &str) -> Result<Vec<TextRow>, tokio_postgres::Error> {
        let messages = self.simple_query(sql).await?;
        Ok(messages
            .iter()
            .filter_map(|message| match message {
                SimpleQueryMessage::Row(row) => Some(TextRow(
                    row.columns()
                        .iter()
                        .enumerate()
                        .map(|(index, column)| {
                            (column.name().to_owned(), row.get(index).map(str::to_owned))
                        })
                        .collect(),
                )),
                _ => None,
            })
            .collect())
    }

    async fn execute(&self, sql: &str) -> Result<(), tokio_postgres::Error> {
        self.batch_execute(sql).await
    }

    async fn in_transaction(&self) -> Result<bool, tokio_postgres::Error> {
        let Err(error) = self.batch_execute(TRANSACTION_PROBE).await else {
            // Inside a transaction: undo the probe, so the transaction stays as it was.
            self.batch_execute(TRANSACTION_PROBE_UNDO).await?;
            return Ok(true);
        };
        match error.code().map(tokio_postgres::error::SqlState::code) {
            // `no_active_sql_transaction`: the normal case.
            Some("25P01") => Ok(false),
            // `in_failed_sql_transaction`: a failed transaction of the caller.
            Some("25P02") => Ok(true),
            _ => Err(error),
        }
    }
}

/// Refuse a connection that is inside a transaction. The check sends no query of the plan.
async fn refuse_a_transaction<C: Connection>(connection: &C) -> Result<(), SchemaError> {
    if connection.in_transaction().await? {
        return Err(SchemaError::new(
            SchemaErrorKind::ConnectionInTransaction,
            CONNECTION_IN_TRANSACTION.to_owned(),
        ));
    }
    Ok(())
}

/// One row of a simple query: each column name with its value as text, or `None` for null.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct TextRow(pub(crate) Vec<(String, Option<String>)>);

impl TextRow {
    fn text(&self, column: &str) -> Option<&str> {
        self.0.iter().find(|(name, _)| name == column).and_then(|(_, value)| value.as_deref())
    }

    fn integer(&self, query: &str, column: &str) -> Result<i64, SchemaError> {
        let value = self.text(column).unwrap_or("null");
        value.parse().map_err(|_| SchemaError::unexpected(query, value))
    }

    fn boolean(&self, query: &str, column: &str) -> Result<bool, SchemaError> {
        match self.text(column) {
            Some("t") => Ok(true),
            Some("f") => Ok(false),
            other => Err(SchemaError::unexpected(query, other.unwrap_or("null"))),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Plan {
    baseline_version: i32,
    current_version: i32,
    last_release_below_baseline: Option<String>,
    postgres: PostgresFloor,
    reads: Reads,
    install: Install,
    migrate: Migrate,
    messages: Messages,
    steps: Vec<Step>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PostgresFloor {
    minimum_major: i64,
    support_query: Read,
}

#[derive(Deserialize)]
struct Read {
    sql: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Reads {
    schema_version: Read,
    installation_probe: Read,
}

#[derive(Deserialize)]
struct Install {
    script: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Migrate {
    lock_timeout: LockTimeout,
    abort_query: String,
    lock_not_available_sqlstate: String,
    missing_schema_sqlstates: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LockTimeout {
    placeholder: String,
    default_ms: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Messages {
    unsupported_postgres: String,
    install_unversioned: String,
    install_not_clean: String,
    installed: String,
    migrate_not_installed: String,
    migrate_version_unreadable: String,
    migrate_version_ambiguous: String,
    below_baseline: String,
    below_baseline_route: String,
    newer_than_runtime: String,
    no_step_starts: String,
    step_rolled_back: String,
    step_failed_part_way: String,
    step_lock_timeout: String,
    step_finished_short: String,
    already_current: String,
    migrated: String,
    migrated_then_stopped: String,
    stopped_without_step: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Step {
    from_version: i32,
    to_version: i32,
    file: String,
    kind: String,
    execution: String,
    #[serde(default)]
    retires_protocol_versions: Vec<i32>,
    queries: Vec<String>,
    contract_stop: Option<String>,
}

/// The plan of one run, after the format check.
struct PlanOfRun;

impl PlanOfRun {
    /// Refuse a plan in a format that this runner does not read, then read the plan. The check
    /// uses only `formatVersion`, because the other fields of an unknown format can differ.
    fn read(plan: &Value) -> Result<Plan, SchemaError> {
        let format = plan.get("formatVersion").cloned().unwrap_or(Value::Null);
        if format.as_f64() != Some(SUPPORTED_PLAN_FORMAT as f64) {
            return Err(SchemaError::new(
                SchemaErrorKind::PlanFormatUnsupported,
                fill(
                    PLAN_FORMAT_UNSUPPORTED,
                    &[
                        ("formatVersion", Fill::Text(&format.to_string())),
                        ("supportedFormatVersion", Fill::Integer(SUPPORTED_PLAN_FORMAT)),
                    ],
                ),
            ));
        }
        Ok(Plan::deserialize(plan).expect("a format 1 schema plan has the fields of format 1"))
    }
}

/// A value that a template names.
#[derive(Clone, Copy, Debug)]
enum Fill<'a> {
    Integer(i64),
    Text(&'a str),
    Null,
}

/// Put the values into a template. Each `{name}` becomes the text of its value: an integer in
/// decimal digits with a `-` when it is negative, a string as it is, and a null value as `null`.
/// A `{name}` with no value stays as it is.
fn fill(template: &str, values: &[(&str, Fill<'_>)]) -> String {
    let mut output = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(open) = rest.find('{') {
        output.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        let length =
            after.bytes().take_while(|byte| byte.is_ascii_alphanumeric() || *byte == b'_').count();
        let value = (length > 0 && after.as_bytes().get(length) == Some(&b'}'))
            .then(|| values.iter().find(|(name, _)| *name == &after[..length]))
            .flatten();
        match value {
            Some((_, value)) => {
                match value {
                    Fill::Integer(number) => output.push_str(&number.to_string()),
                    Fill::Text(text) => output.push_str(text),
                    Fill::Null => output.push_str("null"),
                }
                rest = &after[length + 1..];
            }
            None => {
                output.push('{');
                rest = after;
            }
        }
    }
    output.push_str(rest);
    output
}

/// The single schema version, or `None` when the table holds zero rows or more than one row.
async fn read_version<C: Connection>(
    connection: &C,
    plan: &Plan,
) -> Result<Option<i32>, ReadError> {
    let rows =
        connection.rows(&plan.reads.schema_version.sql).await.map_err(ReadError::Database)?;
    match rows.as_slice() {
        [row] => {
            let version =
                row.integer("reads.schemaVersion", "version").map_err(ReadError::Schema)?;
            i32::try_from(version).map(Some).map_err(|_| {
                ReadError::Schema(SchemaError::unexpected(
                    "reads.schemaVersion",
                    &version.to_string(),
                ))
            })
        }
        _ => Ok(None),
    }
}

/// A failed version read: the driver error, or a value that is not a version.
enum ReadError {
    Database(tokio_postgres::Error),
    Schema(SchemaError),
}

impl From<ReadError> for SchemaError {
    fn from(error: ReadError) -> Self {
        match error {
            ReadError::Database(error) => error.into(),
            ReadError::Schema(error) => error,
        }
    }
}

async fn assert_supported_postgres<C: Connection>(
    connection: &C,
    plan: &Plan,
) -> Result<(), SchemaError> {
    let rows = connection.rows(&plan.postgres.support_query.sql).await?;
    let row = rows.first().cloned().unwrap_or_default();
    let number = row.integer("postgres.supportQuery", "number")?;
    if number.div_euclid(10_000) < plan.postgres.minimum_major {
        return Err(SchemaError::new(
            SchemaErrorKind::UnsupportedPostgres,
            fill(
                &plan.messages.unsupported_postgres,
                &[
                    ("minimumPostgresMajor", Fill::Integer(plan.postgres.minimum_major)),
                    ("serverVersion", row.text("version").map_or(Fill::Null, Fill::Text)),
                ],
            ),
        ));
    }
    Ok(())
}

/// Install with a plan as JSON. The conformance test gives a plan with fixture fields in place.
pub(crate) async fn install_with<C: Connection>(
    connection: &C,
    plan: &Value,
) -> Result<InstallReport, SchemaError> {
    let plan = PlanOfRun::read(plan)?;
    refuse_a_transaction(connection).await?;
    assert_supported_postgres(connection, &plan).await?;
    let probe_rows = connection.rows(&plan.reads.installation_probe.sql).await?;
    let probe = probe_rows.first().cloned().unwrap_or_default();
    const PROBE: &str = "reads.installationProbe";
    if probe.boolean(PROBE, "schema_exists")? {
        if !probe.boolean(PROBE, "version_table_exists")? {
            return Err(SchemaError::new(
                SchemaErrorKind::InstallUnversioned,
                plan.messages.install_unversioned.clone(),
            ));
        }
        let version = read_version(connection, &plan).await?;
        if version != Some(plan.current_version)
            || probe.boolean(PROBE, "legacy_relation_exists")?
        {
            return Err(SchemaError::new(
                SchemaErrorKind::InstallNotClean,
                fill(
                    &plan.messages.install_not_clean,
                    &[("currentVersion", Fill::Integer(plan.current_version.into()))],
                ),
            ));
        }
    }
    if let Err(error) = connection.execute(&plan.install.script).await {
        // The script holds its own BEGIN. End the failed transaction, so that the connection of a
        // caller is usable again. The result does not change the outcome.
        let _ = connection.execute(&plan.migrate.abort_query).await;
        return Err(error.into());
    }
    Ok(InstallReport {
        version: plan.current_version,
        message: fill(
            &plan.messages.installed,
            &[("currentVersion", Fill::Integer(plan.current_version.into()))],
        ),
    })
}

/// Migrate with a plan as JSON. The conformance test gives a plan with fixture fields in place.
pub(crate) async fn migrate_with<C: Connection>(
    connection: &C,
    plan: &Value,
    lock_timeout_ms: Option<u64>,
) -> Result<MigrateReport, SchemaError> {
    let plan = PlanOfRun::read(plan)?;
    if let Some(ms) = lock_timeout_ms.filter(|ms| *ms > MAXIMUM_LOCK_TIMEOUT_MS) {
        return Err(invalid_lock_timeout(&format!("{ms}ms")));
    }
    let lock_timeout_ms = lock_timeout_ms.unwrap_or(plan.migrate.lock_timeout.default_ms);
    refuse_a_transaction(connection).await?;
    assert_supported_postgres(connection, &plan).await?;
    let version = match read_version(connection, &plan).await {
        Ok(version) => version,
        Err(ReadError::Database(error)) => {
            let missing = error.code().is_some_and(|code| {
                plan.migrate.missing_schema_sqlstates.iter().any(|state| state == code.code())
            });
            return Err(if missing {
                SchemaError::caused(
                    SchemaErrorKind::MigrateNotInstalled,
                    plan.messages.migrate_not_installed.clone(),
                    error,
                )
            } else {
                SchemaError::caused(
                    SchemaErrorKind::MigrateVersionUnreadable,
                    plan.messages.migrate_version_unreadable.clone(),
                    error,
                )
            });
        }
        Err(ReadError::Schema(error)) => return Err(error),
    };
    let Some(mut version) = version else {
        return Err(SchemaError::new(
            SchemaErrorKind::MigrateVersionAmbiguous,
            plan.messages.migrate_version_ambiguous.clone(),
        ));
    };
    let route_values = [
        ("installedVersion", Fill::Integer(version.into())),
        ("baselineVersion", Fill::Integer(plan.baseline_version.into())),
        ("currentVersion", Fill::Integer(plan.current_version.into())),
        (
            "lastReleaseBelowBaseline",
            plan.last_release_below_baseline.as_deref().map_or(Fill::Null, Fill::Text),
        ),
    ];
    if version < plan.baseline_version {
        let mut message = fill(&plan.messages.below_baseline, &route_values);
        if plan.last_release_below_baseline.is_some() {
            message.push_str(&fill(&plan.messages.below_baseline_route, &route_values));
        }
        return Err(SchemaError::new(SchemaErrorKind::BelowBaseline, message));
    }
    if version > plan.current_version {
        return Err(SchemaError::new(
            SchemaErrorKind::NewerThanRuntime,
            fill(&plan.messages.newer_than_runtime, &route_values),
        ));
    }

    let before = version;
    let mut stop = None;
    while version < plan.current_version {
        let Some(step) = plan.steps.iter().find(|step| step.from_version == version) else {
            return Err(SchemaError::new(
                SchemaErrorKind::NoStepStarts,
                fill(&plan.messages.no_step_starts, &[("version", Fill::Integer(version.into()))]),
            ));
        };
        if step.kind == "contract" {
            stop = Some(step);
            break;
        }
        version = apply_step(connection, &plan, step, lock_timeout_ms).await?;
    }

    let values = [
        ("beforeVersion", Fill::Integer(before.into())),
        ("finishedVersion", Fill::Integer(version.into())),
        ("currentVersion", Fill::Integer(plan.current_version.into())),
    ];
    if let Some(step) = stop {
        let contract = step.contract_stop.clone().unwrap_or_default();
        let template = if before == version {
            &plan.messages.stopped_without_step
        } else {
            &plan.messages.migrated_then_stopped
        };
        let mut stop_values = values.to_vec();
        stop_values.push(("contractStop", Fill::Text(&contract)));
        let message = fill(template, &stop_values);
        return Ok(MigrateReport {
            start_version: before,
            finished_version: version,
            contract_stop: Some(ContractStop {
                file: step.file.clone(),
                from_version: step.from_version,
                to_version: step.to_version,
                retires_protocol_versions: step.retires_protocol_versions.clone(),
                message: contract,
            }),
            message,
        });
    }
    let template = if before == plan.current_version {
        &plan.messages.already_current
    } else {
        &plan.messages.migrated
    };
    Ok(MigrateReport {
        start_version: before,
        finished_version: version,
        contract_stop: None,
        message: fill(template, &values),
    })
}

/// Send the queries of one step, and give the version that the database finished at.
async fn apply_step<C: Connection>(
    connection: &C,
    plan: &Plan,
    step: &Step,
    lock_timeout_ms: u64,
) -> Result<i32, SchemaError> {
    let lock_timeout = lock_timeout_ms.to_string();
    for query in &step.queries {
        let sql = query.replace(&plan.migrate.lock_timeout.placeholder, &lock_timeout);
        let Err(error) = connection.execute(&sql).await else { continue };
        // End the transaction of the failed script. Its result does not change the outcome.
        let _ = connection.execute(&plan.migrate.abort_query).await;
        // A peer migrator applied this step: the outcome is the same as our own success.
        let concurrent = read_version(connection, plan).await;
        if matches!(concurrent, Ok(Some(found)) if found >= step.to_version) {
            break;
        }
        let transactional = step.execution != "nontransactional";
        let (kind, template) = if transactional {
            (SchemaErrorKind::StepRolledBack, &plan.messages.step_rolled_back)
        } else {
            (SchemaErrorKind::StepFailedPartWay, &plan.messages.step_failed_part_way)
        };
        let mut message = fill(template, &[("file", Fill::Text(&step.file))]);
        let lock_timeout_reached = error
            .code()
            .is_some_and(|code| code.code() == plan.migrate.lock_not_available_sqlstate);
        if lock_timeout_reached {
            message.push_str(&fill(
                &plan.messages.step_lock_timeout,
                &[("lockTimeoutMs", Fill::Text(&lock_timeout))],
            ));
        }
        return Err(SchemaError::caused(kind, message, error));
    }
    // A failed read gives the error of the driver, unchanged.
    let finished = read_version(connection, plan).await?;
    match finished {
        Some(finished) if finished >= step.to_version => Ok(finished),
        _ => Err(SchemaError::new(
            SchemaErrorKind::StepFinishedShort,
            fill(
                &plan.messages.step_finished_short,
                &[
                    ("file", Fill::Text(&step.file)),
                    (
                        "finishedVersion",
                        finished.map_or(Fill::Null, |found| Fill::Integer(found.into())),
                    ),
                    ("toVersion", Fill::Integer(step.to_version.into())),
                ],
            ),
        )),
    }
}

/// The embedded plan as JSON, for the conformance test.
#[cfg(test)]
pub(crate) fn embedded_plan_for_tests() -> Value {
    embedded_plan()
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;

    /// A connection that records each query and answers from a fixed table. The transaction
    /// probe records its query and gives `in_transaction`.
    #[derive(Default)]
    struct Recorder {
        sent: RefCell<Vec<String>>,
        answers: Vec<(String, Vec<TextRow>)>,
        in_transaction: bool,
    }

    impl Recorder {
        fn answering(answers: Vec<(String, Vec<TextRow>)>) -> Self {
            Self { sent: RefCell::default(), answers, in_transaction: false }
        }
    }

    impl Connection for Recorder {
        async fn rows(&self, sql: &str) -> Result<Vec<TextRow>, tokio_postgres::Error> {
            self.sent.borrow_mut().push(sql.to_owned());
            Ok(self
                .answers
                .iter()
                .find(|(query, _)| query == sql)
                .map(|(_, rows)| rows.clone())
                .unwrap_or_default())
        }

        async fn execute(&self, sql: &str) -> Result<(), tokio_postgres::Error> {
            self.sent.borrow_mut().push(sql.to_owned());
            Ok(())
        }

        async fn in_transaction(&self) -> Result<bool, tokio_postgres::Error> {
            self.sent.borrow_mut().push(TRANSACTION_PROBE.to_owned());
            if self.in_transaction {
                self.sent.borrow_mut().push(TRANSACTION_PROBE_UNDO.to_owned());
            }
            Ok(self.in_transaction)
        }
    }

    fn row(values: &[(&str, &str)]) -> TextRow {
        TextRow(
            values
                .iter()
                .map(|(name, value)| ((*name).to_owned(), Some((*value).to_owned())))
                .collect(),
        )
    }

    fn block_on<F: std::future::Future>(future: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread().build().expect("runtime").block_on(future)
    }

    #[test]
    fn fill_writes_integers_strings_and_null() {
        let text = fill(
            "v{a} {b} {c} {d} {missing} {not closed",
            &[
                ("a", Fill::Integer(109)),
                ("b", Fill::Integer(-1)),
                ("c", Fill::Text("0.2.1")),
                ("d", Fill::Null),
            ],
        );
        assert_eq!(text, "v109 -1 0.2.1 null {missing} {not closed");
        assert_eq!(fill("{a}{a}", &[("a", Fill::Integer(0))]), "00");
        assert_eq!(fill("{}{a}", &[("a", Fill::Text("x"))]), "{}x");
    }

    #[test]
    fn the_runner_holds_the_format_refusal_of_the_embedded_plan() {
        let plan = embedded_plan();
        assert_eq!(plan["formatVersion"], Value::from(SUPPORTED_PLAN_FORMAT));
        assert_eq!(
            plan["messages"]["planFormatUnsupported"].as_str(),
            Some(PLAN_FORMAT_UNSUPPORTED)
        );
        // Each other field of format 1 reads.
        PlanOfRun::read(&plan).expect("the embedded plan reads");
    }

    #[test]
    fn a_plan_in_another_format_is_refused_before_any_query() {
        for (format, text) in [
            (Some(Value::from(2)), "2"),
            (Some(Value::from("1")), "\"1\""),
            (Some(Value::Null), "null"),
            (None, "null"),
        ] {
            let mut plan = embedded_plan();
            match format {
                Some(value) => plan["formatVersion"] = value,
                None => {
                    plan.as_object_mut().expect("object").remove("formatVersion");
                }
            }
            let expected = format!(
                "Workhorse schema plan format {text} is not supported. This runner reads format 1."
            );
            let recorder = Recorder::default();
            let error = block_on(install_with(&recorder, &plan)).expect_err("install refuses");
            assert_eq!(
                (error.kind(), error.message()),
                (SchemaErrorKind::PlanFormatUnsupported, expected.as_str())
            );
            let error =
                block_on(migrate_with(&recorder, &plan, Some(10))).expect_err("migrate refuses");
            assert_eq!(
                (error.kind(), error.message()),
                (SchemaErrorKind::PlanFormatUnsupported, expected.as_str())
            );
            assert!(std::error::Error::source(&error).is_none());
            assert_eq!(recorder.sent.borrow().as_slice(), &[] as &[String]);
        }
    }

    /// A migration of the embedded plan with one step from the current version, on a recorder whose
    /// server is PostgreSQL 17. The version reads give the current version, then the target.
    fn one_step_run(lock_timeout_ms: Option<u64>) -> (Vec<String>, MigrateReport) {
        let mut plan = embedded_plan();
        let current = plan["currentVersion"].as_i64().expect("currentVersion");
        let placeholder =
            plan["migrate"]["lockTimeout"]["placeholder"].as_str().expect("placeholder").to_owned();
        let step = |from: i64, query: String| {
            serde_json::json!({
                "fromVersion": from, "toVersion": from + 1, "file": format!("step-{from}.sql"),
                "description": "unit", "kind": "additive", "execution": "transactional",
                "retiresProtocolVersions": [], "queries": [query],
            })
        };
        plan["currentVersion"] = Value::from(current + 1);
        plan["steps"] = Value::from(vec![step(
            current,
            format!(
                "BEGIN; SET LOCAL lock_timeout = {placeholder}; SELECT '{placeholder}'; COMMIT;"
            ),
        )]);
        let version_sql = plan["reads"]["schemaVersion"]["sql"].as_str().expect("sql").to_owned();
        let support_sql = plan["postgres"]["supportQuery"]["sql"].as_str().expect("sql").to_owned();
        // A recorder gives one answer to each query, so this connection answers the version reads
        // in order: the read before the step, then the read after it.
        struct Stepping {
            inner: Recorder,
            version_sql: String,
            versions: RefCell<Vec<i64>>,
        }
        impl Connection for Stepping {
            async fn rows(&self, sql: &str) -> Result<Vec<TextRow>, tokio_postgres::Error> {
                if sql == self.version_sql {
                    self.inner.sent.borrow_mut().push(sql.to_owned());
                    let version = self.versions.borrow_mut().remove(0);
                    return Ok(vec![row(&[("version", &version.to_string())])]);
                }
                self.inner.rows(sql).await
            }
            async fn execute(&self, sql: &str) -> Result<(), tokio_postgres::Error> {
                self.inner.execute(sql).await
            }
            async fn in_transaction(&self) -> Result<bool, tokio_postgres::Error> {
                self.inner.in_transaction().await
            }
        }
        let connection = Stepping {
            inner: Recorder::answering(vec![(
                support_sql,
                vec![row(&[("number", "170002"), ("version", "17.2")])],
            )]),
            version_sql,
            versions: RefCell::new(vec![current, current + 1]),
        };
        let report =
            block_on(migrate_with(&connection, &plan, lock_timeout_ms)).expect("the run migrates");
        let sent = connection.inner.sent.borrow().clone();
        (sent, report)
    }

    #[test]
    fn each_placeholder_of_a_step_gets_the_lock_timeout() {
        let (sent, report) = one_step_run(Some(250));
        assert_eq!(sent[3], "BEGIN; SET LOCAL lock_timeout = 250; SELECT '250'; COMMIT;");
        assert_eq!(sent.len(), 5, "probe, support, version, step, version: {sent:?}");
        assert_eq!(sent[0], TRANSACTION_PROBE);
        let current = i32::try_from(embedded_plan()["currentVersion"].as_i64().expect("version"))
            .expect("an i32 version");
        assert_eq!((report.start_version, report.finished_version), (current, current + 1));
        assert!(report.contract_stop.is_none());
        assert_eq!(
            report.message(),
            format!("Migrated Workhorse schema v{current} to v{}.", current + 1)
        );
    }

    #[test]
    fn a_run_without_a_lock_timeout_uses_the_default_of_the_plan() {
        let (sent, _) = one_step_run(None);
        let default =
            embedded_plan()["migrate"]["lockTimeout"]["defaultMs"].as_u64().expect("defaultMs");
        assert_eq!(default, 5000);
        assert_eq!(sent[3], "BEGIN; SET LOCAL lock_timeout = 5000; SELECT '5000'; COMMIT;");
    }

    #[test]
    fn a_lock_timeout_of_zero_sets_no_limit() {
        let (sent, _) = one_step_run(Some(0));
        assert_eq!(sent[3], "BEGIN; SET LOCAL lock_timeout = 0; SELECT '0'; COMMIT;");
    }

    #[test]
    fn a_lock_timeout_must_be_whole_milliseconds_in_the_integer_range() {
        let ms = Duration::from_millis;
        assert_eq!(lock_timeout_ms(None).ok(), Some(None));
        assert_eq!(lock_timeout_ms(Some(Duration::ZERO)).ok(), Some(Some(0)));
        assert_eq!(lock_timeout_ms(Some(ms(250))).ok(), Some(Some(250)));
        assert_eq!(lock_timeout_ms(Some(Duration::from_secs(3))).ok(), Some(Some(3000)));
        assert_eq!(lock_timeout_ms(Some(ms(2_147_483_647))).ok(), Some(Some(2_147_483_647)));
        for refused in
            [Duration::from_micros(1500), Duration::from_nanos(1), ms(2_147_483_648), Duration::MAX]
        {
            let error = lock_timeout_ms(Some(refused)).expect_err("refused");
            assert_eq!(error.kind(), SchemaErrorKind::InvalidLockTimeout);
            assert_eq!(
                error.message(),
                format!("The Workhorse schema migration lock timeout must be a whole number of milliseconds from 0 to 2147483647, not {refused:?}.")
            );
        }
        let recorder = Recorder::default();
        let error = block_on(migrate_with(&recorder, &embedded_plan(), Some(2_147_483_648)))
            .expect_err("the runner refuses");
        assert_eq!(error.kind(), SchemaErrorKind::InvalidLockTimeout);
        assert_eq!(recorder.sent.borrow().as_slice(), &[] as &[String]);
    }

    #[test]
    fn a_refused_lock_timeout_or_url_ends_the_run_before_it_connects() {
        // Port 1 refuses a connection, so a run that connected would fail another way.
        let options = MigrateOptions { lock_timeout: Some(Duration::from_micros(1)) };
        let error = block_on(migrate_url("postgres://u:p@127.0.0.1:1/none", options))
            .expect_err("the run refuses");
        assert_eq!(error.kind(), SchemaErrorKind::InvalidLockTimeout);
        for url in [
            "postgres:/user:Marker-7f3a@127.0.0.1:1/none",
            "postgres://user:Marker-7f3a@127.0.0.1:port/none",
            "host=127.0.0.1 password='Marker-7f3a",
            // tokio-postgres reads hostaddr as an IP address without an IPv6 zone.
            "hostaddr=fe80::1%Marker-7f3a port=1 password=Marker-7f3a",
            "postgres://u:Marker-7f3a@/none?hostaddr=fe80%3A%3A1%25Marker-7f3a",
        ] {
            let error = block_on(install_url(url)).expect_err("the URL does not parse");
            assert_eq!(
                (error.kind(), error.message()),
                (SchemaErrorKind::InvalidDatabaseUrl, INVALID_DATABASE_URL)
            );
            assert!(std::error::Error::source(&error).is_none());
            assert_quotes_none(&error, &["Marker-7f3a"]);
        }
    }

    #[test]
    fn the_server_floor_comes_before_the_installation_probe() {
        let plan = embedded_plan();
        let support_sql = plan["postgres"]["supportQuery"]["sql"].as_str().expect("sql").to_owned();
        let recorder = Recorder::answering(vec![(
            support_sql.clone(),
            vec![row(&[("number", "140010"), ("version", "14.10")])],
        )]);
        let error = block_on(install_with(&recorder, &plan)).expect_err("an old server is refused");
        assert_eq!(error.kind(), SchemaErrorKind::UnsupportedPostgres);
        assert_eq!(
            error.message(),
            "Workhorse requires PostgreSQL 15 or newer. This server reports 14.10."
        );
        assert_eq!(recorder.sent.borrow().as_slice(), &[TRANSACTION_PROBE.to_owned(), support_sql]);
    }

    #[test]
    fn a_client_inside_a_transaction_is_refused_after_the_format_check() {
        let plan = embedded_plan();
        let expected = [TRANSACTION_PROBE.to_owned(), TRANSACTION_PROBE_UNDO.to_owned()];
        let recorder = Recorder { in_transaction: true, ..Recorder::default() };
        let error = block_on(install_with(&recorder, &plan)).expect_err("install refuses");
        assert_eq!(
            (error.kind(), error.message()),
            (SchemaErrorKind::ConnectionInTransaction, CONNECTION_IN_TRANSACTION)
        );
        assert_eq!(recorder.sent.borrow().as_slice(), &expected);
        let recorder = Recorder { in_transaction: true, ..Recorder::default() };
        let error = block_on(migrate_with(&recorder, &plan, None)).expect_err("migrate refuses");
        assert_eq!(error.kind(), SchemaErrorKind::ConnectionInTransaction);
        assert!(std::error::Error::source(&error).is_none());
        assert_eq!(recorder.sent.borrow().as_slice(), &expected);
    }

    #[test]
    fn migrate_options_build_outside_a_literal() {
        assert_eq!(MigrateOptions::new(), MigrateOptions::default());
        assert_eq!(MigrateOptions::new().lock_timeout, None);
        let options = MigrateOptions::new().with_lock_timeout(Duration::ZERO);
        assert_eq!(options.lock_timeout, Some(Duration::ZERO));
    }

    #[test]
    fn an_sslmode_that_the_runner_does_not_read_is_refused_without_the_url() {
        for (query, expected) in [
            ("sslmode=allow", UNSUPPORTED_SSLMODE),
            ("sslmode=Marker-7f3a", UNSUPPORTED_SSLMODE),
            ("sslrootcert=system&sslmode=require", SYSTEM_ROOTS_NEED_VERIFY_FULL),
        ] {
            let url = format!("postgres://user:Marker-7f3a@127.0.0.1:1/none?{query}");
            let error = block_on(install_url(&url)).expect_err("the URL is refused");
            assert_eq!(
                (error.kind(), error.message()),
                (SchemaErrorKind::InvalidDatabaseUrl, expected)
            );
            assert_quotes_none(&error, &["Marker-7f3a"]);
        }
    }

    /// A listener that accepts no connection while a run goes. [`received`] then reads its
    /// backlog.
    fn idle_listener() -> (std::net::TcpListener, u16) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind a stub server");
        let port = listener.local_addr().expect("the stub address").port();
        (listener, port)
    }

    /// The number of connections in the backlog of `listener`, and the number of bytes that the
    /// client sent on them.
    fn received(listener: &std::net::TcpListener) -> (usize, usize) {
        use std::io::Read;
        listener.set_nonblocking(true).expect("a nonblocking listener");
        let (mut connections, mut bytes) = (0, 0);
        while let Ok((mut socket, _)) = listener.accept() {
            connections += 1;
            socket.set_nonblocking(false).expect("a blocking socket");
            let _ = socket.set_read_timeout(Some(Duration::from_millis(200)));
            let mut sink = [0; 512];
            while let Ok(read @ 1..) = socket.read(&mut sink) {
                bytes += read;
            }
        }
        (connections, bytes)
    }

    #[test]
    fn direct_tls_with_an_sslmode_that_can_start_in_plain_text_is_refused_before_it_connects() {
        const MARKER: &str = "Pw-Marker-6b0e";
        // `connect_timeout` ends a run that connects. A refused run does not wait for it.
        let cases: [fn(u16) -> String; 9] = [
            |port| {
                format!("postgres://u:{MARKER}@127.0.0.1:{port}/{MARKER}?sslnegotiation=direct&sslmode=disable&connect_timeout=1")
            },
            |port| {
                format!("postgres://u:{MARKER}@127.0.0.1:{port}/{MARKER}?sslmode=disable&sslnegotiation=direct&connect_timeout=1")
            },
            |port| {
                format!("postgres://u:{MARKER}@127.0.0.1:{port}/{MARKER}?sslnegotiation=direct&sslmode=prefer&connect_timeout=1")
            },
            // The default sslmode is prefer.
            |port| {
                format!("postgres://u:{MARKER}@127.0.0.1:{port}/{MARKER}?sslnegotiation=direct&connect_timeout=1")
            },
            |port| {
                format!("postgres://u:{MARKER}@127.0.0.1:{port},127.0.0.1:{port}/{MARKER}?sslnegotiation=direct&sslmode=disable&connect_timeout=1")
            },
            |port| {
                format!("host=127.0.0.1 port={port} user=u password={MARKER} dbname={MARKER} sslnegotiation=direct sslmode=disable connect_timeout=1")
            },
            |port| {
                format!("hostaddr=127.0.0.1 port={port} user=u password={MARKER} dbname={MARKER} sslnegotiation=direct sslmode=disable connect_timeout=1")
            },
            // A Unix socket before a TCP host does not make the TCP host safe.
            |port| {
                format!("host=/nonexistent-workhorse-socket,127.0.0.1 port={port},{port} user=u password={MARKER} dbname={MARKER} sslnegotiation=direct sslmode=disable connect_timeout=1")
            },
            |port| {
                format!("host=localhost hostaddr=127.0.0.1 port={port} user=u password={MARKER} dbname={MARKER} sslnegotiation=direct sslmode=prefer connect_timeout=1")
            },
        ];
        for url in cases {
            let (listener, port) = idle_listener();
            let url = url(port);
            let error = block_on_io(install_url(&url)).expect_err("the URL is refused");
            assert_eq!(
                (error.kind(), error.message()),
                (SchemaErrorKind::Connection, WEAK_DIRECT_SSLMODE),
                "{url}"
            );
            assert!(std::error::Error::source(&error).is_none(), "{url}");
            assert_quotes_none(&error, &[MARKER]);
            assert_eq!(received(&listener), (0, 0), "connections and bytes for {url}");
        }
    }

    #[test]
    fn only_a_direct_tls_url_with_a_weak_sslmode_and_a_tcp_host_starts_in_plain_text() {
        let starts = |url: &str| {
            let (config, options) = parse_url(url).expect("the URL parses");
            plaintext_direct_start(&config, options.mode)
        };
        for url in [
            "postgres://h/d?sslnegotiation=direct&sslmode=disable",
            "postgres://h/d?sslnegotiation=direct&sslmode=prefer",
            "postgres://h/d?sslnegotiation=direct",
            "postgres://h1,h2/d?sslnegotiation=direct&sslmode=disable",
            "hostaddr=127.0.0.1 sslnegotiation=direct sslmode=disable",
            "host=/var/run/postgresql,h sslnegotiation=direct sslmode=disable",
        ] {
            assert!(starts(url), "{url}");
        }
        for url in [
            "postgres://h/d?sslnegotiation=direct&sslmode=require",
            "postgres://h/d?sslnegotiation=direct&sslmode=verify-ca",
            "postgres://h/d?sslnegotiation=direct&sslmode=verify-full",
            "postgres://h/d?sslnegotiation=postgres&sslmode=disable",
            "postgres://h/d?sslmode=disable",
            "postgres://h/d",
            // No host and no hostaddr: the driver refuses the configuration before it connects.
            "postgres:///d?sslnegotiation=direct&sslmode=disable",
        ] {
            assert!(!starts(url), "{url}");
        }
        #[cfg(unix)]
        for url in [
            "host=/var/run/postgresql sslnegotiation=direct sslmode=disable",
            "host=/var/run/postgresql,/tmp sslnegotiation=direct sslmode=prefer",
            "postgres://%2Fvar%2Frun%2Fpostgresql/d?sslnegotiation=direct&sslmode=disable",
        ] {
            assert!(!starts(url), "{url}");
        }
    }

    /// The refusal of a direct TLS URL with a weak `sslmode` applies only to TCP. With
    /// `sslmode=disable` and only Unix socket hosts, the runner sends the startup message over the
    /// socket, as in the Go runner. The stub stops after a deadline. Thus, if the client does not
    /// connect, the test fails after 10 seconds and does not wait without a limit.
    #[cfg(unix)]
    #[test]
    fn direct_tls_with_a_weak_sslmode_still_connects_to_a_unix_socket() {
        use std::io::{Read, Write};
        use std::os::unix::net::UnixListener;
        let directory = std::env::temp_dir()
            .join(format!("workhorse-schema-direct-unix-{}", std::process::id()));
        std::fs::create_dir_all(&directory).expect("a test directory");
        let listener =
            UnixListener::bind(directory.join(".s.PGSQL.5432")).expect("bind a Unix socket stub");
        listener.set_nonblocking(true).expect("a nonblocking listener");
        let server = std::thread::spawn(move || {
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            let mut socket = loop {
                match listener.accept() {
                    Ok((socket, _)) => break socket,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        if std::time::Instant::now() >= deadline {
                            return None;
                        }
                        std::thread::sleep(Duration::from_millis(20));
                    }
                    Err(error) => panic!("the stub could not accept a connection: {error}"),
                }
            };
            socket.set_nonblocking(false).expect("a blocking socket");
            let _ = socket.set_read_timeout(Some(Duration::from_secs(5)));
            let mut length = [0; 4];
            socket.read_exact(&mut length).expect("a startup message");
            let mut body = vec![0; (u32::from_be_bytes(length) as usize).saturating_sub(4)];
            socket.read_exact(&mut body).expect("a startup message");
            let fields = "SFATAL\0VFATAL\0C28P01\0Mpassword authentication failed\0\0";
            let mut reply = vec![b'E'];
            reply.extend(u32::try_from(fields.len() + 4).expect("a short message").to_be_bytes());
            reply.extend(fields.as_bytes());
            socket.write_all(&reply).expect("the refusal");
            Some(body)
        });
        // A percent-encoded URI host keeps a temporary directory with a space, a quote or a comma
        // in one host. In the key-value form, the driver splits a host value at a comma.
        let host: String = std::os::unix::ffi::OsStrExt::as_bytes(directory.as_os_str())
            .iter()
            .copied()
            .map(|byte| {
                if byte.is_ascii_alphanumeric() || b"-._~".contains(&byte) {
                    char::from(byte).to_string()
                } else {
                    format!("%{byte:02X}")
                }
            })
            .collect();
        let url = format!(
            "postgresql://u:p@{host}:5432/x?sslnegotiation=direct&sslmode=disable&connect_timeout=5"
        );
        let error = block_on_io(install_url(&url)).expect_err("the stub refuses the password");
        let startup = server.join().expect("the stub server");
        let _ = std::fs::remove_dir_all(&directory);
        assert_eq!(
            (error.kind(), error.message()),
            (
                SchemaErrorKind::Connection,
                "PostgreSQL refused the connection: password authentication failed (28P01)."
            )
        );
        let startup = startup.expect("the runner connects to the Unix socket before the deadline");
        // The protocol version 3.0, and then the parameters.
        assert_eq!(startup[..4], [0, 3, 0, 0]);
    }

    /// A server on a Unix-domain socket in a new directory, as `host` of a URL names it. It answers
    /// one connection with a startup error. It answers an SSLRequest with `N`, as PostgreSQL does
    /// on a Unix-domain socket. The thread gives whether the client sent an SSLRequest.
    #[cfg(unix)]
    fn unix_refusing_server(
        code: &str,
    ) -> (std::path::PathBuf, u16, std::thread::JoinHandle<bool>) {
        use std::io::{Read, Write};
        use std::os::unix::net::{UnixListener, UnixStream};
        use std::sync::atomic::{AtomicUsize, Ordering};
        fn packet(socket: &mut UnixStream) -> std::io::Result<Vec<u8>> {
            let mut length = [0; 4];
            socket.read_exact(&mut length)?;
            let length = usize::try_from(u32::from_be_bytes(length)).expect("a length");
            let mut body = vec![0; length.saturating_sub(4)];
            socket.read_exact(&mut body)?;
            Ok(body)
        }
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let directory = std::env::temp_dir().join(format!(
            "workhorse-schema-unix-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&directory).expect("a socket directory");
        let port = 5432;
        let listener =
            UnixListener::bind(directory.join(format!(".s.PGSQL.{port}"))).expect("bind a socket");
        let fields = format!("SFATAL\0VFATAL\0C{code}\0Mrefused\0\0");
        // A run that does not connect must not leave the thread waiting, so the accept has a
        // deadline.
        listener.set_nonblocking(true).expect("a socket that does not block");
        let thread = std::thread::spawn(move || {
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            let mut socket = loop {
                match listener.accept() {
                    Ok((socket, _)) => break socket,
                    Err(_) if std::time::Instant::now() < deadline => {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => return false,
                }
            };
            let _ = socket.set_nonblocking(false);
            let _ = socket.set_read_timeout(Some(Duration::from_secs(5)));
            let Ok(mut body) = packet(&mut socket) else { return false };
            let mut ssl_request = false;
            if body == 80_877_103_u32.to_be_bytes() {
                ssl_request = true;
                let _ = socket.write_all(b"N");
                let Ok(next) = packet(&mut socket) else { return true };
                body = next;
            }
            assert!(!body.is_empty(), "a startup message");
            let length = u32::try_from(fields.len() + 4).expect("a short message");
            let mut reply = vec![b'E'];
            reply.extend(length.to_be_bytes());
            reply.extend(fields.as_bytes());
            let _ = socket.write_all(&reply);
            ssl_request
        });
        (directory, port, thread)
    }

    /// PostgreSQL has no TLS on a Unix-domain socket. As libpq, the runner ignores `sslmode`,
    /// `sslrootcert`, and `sslnegotiation` for such a socket, and sends no SSLRequest.
    #[cfg(unix)]
    #[test]
    fn a_unix_socket_ignores_the_tls_options_as_libpq_does() {
        for options in [
            "sslmode=require",
            "sslmode=verify-full",
            "sslmode=verify-ca sslrootcert=/nonexistent-workhorse/ca.pem",
            "sslmode=prefer",
            "sslmode=disable sslnegotiation=direct",
            "sslmode=require sslnegotiation=direct",
        ] {
            let (directory, port, server) = unix_refusing_server("28P01");
            let url = format!(
                "host={} port={port} user=user password=Marker-7f3a dbname=none {options}",
                directory.display()
            );
            let error = block_on_io(install_url(&url)).expect_err("the stub refuses");
            let ssl_request = server.join().expect("the stub");
            let _ = std::fs::remove_dir_all(&directory);
            assert_eq!(
                error.message(),
                "PostgreSQL refused the connection: password authentication failed (28P01).",
                "{options}"
            );
            assert!(
                !ssl_request,
                "{options}: the runner sent an SSLRequest on a Unix-domain socket"
            );
        }
    }

    /// In a URL with a TCP host and a Unix-domain socket, the TCP host keeps the TLS policy.
    #[cfg(all(unix, feature = "tls"))]
    #[test]
    fn a_tcp_host_next_to_a_unix_socket_keeps_the_tls_policy() {
        // The TCP stub refuses TLS. If the runner gave it the startup message, its 3D000 refusal
        // would come first.
        let (tcp_port, tcp_server) = refusing_server("3D000", "unused");
        let (directory, port, server) = unix_refusing_server("28P01");
        let url = format!(
            "host=127.0.0.1,{} port={tcp_port},{port} user=user password=Marker-7f3a dbname=none \
             sslmode=require",
            directory.display()
        );
        let error = block_on_io(install_url(&url)).expect_err("the stubs refuse");
        let ssl_request = server.join().expect("the Unix stub");
        drop(tcp_server);
        let _ = std::fs::remove_dir_all(&directory);
        assert_eq!(
            error.message(),
            "PostgreSQL refused the connection: password authentication failed (28P01)."
        );
        assert!(!ssl_request, "the runner sent an SSLRequest on a Unix-domain socket");
    }

    /// Assert that no text of `error` holds a marker: its `Display`, its `Debug` and alternate
    /// `Debug`, its message, its source, and the `Debug` of a copy of its kind.
    fn assert_quotes_none(error: &SchemaError, markers: &[&str]) {
        let kind = error.kind();
        let copied = kind;
        let source = std::error::Error::source(error)
            .map(|source| format!("{source} {source:?} {source:#?}"))
            .unwrap_or_default();
        for text in [
            error.to_string(),
            format!("{error:?}"),
            format!("{error:#?}"),
            error.message().to_owned(),
            source,
            format!("{kind:?} {kind:#?} {copied:?}"),
        ] {
            for marker in markers {
                assert!(!text.contains(marker), "{marker} in {text}");
            }
        }
    }

    /// A runtime with the network and the clock, for a run that connects.
    fn block_on_io<F: std::future::Future>(future: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime")
            .block_on(future)
    }

    /// A server that answers one connection with a startup error, as a server or a proxy can. It
    /// refuses a TLS request with `N`, reads the startup message, and sends an `ErrorResponse`.
    fn refusing_server(code: &str, message: &str) -> (u16, std::thread::JoinHandle<()>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind a stub server");
        refusing_server_on(listener, code, message)
    }

    /// [`refusing_server`] on `listener`.
    fn refusing_server_on(
        listener: std::net::TcpListener,
        code: &str,
        message: &str,
    ) -> (u16, std::thread::JoinHandle<()>) {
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
        let port = listener.local_addr().expect("the stub address").port();
        let fields = format!("SFATAL\0VFATAL\0C{code}\0M{message}\0\0");
        let thread = std::thread::spawn(move || {
            let Ok((mut socket, _)) = listener.accept() else { return };
            let _ = socket.set_read_timeout(Some(Duration::from_secs(5)));
            let Ok(mut body) = packet(&mut socket) else { return };
            if body == 80_877_103_u32.to_be_bytes() {
                let _ = socket.write_all(b"N");
                let Ok(next) = packet(&mut socket) else { return };
                body = next;
            }
            assert!(!body.is_empty(), "a startup message");
            let length = u32::try_from(fields.len() + 4).expect("a short message");
            let mut reply = vec![b'E'];
            reply.extend(length.to_be_bytes());
            reply.extend(fields.as_bytes());
            let _ = socket.write_all(&reply);
        });
        (port, thread)
    }

    /// A server that opens one session without TLS, and then answers the first query with a
    /// message of an unknown type that quotes `text`. Without `text`, it resets the connection.
    /// The reset sets `SO_LINGER` on the file descriptor, so the server is only on Unix.
    #[cfg(unix)]
    fn breaking_server(text: Option<&'static str>) -> (u16, std::thread::JoinHandle<()>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind a stub server");
        let port = listener.local_addr().expect("the stub address").port();
        let thread = std::thread::spawn(move || {
            let Ok((mut socket, _)) = listener.accept() else { return };
            let _ = socket.set_read_timeout(Some(Duration::from_secs(5)));
            // The startup message, with sslmode=disable in the URL.
            let mut length = [0; 4];
            let Ok(()) = socket.read_exact(&mut length) else { return };
            let mut body = vec![0; (u32::from_be_bytes(length) as usize).saturating_sub(4)];
            let Ok(()) = socket.read_exact(&mut body) else { return };
            // AuthenticationOk, BackendKeyData, and ReadyForQuery.
            let mut reply = vec![b'R', 0, 0, 0, 8, 0, 0, 0, 0];
            reply.extend([b'K', 0, 0, 0, 12, 0, 0, 0, 7, 0, 0, 0, 9]);
            reply.extend([b'Z', 0, 0, 0, 5, b'I']);
            let Ok(()) = socket.write_all(&reply) else { return };
            let mut header = [0; 5];
            let Ok(()) = socket.read_exact(&mut header) else { return };
            let Some(text) = text else {
                reset(&socket);
                return;
            };
            let mut reply = vec![b'x'];
            reply.extend(u32::try_from(text.len() + 4).expect("a short text").to_be_bytes());
            reply.extend(text.as_bytes());
            let _ = socket.write_all(&reply);
        });
        (port, thread)
    }

    /// Set a linger time of zero on `socket`, so that its close sends a reset.
    #[cfg(unix)]
    fn reset(socket: &std::net::TcpStream) {
        use std::os::fd::AsRawFd;
        let linger = libc::linger { l_onoff: 1, l_linger: 0 };
        let size = libc::socklen_t::try_from(std::mem::size_of::<libc::linger>())
            .expect("the size of linger");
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
    }

    /// A server that accepts one connection and resets it before it reads a message.
    #[cfg(unix)]
    fn resetting_server() -> (u16, std::thread::JoinHandle<()>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind a stub server");
        let port = listener.local_addr().expect("the stub address").port();
        let thread = std::thread::spawn(move || {
            if let Ok((socket, _)) = listener.accept() {
                reset(&socket);
            }
        });
        (port, thread)
    }

    #[cfg(unix)]
    #[test]
    fn a_failure_after_the_connection_opens_holds_no_socket_text() {
        const MARKER: &str = "fe80::1%Zone-Marker-5d2e";
        for (text, expected) in
            [(Some(MARKER), "error parsing response from server"), (None, "connection closed")]
        {
            let (port, server) = breaking_server(text);
            let url = format!("postgres://u:p@127.0.0.1:{port}/x?sslmode=disable");
            let error = block_on_io(install_url(&url)).expect_err("the stub breaks the session");
            server.join().expect("the stub server");
            assert_eq!((error.kind(), error.message()), (SchemaErrorKind::Database, expected));
            assert_quotes_none(&error, &["Zone-Marker", "fe80"]);
        }
    }

    #[test]
    fn a_startup_error_gives_a_fixed_sentence_and_never_the_password() {
        const MARKER: &str = "Pw-Marker-41d9";
        let refused = "PostgreSQL refused the connection";
        for (code, expected) in [
            ("28P01", format!("{refused}: password authentication failed (28P01).")),
            ("28000", format!("{refused}: the role is not authorized to connect (28000).")),
            ("3D000", format!("{refused}: the database does not exist (3D000).")),
            ("57P03", format!("{refused}: the server does not accept connections now (57P03).")),
            ("XX000", format!("{refused}.")),
            (MARKER, format!("{refused}.")),
        ] {
            let (port, server) =
                refusing_server(code, &format!("proxy rejected password={MARKER}\u{1b}[31m"));
            let url = format!("postgres://user:{MARKER}@127.0.0.1:{port}/none");
            let error = block_on_io(migrate_url(&url, MigrateOptions::default()))
                .expect_err("the stub refuses the connection");
            server.join().expect("the stub server");
            assert_eq!((error.kind(), error.message()), (SchemaErrorKind::Connection, &*expected));
            assert_eq!(error.to_string(), expected);
            assert_quotes_none(&error, &[MARKER, "proxy"]);
            assert!(std::error::Error::source(&error).is_none());
            assert!(error.database_error().is_none());
        }
    }

    #[test]
    fn a_refused_socket_names_the_address_and_the_code() {
        let error = block_on_io(install_url("postgres://user:Pw-Marker-41d9@127.0.0.1:1/none"))
            .expect_err("port 1 refuses");
        assert_eq!(
            (error.kind(), error.message()),
            (
                SchemaErrorKind::Connection,
                "Could not reach PostgreSQL at 127.0.0.1:1 (ECONNREFUSED)."
            )
        );
        assert_quotes_none(&error, &["Pw-Marker-41d9"]);
    }

    #[test]
    fn an_ipv6_zone_never_reaches_the_error() {
        let config = |url: &str| url.parse::<Config>().expect("a URL");
        let zoned = config("postgres://[fe80::1%25eth0]:1/db");
        assert_eq!(address(&zoned).as_deref(), Some("fe80::1:1"));
        assert_eq!(address(&config("postgres://[::1]/db")).as_deref(), Some("::1:5432"));
        assert_eq!(address(&config("host=127.0.0.1%x port=7")), None);
        // A single hostaddr is the address of the socket, with or without host.
        assert_eq!(address(&config("hostaddr=127.0.0.1 port=7")).as_deref(), Some("127.0.0.1:7"));
        let named = config("host=db.example hostaddr=::1 port=7");
        assert_eq!(address(&named).as_deref(), Some("::1:7"));
        assert_eq!(address(&config("hostaddr=127.0.0.1,127.0.0.2")), None);
        // A zone that no interface has: the lookup fails, and no text of the URL is in the error.
        let url = "postgres://user:Pw-Marker-41d9@[fe80::1%25Zone-Marker-3e]:1/db";
        let error = block_on_io(install_url(url)).expect_err("the zone does not resolve");
        assert_eq!(error.kind(), SchemaErrorKind::Connection, "{error}");
        assert_quotes_none(&error, &["Pw-Marker-41d9", "Zone-Marker-3e"]);
    }

    /// A server that accepts one connection, does `script` on the socket, and then sends
    /// nothing. It reads the socket until the client closes it, or for ten seconds.
    fn silent_server(
        script: fn(&mut std::net::TcpStream) -> std::io::Result<()>,
    ) -> (u16, std::thread::JoinHandle<()>) {
        use std::io::Read;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind a stub server");
        let port = listener.local_addr().expect("the stub address").port();
        let thread = std::thread::spawn(move || {
            let Ok((mut socket, _)) = listener.accept() else { return };
            let _ = socket.set_read_timeout(Some(Duration::from_secs(10)));
            let _ = script(&mut socket);
            let mut sink = [0; 512];
            while matches!(socket.read(&mut sink), Ok(read) if read > 0) {}
        });
        (port, thread)
    }

    /// Read one message without a type byte, such as a startup message, or one message with a
    /// type byte.
    fn read_message(socket: &mut std::net::TcpStream, typed: bool) -> std::io::Result<Vec<u8>> {
        use std::io::Read;
        if typed {
            let mut kind = [0; 1];
            socket.read_exact(&mut kind)?;
        }
        let mut length = [0; 4];
        socket.read_exact(&mut length)?;
        let length = usize::try_from(u32::from_be_bytes(length)).expect("a length");
        let mut body = vec![0; length.saturating_sub(4)];
        socket.read_exact(&mut body)?;
        Ok(body)
    }

    /// Run [`install_url`] for at most five seconds. Give its error and the time that it took.
    fn timed_install(url: &str) -> (SchemaError, Duration) {
        let start = std::time::Instant::now();
        let outcome = block_on_io(async {
            tokio::time::timeout(Duration::from_secs(5), install_url(url)).await
        });
        let error = outcome
            .expect("connect_timeout ends the run before five seconds")
            .expect_err("the stub does not answer");
        (error, start.elapsed())
    }

    /// The run ended with the timeout sentence after about one second, the `connect_timeout` of
    /// the URL.
    fn assert_timed_out(error: &SchemaError, elapsed: Duration) {
        assert_eq!(
            (error.kind(), error.message()),
            (SchemaErrorKind::Connection, CONNECT_TIMED_OUT)
        );
        assert!(error.database_error().is_none());
        let expected = Duration::from_millis(900)..Duration::from_secs(3);
        assert!(expected.contains(&elapsed), "the run took {elapsed:?}");
    }

    #[test]
    fn connect_timeout_bounds_a_server_that_accepts_and_sends_nothing() {
        // With the tls feature, `prefer` sends an SSLRequest and waits for the answer. With
        // `disable`, the driver sends the startup message and waits for the answer.
        for query in ["connect_timeout=1", "connect_timeout=1&sslmode=disable"] {
            let (port, server) = silent_server(|_| Ok(()));
            let url = format!("postgres://u:Pw-Marker-41d9@127.0.0.1:{port}/x?{query}");
            let (error, elapsed) = timed_install(&url);
            server.join().expect("the stub server");
            assert_timed_out(&error, elapsed);
            assert_quotes_none(&error, &["Pw-Marker-41d9"]);
        }
    }

    #[test]
    fn connect_timeout_bounds_the_authentication() {
        // The server asks for a password, reads it, and does not answer.
        let (port, server) = silent_server(|socket| {
            use std::io::Write;
            read_message(socket, false)?;
            socket.write_all(&[b'R', 0, 0, 0, 8, 0, 0, 0, 3])?;
            read_message(socket, true).map(drop)
        });
        let url = format!("postgres://u:p@127.0.0.1:{port}/x?sslmode=disable&connect_timeout=1");
        let (error, elapsed) = timed_install(&url);
        server.join().expect("the stub server");
        assert_timed_out(&error, elapsed);
    }

    #[test]
    fn connect_timeout_applies_to_each_host() {
        // The first host does not answer. The runner tries the second host after one second, as
        // libpq does, and gives the error of that host.
        let (silent, silent_thread) = silent_server(|_| Ok(()));
        let (refusing, refusing_thread) = refusing_server("28P01", "unused");
        let url = format!(
            "host=127.0.0.1,127.0.0.1 port={silent},{refusing} user=u password=p dbname=x sslmode=disable connect_timeout=1"
        );
        let (error, elapsed) = timed_install(&url);
        silent_thread.join().expect("the silent stub");
        refusing_thread.join().expect("the refusing stub");
        assert_eq!(
            error.message(),
            "PostgreSQL refused the connection: password authentication failed (28P01)."
        );
        assert!(elapsed >= Duration::from_millis(900), "the run took {elapsed:?}");
    }

    /// The first host refuses with 28P01, and the second host resets the connection, refuses the
    /// TCP connection, or does not answer. The run gives the refusal, with and without
    /// `connect_timeout`, as libpq and pgx do.
    #[cfg(unix)]
    #[test]
    fn a_refusal_of_postgresql_wins_over_a_later_failure_of_another_host() {
        enum Second {
            Resets,
            RefusesTcp,
            Silent,
        }
        for (second, query) in [
            (Second::Resets, ""),
            (Second::Resets, " connect_timeout=1"),
            (Second::RefusesTcp, ""),
            (Second::RefusesTcp, " connect_timeout=1"),
            (Second::Silent, " connect_timeout=1"),
        ] {
            let (refusing, refusing_thread) = refusing_server("28P01", "unused");
            let (port, thread) = match second {
                Second::Resets => {
                    let (port, thread) = resetting_server();
                    (port, Some(thread))
                }
                Second::RefusesTcp => {
                    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
                    (listener.local_addr().expect("the address").port(), None)
                }
                Second::Silent => {
                    let (port, thread) = silent_server(|_| Ok(()));
                    (port, Some(thread))
                }
            };
            let url = format!(
                "host=127.0.0.1,127.0.0.1 port={refusing},{port} user=u password=p dbname=x sslmode=disable{query}"
            );
            let (error, _) = timed_install(&url);
            refusing_thread.join().expect("the refusing stub");
            if let Some(thread) = thread {
                thread.join().expect("the second stub");
            }
            assert_eq!(
                (error.kind(), error.message()),
                (
                    SchemaErrorKind::Connection,
                    "PostgreSQL refused the connection: password authentication failed (28P01)."
                ),
                "{url}"
            );
        }
    }

    /// A host name that resolves to two or more addresses on this machine, and its addresses in
    /// the order of the resolver. `localhost` has an IPv6 and an IPv4 address on most Linux
    /// systems, and `localhost.localdomain` has them where systemd resolves it.
    fn name_with_two_addresses() -> Option<(&'static str, Vec<std::net::IpAddr>)> {
        ["localhost", "localhost.localdomain"].into_iter().find_map(|name| {
            let resolved = std::net::ToSocketAddrs::to_socket_addrs(&(name, 0)).ok()?;
            let addresses: Vec<std::net::IpAddr> = resolved.map(|address| address.ip()).collect();
            (addresses.len() >= 2 && addresses[0] != addresses[1]).then_some((name, addresses))
        })
    }

    /// A host name resolves to two addresses. The first address refuses with 28P01, and the
    /// second address refuses the TCP connection. The run gives the refusal, with and without
    /// `connect_timeout`, as libpq and pgx do. tokio-postgres alone gives the error of the last
    /// address.
    #[test]
    fn a_refusal_of_postgresql_wins_over_a_later_failure_of_another_address() {
        let Some((name, addresses)) = name_with_two_addresses() else {
            eprintln!("skipped: no host name resolves to two addresses on this machine");
            return;
        };
        for query in ["", " connect_timeout=1"] {
            let Ok(listener) = std::net::TcpListener::bind((addresses[0], 0)) else {
                eprintln!("skipped: the first address of {name} does not bind");
                return;
            };
            let (port, thread) = refusing_server_on(listener, "28P01", "unused");
            // Nothing listens on the second address with that port.
            if std::net::TcpListener::bind((addresses[1], port)).is_err() {
                eprintln!("skipped: the port is in use on the second address of {name}");
                return;
            }
            let url = format!(
                "host={name} port={port} user=u password=p dbname=x sslmode=disable{query}"
            );
            let (error, _) = timed_install(&url);
            thread.join().expect("the refusing stub");
            assert_eq!(
                (error.kind(), error.message()),
                (
                    SchemaErrorKind::Connection,
                    "PostgreSQL refused the connection: password authentication failed (28P01)."
                ),
                "{url}"
            );
        }
    }

    #[test]
    fn each_address_of_a_host_name_gets_a_configuration_with_that_name() {
        let config = |text: &str| text.parse::<Config>().expect("a configuration");
        // An IP address, a hostaddr, two ports, a Unix socket, and two hosts stay as they are.
        for unchanged in [
            "host=127.0.0.1 port=7",
            "host=a hostaddr=127.0.0.1",
            "host=localhost port=1,2",
            "host=/tmp port=7",
            "host=a,b",
        ] {
            let found = block_on_io(address_configs(config(unchanged)));
            assert_eq!(found, vec![config(unchanged)], "{unchanged}");
        }
        let Some((name, addresses)) = name_with_two_addresses() else {
            eprintln!("skipped: no host name resolves to two addresses on this machine");
            return;
        };
        let found = block_on_io(address_configs(config(&format!(
            "host={name} port=7 user=u sslmode=require tcp_user_timeout=4"
        ))));
        let expected: Vec<Config> = addresses
            .iter()
            .map(|address| {
                config(&format!(
                    "host={name} hostaddr={address} port=7 user=u sslmode=require tcp_user_timeout=4"
                ))
            })
            .collect();
        assert_eq!(found, expected);
    }

    #[test]
    fn without_connect_timeout_the_runner_waits_for_the_server_as_libpq_does() {
        let (port, server) = silent_server(|_| Ok(()));
        let url = format!("postgres://u:p@127.0.0.1:{port}/x?sslmode=disable");
        let outcome = block_on_io(async {
            tokio::time::timeout(Duration::from_millis(1500), install_url(&url)).await
        });
        assert!(outcome.is_err(), "the run waits without connect_timeout");
        server.join().expect("the stub server");
    }

    #[test]
    fn the_configuration_of_one_host_keeps_each_other_setting() {
        let config = |text: &str| text.parse::<Config>().expect("a configuration");
        let settings = "user=u password=p dbname=d options='-c x=1' application_name=a \
            sslmode=require sslnegotiation=direct connect_timeout=3 tcp_user_timeout=4 \
            keepalives=0 keepalives_idle=5 keepalives_interval=6 keepalives_retries=7 \
            target_session_attrs=read-write channel_binding=require load_balance_hosts=disable";
        let one = config(&format!("host=a hostaddr=127.0.0.1 port=1 {settings}"));
        assert_eq!(one_host(&one, 0), one);
        assert_eq!(host_configs(&one), vec![one.clone()]);
        let many = config(&format!("host=a,b hostaddr=127.0.0.1,127.0.0.2 port=1,2 {settings}"));
        assert_eq!(
            host_configs(&many),
            vec![
                config(&format!("host=a hostaddr=127.0.0.1 port=1 {settings}")),
                config(&format!("host=b hostaddr=127.0.0.2 port=2 {settings}")),
            ]
        );
        // One port applies to each host.
        let shared = config("host=a,b port=9");
        assert_eq!(host_configs(&shared), vec![config("host=a port=9"), config("host=b port=9")]);
        // Lists that the driver refuses stay as they are, so the driver gives its error.
        for refused in ["host=a,b hostaddr=127.0.0.1", "host=a,b,c port=1,2"] {
            assert_eq!(host_configs(&config(refused)), vec![config(refused)], "{refused}");
        }
        // `load_balance_hosts=random` changes the order and keeps each host.
        let random = config("host=a,b,c,d,e,f,g,h load_balance_hosts=random");
        let mut hosts: Vec<Vec<Host>> =
            host_configs(&random).iter().map(|one| one.get_hosts().to_vec()).collect();
        hosts.sort_by_key(|host| format!("{host:?}"));
        assert_eq!(
            hosts,
            random.get_hosts().iter().map(|host| vec![host.clone()]).collect::<Vec<_>>()
        );
    }

    #[cfg(feature = "tls")]
    #[test]
    fn sslmode_require_refuses_a_server_without_tls() {
        // The stub answers the TLS request with `N`, so `require` must not fall back.
        let (port, server) = refusing_server("28P01", "unused");
        let url = format!("postgres://user:Pw-Marker-41d9@127.0.0.1:{port}/none?sslmode=require");
        let error = block_on_io(install_url(&url)).expect_err("require refuses");
        drop(server);
        assert_eq!(
            (error.kind(), error.message()),
            (
                SchemaErrorKind::Connection,
                "The TLS handshake with PostgreSQL failed. With sslmode=require, the server must accept TLS."
            )
        );
    }

    #[cfg(not(feature = "tls"))]
    #[test]
    fn a_build_without_tls_refuses_a_url_that_asks_for_tls_before_it_connects() {
        // Port 1 refuses a connection, so a run that connected would fail another way.
        for query in [
            "sslmode=require",
            "sslmode=verify-ca",
            "sslmode=verify-full",
            "sslrootcert=/ca.pem",
            "sslrootcert=system",
        ] {
            let url = format!("postgres://u:p@127.0.0.1:1/none?{query}");
            let error = block_on_io(install_url(&url)).expect_err("the URL asks for TLS");
            assert_eq!(
                (error.kind(), error.message()),
                (SchemaErrorKind::Connection, NO_TLS),
                "{query}"
            );
        }
        // `disable` and `prefer` connect without TLS.
        for query in ["sslmode=disable", "sslmode=prefer", "sslmode=disable&sslrootcert=/ca.pem"] {
            let url = format!("postgres://u:p@127.0.0.1:1/none?{query}");
            let error = block_on_io(install_url(&url)).expect_err("port 1 refuses");
            assert!(error.message().starts_with("Could not reach PostgreSQL"), "{query}: {error}");
        }
    }

    /// The TLS handshake of a dedicated connection with each `sslmode`, against a stub server that
    /// accepts TLS with a certificate of a test certificate authority.
    #[cfg(feature = "tls")]
    mod tls_handshake {
        use std::io::{Read, Write};
        use std::path::PathBuf;
        use std::sync::Arc;

        use rcgen::{
            BasicConstraints, CertificateParams, CertifiedIssuer, DnType, ExtendedKeyUsagePurpose,
            IsCa, KeyPair, KeyUsagePurpose,
        };
        use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};

        use super::*;

        const MARKER: &str = "Pw-Marker-5c1e";
        const PASSED: &str =
            "PostgreSQL refused the connection: password authentication failed (28P01).";
        const WRONG_HOST: &str =
            "The certificate of the PostgreSQL server is not valid for the host name of the database URL.";
        const WRONG_ROOT: &str =
            "The certificate of the PostgreSQL server does not chain to a trusted root certificate.";

        fn authority(name: &str) -> CertifiedIssuer<'static, KeyPair> {
            let mut params = CertificateParams::new(Vec::<String>::new()).expect("CA parameters");
            params.distinguished_name.push(DnType::CommonName, name);
            params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
            params.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
            CertifiedIssuer::self_signed(params, KeyPair::generate().expect("a CA key"))
                .expect("a CA certificate")
        }

        /// The test files: the root certificate of the CA of the server, and of another CA.
        struct Roots {
            directory: PathBuf,
            server: CertifiedIssuer<'static, KeyPair>,
        }

        impl Roots {
            fn new() -> Self {
                static NEXT: std::sync::atomic::AtomicUsize =
                    std::sync::atomic::AtomicUsize::new(0);
                let index = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let directory = std::env::temp_dir()
                    .join(format!("workhorse-schema-tls-{}-{index}", std::process::id()));
                std::fs::create_dir_all(&directory).expect("a test directory");
                let server = authority("Workhorse test server CA");
                std::fs::write(directory.join("server-ca.pem"), server.pem()).expect("write");
                std::fs::write(
                    directory.join("other-ca.pem"),
                    authority("Workhorse other CA").pem(),
                )
                .expect("write");
                std::fs::write(directory.join("no-certificate.pem"), "not a certificate\n")
                    .expect("write");
                Self { directory, server }
            }

            /// The native path of `file`.
            fn path(&self, file: &str) -> PathBuf {
                self.directory.join(file)
            }

            /// The path of `file` as a value of a key-value string.
            fn quoted(&self, file: &str) -> String {
                key_value(&self.path(file).display().to_string())
            }

            /// The path of `file` as a value of a URL query.
            fn query(&self, file: &str) -> String {
                query_value(&self.path(file).display().to_string())
            }
        }

        /// `text` as a value of a key-value string: in single quotes, with each `\` and `'`
        /// escaped, as libpq reads it. A Windows path holds `\`, the escape character there.
        fn key_value(text: &str) -> String {
            format!("'{}'", text.replace('\\', "\\\\").replace('\'', "\\'"))
        }

        /// `text` as a value of a URL query, with percent-encoding.
        fn query_value(text: &str) -> String {
            use percent_encoding::{utf8_percent_encode, AsciiSet, CONTROLS};
            const VALUE: &AsciiSet = &CONTROLS
                .add(b' ')
                .add(b'"')
                .add(b'#')
                .add(b'%')
                .add(b'&')
                .add(b'\'')
                .add(b'+')
                .add(b'=')
                .add(b'?')
                .add(b'\\');
            utf8_percent_encode(text, VALUE).to_string()
        }

        #[test]
        fn a_windows_root_path_reaches_the_runner_unchanged_in_both_forms() {
            let path = r"C:\Users\it's a\Temp\workhorse-schema-tls-1-0\server-ca.pem";
            let expected = database_url::Verification::ChainAndHost(
                database_url::RootCertificates::File(path.into()),
            );
            for url in [
                format!("host=h sslmode=verify-full sslrootcert={}", key_value(path)),
                format!("postgres://h/d?sslmode=verify-full&sslrootcert={}", query_value(path)),
            ] {
                let (_, options) = parse_url(&url).expect("the URL parses");
                assert_eq!(options.verification(), expected, "{url}");
            }
        }

        impl Drop for Roots {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.directory);
            }
        }

        /// What the stub server saw of one connection.
        #[derive(Debug, Default)]
        struct Seen {
            /// A client connected before the deadline of the accept.
            connected: bool,
            /// The client sent TLS first, without an SSLRequest (`sslnegotiation=direct`).
            direct: bool,
            /// The ALPN protocol that the handshake selected.
            alpn: Option<Vec<u8>>,
            /// The server name (SNI) that the client sent.
            server_name: Option<String>,
            /// The client sent data after the handshake: a startup message or a cancel request.
            startup: bool,
        }

        /// The time that the stub waits for a client. A run that fails before it opens a socket,
        /// for example without root certificates of the platform, never connects.
        const ACCEPT_DEADLINE: Duration = Duration::from_secs(10);

        /// Accept one client, or give `None` after [`ACCEPT_DEADLINE`].
        fn accept(listener: &std::net::TcpListener) -> Option<std::net::TcpStream> {
            listener.set_nonblocking(true).expect("a non-blocking listener");
            let deadline = std::time::Instant::now() + ACCEPT_DEADLINE;
            loop {
                match listener.accept() {
                    Ok((socket, _)) => {
                        socket.set_nonblocking(false).expect("a blocking socket");
                        return Some(socket);
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        if std::time::Instant::now() >= deadline {
                            return None;
                        }
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => return None,
                }
            }
        }

        /// The rustls configuration of a stub server. Without `alpn`, the server selects no ALPN
        /// protocol, as PostgreSQL 16 and earlier and a TLS server of another protocol do.
        fn server_config(roots: &Roots, alpn: bool) -> Arc<rustls::ServerConfig> {
            let key = KeyPair::generate().expect("a server key");
            let mut params = CertificateParams::new(vec!["localhost".to_owned()]).expect("params");
            params.distinguished_name.push(DnType::CommonName, "localhost");
            params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
            let certificate = params.signed_by(&key, &roots.server).expect("a server certificate");
            let chain = vec![CertificateDer::from(certificate.der().to_vec())];
            let key = PrivateKeyDer::from(PrivatePkcs8KeyDer::from(key.serialize_der()));
            #[allow(deprecated)]
            let provider = Arc::new(rustls::crypto::ring::default_provider());
            let mut config = rustls::ServerConfig::builder_with_provider(provider)
                .with_safe_default_protocol_versions()
                .expect("TLS versions")
                .with_no_client_auth()
                .with_single_cert(chain, key)
                .expect("a server configuration");
            if alpn {
                config.alpn_protocols = vec![b"postgresql".to_vec()];
            }
            Arc::new(config)
        }

        /// The TLS stream of a stub server.
        type ServerStream = rustls::StreamOwned<rustls::ServerConnection, std::net::TcpStream>;

        /// Accept one connection, and give its TLS stream after the handshake and the body of the
        /// first message that the client sent after it. The stub reads an SSLRequest or direct
        /// TLS. With `alpn`, it refuses direct TLS without the `postgresql` ALPN protocol, as
        /// PostgreSQL 17 and later do.
        fn serve_one(
            listener: &std::net::TcpListener,
            config: Arc<rustls::ServerConfig>,
            alpn: bool,
            seen: &mut Seen,
        ) -> Option<(ServerStream, Vec<u8>)> {
            let mut socket = accept(listener)?;
            seen.connected = true;
            let _ = socket.set_read_timeout(Some(Duration::from_secs(5)));
            // A TLS record starts with 0x16. An SSLRequest starts with its length.
            let mut first = [0; 1];
            let Ok(1) = socket.peek(&mut first) else { return None };
            seen.direct = first[0] == 0x16;
            if !seen.direct {
                let mut request = [0; 8];
                socket.read_exact(&mut request).ok()?;
                assert_eq!(request, [0, 0, 0, 8, 4, 210, 22, 47], "an SSLRequest");
                socket.write_all(b"S").ok()?;
            }
            let connection = rustls::ServerConnection::new(config).expect("a TLS connection");
            let mut stream = rustls::StreamOwned::new(connection, socket);
            while stream.conn.is_handshaking() {
                // A failed handshake fails here, and the stub ends.
                stream.conn.complete_io(&mut stream.sock).ok()?;
            }
            seen.alpn = stream.conn.alpn_protocol().map(<[u8]>::to_vec);
            seen.server_name = stream.conn.server_name().map(str::to_owned);
            if alpn && seen.direct && seen.alpn.as_deref() != Some(b"postgresql") {
                return None;
            }
            // A client that refuses the server closes the socket, and this read fails.
            let mut length = [0; 4];
            stream.read_exact(&mut length).ok()?;
            seen.startup = true;
            let mut body = vec![0; (u32::from_be_bytes(length) as usize).saturating_sub(4)];
            stream.read_exact(&mut body).ok()?;
            Some((stream, body))
        }

        /// A server that accepts TLS with a certificate for `localhost` that the CA of `roots`
        /// signed, with or without the `postgresql` ALPN protocol. See [`serve_one`]. After the
        /// handshake it refuses the startup message with 28P01, so a run whose handshake passed
        /// gives [`PASSED`]. The thread gives what the server saw.
        fn tls_server(roots: &Roots, alpn: bool) -> (u16, std::thread::JoinHandle<Seen>) {
            let config = server_config(roots, alpn);
            let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind a stub server");
            let port = listener.local_addr().expect("the stub address").port();
            let thread = std::thread::spawn(move || {
                let mut seen = Seen::default();
                let Some((mut stream, _)) = serve_one(&listener, config, alpn, &mut seen) else {
                    return seen;
                };
                let fields = "SFATAL\0VFATAL\0C28P01\0Mpassword authentication failed\0\0";
                let mut reply = vec![b'E'];
                reply.extend(u32::try_from(fields.len() + 4).expect("short").to_be_bytes());
                reply.extend(fields.as_bytes());
                let _ = stream.write_all(&reply);
                let _ = stream.flush();
                seen
            });
            (port, thread)
        }

        /// Install on the stub with the URL that `url` gives for its port. Give the error message
        /// and what the stub saw.
        fn run_url(roots: &Roots, url: impl Fn(u16) -> String) -> (String, Seen) {
            run_url_with(roots, true, url)
        }

        /// [`run_url`] on a stub with or without the `postgresql` ALPN protocol.
        fn run_url_with(roots: &Roots, alpn: bool, url: impl Fn(u16) -> String) -> (String, Seen) {
            let (port, server) = tls_server(roots, alpn);
            let url = url(port);
            let error = block_on_io(install_url(&url)).expect_err("the stub refuses each run");
            let seen = server.join().expect("the stub server");
            assert_eq!(error.kind(), SchemaErrorKind::Connection, "{url}: {error}");
            assert_quotes_none(&error, &[MARKER, "pem", "workhorse-schema-tls"]);
            (error.message().to_owned(), seen)
        }

        /// Install on the stub with `host` and `query`, and give the error message.
        fn run(roots: &Roots, host: &str, query: &str) -> String {
            run_url(roots, |port| format!("postgres://user:{MARKER}@{host}:{port}/none?{query}")).0
        }

        #[test]
        fn verify_full_passes_with_the_root_of_the_server_and_its_host_name() {
            let roots = Roots::new();
            let root = roots.query("server-ca.pem");
            let query = format!("sslmode=verify-full&sslrootcert={root}");
            assert_eq!(run(&roots, "localhost", &query), PASSED);
        }

        #[test]
        fn verify_full_refuses_a_certificate_of_another_root() {
            let roots = Roots::new();
            let root = roots.query("other-ca.pem");
            let query = format!("sslmode=verify-full&sslrootcert={root}");
            assert_eq!(run(&roots, "localhost", &query), WRONG_ROOT);
        }

        #[test]
        fn verify_full_refuses_a_certificate_for_another_host() {
            // The certificate names localhost, and the URL names 127.0.0.1.
            let roots = Roots::new();
            let root = roots.query("server-ca.pem");
            let query = format!("sslmode=verify-full&sslrootcert={root}");
            assert_eq!(run(&roots, "127.0.0.1", &query), WRONG_HOST);
        }

        #[test]
        fn verify_ca_checks_the_chain_and_not_the_host_name() {
            let roots = Roots::new();
            let server = roots.query("server-ca.pem");
            let other = roots.query("other-ca.pem");
            assert_eq!(
                run(&roots, "127.0.0.1", &format!("sslmode=verify-ca&sslrootcert={server}")),
                PASSED
            );
            assert_eq!(
                run(&roots, "localhost", &format!("sslmode=verify-ca&sslrootcert={other}")),
                WRONG_ROOT
            );
        }

        #[test]
        fn require_with_a_root_file_checks_the_chain_as_libpq_does() {
            let roots = Roots::new();
            let other = roots.query("other-ca.pem");
            assert_eq!(
                run(&roots, "localhost", &format!("sslmode=require&sslrootcert={other}")),
                WRONG_ROOT
            );
            assert_eq!(run(&roots, "localhost", &format!("sslrootcert={other}")), WRONG_ROOT);
            // Without a root file, `require` and `prefer` encrypt and do not verify.
            assert_eq!(run(&roots, "127.0.0.1", "sslmode=require"), PASSED);
            assert_eq!(run(&roots, "127.0.0.1", "sslmode=prefer"), PASSED);
        }

        #[test]
        fn verify_full_without_sslrootcert_uses_the_platform_roots() {
            // The test CA is not a root of the platform. A platform without root certificates
            // refuses the run before it connects, and the stub stops at its accept deadline.
            let roots = Roots::new();
            let (message, seen) = run_url(&roots, |port| {
                format!("postgres://user:{MARKER}@localhost:{port}/none?sslmode=verify-full")
            });
            match message.as_str() {
                WRONG_ROOT => assert!(seen.connected),
                NO_SYSTEM_ROOTS => assert!(!seen.connected),
                _ => panic!("{message}"),
            }
        }

        #[test]
        fn each_tls_connection_offers_the_postgresql_alpn() {
            let roots = Roots::new();
            let root = roots.query("server-ca.pem");
            for query in [
                "sslmode=require".to_owned(),
                "sslmode=prefer".to_owned(),
                format!("sslmode=verify-full&sslrootcert={root}"),
            ] {
                let (message, seen) = run_url(&roots, |port| {
                    format!("postgres://user:{MARKER}@localhost:{port}/none?{query}")
                });
                assert_eq!(message, PASSED, "{query}");
                assert!(!seen.direct, "{query}");
                assert_eq!(seen.alpn.as_deref(), Some(&b"postgresql"[..]), "{query}");
                assert_eq!(seen.server_name.as_deref(), Some("localhost"), "{query}");
            }
        }

        #[test]
        fn direct_tls_negotiation_connects_with_the_postgresql_alpn() {
            let roots = Roots::new();
            let root = roots.query("server-ca.pem");
            for query in [
                "sslmode=require&sslnegotiation=direct".to_owned(),
                format!("sslmode=verify-full&sslrootcert={root}&sslnegotiation=direct"),
            ] {
                let (message, seen) = run_url(&roots, |port| {
                    format!("postgres://user:{MARKER}@localhost:{port}/none?{query}")
                });
                assert_eq!(message, PASSED, "{query}");
                assert!(seen.direct, "{query}");
                assert_eq!(seen.alpn.as_deref(), Some(&b"postgresql"[..]), "{query}");
            }
        }

        #[test]
        fn direct_tls_refuses_a_server_that_selects_no_alpn_before_the_startup_message() {
            let roots = Roots::new();
            let root_kv = roots.quoted("server-ca.pem");
            let cases = [
                ("localhost", "sslmode=require sslnegotiation=direct".to_owned()),
                (
                    "localhost",
                    format!("sslmode=verify-full sslrootcert={root_kv} sslnegotiation=direct"),
                ),
                ("127.0.0.1", "sslmode=require sslnegotiation=direct".to_owned()),
            ];
            // Each case runs before the assertion, so a failure shows each mode.
            let outcomes: Vec<_> = cases
                .iter()
                .map(|(host, options)| {
                    let (message, seen) = run_url_with(&roots, false, |port| {
                        format!(
                            "host={host} hostaddr=127.0.0.1 port={port} user=user password={MARKER} dbname=none {options}"
                        )
                    });
                    assert!(seen.direct && seen.alpn.is_none(), "{options}");
                    (options.as_str(), message, seen.startup)
                })
                .collect();
            let expected: Vec<_> = cases
                .iter()
                .map(|(_, options)| (options.as_str(), tls::NO_POSTGRESQL_ALPN.to_owned(), false))
                .collect();
            assert_eq!(outcomes, expected, "(options, message, the client sent the startup)");
        }

        #[test]
        fn postgresql_negotiation_accepts_a_server_that_selects_no_alpn() {
            // PostgreSQL 16 and earlier select no ALPN protocol after an SSLRequest.
            let roots = Roots::new();
            let root = roots.query("server-ca.pem");
            for query in [
                "sslmode=require".to_owned(),
                "sslmode=prefer".to_owned(),
                format!("sslmode=verify-full&sslrootcert={root}"),
                format!("sslmode=verify-full&sslrootcert={root}&sslnegotiation=postgres"),
            ] {
                let (message, seen) = run_url_with(&roots, false, |port| {
                    format!("postgres://user:{MARKER}@localhost:{port}/none?{query}")
                });
                assert_eq!(message, PASSED, "{query}");
                assert!(!seen.direct, "{query}");
                assert_eq!(seen.alpn, None, "{query}");
                assert!(seen.startup, "{query}");
            }
        }

        #[test]
        fn connect_timeout_bounds_the_tls_handshake() {
            // The server accepts the SSLRequest with `S`, and then does not answer the handshake.
            let (port, server) = silent_server(|socket| {
                let mut request = [0; 8];
                socket.read_exact(&mut request)?;
                socket.write_all(b"S")
            });
            let url = format!(
                "postgres://u:{MARKER}@127.0.0.1:{port}/x?sslmode=require&connect_timeout=1"
            );
            let (error, elapsed) = timed_install(&url);
            server.join().expect("the stub server");
            assert_timed_out(&error, elapsed);
            assert_quotes_none(&error, &[MARKER]);
        }

        #[test]
        fn connect_timeout_bounds_the_startup_after_the_tls_handshake() {
            // The server finishes the handshake, reads the startup message, and does not answer.
            let roots = Roots::new();
            for query in ["sslmode=require", "sslmode=require&sslnegotiation=direct"] {
                let config = server_config(&roots, true);
                let listener =
                    std::net::TcpListener::bind("127.0.0.1:0").expect("bind a stub server");
                let port = listener.local_addr().expect("the stub address").port();
                let server = std::thread::spawn(move || {
                    let mut seen = Seen::default();
                    if let Some((mut stream, _)) = serve_one(&listener, config, true, &mut seen) {
                        let _ = stream.sock.set_read_timeout(Some(Duration::from_secs(10)));
                        let mut sink = [0; 512];
                        while matches!(stream.read(&mut sink), Ok(read) if read > 0) {}
                    }
                    seen
                });
                let url =
                    format!("postgres://u:{MARKER}@localhost:{port}/x?{query}&connect_timeout=1");
                let (error, elapsed) = timed_install(&url);
                let seen = server.join().expect("the stub server");
                assert!(seen.startup, "{query}: the handshake passed");
                assert_timed_out(&error, elapsed);
            }
        }

        /// Base64 with padding, for the channel binding of a SCRAM message.
        fn base64(bytes: &[u8]) -> String {
            const DIGITS: &[u8] =
                b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
            let mut out = String::new();
            for chunk in bytes.chunks(3) {
                let mut group = [0; 3];
                group[..chunk.len()].copy_from_slice(chunk);
                let value = u32::from_be_bytes([0, group[0], group[1], group[2]]);
                for index in 0..4 {
                    if index <= chunk.len() {
                        let digit = (value >> (18 - 6 * index)) & 63;
                        out.push(char::from(DIGITS[digit as usize]));
                    } else {
                        out.push('=');
                    }
                }
            }
            out
        }

        /// One message with a type byte from a stub stream: the type and the body.
        fn read_typed(stream: &mut impl Read) -> Option<(u8, Vec<u8>)> {
            let mut header = [0; 5];
            stream.read_exact(&mut header).ok()?;
            let length = u32::from_be_bytes([header[1], header[2], header[3], header[4]]);
            let mut body = vec![0; (length as usize).saturating_sub(4)];
            stream.read_exact(&mut body).ok()?;
            Some((header[0], body))
        }

        /// An authentication request of the server: `R`, the length, the code, and `data`.
        fn authentication(code: u32, data: &[u8]) -> Vec<u8> {
            let mut message = vec![b'R'];
            message.extend(u32::try_from(data.len() + 8).expect("short").to_be_bytes());
            message.extend(code.to_be_bytes());
            message.extend(data);
            message
        }

        /// The nonce of a SCRAM client-first message, such as `p=tls-server-end-point,,n=,r=...`.
        /// The fields have commas between them, and a nonce has no comma. A nonce can hold `r=`,
        /// so the stub takes the whole field that starts with `r=`.
        fn client_nonce(first: &str) -> Option<&str> {
            first.split(',').find_map(|field| field.strip_prefix("r="))
        }

        #[test]
        fn the_stub_reads_a_client_nonce_that_holds_r_equals() {
            for (first, nonce) in [
                (
                    "p=tls-server-end-point,,n=,r=Abcdefghijr=KLMNOPQRSTUV",
                    "Abcdefghijr=KLMNOPQRSTUV",
                ),
                ("n,,n=,r=r=bcdefghijklmnopqrstuvwx", "r=bcdefghijklmnopqrstuvwx"),
                (
                    "p=tls-server-end-point,,n=,r=fyko+d2lbbFgONRv9qkxdawL",
                    "fyko+d2lbbFgONRv9qkxdawL",
                ),
            ] {
                assert_eq!(client_nonce(first), Some(nonce), "{first}");
            }
        }

        #[test]
        fn scram_plus_binds_an_rsa_pss_certificate_with_the_hash_of_its_parameters() {
            // The certificate says RSASSA-PSS with SHA-384. The key is ECDSA P-256, so the TLS
            // handshake works, and only the channel binding reads the signature algorithm.
            let key = KeyPair::generate().expect("a server key");
            let params = CertificateParams::new(vec!["localhost".to_owned()]).expect("params");
            let original = params.self_signed(&key).expect("a certificate").der().to_vec();
            let pss = tls::tests::pss_parameters("2.16.840.1.101.3.4.2.2");
            let der = tls::tests::relabel(&original, "1.2.840.113549.1.1.10", Some(&pss));
            let mut binding = b"p=tls-server-end-point,,".to_vec();
            {
                use sha2::Digest;
                binding.extend(sha2::Sha384::digest(&der));
            }
            let expected = format!("c={}", base64(&binding));
            #[allow(deprecated)]
            let provider = Arc::new(rustls::crypto::ring::default_provider());
            let mut config = rustls::ServerConfig::builder_with_provider(provider)
                .with_safe_default_protocol_versions()
                .expect("TLS versions")
                .with_no_client_auth()
                .with_single_cert(
                    vec![CertificateDer::from(der)],
                    PrivateKeyDer::from(PrivatePkcs8KeyDer::from(key.serialize_der())),
                )
                .expect("a server configuration");
            config.alpn_protocols = vec![b"postgresql".to_vec()];
            let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind a stub server");
            let port = listener.local_addr().expect("the stub address").port();
            let server = std::thread::spawn(move || -> Option<(String, String)> {
                let mut seen = Seen::default();
                let (mut stream, _) = serve_one(&listener, Arc::new(config), true, &mut seen)?;
                let mechanisms = b"SCRAM-SHA-256-PLUS\0SCRAM-SHA-256\0\0";
                stream.write_all(&authentication(10, mechanisms)).ok()?;
                stream.flush().ok()?;
                let (_, initial) = read_typed(&mut stream)?;
                let end = initial.iter().position(|byte| *byte == 0)?;
                let mechanism = String::from_utf8(initial[..end].to_vec()).ok()?;
                let first = std::str::from_utf8(initial.get(end + 5..)?).ok()?;
                let nonce = client_nonce(first)?;
                let challenge = format!("r={nonce}server,s=c2FsdA==,i=4096");
                stream.write_all(&authentication(11, challenge.as_bytes())).ok()?;
                stream.flush().ok()?;
                let (_, last) = read_typed(&mut stream)?;
                let last = String::from_utf8(last).ok()?;
                let channel = last.split(',').next()?.to_owned();
                let fields = "SFATAL\0VFATAL\0C28P01\0Mpassword authentication failed\0\0";
                let mut reply = vec![b'E'];
                reply.extend(u32::try_from(fields.len() + 4).expect("short").to_be_bytes());
                reply.extend(fields.as_bytes());
                let _ = stream.write_all(&reply);
                let _ = stream.flush();
                Some((mechanism, channel))
            });
            let url = format!(
                "postgres://u:{MARKER}@localhost:{port}/x?sslmode=require&channel_binding=require"
            );
            let error = block_on_io(install_url(&url)).expect_err("the stub refuses the password");
            let seen = server.join().expect("the stub server");
            assert_eq!(error.message(), PASSED);
            assert_eq!(seen, Some(("SCRAM-SHA-256-PLUS".to_owned(), expected)));
        }

        /// A server whose first connection selects the `postgresql` ALPN protocol and accepts
        /// the startup message, and whose second connection selects no ALPN protocol. The
        /// thread gives what the server saw of the second connection.
        fn cancel_server(roots: &Roots) -> (u16, std::thread::JoinHandle<Seen>) {
            let session = server_config(roots, true);
            let cancel = server_config(roots, false);
            let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind a stub server");
            let port = listener.local_addr().expect("the stub address").port();
            let thread = std::thread::spawn(move || {
                let mut first = Seen::default();
                let Some((mut stream, _)) = serve_one(&listener, session, true, &mut first) else {
                    return Seen::default();
                };
                // AuthenticationOk, BackendKeyData, and ReadyForQuery.
                let mut reply = vec![b'R', 0, 0, 0, 8, 0, 0, 0, 0];
                reply.extend([b'K', 0, 0, 0, 12, 0, 0, 0, 7, 0, 0, 0, 9]);
                reply.extend([b'Z', 0, 0, 0, 5, b'I']);
                stream.write_all(&reply).expect("the startup reply");
                stream.flush().expect("flush");
                let mut seen = Seen::default();
                let _ = serve_one(&listener, cancel, false, &mut seen);
                drop(stream);
                seen
            });
            (port, thread)
        }

        #[test]
        fn a_direct_cancel_request_is_not_sent_to_a_server_that_selects_no_alpn() {
            let roots = Roots::new();
            let (port, server) = cancel_server(&roots);
            let url = format!(
                "host=localhost hostaddr=127.0.0.1 port={port} user=user password={MARKER} dbname=none sslmode=require sslnegotiation=direct"
            );
            let error = block_on_io(async {
                let (config, options) = parse_url(&url).expect("the URL parses");
                let tls = Tls::for_options(&options, true).expect("a connector");
                let (client, task) = tls.connect(&config).await.expect("the stub accepts");
                let outcome = tls.cancel(&client.cancel_token()).await;
                drop(client);
                task.abort();
                outcome.expect_err("the cancel request is refused")
            });
            let seen = server.join().expect("the stub server");
            assert!(seen.connected);
            assert!(seen.direct);
            assert_eq!(seen.alpn, None);
            assert!(!seen.startup, "the client sent the cancel request");
            let io = io_error(&error).expect("a socket error");
            assert_eq!(tls::failure(io), Some(Some(tls::NO_POSTGRESQL_ALPN)));
        }

        #[test]
        fn hostaddr_without_host_connects_with_tls_when_the_mode_checks_no_host_name() {
            let roots = Roots::new();
            let server = roots.quoted("server-ca.pem");
            let other = roots.quoted("other-ca.pem");
            for (options, expected) in [
                ("sslmode=require".to_owned(), PASSED),
                ("sslmode=prefer".to_owned(), PASSED),
                ("sslmode=require sslnegotiation=direct".to_owned(), PASSED),
                (format!("sslmode=verify-ca sslrootcert={server}"), PASSED),
                (format!("sslmode=verify-ca sslrootcert={other}"), WRONG_ROOT),
            ] {
                let (message, seen) = run_url(&roots, |port| {
                    format!(
                        "hostaddr=127.0.0.1 port={port} user=user password={MARKER} dbname=none {options}"
                    )
                });
                assert_eq!(message, expected, "{options}");
                assert!(seen.connected, "{options}");
                // rustls sends no server name for an IP address.
                assert_eq!(seen.server_name, None, "{options}");
            }
            // The same with a URL.
            let (message, _) = run_url(&roots, |port| {
                format!(
                    "postgres://user:{MARKER}@/none?hostaddr=127.0.0.1&port={port}&sslmode=require"
                )
            });
            assert_eq!(message, PASSED);
        }

        #[test]
        fn verify_full_refuses_hostaddr_without_host_before_it_connects() {
            let roots = Roots::new();
            let root = roots.query("server-ca.pem");
            let root_kv = roots.quoted("server-ca.pem");
            for url in [
                format!(
                    "hostaddr=127.0.0.1 port=1 user=u password={MARKER} dbname=none sslmode=verify-full sslrootcert={root_kv}"
                ),
                format!(
                    "postgres://u:{MARKER}@/none?hostaddr=127.0.0.1&port=1&sslmode=verify-full&sslrootcert={root}"
                ),
            ] {
                let error = block_on_io(install_url(&url)).expect_err("verify-full needs a host");
                assert_eq!(
                    (error.kind(), error.message()),
                    (SchemaErrorKind::Connection, VERIFY_FULL_NEEDS_HOST)
                );
                assert_quotes_none(&error, &[MARKER, "pem", "workhorse-schema-tls", "127.0.0.1"]);
            }
            // With host, hostaddr gives the address and host gives the name to verify.
            let (message, seen) = run_url(&roots, |port| {
                format!(
                    "host=localhost hostaddr=127.0.0.1 port={port} user=user password={MARKER} dbname=none sslmode=verify-full sslrootcert={root_kv}"
                )
            });
            assert_eq!(message, PASSED);
            assert_eq!(seen.server_name.as_deref(), Some("localhost"));
        }

        #[test]
        fn a_root_file_without_a_certificate_is_refused_before_it_connects() {
            let roots = Roots::new();
            for file in ["no-certificate.pem", "missing.pem"] {
                let root = roots.query(file);
                let url = format!(
                    "postgres://u:{MARKER}@127.0.0.1:1/none?sslmode=verify-full&sslrootcert={root}"
                );
                let error = block_on_io(install_url(&url)).expect_err("the root file is refused");
                assert_eq!(
                    (error.kind(), error.message()),
                    (SchemaErrorKind::Connection, ROOT_FILE_UNREADABLE)
                );
                assert_quotes_none(&error, &[MARKER, file, "workhorse-schema-tls"]);
            }
            assert!(roots.path("server-ca.pem").exists());
        }
    }

    #[test]
    fn the_public_futures_are_send() {
        fn send<T: Send>(_: &T) {}
        let client: Option<&Client> = None;
        if let Some(client) = client {
            send(&install(client));
            send(&migrate(client, MigrateOptions::default()));
        }
        send(&install_url(""));
        send(&migrate_url("", MigrateOptions::default()));
    }
}
