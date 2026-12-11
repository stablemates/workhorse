//! The standard output route of the worker records (ADR 0131).
//!
//! A worker writes its records to standard output as JSON lines when no `tracing` subscriber is
//! current on the thread that writes the record. Four parts do this: an encoder (one record to the
//! bytes of one line), an environment reader (`WORKHORSE_LOG_LEVEL` and `OTEL_SERVICE_NAME`), one
//! writer for each process, and one sink for each worker. The crate exports none of them.
//!
//! Each worker record goes through [`worker_log!`], with the sink of the worker or of the handler
//! context as its first argument. A record of a `Queue`, `Admin`, or dashboard object keeps
//! `log_event!`, so it never reaches standard output.

use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::io::{self, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::Error;

/// The `telemetry.sdk.language` value of the Rust SDK.
const LANGUAGE: &str = "rust";

/// The text of an invalid `WORKHORSE_LOG_LEVEL`. Each SDK uses the same text.
pub(crate) const LOG_LEVEL_ERROR_MESSAGE: &str =
    "WORKHORSE_LOG_LEVEL must be debug, info, warn, or off";

/// The report of a writer that turned off its route (ADR 0131 section 5.3).
const CLOSED_REPORT: &str =
    "Workhorse stopped writing log records because standard output is closed";

/// The largest integer that each SDK writes exactly: 2^53 - 1.
const MAX_INTEGER: i64 = 9_007_199_254_740_991;

/// The severity of one standard output record (ADR 0131 section 4.3).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Severity {
    Debug,
    Info,
    Warn,
    /// Only the encoder knows it. The sink writes a worker record of the `tracing` error level at
    /// [`Severity::Warn`], because the catalogue has no error record.
    #[cfg_attr(not(test), allow(dead_code))]
    Error,
}

impl Severity {
    fn text(self) -> &'static str {
        match self {
            Self::Debug => "DEBUG",
            Self::Info => "INFO",
            Self::Warn => "WARN",
            Self::Error => "ERROR",
        }
    }

    pub(crate) fn number(self) -> u8 {
        match self {
            Self::Debug => 5,
            Self::Info => 9,
            Self::Warn => 13,
            Self::Error => 17,
        }
    }
}

/// One attribute value as the encoder reads it. `Null` is a value that cannot be written: the
/// encoder drops its key.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Value {
    Null,
    Text(String),
    Int(i64),
    Float(f64),
    Bool(bool),
    List(Vec<Value>),
}

impl Value {
    /// A list of strings, such as the queues of a worker.
    pub(crate) fn text_list<T: AsRef<str>>(items: &[T]) -> Self {
        Self::List(items.iter().map(|item| Self::Text(item.as_ref().to_owned())).collect())
    }
}

/// Converts an attribute of [`worker_log!`] to the value that the encoder reads.
pub(crate) trait LogValue {
    fn log_value(&self) -> Value;
}

impl<T: LogValue + ?Sized> LogValue for &T {
    fn log_value(&self) -> Value {
        (**self).log_value()
    }
}

impl LogValue for str {
    fn log_value(&self) -> Value {
        Value::Text(self.to_owned())
    }
}

impl LogValue for String {
    fn log_value(&self) -> Value {
        Value::Text(self.clone())
    }
}

impl LogValue for bool {
    fn log_value(&self) -> Value {
        Value::Bool(*self)
    }
}

impl LogValue for f64 {
    fn log_value(&self) -> Value {
        Value::Float(*self)
    }
}

impl LogValue for f32 {
    fn log_value(&self) -> Value {
        Value::Float(f64::from(*self))
    }
}

macro_rules! signed_log_values {
    ($($type:ty),*) => {$(
        impl LogValue for $type {
            fn log_value(&self) -> Value {
                Value::Int(i64::from(*self))
            }
        }
    )*};
}
signed_log_values!(i8, i16, i32, i64);

macro_rules! unsigned_log_values {
    ($($type:ty),*) => {$(
        impl LogValue for $type {
            fn log_value(&self) -> Value {
                // A value above i64::MAX is also above the range that the encoder writes.
                i64::try_from(*self).map_or(Value::Null, Value::Int)
            }
        }
    )*};
}
unsigned_log_values!(u8, u16, u32, u64, usize);

impl LogValue for isize {
    fn log_value(&self) -> Value {
        i64::try_from(*self).map_or(Value::Null, Value::Int)
    }
}

/// The JSON text of a list of strings, the value of `workhorse.worker.queues` on the `tracing`
/// route. `tracing` 0.1 records only primitive values (ADR 0131 section 6, item 3).
pub(crate) fn json_text<T: serde::Serialize + ?Sized>(value: &T) -> String {
    serde_json::to_string(value).unwrap_or_default()
}

/// The `resource` object of each line (ADR 0131 section 4.7).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Resource {
    service_name: String,
    language: String,
}

impl Resource {
    /// The resource of the Rust SDK with `service_name`.
    pub(crate) fn new(service_name: String) -> Self {
        Self { service_name, language: LANGUAGE.to_owned() }
    }

    /// A resource with the language of another SDK, for the shared vectors.
    #[cfg(test)]
    fn with_language(service_name: String, language: String) -> Self {
        Self { service_name, language }
    }
}

/// One record as the encoder reads it.
pub(crate) struct Record<'a> {
    /// The time of the record, in whole milliseconds since the Unix epoch.
    pub(crate) time_ms: i64,
    pub(crate) severity: Severity,
    /// The event name. A record without one has no `eventName` key.
    pub(crate) event_name: Option<&'a str>,
    pub(crate) body: &'a str,
    /// The attributes in the order that the SDK gives them. A later key replaces an earlier one.
    pub(crate) attributes: &'a [(&'a str, Value)],
}

