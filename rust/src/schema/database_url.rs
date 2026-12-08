//! The options of a database URL that tokio-postgres does not read as libpq does.
//!
//! tokio-postgres reads `sslmode` only as `disable`, `prefer`, or `require`, and it refuses
//! `sslrootcert`. libpq also reads `verify-ca`, `verify-full`, and `sslrootcert`. Thus the runner
//! reads `sslmode` and `sslrootcert` itself, removes them from the URL, and gives the other options
//! to tokio-postgres. libpq reads `tcp_user_timeout` in milliseconds, and tokio-postgres reads it
//! in seconds, so the runner also reads that option itself. libpq calls the keepalive count
//! `keepalives_count`, and tokio-postgres calls it `keepalives_retries`, so the runner gives the
//! driver the name of the driver. `keepalives`, `keepalives_idle`, and `keepalives_interval` have
//! the same names and units in the two. It splits the URL with the rules of the tokio-postgres parser, so the two
//! parsers read the same options. No error holds a part of the URL, because a URL can hold a
//! password.
use std::borrow::Cow;
use std::path::PathBuf;
use std::time::Duration;

use tokio_postgres::config::SslMode as DriverSslMode;
use tokio_postgres::Config;

/// The `sslmode` values that the runner reads, with the meaning that libpq gives them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum SslMode {
    Disable,
    Prefer,
    Require,
    VerifyCa,
    VerifyFull,
}

impl SslMode {
    fn parse(value: &str) -> Option<Self> {
        match value {
            "disable" => Some(Self::Disable),
            "prefer" => Some(Self::Prefer),
            "require" => Some(Self::Require),
            "verify-ca" => Some(Self::VerifyCa),
            "verify-full" => Some(Self::VerifyFull),
            _ => None,
        }
    }

    /// The value as the URL writes it. An error message can name it, because it is one of five
    /// fixed words.
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Disable => "disable",
            Self::Prefer => "prefer",
            Self::Require => "require",
            Self::VerifyCa => "verify-ca",
            Self::VerifyFull => "verify-full",
        }
    }

    /// The mode that tokio-postgres uses. A verify mode needs TLS, so the driver gets `require`,
    /// and the TLS connector does the verification.
    fn driver(self) -> DriverSslMode {
        match self {
            Self::Disable => DriverSslMode::Disable,
            Self::Prefer => DriverSslMode::Prefer,
            Self::Require | Self::VerifyCa | Self::VerifyFull => DriverSslMode::Require,
        }
    }
}

/// Where the root certificates come from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum RootCertificates {
    /// The PEM file that `sslrootcert` names.
    File(PathBuf),
    /// The root certificates of the platform: `sslrootcert=system`, or a verify mode without
    /// `sslrootcert`.
    System,
}

/// What the TLS connector checks in the certificate of the server.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Verification {
    /// Nothing. The connection is encrypted, as libpq does without a root certificate.
    None,
    /// The chain to a root certificate, as libpq does with `verify-ca`.
    Chain(RootCertificates),
    /// The chain and the host name, as libpq does with `verify-full`.
    ChainAndHost(RootCertificates),
}

/// The TLS options of a database URL.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct TlsOptions {
    pub(super) mode: SslMode,
    root_certificate: Option<RootCertificates>,
}

impl TlsOptions {
    /// What the connector verifies, with the rules of libpq. A root certificate file makes
    /// `prefer` and `require` verify the chain. A verify mode without `sslrootcert` uses the root
    /// certificates of the platform. libpq reads `~/.postgresql/root.crt` there, and the runner
    /// does not.
    pub(super) fn verification(&self) -> Verification {
        let roots = || self.root_certificate.clone().unwrap_or(RootCertificates::System);
        match (self.mode, &self.root_certificate) {
            (SslMode::Disable, _) | (SslMode::Prefer | SslMode::Require, None) => {
                Verification::None
            }
            (SslMode::Prefer | SslMode::Require | SslMode::VerifyCa, _) => {
                Verification::Chain(roots())
            }
            (SslMode::VerifyFull, _) => Verification::ChainAndHost(roots()),
        }
    }
}

/// Why the runner refuses a database URL.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum UrlError {
    /// The URL does not parse.
    Invalid,
    /// `sslmode` has a value that the runner does not read, for example `allow`.
    UnsupportedSslMode,
    /// `sslrootcert=system` with an `sslmode` other than `verify-full`. libpq refuses it too.
    SystemRootsNeedVerifyFull,
}

/// The options that the runner reads itself and removes from the URL.
const RUNNER_OPTIONS: [&str; 3] = ["sslmode", "sslrootcert", "tcp_user_timeout"];