/// The wall clock in whole milliseconds since the Unix epoch, truncated (ADR 0131 section 4.2).
fn now_ms() -> i64 {
    match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(elapsed) => i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX),
        Err(before) => i64::try_from(before.duration().as_millis()).map_or(i64::MIN, |ms| -ms),
    }
}

/// Writes `text` as `JSON.stringify` of ECMAScript writes it (ADR 0131 section 4.6). A Rust `str`
/// holds no lone surrogate, so each character other than the escapes below is its UTF-8 bytes.
fn push_string(out: &mut Vec<u8>, text: &str) {
    out.push(b'"');
    let bytes = text.as_bytes();
    let mut start = 0;
    for (index, &byte) in bytes.iter().enumerate() {
        let escape: &[u8] = match byte {
            b'"' => b"\\\"",
            b'\\' => b"\\\\",
            0x08 => b"\\b",
            b'\t' => b"\\t",
            b'\n' => b"\\n",
            0x0c => b"\\f",
            b'\r' => b"\\r",
            0x00..=0x1f => b"",
            _ => continue,
        };
        out.extend_from_slice(&bytes[start..index]);
        if escape.is_empty() {
            const HEX: &[u8; 16] = b"0123456789abcdef";
            out.extend_from_slice(b"\\u00");
            out.push(HEX[usize::from(byte >> 4)]);
            out.push(HEX[usize::from(byte & 0x0f)]);
        } else {
            out.extend_from_slice(escape);
        }
        start = index + 1;
    }
    out.extend_from_slice(&bytes[start..]);
    out.push(b'"');
}

fn integer_text(value: i64) -> Option<String> {
    (-MAX_INTEGER..=MAX_INTEGER).contains(&value).then(|| value.to_string())
}

/// The JSON text of a scalar value, or `None` when the value cannot be written.
fn scalar_text(value: &Value) -> Option<Vec<u8>> {
    match value {
        Value::Null | Value::List(_) => None,
        Value::Text(text) => {
            let mut out = Vec::with_capacity(text.len() + 2);
            push_string(&mut out, text);
            Some(out)
        }
        Value::Int(value) => integer_text(*value).map(String::into_bytes),
        Value::Float(value) => {
            let truncated = value.trunc();
            // NaN and the infinities fail the range check. `-0.0 as i64` is 0.
            if !truncated.is_finite() || truncated.abs() > MAX_INTEGER as f64 {
                return None;
            }
            integer_text(truncated as i64).map(String::into_bytes)
        }
        Value::Bool(value) => Some(if *value { b"true".to_vec() } else { b"false".to_vec() }),
    }
}

/// The JSON text of one attribute value, or `None` when the value cannot be written.
fn value_text(value: &Value) -> Option<Vec<u8>> {
    let Value::List(items) = value else {
        return scalar_text(value);
    };
    let mut out = vec![b'['];
    for (index, item) in items.iter().enumerate() {
        if index > 0 {
            out.push(b',');
        }
        out.extend(scalar_text(item)?);
    }
    out.push(b']');
    Some(out)
}

/// The text of the time, as `YYYY-MM-DDTHH:MM:SS.mmmZ` in UTC.
fn timestamp_text(time_ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(time_ms)
        .unwrap_or_default()
        .format("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string()
}

/// The bytes of one line: the JSON object of the record and one `\n` (ADR 0131 section 4).
pub(crate) fn encode(record: &Record<'_>, resource: &Resource) -> Vec<u8> {
    // A `str` key sorts by its UTF-8 bytes, which is the order of the code points. The last
    // occurrence of a key decides, also when its value cannot be written.
    let mut values: BTreeMap<&str, Vec<u8>> = BTreeMap::new();
    for (key, value) in record.attributes {
        // The event name has its own key, so the field of the `tracing` record is dropped.
        if *key == "event.name" {
            continue;
        }
        match value_text(value) {
            Some(text) => values.insert(key, text),
            None => values.remove(key),
        };
    }
    let timestamp = timestamp_text(record.time_ms);
    let mut out = Vec::with_capacity(256);
    out.extend_from_slice(b"{\"timestamp\":\"");
    out.extend_from_slice(timestamp.as_bytes());
    out.extend_from_slice(b"\",\"observedTimestamp\":\"");
    out.extend_from_slice(timestamp.as_bytes());
    out.extend_from_slice(b"\",\"severityText\":\"");
    out.extend_from_slice(record.severity.text().as_bytes());
    out.extend_from_slice(b"\",\"severityNumber\":");
    out.extend_from_slice(record.severity.number().to_string().as_bytes());
    if let Some(event_name) = record.event_name {
        out.extend_from_slice(b",\"eventName\":");
        push_string(&mut out, event_name);
    }
    out.extend_from_slice(b",\"body\":");
    push_string(&mut out, record.body);
    out.extend_from_slice(b",\"attributes\":{");
    for (index, (key, text)) in values.iter().enumerate() {
        if index > 0 {
            out.push(b',');
        }
        push_string(&mut out, key);
        out.push(b':');
        out.extend_from_slice(text);
    }
    out.extend_from_slice(b"},\"resource\":{\"service.name\":");
    push_string(&mut out, &resource.service_name);
    out.extend_from_slice(b",\"telemetry.sdk.language\":");
    push_string(&mut out, &resource.language);
    out.extend_from_slice(b"},\"scope\":{\"name\":\"workhorse\"}}\n");
    out
}

/// The lowest severity number that the writer writes for a `WORKHORSE_LOG_LEVEL` value, or `None`
/// for `off`. No value and an empty value give 9 (info). The comparison ignores the case of ASCII
/// letters only. Each other value, also a value that is not Unicode, is an error.
pub(crate) fn read_threshold(value: Option<&OsStr>) -> Result<Option<u8>, Error> {
    let Some(value) = value else {
        return Ok(Some(Severity::Info.number()));
    };
    let invalid = || Error::invalid(LOG_LEVEL_ERROR_MESSAGE);
    let value = value.to_str().ok_or_else(invalid)?;
    if value.is_empty() {
        return Ok(Some(Severity::Info.number()));
    }
    [
        ("debug", Some(Severity::Debug.number())),
        ("info", Some(Severity::Info.number())),
        ("warn", Some(Severity::Warn.number())),
        ("off", None),
    ]
    .into_iter()
    .find(|(name, _)| value.eq_ignore_ascii_case(name))
    .map(|(_, threshold)| threshold)
    .ok_or_else(invalid)
}

/// The `service.name` of the resource: `OTEL_SERVICE_NAME` as it is, or the default name. The
/// value is not trimmed. A value that is not Unicode gets U+FFFD for each bad sequence.
pub(crate) fn read_service_name(value: Option<&OsStr>) -> String {
    match value {
        Some(value) if !value.is_empty() => value.to_string_lossy().into_owned(),
        _ => format!("unknown_service:{LANGUAGE}"),
    }
}

/// The output of a writer. The process writer uses [`ProcessStdout`]. A test gives a fake output.
pub(crate) trait Output: Send + Sync {
    /// Writes the full line, or returns the error that stopped the write.
    fn write_line(&self, line: &[u8]) -> io::Result<()>;
}

/// Standard output of the process (ADR 0131 section 5.6).
///
/// `write_all` writes again after a short write and after `ErrorKind::Interrupted`. The `Stdout`
/// handle has a line buffer, and a line that ends with `\n` is flushed before `write_all` returns.
/// The lock is the lock that `println!` takes, so a line of the application and a Workhorse line
/// never mix. A worker task on a Tokio thread waits in the write: a stalled reader slows the worker
/// (ADR 0131 section 5.5).
///
/// On Linux, the standard library treats `EBADF` on descriptor 1 as a successful write. Thus, after
/// the application closes descriptor 1, each write returns `Ok`, and the writer never turns off its
/// route. Each later record costs one encode and one failed write call, as in .NET. A closed reader
/// of a pipe gives `EPIPE`, which turns off the route.
pub(crate) struct ProcessStdout;

impl Output for ProcessStdout {
    fn write_line(&self, line: &[u8]) -> io::Result<()> {
        io::stdout().lock().write_all(line)
    }
}

/// Writes `message` and a line end to standard error. A failure of the report is ignored.
fn report_to_standard_error(message: &str) {
    crate::telemetry::contain(|| {
        let mut line = String::with_capacity(message.len() + 1);
        line.push_str(message);
        line.push('\n');
        let _ = io::stderr().lock().write_all(line.as_bytes());
    });
}

/// Whether `error` tells that standard output accepts no more bytes: `EPIPE` or `EBADF`.
fn closes_route(error: &io::Error) -> bool {
    if error.kind() == io::ErrorKind::BrokenPipe {
        return true;
    }
    #[cfg(unix)]
    if error.raw_os_error() == Some(libc::EBADF) {
        return true;
    }
    false
}

/// The standard output writer of one process (ADR 0131 section 5). It writes each line on the
/// calling thread and waits for the write. It has no deadline, no queue, and no thread.
pub(crate) struct Writer {
    output: Box<dyn Output>,
    report: Box<dyn Fn(&str) + Send + Sync>,
    closed: AtomicBool,
    failure_reported: AtomicBool,
}

impl Writer {
    pub(crate) fn new(output: Box<dyn Output>, report: Box<dyn Fn(&str) + Send + Sync>) -> Self {
        Self {
            output,
            report,
            closed: AtomicBool::new(false),
            failure_reported: AtomicBool::new(false),
        }
    }

    /// True after standard output closed. Later records cost no encode and no write.
    pub(crate) fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }

    /// Writes one encoded line. It never panics and never returns an error.
    pub(crate) fn write(&self, line: &[u8]) {
        if self.is_closed() {
            return;
        }
        let written =
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.output.write_line(line)));
        match written {
            Ok(Ok(())) => {}
            Ok(Err(error)) if closes_route(&error) => {
                if !self.closed.swap(true, Ordering::AcqRel) {
                    self.send_report(CLOSED_REPORT);
                }
            }
            Ok(Err(error)) => self.failed(&format!("{:?}", error.kind())),
            Err(panic) => {
                // The payload of a panic can also panic when it drops.
                std::mem::forget(panic);
                self.failed("panic");
            }
        }
    }

    /// Drops the rest of the line, and reports the first such failure once (ADR 0131 section 5.2).
    fn failed(&self, cause: &str) {
        if !self.failure_reported.swap(true, Ordering::AcqRel) {
            self.send_report(&format!(
                "Workhorse could not write a log record to standard output ({cause})"
            ));
        }
    }

    fn send_report(&self, message: &str) {
        crate::telemetry::contain(|| (self.report)(message));
    }
}

/// The writer of this process, created at the first worker that needs it.
fn process_writer() -> Arc<Writer> {
    static WRITER: OnceLock<Arc<Writer>> = OnceLock::new();
    Arc::clone(WRITER.get_or_init(|| {
        Arc::new(Writer::new(Box::new(ProcessStdout), Box::new(report_to_standard_error)))
    }))
}

/// Whether an application `tracing` subscriber is current on this thread (ADR 0131 section 3.1).
///
/// `tracing::dispatcher::has_been_set()` stays true for the whole process after one scoped
/// dispatcher, so it cannot tell a current subscriber from an earlier one. This reads the current
/// dispatcher for each record instead. Inside a callback of a subscriber, `tracing` gives no
/// dispatcher, so a record there goes to standard output.
pub(crate) fn subscriber_current() -> bool {
    tracing::dispatcher::get_default(|dispatch| !dispatch.is::<tracing::subscriber::NoSubscriber>())
}

struct Sink {
    /// The lowest severity number that standard output gets, or `None` for `off`.
    threshold: Option<u8>,
    resource: Resource,
    writer: Arc<Writer>,
}