/// The name of the keepalive count in libpq, and its name in tokio-postgres.
const LIBPQ_KEEPALIVES_COUNT: &str = "keepalives_count";
const DRIVER_KEEPALIVES_COUNT: &str = "keepalives_retries";

/// Each option of [`RUNNER_OPTIONS`] that a URL holds, in the order of the URL.
type Taken = Vec<(String, String)>;

/// Parse a database URL: the configuration of tokio-postgres, and the TLS options.
pub(super) fn parse(database_url: &str) -> Result<(Config, TlsOptions), UrlError> {
    let (rest, taken) = match url_body(database_url) {
        Some(body) => split_url(database_url, body)?,
        None => split_key_values(database_url)?,
    };
    let mut config: Config = rest.parse().map_err(|_| UrlError::Invalid)?;
    // The last value of an option wins, as in tokio-postgres.
    let last = |name: &str| {
        taken.iter().rev().find(|(key, _)| key == name).map(|(_, value)| value.as_str())
    };
    // libpq reads an empty `sslrootcert` as no value.
    let root_certificate = match last("sslrootcert") {
        None | Some("") => None,
        Some("system") => Some(RootCertificates::System),
        Some(path) => Some(RootCertificates::File(PathBuf::from(path))),
    };
    let system = root_certificate == Some(RootCertificates::System);
    let mode = match last("sslmode") {
        // libpq 16 makes `verify-full` the default of `sslrootcert=system`.
        None if system => SslMode::VerifyFull,
        None => SslMode::Prefer,
        Some(value) => SslMode::parse(value).ok_or(UrlError::UnsupportedSslMode)?,
    };
    if system && mode != SslMode::VerifyFull {
        return Err(UrlError::SystemRootsNeedVerifyFull);
    }
    // libpq reads milliseconds, and a value of zero or less keeps the default of the system.
    if let Some(value) = last("tcp_user_timeout") {
        let milliseconds = value.parse::<i64>().map_err(|_| UrlError::Invalid)?;
        if let Ok(milliseconds @ 1..) = u64::try_from(milliseconds) {
            config.tcp_user_timeout(Duration::from_millis(milliseconds));
        }
    }
    config.ssl_mode(mode.driver());
    Ok((config, TlsOptions { mode, root_certificate }))
}

/// The text after `postgres://` or `postgresql://`, or `None` for a key-value string.
fn url_body(database_url: &str) -> Option<&str> {
    ["postgres://", "postgresql://"].iter().find_map(|prefix| database_url.strip_prefix(prefix))
}

/// Percent-decode a part of a URL as tokio-postgres does.
fn decode(text: &str) -> Result<Cow<'_, str>, UrlError> {
    percent_encoding::percent_decode_str(text).decode_utf8().map_err(|_| UrlError::Invalid)
}

/// Remove the runner options from the query of a URL. `body` is the text after the scheme.
///
/// tokio-postgres takes the user information up to the first `@`, and then the host and the path
/// up to the first `?`. The query is the text after that `?`. Each parameter is a key up to `=`,
/// and a value up to `&`. A parameter that stays keeps its text, so tokio-postgres reads it as
/// before. Only `keepalives_count` gets the name `keepalives_retries`.
fn split_url(database_url: &str, body: &str) -> Result<(String, Taken), UrlError> {
    let prefix_length = database_url.len() - body.len();
    let after_user = body.find('@').map_or(0, |at| at + 1);
    let Some(question) = body[after_user..].find('?').map(|index| after_user + index) else {
        return Ok((database_url.to_owned(), Vec::new()));
    };
    let mut kept = Vec::new();
    let mut taken = Vec::new();
    let mut query = &body[question + 1..];
    while !query.is_empty() {
        let (key, rest) = query.split_once('=').ok_or(UrlError::Invalid)?;
        let (value, rest) = rest.split_once('&').unwrap_or((rest, ""));
        query = rest;
        let name = decode(key)?;
        if RUNNER_OPTIONS.contains(&&*name) {
            taken.push((name.into_owned(), decode(value)?.into_owned()));
        } else if name == LIBPQ_KEEPALIVES_COUNT {
            kept.push(format!("{DRIVER_KEEPALIVES_COUNT}={value}"));
        } else {
            kept.push(format!("{key}={value}"));
        }
    }
    let mut url = database_url[..prefix_length + question].to_owned();
    if !kept.is_empty() {
        url.push('?');
        url.push_str(&kept.join("&"));
    }
    Ok((url, taken))
}