/// The log sink of one worker. The worker and each handler context hold a clone, and give it to
/// each [`worker_log!`] call. The sink holds no `tracing` subscriber.
#[derive(Clone)]
pub(crate) struct WorkerLog(Arc<Sink>);

impl std::fmt::Debug for WorkerLog {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("WorkerLog")
            .field("threshold", &self.0.threshold)
            .field("resource", &self.0.resource)
            .finish_non_exhaustive()
    }
}

impl WorkerLog {
    /// Reads `WORKHORSE_LOG_LEVEL` and `OTEL_SERVICE_NAME`. An invalid level is an error.
    pub(crate) fn from_environment() -> Result<Self, Error> {
        Self::from_values(
            std::env::var_os("WORKHORSE_LOG_LEVEL").as_deref(),
            std::env::var_os("OTEL_SERVICE_NAME").as_deref(),
        )
    }

    /// The sink for the given values of the two variables, with the writer of the process.
    pub(crate) fn from_values(
        level: Option<&OsStr>,
        service_name: Option<&OsStr>,
    ) -> Result<Self, Error> {
        let threshold = read_threshold(level)?;
        let resource = Resource::new(read_service_name(service_name));
        Ok(Self::new(threshold, resource, process_writer()))
    }

    pub(crate) fn new(threshold: Option<u8>, resource: Resource, writer: Arc<Writer>) -> Self {
        Self(Arc::new(Sink { threshold, resource, writer }))
    }

    /// A sink with the threshold `off`, for the tests of a part that needs one.
    #[cfg(test)]
    pub(crate) fn off() -> Self {
        Self::new(None, Resource::new(read_service_name(None)), process_writer())
    }

    /// Whether the standard output route takes a record of `severity` now. A record below the
    /// threshold, or a record after the route closed, costs no more work (ADR 0131 section 5.1).
    pub(crate) fn accepts(&self, severity: Severity) -> bool {
        self.0.threshold.is_some_and(|threshold| severity.number() >= threshold)
            && !self.0.writer.is_closed()
    }

    /// Encodes one record and gives the line to the writer. It never panics.
    pub(crate) fn write(
        &self,
        severity: Severity,
        event_name: Option<&str>,
        body: &str,
        attributes: &[(&str, Value)],
    ) {
        crate::telemetry::contain(|| {
            if !self.accepts(severity) {
                return;
            }
            let record = Record { time_ms: now_ms(), severity, event_name, body, attributes };
            self.0.writer.write(&encode(&record, &self.0.resource));
        });
    }
}

/// Writes one worker record (ADR 0131 section 3.1).
///
/// ```text
/// worker_log!(sink, level, [parent: span,] "event.name" | _, body, key = value, …)
/// ```
///
/// - `sink` is a [`WorkerLog`] or a reference to one.
/// - `level` is `trace`, `debug`, `info`, `warn`, or `error`.
/// - The event name is a string literal, or `_` for a record without one.
/// - `body` is an expression of a type that dereferences to `str`.
/// - A field is `key = value` with a typed value ([`LogValue`]), `key = %value` with a value that
///   the record writes as its `Display` text, or `key = [queues] list` with a list of strings.
///
/// If a `tracing` subscriber is current on this thread, the macro writes the `tracing` event as
/// `log_event!` does: the same level, the same fields, and a `[queues]` list as its JSON text.
/// Else it gives the typed attributes to the encoder of the sink directly. The stdout route makes
/// no `tracing` event, so the static level features and `log-always` of the application's `tracing`
/// build cannot remove or copy a record. On standard output, `trace` is `DEBUG` and `error` is
/// `WARN` (ADR 0131 section 4.3).
///
/// A panic of a subscriber, of a value, or of the writer never reaches the caller.
macro_rules! worker_log {
    // Field parsing: one field at a time, into `(kind [key] value)`.
    (@fields $head:tt [$($fields:tt)*]) => {
        $crate::stdout_log::worker_log!(@emit $head [$($fields)*])
    };
    (@fields $head:tt [$($fields:tt)*]
        $k0:ident $(. $k:ident)* = % $value:expr $(, $($rest:tt)*)?) => {
        $crate::stdout_log::worker_log!(
            @fields $head [$($fields)* (display [$k0 $(. $k)*] $value)] $($($rest)*)?
        )
    };
    (@fields $head:tt [$($fields:tt)*]
        $k0:ident $(. $k:ident)* = [queues] $value:expr $(, $($rest:tt)*)?) => {
        $crate::stdout_log::worker_log!(
            @fields $head [$($fields)* (queues [$k0 $(. $k)*] $value)] $($($rest)*)?
        )
    };
    (@fields $head:tt [$($fields:tt)*]
        $k0:ident $(. $k:ident)* = $value:expr $(, $($rest:tt)*)?) => {
        $crate::stdout_log::worker_log!(
            @fields $head [$($fields)* (plain [$k0 $(. $k)*] $value)] $($($rest)*)?
        )
    };
    (@emit [$sink:expr, $level:ident, [$($parent:tt)*], [$($event:tt)*], $name:expr, $body:expr]
        [$(($kind:ident [$($key:tt)+] $value:expr))*]) => {
        $crate::telemetry::contain(|| {
            if $crate::stdout_log::subscriber_current() {
                ::tracing::$level!(
                    $($parent)*
                    $($event)*
                    $($($key)+ = $crate::stdout_log::worker_log!(@traced $kind $value),)*
                    "{}",
                    $body
                );
            } else {
                let sink = &$sink;
                let sink: &$crate::stdout_log::WorkerLog = ::std::borrow::Borrow::borrow(sink);
                let severity = $crate::stdout_log::worker_log!(@severity $level);
                if sink.accepts(severity) {
                    sink.write(
                        severity,
                        $name,
                        &$body,
                        &[$((
                            $crate::stdout_log::worker_log!(@key $($key)+),
                            $crate::stdout_log::worker_log!(@value $kind $value),
                        )),*],
                    );
                }
            }
        })
    };
    (@traced plain $value:expr) => { $value };
    (@traced display $value:expr) => { ::tracing::field::display(&$value) };
    (@traced queues $value:expr) => {
        ::tracing::field::display($crate::stdout_log::json_text($value))
    };
    (@value plain $value:expr) => { $crate::stdout_log::LogValue::log_value(&$value) };
    (@value display $value:expr) => {
        $crate::stdout_log::Value::Text(::std::string::ToString::to_string(&$value))
    };
    (@value queues $value:expr) => { $crate::stdout_log::Value::text_list($value) };
    (@key $k0:ident $(. $k:ident)*) => { concat!(stringify!($k0) $(, ".", stringify!($k))*) };
    (@severity trace) => { $crate::stdout_log::Severity::Debug };
    (@severity debug) => { $crate::stdout_log::Severity::Debug };
    (@severity info) => { $crate::stdout_log::Severity::Info };
    (@severity warn) => { $crate::stdout_log::Severity::Warn };
    (@severity error) => { $crate::stdout_log::Severity::Warn };
    // Entry points.
    ($sink:expr, $level:ident, parent: $parent:expr, _, $body:expr $(, $($fields:tt)*)?) => {
        $crate::stdout_log::worker_log!(
            @fields [$sink, $level, [parent: $parent,], [], None, $body] [] $($($fields)*)?
        )
    };
    ($sink:expr, $level:ident, parent: $parent:expr, $event:literal, $body:expr
        $(, $($fields:tt)*)?) => {
        $crate::stdout_log::worker_log!(
            @fields [$sink, $level, [parent: $parent,], [event.name = $event,], Some($event), $body]
            [] $($($fields)*)?
        )
    };
    ($sink:expr, $level:ident, _, $body:expr $(, $($fields:tt)*)?) => {
        $crate::stdout_log::worker_log!(
            @fields [$sink, $level, [], [], None, $body] [] $($($fields)*)?
        )
    };
    ($sink:expr, $level:ident, $event:literal, $body:expr $(, $($fields:tt)*)?) => {
        $crate::stdout_log::worker_log!(
            @fields [$sink, $level, [], [event.name = $event,], Some($event), $body]
            [] $($($fields)*)?
        )
    };
}
pub(crate) use worker_log;

#[cfg(test)]
pub(crate) mod testing {
    //! A fake output and a sink that writes to it, for the tests of this crate.
    use std::io;
    use std::sync::{Arc, Mutex};

    use super::{Output, Resource, WorkerLog, Writer};

    /// What a fake output does for one line.
    pub(crate) type Step = Box<dyn FnMut(usize) -> io::Result<()> + Send>;

    /// An output that records each line it accepts. `step` decides the result of each call, by
    /// the index of the call.
    pub(crate) struct FakeOutput {
        pub(crate) lines: Arc<Mutex<Vec<Vec<u8>>>>,
        pub(crate) calls: Arc<Mutex<usize>>,
        step: Mutex<Step>,
    }

    impl FakeOutput {
        pub(crate) fn new(step: Step) -> Self {
            Self { lines: Arc::default(), calls: Arc::default(), step: Mutex::new(step) }
        }
    }

    impl Output for FakeOutput {
        fn write_line(&self, line: &[u8]) -> io::Result<()> {
            let index = {
                let mut calls = self.calls.lock().unwrap();
                *calls += 1;
                *calls - 1
            };
            (self.step.lock().unwrap())(index)?;
            self.lines.lock().unwrap().push(line.to_vec());
            Ok(())
        }
    }

    /// The records that a [`capture`] sink wrote, and the reports of its writer.
    #[derive(Clone, Default)]
    pub(crate) struct Captured {
        pub(crate) lines: Arc<Mutex<Vec<Vec<u8>>>>,
        pub(crate) calls: Arc<Mutex<usize>>,
        pub(crate) reports: Arc<Mutex<Vec<String>>>,
    }

    impl Captured {
        /// Each line, parsed as JSON.
        pub(crate) fn records(&self) -> Vec<serde_json::Value> {
            self.lines
                .lock()
                .unwrap()
                .iter()
                .map(|line| {
                    assert_eq!(line.last(), Some(&b'\n'), "a line without its line end");
                    serde_json::from_slice(line).expect("a line is one JSON object")
                })
                .collect()
        }

        /// The records of `event`.
        pub(crate) fn events(&self, event: &str) -> Vec<serde_json::Value> {
            self.records().into_iter().filter(|record| record["eventName"] == event).collect()
        }

        /// The event name of each record, in order. A record without one gives its body.
        pub(crate) fn names(&self) -> Vec<String> {
            self.records()
                .iter()
                .map(|record| {
                    record["eventName"]
                        .as_str()
                        .or_else(|| record["body"].as_str())
                        .unwrap_or_default()
                        .to_owned()
                })
                .collect()
        }
    }

    /// A writer over `output` whose reports go to `captured`.
    pub(crate) fn writer(output: FakeOutput, captured: &Captured) -> Arc<Writer> {
        let reports = Arc::clone(&captured.reports);
        Arc::new(Writer::new(
            Box::new(output),
            Box::new(move |message| reports.lock().unwrap().push(message.to_owned())),
        ))
    }

    /// A sink at `threshold` that writes to a fake output, and what it captured.
    pub(crate) fn capture(threshold: Option<u8>) -> (WorkerLog, Captured) {
        capture_service(threshold, "unknown_service:rust")
    }