type Characters<'a> = std::iter::Peekable<std::str::CharIndices<'a>>;

fn skip_space(characters: &mut Characters<'_>) {
    while characters.next_if(|(_, character)| character.is_whitespace()).is_some() {}
}

/// Remove the runner options from a key-value string, such as `host=db sslmode=verify-full`. The
/// tokens follow the key-value parser of tokio-postgres: a keyword, `=` with optional spaces, and
/// a value that is plain or in single quotes, with `\` as the escape character. The other
/// parameters come back in single quotes, and `keepalives_count` gets the name
/// `keepalives_retries`.
fn split_key_values(database_url: &str) -> Result<(String, Taken), UrlError> {
    let mut kept = Vec::new();
    let mut taken = Vec::new();
    let mut characters = database_url.char_indices().peekable();
    loop {
        skip_space(&mut characters);
        let Some(&(start, _)) = characters.peek() else { break };
        while characters
            .next_if(|(_, character)| !character.is_whitespace() && *character != '=')
            .is_some()
        {}
        let end = characters.peek().map_or(database_url.len(), |(index, _)| *index);
        let keyword = &database_url[start..end];
        if keyword.is_empty() {
            // A `=` with no keyword: tokio-postgres ends the parse there and reads no more.
            break;
        }
        skip_space(&mut characters);
        if characters.next_if(|(_, character)| *character == '=').is_none() {
            return Err(UrlError::Invalid);
        }
        skip_space(&mut characters);
        let value = value(&mut characters)?;
        if RUNNER_OPTIONS.contains(&keyword) {
            taken.push((keyword.to_owned(), value));
        } else {
            let escaped = value.replace('\\', "\\\\").replace('\'', "\\'");
            let keyword =
                if keyword == LIBPQ_KEEPALIVES_COUNT { DRIVER_KEEPALIVES_COUNT } else { keyword };
            kept.push(format!("{keyword}='{escaped}'"));
        }
    }
    Ok((kept.join(" "), taken))
}