    /// A sink at `threshold` with the `service.name` `service`, and what it captured.
    pub(crate) fn capture_service(threshold: Option<u8>, service: &str) -> (WorkerLog, Captured) {
        let output = FakeOutput::new(Box::new(|_| Ok(())));
        let captured = Captured {
            lines: Arc::clone(&output.lines),
            calls: Arc::clone(&output.calls),
            reports: Arc::default(),
        };
        let writer = writer(output, &captured);
        (WorkerLog::new(threshold, Resource::new(service.into()), writer), captured)
    }
}

#[cfg(test)]
mod tests {
    use std::ffi::OsStr;
    use std::io;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    use serde_json::Value as Json;

    use super::testing::{capture, writer, Captured, FakeOutput};
    use super::{
        encode, read_service_name, read_threshold, worker_log, Record, Resource, Severity, Value,
        WorkerLog, LOG_LEVEL_ERROR_MESSAGE,
    };
    use crate::Error;

    fn fixture(name: &str) -> Json {
        let path = format!("{}/../protocol/log-format/{name}", env!("CARGO_MANIFEST_DIR"));
        serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap()
    }

    fn fixture_value(kind: &str, value: &Json) -> Value {
        if value.is_null() {
            return Value::Null;
        }
        match kind {
            "string" => Value::Text(value.as_str().unwrap().to_owned()),
            "int" => Value::Int(value.as_i64().unwrap()),
            "double" => Value::Float(value.as_f64().unwrap()),
            "bool" => Value::Bool(value.as_bool().unwrap()),
            "null" => Value::Null,
            list => {
                let item = list.strip_suffix("[]").expect("a known attribute type");
                Value::List(
                    value
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|entry| fixture_value(item, entry))
                        .collect(),
                )
            }
        }
    }

    fn severity(name: &str) -> Severity {
        match name {
            "debug" => Severity::Debug,
            "info" => Severity::Info,
            "warn" => Severity::Warn,
            "error" => Severity::Error,
            other => panic!("unknown severity {other}"),
        }
    }

    // `protocol/log-format/records.json`: each vector gives its exact bytes. A Rust `String`
    // cannot hold a lone surrogate or bytes that are not UTF-8, so the `utf16Only` and
    // `rawUtf8Only` vectors are skipped, as the README of the vectors states.
    #[test]
    fn the_encoder_gives_the_bytes_of_each_shared_vector() {
        let vectors = fixture("records.json");
        let mut checked = 0;
        for vector in vectors["vectors"].as_array().unwrap() {
            let id = vector["id"].as_str().unwrap();
            if vector["utf16Only"] == true || vector["rawUtf8Only"] == true {
                continue;
            }
            let record = &vector["record"];
            let nanos: i128 = record["timeUnixNano"].as_str().unwrap().parse().unwrap();
            let attributes: Vec<(String, Value)> = record["attributes"]
                .as_array()
                .unwrap()
                .iter()
                .map(|attribute| {
                    let key = attribute["key"].as_str().expect("a key, not keyHex").to_owned();
                    let kind = attribute["type"].as_str().unwrap();
                    (key, fixture_value(kind, &attribute["value"]))
                })
                .collect();
            let attributes: Vec<(&str, Value)> =
                attributes.iter().map(|(key, value)| (key.as_str(), value.clone())).collect();
            let resource = Resource::with_language(
                vector["resource"]["service.name"].as_str().unwrap().to_owned(),
                vector["resource"]["telemetry.sdk.language"].as_str().unwrap().to_owned(),
            );
            let line = encode(
                &Record {
                    time_ms: i64::try_from(nanos.div_euclid(1_000_000)).unwrap(),
                    severity: severity(record["severity"].as_str().unwrap()),
                    event_name: record["eventName"].as_str(),
                    body: record["body"].as_str().expect("a body, not bodyHex or bodyUtf16"),
                    attributes: &attributes,
                },
                &resource,
            );
            let expected = vector["expected"].as_str().unwrap();
            assert_eq!(String::from_utf8(line).unwrap(), expected, "vector {id} gave other bytes");
            checked += 1;
        }
        assert!(checked >= 15, "only {checked} vectors ran");
    }

    // A surrogate pair in the source is one character, so it is written as its four UTF-8 bytes
    // in a body, a key, and a value, and keys with it sort by code point.
    #[test]
    fn an_astral_character_is_one_utf8_character_and_sorts_by_code_point() {
        let attributes =
            [("k\u{1f600}", Value::Text("v\u{1f600}".into())), ("k\u{ff61}", Value::Int(1))];
        let line = encode(
            &Record {
                time_ms: 0,
                severity: Severity::Info,
                event_name: None,
                body: "\u{1f600}",
                attributes: &attributes,
            },
            &Resource::new("s".into()),
        );
        let text = String::from_utf8(line).unwrap();
        assert!(text.contains("\"body\":\"\u{1f600}\""), "{text}");
        assert!(
            text.contains("\"attributes\":{\"k\u{ff61}\":1,\"k\u{1f600}\":\"v\u{1f600}\"}"),
            "{text}"
        );
        assert!(!text.contains("\\u"), "{text}");
    }

    // `protocol/log-format/environment.json`: the threshold of each level, the error of each
    // invalid level, and the service name of each value.
    #[test]
    fn the_reader_follows_the_shared_environment_cases() {
        let environment = fixture("environment.json");
        for case in environment["levels"].as_array().unwrap() {
            let id = case["id"].as_str().unwrap();
            let value = case["value"].as_str().map(OsStr::new);
            match case.get("error") {
                Some(message) => {
                    let error = read_threshold(value).expect_err(id);
                    assert!(
                        matches!(&error, Error::InvalidArgument(text) if text == message),
                        "{id}: {error:?}"
                    );
                }
                None => {
                    let threshold = case["threshold"].as_u64().map(|n| u8::try_from(n).unwrap());
                    assert_eq!(read_threshold(value).unwrap(), threshold, "{id}");
                }
            }
        }
        let language = environment["languages"]["rust"].as_str().unwrap();
        assert_eq!(language, "rust");
        for case in environment["serviceNames"].as_array().unwrap() {
            let expected = case["expected"].as_str().unwrap().replace("<language>", language);
            let value = case["value"].as_str().map(OsStr::new);
            assert_eq!(read_service_name(value), expected, "{}", case["id"]);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_level_that_is_not_unicode_is_invalid() {
        use std::os::unix::ffi::OsStrExt;
        let error = read_threshold(Some(OsStr::from_bytes(b"inf\xff"))).unwrap_err();
        assert!(matches!(&error, Error::InvalidArgument(text) if text == LOG_LEVEL_ERROR_MESSAGE));
    }

    fn line(event: &str) -> Vec<u8> {
        let record = Record {
            time_ms: 0,
            severity: Severity::Info,
            event_name: Some(event),
            body: "body",
            attributes: &[],
        };
        encode(&record, &Resource::new("s".into()))
    }

    // [closed output] The output fails with EPIPE at the second line. The writer calls the output
    // no more, later records cost no encode, and one report goes to standard error.
    #[test]
    fn a_closed_output_turns_off_the_route_with_one_report() {
        let output = FakeOutput::new(Box::new(|index| {
            if index == 0 {
                Ok(())
            } else {
                Err(io::Error::from(io::ErrorKind::BrokenPipe))
            }
        }));
        let captured = Captured {
            lines: Arc::clone(&output.lines),
            calls: Arc::clone(&output.calls),
            ..Captured::default()
        };
        let writer = writer(output, &captured);
        let sink = WorkerLog::new(Some(5), Resource::new("s".into()), Arc::clone(&writer));
        // A value counts each conversion, so a record that the sink skips converts nothing.
        let encoded = Arc::new(AtomicUsize::new(0));
        struct Counted(Arc<AtomicUsize>);
        impl std::fmt::Display for Counted {
            fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                self.0.fetch_add(1, Ordering::SeqCst);
                formatter.write_str("counted")
            }
        }
        for _ in 0..5 {
            worker_log!(
                sink,
                info,
                "workhorse.example",
                "body",
                workhorse.example.count = %Counted(Arc::clone(&encoded))
            );
        }
        assert_eq!(*captured.calls.lock().unwrap(), 2, "the writer called a closed output");
        assert_eq!(captured.lines.lock().unwrap().len(), 1);
        assert!(writer.is_closed());
        assert_eq!(encoded.load(Ordering::SeqCst), 2, "a record after the close was encoded");
        assert_eq!(
            *captured.reports.lock().unwrap(),
            ["Workhorse stopped writing log records because standard output is closed"]
        );
    }

    // EBADF turns off the route, as EPIPE does.
    #[cfg(unix)]
    #[test]
    fn a_bad_descriptor_turns_off_the_route() {
        let output = FakeOutput::new(Box::new(|_| Err(io::Error::from_raw_os_error(libc::EBADF))));
        let captured = Captured::default();
        let writer = writer(output, &captured);
        writer.write(&line("a"));
        writer.write(&line("b"));
        assert!(writer.is_closed());
        assert_eq!(captured.reports.lock().unwrap().len(), 1);
    }

    // [other error] The output fails one time with EIO. The writer drops that line, writes the
    // next line, and reports once. `WouldBlock` is such an error too (ADR 0131 section 5.4).
    #[test]
    fn another_error_drops_the_line_and_reports_once() {
        let output = FakeOutput::new(Box::new(|index| match index {
            0 => Err(io::Error::from_raw_os_error(libc::EIO)),
            2 => Err(io::Error::from(io::ErrorKind::WouldBlock)),
            _ => Ok(()),
        }));
        let captured = Captured { lines: Arc::clone(&output.lines), ..Captured::default() };
        let writer = writer(output, &captured);
        for event in ["a", "b", "c", "d"] {
            writer.write(&line(event));
        }
        assert!(!writer.is_closed());
        assert_eq!(*captured.lines.lock().unwrap(), [line("b"), line("d")]);
        let reports = captured.reports.lock().unwrap();
        assert_eq!(reports.len(), 1, "{reports:?}");
        assert!(reports[0].starts_with("Workhorse could not write a log record to standard output"));
    }

    // [no mixed lines] Two threads with 10,000 lines each give 20,000 complete lines.
    #[test]
    fn two_threads_give_complete_lines() {
        let (sink, captured) = capture(Some(5));
        std::thread::scope(|scope| {
            for thread in 0..2 {
                let sink = sink.clone();
                scope.spawn(move || {
                    for index in 0..10_000 {
                        worker_log!(
                            sink,
                            info,
                            "workhorse.example",
                            "body",
                            workhorse.example.thread = thread,
                            workhorse.example.index = index
                        );
                    }
                });
            }
        });
        let records = captured.records();
        assert_eq!(records.len(), 20_000);
        for thread in 0..2 {
            let indexes: Vec<i64> = records
                .iter()
                .filter(|record| record["attributes"]["workhorse.example.thread"] == thread)
                .map(|record| record["attributes"]["workhorse.example.index"].as_i64().unwrap())
                .collect();
            assert_eq!(indexes, (0..10_000).collect::<Vec<_>>(), "thread {thread}");
        }
    }

    // [no throw] An output that panics: the call returns normally, and the writer reports once.
    #[test]
    fn a_panic_of_the_output_never_reaches_the_caller() {
        let output = FakeOutput::new(Box::new(|_| panic!("unexpected output failure")));
        let captured = Captured::default();
        let writer = writer(output, &captured);
        let sink = WorkerLog::new(Some(5), Resource::new("s".into()), writer);
        worker_log!(sink, info, "workhorse.example", "body");
        worker_log!(sink, info, "workhorse.example", "body");
        assert_eq!(
            *captured.reports.lock().unwrap(),
            ["Workhorse could not write a log record to standard output (panic)"]
        );
    }

    // A report that panics never reaches the caller either.
    #[test]
    fn a_panic_of_the_report_never_reaches_the_caller() {
        let output = FakeOutput::new(Box::new(|_| Err(io::Error::from(io::ErrorKind::BrokenPipe))));
        let writer = super::Writer::new(Box::new(output), Box::new(|_| panic!("stderr failed")));
        writer.write(&line("a"));
        assert!(writer.is_closed());
    }

    // The macro gives the typed attributes to the encoder: an integer, a boolean, a truncated
    // float, a `Display` text, and `workhorse.worker.queues` as a list.
    #[test]
    fn the_macro_gives_typed_attributes_to_the_encoder() {
        let (sink, captured) = capture(Some(5));
        let queues = vec!["mail".to_owned(), "billing".to_owned()];
        let id = uuid::Uuid::nil();
        worker_log!(
            sink,
            info,
            "workhorse.worker.started",
            "Worker started",
            workhorse.worker.id = %id,
            workhorse.worker.queues = [queues] &queues,
            workhorse.worker.concurrency = 4usize,
            workhorse.worker.draining = false,
            workhorse.handler.duration_ms = 12.9_f64,
            error.type = "panic",
        );
        let records = captured.records();
        assert_eq!(records.len(), 1);
        assert_eq!(
            records[0]["attributes"],
            serde_json::json!({
                "error.type": "panic",
                "workhorse.handler.duration_ms": 12,
                "workhorse.worker.concurrency": 4,
                "workhorse.worker.draining": false,
                "workhorse.worker.id": "00000000-0000-0000-0000-000000000000",
                "workhorse.worker.queues": ["mail", "billing"],
            })
        );
        assert_eq!(records[0]["eventName"], "workhorse.worker.started");
        assert_eq!(records[0]["body"], "Worker started");
    }

    // The threshold and the severity map: `error` is WARN 13 on standard output, `trace` is DEBUG,
    // and a record without an event name has no `eventName` key.
    #[test]
    fn the_sink_maps_the_severity_before_the_threshold() {
        let (sink, captured) = capture(Some(13));
        worker_log!(sink, info, "workhorse.example.info", "info");
        worker_log!(sink, error, "workhorse.worker.reporter_failed", "error");
        worker_log!(sink, warn, _, "a warning without a name");
        let records = captured.records();
        assert_eq!(records.len(), 2, "{records:?}");
        assert_eq!(records[0]["severityText"], "WARN");
        assert_eq!(records[0]["severityNumber"], 13);
        assert!(records[1].get("eventName").is_none());
        let (debug, captured) = capture(Some(5));
        worker_log!(debug, trace, "workhorse.example.trace", "trace");
        assert_eq!(captured.records()[0]["severityText"], "DEBUG");
        let (off, captured) = capture(None);
        worker_log!(off, warn, "workhorse.example.warn", "warn");
        assert!(captured.records().is_empty());
    }

    /// A subscriber that counts the events it gets.
    #[derive(Clone, Default)]
    struct Counting(Arc<Mutex<Vec<String>>>);

    impl tracing::Subscriber for Counting {
        fn enabled(&self, _: &tracing::Metadata<'_>) -> bool {
            true
        }
        fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
            tracing::span::Id::from_u64(1)
        }
        fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
        fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
        fn event(&self, event: &tracing::Event<'_>) {
            struct Name(Option<String>);
            impl tracing::field::Visit for Name {
                fn record_debug(
                    &mut self,
                    field: &tracing::field::Field,
                    value: &dyn std::fmt::Debug,
                ) {
                    if field.name() == "event.name" {
                        self.0 = Some(format!("{value:?}"));
                    }
                }
                fn record_str(&mut self, field: &tracing::field::Field, value: &str) {
                    if field.name() == "event.name" {
                        self.0 = Some(value.to_owned());
                    }
                }
            }
            let mut name = Name(None);
            event.record(&mut name);
            self.0.lock().unwrap().push(name.0.unwrap_or_default());
        }
        fn enter(&self, _: &tracing::span::Id) {}
        fn exit(&self, _: &tracing::span::Id) {}
    }

    // [logger wins] and [late registration]: a subscriber that the application sets after the
    // sink exists gets the next record, and the writer gets nothing while it is current. After the
    // subscriber is dropped, the next record goes to the writer again.
    #[test]
    fn a_current_subscriber_wins_for_each_record() {
        let (sink, captured) = capture(Some(5));
        worker_log!(sink, info, "workhorse.example.first", "first");
        let subscriber = Counting::default();
        {
            let _guard = tracing::subscriber::set_default(subscriber.clone());
            worker_log!(sink, info, "workhorse.example.second", "second");
        }
        worker_log!(sink, info, "workhorse.example.third", "third");
        assert_eq!(captured.names(), ["workhorse.example.first", "workhorse.example.third"]);
        assert_eq!(*subscriber.0.lock().unwrap(), ["workhorse.example.second"]);
    }

    // A subscriber that panics never reaches the caller.
    #[test]
    fn a_panic_of_the_subscriber_never_reaches_the_caller() {
        struct Panicking;
        impl tracing::Subscriber for Panicking {
            fn enabled(&self, _: &tracing::Metadata<'_>) -> bool {
                true
            }
            fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
                tracing::span::Id::from_u64(1)
            }
            fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
            fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
            fn event(&self, _: &tracing::Event<'_>) {
                panic!("subscriber failed");
            }
            fn enter(&self, _: &tracing::span::Id) {}
            fn exit(&self, _: &tracing::span::Id) {}
        }
        let (sink, captured) = capture(Some(5));
        let _guard = tracing::subscriber::set_default(Panicking);
        worker_log!(sink, warn, "workhorse.example", "body");
        assert!(captured.records().is_empty());
    }
}