/// One value of a key-value string: plain up to a space, or in single quotes.
fn value(characters: &mut Characters<'_>) -> Result<String, UrlError> {
    let quoted = characters.next_if(|(_, character)| *character == '\'').is_some();
    let mut value = String::new();
    while let Some(&(_, character)) = characters.peek() {
        if quoted && character == '\'' {
            characters.next();
            return Ok(value);
        }
        if !quoted && character.is_whitespace() {
            break;
        }
        characters.next();
        if character == '\\' {
            if let Some((_, escaped)) = characters.next() {
                value.push(escaped);
            }
        } else {
            value.push(character);
        }
    }
    if quoted || value.is_empty() {
        return Err(UrlError::Invalid);
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn options(url: &str) -> TlsOptions {
        parse(url).unwrap_or_else(|error| panic!("{url}: {error:?}")).1
    }

    #[test]
    fn each_mode_selects_what_the_connector_verifies() {
        let file = || RootCertificates::File(PathBuf::from("/etc/ca.pem"));
        for (url, mode, expected) in [
            ("postgres://h/d", SslMode::Prefer, Verification::None),
            ("postgres://h/d?sslmode=disable", SslMode::Disable, Verification::None),
            ("postgres://h/d?sslmode=prefer", SslMode::Prefer, Verification::None),
            ("postgres://h/d?sslmode=require", SslMode::Require, Verification::None),
            (
                "postgres://h/d?sslmode=verify-ca",
                SslMode::VerifyCa,
                Verification::Chain(RootCertificates::System),
            ),
            (
                "postgres://h/d?sslmode=verify-full",
                SslMode::VerifyFull,
                Verification::ChainAndHost(RootCertificates::System),
            ),
            (
                "postgres://h/d?sslmode=verify-full&sslrootcert=/etc/ca.pem",
                SslMode::VerifyFull,
                Verification::ChainAndHost(file()),
            ),
            (
                "postgres://h/d?sslrootcert=/etc/ca.pem&sslmode=verify-ca",
                SslMode::VerifyCa,
                Verification::Chain(file()),
            ),
            // As libpq: a root certificate file makes `require` and `prefer` verify the chain.
            (
                "postgres://h/d?sslmode=require&sslrootcert=/etc/ca.pem",
                SslMode::Require,
                Verification::Chain(file()),
            ),
            (
                "postgres://h/d?sslrootcert=/etc/ca.pem",
                SslMode::Prefer,
                Verification::Chain(file()),
            ),
            (
                "postgres://h/d?sslmode=disable&sslrootcert=/etc/ca.pem",
                SslMode::Disable,
                Verification::None,
            ),
            // An empty `sslrootcert` is no value.
            ("postgres://h/d?sslmode=require&sslrootcert=", SslMode::Require, Verification::None),
            // `sslrootcert=system` gives the platform roots, and `verify-full` is its default.
            (
                "postgres://h/d?sslrootcert=system",
                SslMode::VerifyFull,
                Verification::ChainAndHost(RootCertificates::System),
            ),
            (
                "host=h sslmode=verify-full sslrootcert='/etc/ca.pem'",
                SslMode::VerifyFull,
                Verification::ChainAndHost(file()),
            ),
            // The last value wins, as in tokio-postgres.
            (
                "postgres://h/d?sslmode=verify-full&sslmode=require",
                SslMode::Require,
                Verification::None,
            ),
            // A percent-encoded key or value reads as tokio-postgres reads it.
            (
                "postgres://h/d?ssl%6Dode=verify%2Dca&sslrootcert=%2Fetc%2Fca.pem",
                SslMode::VerifyCa,
                Verification::Chain(file()),
            ),
        ] {
            let found = options(url);
            assert_eq!((found.mode, found.verification()), (mode, expected), "{url}");
        }
    }

    #[test]
    fn the_driver_gets_require_for_a_verify_mode() {
        for (url, expected) in [
            ("postgres://h/d", DriverSslMode::Prefer),
            ("postgres://h/d?sslmode=disable", DriverSslMode::Disable),
            ("postgres://h/d?sslmode=require", DriverSslMode::Require),
            ("postgres://h/d?sslmode=verify-ca", DriverSslMode::Require),
            ("host=h sslmode = verify-full", DriverSslMode::Require),
        ] {
            assert_eq!(parse(url).expect("parses").0.get_ssl_mode(), expected, "{url}");
        }
    }

    #[test]
    fn the_other_options_reach_the_driver_unchanged() {
        let (config, _) = parse(
            "postgresql://us%40er:p%40ss?w@h1:5433,h2/db%2Fname?sslrootcert=/ca.pem&application_name=a%26b&sslmode=verify-full&connect_timeout=3",
        )
        .expect("parses");
        assert_eq!(config.get_user(), Some("us@er"));
        assert_eq!(config.get_password(), Some(&b"p@ss?w"[..]));
        assert_eq!(config.get_dbname(), Some("db/name"));
        assert_eq!(config.get_ports(), &[5433, 5432]);
        assert_eq!(config.get_application_name(), Some("a&b"));
        assert_eq!(config.get_connect_timeout(), Some(&std::time::Duration::from_secs(3)));
        let (config, options) = parse(
            r"host = h  password='it\'s \\ x' sslrootcert='/a b.pem' dbname=d\ e sslmode=verify-ca",
        )
        .expect("parses");
        assert_eq!(config.get_password(), Some(&br"it's \ x"[..]));
        assert_eq!(config.get_dbname(), Some("d e"));
        assert_eq!(
            options.verification(),
            Verification::Chain(RootCertificates::File("/a b.pem".into()))
        );
        // Without a query, the URL reaches the driver as it is.
        let (config, _) = parse("postgres://u:p?x@h/d").expect("parses");
        assert_eq!(config.get_password(), Some(&b"p?x"[..]));
    }

    #[test]
    fn a_quoted_value_reads_an_escaped_windows_path() {
        let windows = r"C:\Users\it's\ca.pem";
        let file = |path: &str| Verification::Chain(RootCertificates::File(path.into()));
        for (url, expected) in [
            // Each `\` and `'` has an escape, as libpq needs.
            (r"host=h sslmode=verify-ca sslrootcert='C:\\Users\\it\'s\\ca.pem'", file(windows)),
            (r"host=h sslmode=verify-ca sslrootcert=C:\\Users\\it\'s\\ca.pem", file(windows)),
            // An escape that is not needed keeps the next character, as in libpq.
            (r"host=h sslmode=verify-ca sslrootcert='C:\Users\ca.pem'", file("C:Usersca.pem")),
            (
                r"postgres://h/d?sslmode=verify-ca&sslrootcert=C:%5CUsers%5Cit's%5Cca.pem",
                file(windows),
            ),
        ] {
            assert_eq!(options(url).verification(), expected, "{url}");
        }
        // The value parser alone.
        let mut characters = r"'C:\\a\\b.pem' sslmode=require".char_indices().peekable();
        assert_eq!(value(&mut characters).as_deref(), Ok(r"C:\a\b.pem"));
    }

    #[test]
    fn a_url_that_does_not_parse_is_refused() {
        for (url, expected) in [
            ("postgres://h/d?sslmode=allow", UrlError::UnsupportedSslMode),
            ("postgres://h/d?sslmode=VERIFY-FULL", UrlError::UnsupportedSslMode),
            ("host=h sslmode=allow", UrlError::UnsupportedSslMode),
            (
                "postgres://h/d?sslrootcert=system&sslmode=verify-ca",
                UrlError::SystemRootsNeedVerifyFull,
            ),
            (
                "postgres://h/d?sslrootcert=system&sslmode=require",
                UrlError::SystemRootsNeedVerifyFull,
            ),
            ("postgres://h/d?sslmode", UrlError::Invalid),
            ("postgres://h/d?sslmode=%FF", UrlError::Invalid),
            ("postgres://h/d?sslcert=/c.pem", UrlError::Invalid),
            ("host=h sslrootcert='/a", UrlError::Invalid),
            ("host=h sslmode=", UrlError::Invalid),
            ("host=h sslmode", UrlError::Invalid),
            ("host=h password='Marker-7f3a", UrlError::Invalid),
        ] {
            assert_eq!(parse(url).map(|_| ()), Err(expected), "{url}");
        }
    }

    #[test]
    fn tcp_user_timeout_is_in_milliseconds_as_in_libpq() {
        for (url, expected) in [
            ("host=h dbname=d tcp_user_timeout=15000", Some(Duration::from_secs(15))),
            ("host=h tcp_user_timeout='1500'", Some(Duration::from_millis(1500))),
            ("postgres://h/d?tcp_user_timeout=15000", Some(Duration::from_secs(15))),
            ("postgres://h/d?tcp%5Fuser%5Ftimeout=%32%30", Some(Duration::from_millis(20))),
            // The last value wins.
            (
                "postgres://h/d?tcp_user_timeout=1&tcp_user_timeout=250",
                Some(Duration::from_millis(250)),
            ),
            // Zero and a negative value keep the default of the system, as in libpq.
            ("host=h tcp_user_timeout=0", None),
            ("host=h tcp_user_timeout=-5", None),
            ("host=h", None),
        ] {
            let (config, _) = parse(url).unwrap_or_else(|error| panic!("{url}: {error:?}"));
            assert_eq!(config.get_tcp_user_timeout().copied(), expected, "{url}");
        }
        for url in ["host=h tcp_user_timeout=15s", "postgres://h/d?tcp_user_timeout="] {
            assert_eq!(parse(url).map(|_| ()), Err(UrlError::Invalid), "{url}");
        }
    }

    #[test]
    fn the_keepalive_options_have_the_names_and_units_of_libpq() {
        for url in [
            "host=h keepalives=1 keepalives_idle=15 keepalives_interval=3 keepalives_count=2",
            "postgres://h/d?keepalives=1&keepalives_idle=15&keepalives_interval=3&keepalives_count=2",
            "postgres://h/d?keepalives_idle=15&keepalives_interval=3&keepalives%5Fcount=2",
            // The name of tokio-postgres stays valid.
            "host=h keepalives_idle=15 keepalives_interval=3 keepalives_retries=2",
        ] {
            let (config, _) = parse(url).unwrap_or_else(|error| panic!("{url}: {error:?}"));
            assert!(config.get_keepalives(), "{url}");
            // libpq reads keepalives_idle and keepalives_interval in seconds, as the driver does.
            assert_eq!(config.get_keepalives_idle(), Duration::from_secs(15), "{url}");
            assert_eq!(config.get_keepalives_interval(), Some(Duration::from_secs(3)), "{url}");
            assert_eq!(config.get_keepalives_retries(), Some(2), "{url}");
        }
        let (config, _) = parse("host=h keepalives=0").expect("parses");
        assert!(!config.get_keepalives());
        assert_eq!(parse("host=h keepalives_count=x").map(|_| ()), Err(UrlError::Invalid));
    }

    #[test]
    fn the_split_agrees_with_the_driver_on_each_other_url() {
        // For a URL without the two options, the runner gives the driver the same options.
        for url in [
            "postgres://u:p@localhost:5432/real_test?sslmode=disable",
            "postgres://u@h/d?application_name=x&&connect_timeout=1",
            "postgres://u@h/d?application_name=x&",
            "postgres://h?dbname=d&host=%2Ftmp",
            "host=/tmp dbname='a b' user=u",
            "  ",
            "",
        ] {
            let ours = parse(url).map(|(config, _)| format!("{config:?}"));
            let driver = url.parse::<Config>().map(|config| format!("{config:?}"));
            assert_eq!(ours.ok(), driver.ok(), "{url}");
        }
    }
}
