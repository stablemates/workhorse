//! The embedded dashboard backend as a [`tower_service::Service`].
//!
//! [`handler`] serves the dashboard/v1 RPC contract, the browser bundle and its application shell
//! under one mount path. Every procedure is one statement from the generated catalogue or one
//! [`Admin`](crate::Admin) call, so PostgreSQL still decides every state transition.
//!
//! The service accepts a path either with the mount prefix or with it stripped, so it works both
//! as a whole application and under a router that strips the prefix, such as axum's
//! `Router::nest_service`. Nest it at the same path as [`DashboardOptions::path`], because the
//! redirects, asset URLs and RPC URL the service emits start with that path.
//!
//! ```ignore
//! let authorize = workhorse::dashboard::authorize(|_parts| async {
//!     Authorization::Principal(Principal { actor: "operator@example.com".into() })
//! });
//! let dashboard = workhorse::dashboard::handler(DashboardOptions::new(pool, authorize))?;
//! let app = axum::Router::new().nest_service("/workhorse", dashboard);
//! ```
mod backend;
mod request;
mod v1_generated;

use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::future::Future;
use std::io::Read;
use std::pin::Pin;
use std::sync::{Arc, OnceLock};
use std::task::{Context, Poll};

use http::header::{ALLOW, CACHE_CONTROL, CONTENT_TYPE, HOST, LOCATION, ORIGIN};
use http::{Method, StatusCode};
use http_body_util::{BodyExt, Full, Limited};
use serde_json::{json, Map, Value};

pub use bytes;
pub use http;
pub use http_body_util;
use v1_generated::MUTATIONS;
pub use v1_generated::PROCEDURES;

use crate::{Error, Executor};
use backend::Backend;

/// A boxed future that a callback returns to the service.
pub type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send + 'static>>;

/// Every response the service writes.
pub type Response = http::Response<Full<bytes::Bytes>>;

/// The identity an embedding application's authorization boundary establishes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Principal {
    pub actor: String,
}

/// One authorization decision for a dashboard, asset or RPC request.
#[derive(Debug)]
pub enum Authorization {
    Principal(Principal),
    /// The service answers 401 Unauthorized.
    Unauthenticated,
    /// The service returns this response as it is, for example a redirect to a sign-in page.
    Response(Response),
}

/// Authenticates and authorizes every request under the mount path. It sees the request head
/// only; the service never exposes the body to it.
pub type Authorize = Arc<dyn Fn(&http::request::Parts) -> BoxFuture<Authorization> + Send + Sync>;

/// Implements one dashboard/v1 procedure. It receives the validated input and the audit actor.
pub type Procedure =
    Arc<dyn Fn(Value, String) -> BoxFuture<Result<Value, ProcedureError>> + Send + Sync>;

/// Wraps an async closure as an [`Authorize`] callback.
pub fn authorize<F, Fut>(callback: F) -> Authorize
where
    F: Fn(&http::request::Parts) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Authorization> + Send + 'static,
{
    Arc::new(move |parts| Box::pin(callback(parts)))
}

/// Wraps an async closure as a [`Procedure`].
pub fn procedure<F, Fut>(callback: F) -> Procedure
where
    F: Fn(Value, String) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<Value, ProcedureError>> + Send + 'static,
{
    Arc::new(move |input, actor| Box::pin(callback(input, actor)))
}

/// A defined dashboard error a procedure returns with its own status and code.
#[derive(Clone, Debug, PartialEq)]
#[non_exhaustive]
pub struct RpcError {
    pub status: u16,
    pub code: String,
    pub message: String,
    pub data: Option<Value>,
}

impl RpcError {
    pub fn new(status: u16, code: impl Into<String>, message: impl Into<String>) -> Self {
        Self { status, code: code.into(), message: message.into(), data: None }
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(404, "NOT_FOUND", message)
    }

    pub fn bad_request(message: impl Into<String>) -> Self {
        Self::new(400, "BAD_REQUEST", message)
    }

    fn with_data(mut self, data: Value) -> Self {
        self.data = Some(data);
        self
    }
}

/// Why a procedure failed.
#[derive(Debug)]
#[non_exhaustive]
pub enum ProcedureError {
    /// Returned to the browser as it is.
    Rpc(RpcError),
    /// [`Error::InvalidArgument`] becomes 400 Bad Request; any other error becomes 500 Internal
    /// Server Error without its details.
    Client(Error),
}

impl From<RpcError> for ProcedureError {
    fn from(error: RpcError) -> Self {
        Self::Rpc(error)
    }
}

impl From<Error> for ProcedureError {
    fn from(error: Error) -> Self {
        Self::Client(error)
    }
}

/// Configures one single-workspace embedded dashboard.
///
/// A later release can add a field, so a caller starts from [`DashboardOptions::new`] and sets the
/// fields it needs.
#[non_exhaustive]
pub struct DashboardOptions<E> {
    pub executor: E,
    pub authorize: Authorize,
    /// The mount path; `/workhorse` by default and empty for the root.
    pub path: String,
    /// Shown by the dashboard; `development` by default.
    pub environment: String,
    /// Refuses every mutation with 403 Forbidden.
    pub read_only: bool,
    /// Only these verified actors can use controls on a writable host. An empty list gives
    /// read-only access to everyone. `None` keeps the existing access rules.
    pub admin_actors: Option<Vec<String>>,
    /// Script URLs the application shell loads as modules.
    pub browser_modules: Vec<String>,
    /// Worker names the dashboard lists even before they report.
    pub configured_workers: Vec<String>,
    /// `{"tickIntervalMs": 1000}` by default.
    pub maintenance_loops: Option<Value>,
    /// Lists the `host[:port]` values this dashboard answers to. When set, a request whose host
    /// is not listed receives 421 Misdirected Request before `authorize` runs. Letter case and a
    /// default port do not matter. Leave it empty when the embedding application already
    /// validates the host.
    pub allowed_hosts: Vec<String>,
    /// Treats a request whose URI carries no scheme as HTTPS. Set it when the listener
    /// terminates TLS, so same-origin checks and default ports use the right scheme.
    pub https: bool,
    /// Host-supplied procedures, such as `enqueueTest` and `setSchedulePaused`. An entry replaces
    /// the built-in procedure of the same name.
    pub procedures: HashMap<String, Procedure>,
    /// Bounds each dashboard read; [`DEFAULT_STATEMENT_TIMEOUT`] by default. Each read runs in its
    /// own read-only transaction, and PostgreSQL cancels a read that runs longer. The procedure
    /// then answers the `TIMEOUT` RPC error with status 408. The bound needs a
    /// `deadpool_postgres::Pool` executor. A read through a client or a caller transaction runs
    /// with no bound. [`handler`] refuses a bound under 1 ms.
    pub statement_timeout: std::time::Duration,
    /// Removes the stack of each worker error from task detail, the event feed, and event detail,
    /// also from `details.error` of a `failed` or `retry_scheduled` event. The event search then
    /// does not match a withheld stack. A request cannot change it. `false` by default, which
    /// returns each error as stored.
    pub redact_error_stacks: bool,
}

/// How long one dashboard read can run before PostgreSQL cancels it: 15 seconds, the
/// `DASHBOARD_STATEMENT_TIMEOUT_MS` default of the TypeScript host.
pub const DEFAULT_STATEMENT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

impl<E> DashboardOptions<E> {
    pub fn new(executor: E, authorize: Authorize) -> Self {
        Self {
            executor,
            authorize,
            path: "/workhorse".into(),
            environment: "development".into(),
            read_only: false,
            admin_actors: None,
            browser_modules: Vec::new(),
            configured_workers: Vec::new(),
            maintenance_loops: None,
            allowed_hosts: Vec::new(),
            https: false,
            procedures: HashMap::new(),
            statement_timeout: DEFAULT_STATEMENT_TIMEOUT,
            redact_error_stacks: false,
        }
    }
}

/// The dashboard as a cloneable [`tower_service::Service`].
pub struct DashboardService<E: Executor> {
    inner: Arc<Host<E>>,
}

impl<E: Executor> Clone for DashboardService<E> {
    fn clone(&self) -> Self {
        Self { inner: Arc::clone(&self.inner) }
    }
}

/// Builds the dashboard service. It refuses an allowed host that is not a bare `host[:port]`.
pub fn handler<E: Executor>(options: DashboardOptions<E>) -> Result<DashboardService<E>, Error> {
    if options.admin_actors.iter().flatten().any(|actor| !actor.chars().any(|symbol| symbol > ' '))
    {
        return Err(Error::invalid("dashboard admin actors must be nonblank"));
    }
    let mut allowed_hosts = HashSet::new();
    for entry in &options.allowed_hosts {
        let bare = entry.parse::<http::uri::Authority>().is_ok_and(|authority| {
            authority.as_str() == entry && !entry.contains('@') && !entry.is_empty()
        });
        if !bare {
            return Err(Error::invalid(format!(
                "dashboard allowed host must be a bare host[:port]: {entry:?}"
            )));
        }
        allowed_hosts.insert(canonical_host(entry, "http"));
        allowed_hosts.insert(canonical_host(entry, "https"));
    }
    if options.statement_timeout < std::time::Duration::from_millis(1) {
        return Err(Error::invalid("dashboard statement timeout must be at least 1 ms"));
    }
    let backend = Backend::new(
        options.executor,
        options.environment,
        options.configured_workers,
        options.maintenance_loops.unwrap_or_else(|| json!({ "tickIntervalMs": 1000 })),
        options.statement_timeout,
        options.redact_error_stacks,
    );
    let host = Host {
        backend,
        base_path: normalize_path(&options.path),
        allowed_hosts,
        authorize: options.authorize,
        read_only: options.read_only,
        admin_actors: options.admin_actors.map(|names| names.into_iter().collect()),
        https: options.https,
        browser_modules: options.browser_modules,
        extensions: options.procedures,
        compatible: tokio::sync::Mutex::new(false),
    };
    Ok(DashboardService { inner: Arc::new(host) })
}

impl<E, B> tower_service::Service<http::Request<B>> for DashboardService<E>
where
    E: Executor + 'static,
    B: http_body::Body + Send + 'static,
    B::Data: Send,
    B::Error: Into<Box<dyn std::error::Error + Send + Sync>>,
{
    type Response = Response;
    type Error = Infallible;
    type Future = BoxFuture<Result<Response, Infallible>>;

    fn poll_ready(&mut self, _context: &mut Context<'_>) -> Poll<Result<(), Infallible>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, request: http::Request<B>) -> Self::Future {
        let host = Arc::clone(&self.inner);
        Box::pin(async move { Ok(host.handle(request).await) })
    }
}

/// Mutations only a host extension implements.
const OPTIONAL_MUTATIONS: [&str; 2] = ["enqueueTest", "setSchedulePaused"];

/// The largest RPC request body the service reads.
const MAX_REQUEST_BYTES: usize = 2 << 20;

/// The audit request ID bound of the SQL audit functions, in UTF-8 bytes. JSON Schema measures
/// strings in characters, so the request schema cannot state this bound.
const MAX_REQUEST_ID_BYTES: usize = 512;

struct Host<E: Executor> {
    backend: Backend<E>,
    base_path: String,
    allowed_hosts: HashSet<String>,
    authorize: Authorize,
    read_only: bool,
    admin_actors: Option<HashSet<String>>,
    https: bool,
    browser_modules: Vec<String>,
    extensions: HashMap<String, Procedure>,
    /// Set once the installed schema passed the compatibility check; a failure is retried.
    compatible: tokio::sync::Mutex<bool>,
}

impl<E: Executor> Host<E> {
    async fn handle<B>(&self, request: http::Request<B>) -> Response
    where
        B: http_body::Body,
        B::Error: Into<Box<dyn std::error::Error + Send + Sync>>,
    {
        let (parts, body) = request.into_parts();
        let path = self.resolve(parts.uri.path());
        let scheme = match parts.uri.scheme_str() {
            Some(scheme) => scheme.to_ascii_lowercase(),
            None if self.https => "https".into(),
            None => "http".into(),
        };
        let host = parts
            .headers
            .get(HOST)
            .and_then(|value| value.to_str().ok())
            .or_else(|| parts.uri.authority().map(|authority| authority.as_str()))
            .unwrap_or_default();
        // A name the dashboard does not answer to may resolve to this listener, so its requests
        // are refused before any credential or session is consulted.
        if !self.allowed_hosts.is_empty()
            && !self.allowed_hosts.contains(&canonical_host(host, &scheme))
        {
            return json_response(421, &json!({ "error": "Misdirected Request" }));
        }
        let actor = match (self.authorize)(&parts).await {
            Authorization::Principal(principal) => principal.actor,
            Authorization::Unauthenticated => {
                return json_response(401, &json!({ "error": "Unauthorized" }));
            }
            Authorization::Response(response) => return response,
        };
        if let Err(error) = self.assert_compatible().await {
            return compatibility_failure(&error);
        }

        let rpc = path.starts_with(&format!("{}/rpc/dashboard/", self.base_path));
        if !rpc && cross_origin_read(&parts, &scheme, host) {
            return cross_origin_refusal();
        }
        let mount_root = if self.base_path.is_empty() { "/" } else { &self.base_path };
        if path == mount_root {
            let mut response = http::Response::new(Full::default());
            *response.status_mut() = StatusCode::FOUND;
            let location = format!("{}/tasks", self.base_path);
            if let Ok(location) = http::HeaderValue::try_from(location) {
                response.headers_mut().insert(LOCATION, location);
            }
            return response;
        }
        let relative = &path[self.base_path.len() + 1..];
        if relative.starts_with("assets/") {
            return asset(relative);
        }
        let restricted = self
            .admin_actors
            .as_ref()
            .is_some_and(|admins| self.read_only || !admins.contains(&actor));
        if let Some(procedure) = relative.strip_prefix("rpc/dashboard/") {
            let request = RpcRequest {
                parts: &parts,
                scheme: &scheme,
                host,
                procedure,
                actor,
                writable: !self.read_only && !restricted,
            };
            return self.rpc(request, body).await;
        }
        self.application(&actor, restricted)
    }

    /// Maps a request path to one under the mount path. A router that strips the mount prefix
    /// passes the remainder, so a path the mount does not own is relative to it.
    fn resolve(&self, path: &str) -> String {
        let path = if path.is_empty() { "/" } else { path };
        let owned = self.base_path.is_empty()
            || path == self.base_path
            || path.strip_prefix(&self.base_path).is_some_and(|rest| rest.starts_with('/'));
        match path {
            _ if owned => path.to_string(),
            "/" => self.base_path.clone(),
            _ if path.starts_with('/') => format!("{}{path}", self.base_path),
            _ => format!("{}/{path}", self.base_path),
        }
    }

    async fn assert_compatible(&self) -> Result<(), Error> {
        let mut compatible = self.compatible.lock().await;
        if !*compatible {
            crate::compatibility::assert_schema_compatible(self.backend.executor()).await?;
            *compatible = true;
        }
        Ok(())
    }

    async fn rpc<B>(&self, request: RpcRequest<'_>, body: B) -> Response
    where
        B: http_body::Body,
        B::Error: Into<Box<dyn std::error::Error + Send + Sync>>,
    {
        let name = request.procedure;
        if request.parts.method != Method::POST {
            let mut response =
                rpc_error(RpcError::new(405, "METHOD_NOT_SUPPORTED", "Method Not Supported"));
            response.headers_mut().insert(ALLOW, http::HeaderValue::from_static("POST"));
            return response;
        }
        if !MUTATIONS.contains(&name)
            && cross_origin_read(request.parts, request.scheme, request.host)
        {
            return cross_origin_refusal();
        }
        if MUTATIONS.contains(&name) {
            if !same_origin(request.parts, request.scheme, request.host) {
                let error = json!({ "error": "A same-origin mutation request is required" });
                return json_response(403, &error);
            }
            if !request.writable {
                return rpc_error(RpcError::new(403, "FORBIDDEN", "This dashboard is read-only"));
            }
        }
        if self.admin_actors.is_some() && !PROCEDURES.contains(&name) {
            return rpc_error(RpcError::new(404, "NOT_FOUND", "Procedure not found"));
        }
        let extension = self.extensions.get(name);
        if extension.is_none() && !backend::BUILT_INS.contains(&name) {
            return rpc_error(if OPTIONAL_MUTATIONS.contains(&name) {
                RpcError::new(
                    403,
                    "FORBIDDEN",
                    format!("This dashboard host does not provide the {name} action"),
                )
            } else {
                RpcError::new(404, "NOT_FOUND", "Procedure not found")
            });
        }
        let mut input = match read_input(name, body).await {
            Ok(input) => input,
            Err(error) => return rpc_error(error),
        };
        if let Some(Value::Object(audit)) = input.get_mut("audit") {
            audit.insert("actor".into(), Value::String(request.actor.clone()));
        }
        let result = match extension {
            Some(procedure) => procedure(input, request.actor).await,
            None => match self.backend.call(name, input, &request.actor, request.writable).await {
                Some(result) => result,
                None => Err(RpcError::new(404, "NOT_FOUND", "Procedure not found").into()),
            },
        };
        match result {
            Ok(Value::Null) => json_response(200, &json!({})),
            Ok(value) => json_response(200, &json!({ "json": value })),
            Err(ProcedureError::Rpc(error)) => rpc_error(error),
            Err(ProcedureError::Client(Error::InvalidArgument(message))) => {
                rpc_error(RpcError::bad_request(message))
            }
            Err(ProcedureError::Client(Error::RedriveNameSizeLimit { source_task_id, .. })) => {
                rpc_error(RpcError::bad_request(format!(
                    "Cannot redrive task {source_task_id}: its task type exceeds 256 UTF-8 bytes."
                )))
            }
            Err(ProcedureError::Client(_)) => {
                rpc_error(RpcError::new(500, "INTERNAL_SERVER_ERROR", "Internal server error"))
            }
        }
    }

    fn application(&self, actor: &str, restricted: bool) -> Response {
        let files = match bundle() {
            Ok(files) => files,
            Err(message) => return json_response(500, &json!({ "error": message })),
        };
        let template = String::from_utf8_lossy(&files["app/index.html"]);
        let config = json!({
            "basePath": self.base_path,
            "rpcUrl": format!("{}/rpc", self.base_path),
            "auditActor": actor,
            "workhorseVersion": env!("CARGO_PKG_VERSION"),
            "authentication": null,
            "demoTools": !restricted && self.extensions.contains_key("enqueueTest"),
            "workspaces": [],
            "workspace": null,
        });
        let modules: String = self
            .browser_modules
            .iter()
            .map(|source| {
                format!(r#"<script type="module" src="{}"></script>"#, escape_html(source))
            })
            .collect();
        let html = template
            .replace(
                "/*__WORKHORSE_RUNTIME_CONFIG__*/",
                &format!("window.workhorseDashboard = {}", script_json(&config)),
            )
            .replace("<!--__WORKHORSE_BROWSER_MODULES__-->", &modules);
        let mut response = response(200, "text/html; charset=utf-8", html.into());
        response.headers_mut().insert(CACHE_CONTROL, http::HeaderValue::from_static("no-store"));
        response
    }
}

struct RpcRequest<'a> {
    parts: &'a http::request::Parts,
    scheme: &'a str,
    host: &'a str,
    procedure: &'a str,
    actor: String,
    writable: bool,
}

/// The text of a request body that the host could not read. The TypeScript host gives the same text.
const MALFORMED_REQUEST: &str = "Malformed request. Ensure the request body is properly formatted and the 'Content-Type' header is set correctly.";

/// Answers a body that the host could not read. The size limit keeps its own message. Each other
/// error comes from the body source of the application, and its text can name a path or an
/// address, so it stays in the log.
fn body_error(error: Box<dyn std::error::Error + Send + Sync>) -> RpcError {
    if error.downcast_ref::<http_body_util::LengthLimitError>().is_some() {
        return RpcError::bad_request(error.to_string());
    }
    crate::telemetry::log_event!(warn, error = %error, "dashboard request body could not be read");
    RpcError::bad_request(MALFORMED_REQUEST)
}

/// Reads the `{"json": input}` envelope and validates the input against the procedure's schema.
async fn read_input<B>(name: &str, body: B) -> Result<Value, RpcError>
where
    B: http_body::Body,
    B::Error: Into<Box<dyn std::error::Error + Send + Sync>>,
{
    let bytes =
        Limited::new(body, MAX_REQUEST_BYTES).collect().await.map_err(body_error)?.to_bytes();
    let envelope: Value = if bytes.is_empty() { json!({}) } else { request::parse(&bytes)? };
    let Value::Object(mut envelope) = envelope else {
        return Err(RpcError::bad_request("request envelope must be an object"));
    };
    let input = envelope.remove("json").unwrap_or(Value::Null);
    if let Err(message) = validate_input(name, &input) {
        let page = input.get("page").and_then(json_i64);
        if name == "tasks" && page.is_some_and(|page| page < 1) {
            let issue = json!({
                "origin": "number",
                "code": "too_small",
                "minimum": 1,
                "inclusive": true,
                "path": ["page"],
                "message": "Too small: expected number to be >=1",
            });
            let error = RpcError::bad_request("Input validation failed");
            return Err(error.with_data(json!({ "issues": [issue] })));
        }
        return Err(RpcError::bad_request(message));
    }
    let input = declared_only(name, input);
    let feature = input.get("feature").unwrap_or(&Value::Null);
    if name == "enqueueTest" && input.get("kind") == Some(&json!("feature")) && feature.is_null() {
        let issue = json!({
            "code": "custom",
            "path": ["feature"],
            "message": "The feature demo kind requires a feature family",
        });
        let error = RpcError::bad_request("Input validation failed");
        return Err(error.with_data(json!({ "issues": [issue] })));
    }
    let request_id = input.pointer("/audit/requestId").and_then(Value::as_str);
    let oversized = request_id.is_some_and(|request_id| request_id.len() > MAX_REQUEST_ID_BYTES);
    if MUTATIONS.contains(&name) && oversized {
        return Err(validation_issue(
            json!(["audit", "requestId"]),
            "The request ID must contain at most 512 UTF-8 bytes",
        ));
    }
    validate_semantic_input(name, &input)?;
    Ok(input)
}

/// Reads an integer JSON number, including whole-number floating-point forms such as `500.0` or
/// `5e2` that satisfy JSON Schema `integer`.
pub(super) fn json_i64(value: &Value) -> Option<i64> {
    if let Some(integer) = value.as_i64() {
        return Some(integer);
    }
    if let Some(unsigned) = value.as_u64() {
        return i64::try_from(unsigned).ok();
    }
    let float = value.as_f64()?;
    if !float.is_finite() || float.fract() != 0.0 {
        return None;
    }
    // `i64::MAX as f64` rounds up to 2^63, so require strictly less than 2^63.
    if float < (i64::MIN as f64) || float >= 9_223_372_036_854_775_808.0 {
        return None;
    }
    Some(float as i64)
}

fn validation_issue(path: Value, message: &str) -> RpcError {
    let issue = json!({
        "code": "custom",
        "path": path,
        "message": message,
    });
    RpcError::bad_request("Input validation failed").with_data(json!({ "issues": [issue] }))
}

fn check_non_blank(value: Option<&Value>, path: &[&str]) -> Result<(), RpcError> {
    if value.and_then(Value::as_str).is_some_and(|text| text.trim().is_empty()) {
        return Err(validation_issue(
            json!(path),
            "Too small: expected string to have >=1 characters",
        ));
    }
    Ok(())
}

fn check_non_blank_array(value: Option<&Value>, field: &str) -> Result<(), RpcError> {
    if let Some(Value::Array(items)) = value {
        for (index, item) in items.iter().enumerate() {
            if item.as_str().is_some_and(|text| text.trim().is_empty()) {
                return Err(validation_issue(
                    json!([field, index]),
                    "Too small: expected string to have >=1 characters",
                ));
            }
        }
    }
    Ok(())
}

/// Enforces cross-field, non-blank, and policy-range rules that JSON Schema does not express.
fn validate_semantic_input(name: &str, input: &Value) -> Result<(), RpcError> {
    if MUTATIONS.contains(&name) {
        check_non_blank(input.pointer("/audit/actor"), &["audit", "actor"])?;
        check_non_blank(input.pointer("/audit/requestId"), &["audit", "requestId"])?;
        if name != "cancelTask" {
            check_non_blank(input.pointer("/audit/reason"), &["audit", "reason"])?;
        }
    }
    match name {
        "events" => {
            let range_start = input.get("rangeStart").and_then(Value::as_str);
            let range_end = input.get("rangeEnd").and_then(Value::as_str);
            match (range_start, range_end) {
                (Some(_), None) => {
                    return Err(validation_issue(
                        json!(["rangeEnd"]),
                        "rangeStart and rangeEnd must be supplied together",
                    ));
                }
                (None, Some(_)) => {
                    return Err(validation_issue(
                        json!(["rangeStart"]),
                        "rangeStart and rangeEnd must be supplied together",
                    ));
                }
                (Some(start), Some(end)) => {
                    let start = chrono::DateTime::parse_from_rfc3339(start).map_err(|_| {
                        validation_issue(json!(["rangeStart"]), "Invalid ISO datetime")
                    })?;
                    let end = chrono::DateTime::parse_from_rfc3339(end).map_err(|_| {
                        validation_issue(json!(["rangeEnd"]), "Invalid ISO datetime")
                    })?;
                    if start >= end {
                        return Err(validation_issue(
                            json!(["rangeEnd"]),
                            "rangeEnd must be later than rangeStart",
                        ));
                    }
                }
                (None, None) => {}
            }
            for field in ["queue", "taskType", "worker", "search"] {
                check_non_blank(input.get(field), &[field])?;
            }
        }
        "tasks" | "tasksCursor" => {
            for field in ["queue", "worker", "taskType"] {
                check_non_blank(input.get(field), &[field])?;
            }
            check_non_blank_array(input.get("tags"), "tags")?;
        }
        "activity" => {
            for field in ["queue", "worker"] {
                check_non_blank(input.get(field), &[field])?;
            }
            check_non_blank_array(input.get("tags"), "tags")?;
        }
        "checkpointValue" | "signalTask" | "completeHumanWait" => {
            check_non_blank(input.get("name"), &["name"])?;
        }
        "setSchedulePaused" => {
            check_non_blank(input.get("namespace"), &["namespace"])?;
            check_non_blank(input.get("name"), &["name"])?;
        }
        "setQueuePaused" | "purgeQueue" | "setQueueTier" | "setQueueHistory" => {
            check_non_blank(input.get("queue"), &["queue"])?;
        }
        "redriveDeadLetters" | "previewRedriveDeadLetters" => {
            for field in ["queue", "taskType"] {
                check_non_blank(input.get(field), &[field])?;
            }
            check_non_blank_array(input.get("tags"), "tags")?;
        }
        "setWorkerPaused" => {
            check_non_blank(input.get("workerId"), &["workerId"])?;
        }
        "overrideMaintenancePolicy" => {
            if input.get("definition").and_then(Value::as_object).is_some_and(Map::is_empty) {
                return Err(validation_issue(
                    json!(["definition"]),
                    "At least one setting is required",
                ));
            }
            check_non_blank(input.pointer("/definition/timezone"), &["definition", "timezone"])?;
            if let Some(interval) =
                input.pointer("/definition/statisticsRollupIntervalMs").and_then(json_i64)
            {
                if interval != 0 && interval < 1_000 {
                    return Err(validation_issue(
                        json!(["definition", "statisticsRollupIntervalMs"]),
                        "Use 0 to opt out or at least 1000",
                    ));
                }
            }
        }
        "overrideRetentionPolicy" | "previewRetentionPolicy" => {
            if input.get("definition").and_then(Value::as_object).is_some_and(Map::is_empty) {
                return Err(validation_issue(
                    json!(["definition"]),
                    "At least one setting is required",
                ));
            }
        }
        _ => {}
    }
    Ok(())
}

/// Returns a valid input without the object keys that its request schema does not declare, as
/// the TypeScript host's schema parse does.
///
/// Each SQL procedure reads its input document by key. A key that the contract does not declare,
/// such as a health document in a system read, must not reach SQL. An object schema with
/// `additionalProperties`, such as a signal payload, is free JSON and keeps every key.
fn declared_only(name: &str, input: Value) -> Value {
    static SCHEMAS: OnceLock<Map<String, Value>> = OnceLock::new();
    let schemas = SCHEMAS.get_or_init(|| {
        serde_json::from_str(v1_generated::INPUT_SCHEMAS).expect("generated input schemas")
    });
    match schemas.get(name) {
        Some(schema) if schema.is_object() => declared(schema, schema, input),
        _ => input,
    }
}

/// The shared definition of free JSON, such as a signal payload. It keeps each key and each number
/// as the parser read it, so the filter does not read into it.
const FREE_JSON_REFERENCE: &str = "#/$defs/__schema0";

fn declared(schema: &Value, root: &Value, value: Value) -> Value {
    if let Some(reference) = schema.get("$ref").and_then(Value::as_str) {
        if reference == FREE_JSON_REFERENCE {
            return value;
        }
        let name = reference.trim_start_matches("#/$defs/");
        return match root.get("$defs").and_then(|definitions| definitions.get(name)) {
            Some(resolved) => declared(resolved, root, value),
            None => value,
        };
    }
    if let Some(branches) = schema.get("anyOf").and_then(Value::as_array) {
        // The input is valid, so the first branch of the value's JSON type owns it. Each union of
        // the contract has at most one branch for each JSON type.
        return match branches.iter().find(|branch| accepts_kind(branch, root, &value)) {
            Some(branch) => declared(branch, root, value),
            None => value,
        };
    }
    if matches!(schema.get("type").and_then(Value::as_str), Some("integer" | "number")) {
        return declared_number(value);
    }
    match value {
        Value::Object(object) => {
            if let Some(additional) = schema.get("additionalProperties").filter(|a| a.is_object()) {
                let kept = object.into_iter().map(|(key, item)| {
                    let item = declared(additional, root, item);
                    (key, item)
                });
                return Value::Object(kept.collect());
            }
            let Some(properties) = schema.get("properties").and_then(Value::as_object) else {
                return Value::Object(object);
            };
            let kept = object.into_iter().filter_map(|(key, item)| {
                let child = properties.get(&key)?;
                let item = declared(child, root, item);
                Some((key, item))
            });
            Value::Object(kept.collect())
        }
        Value::Array(items) => match schema.get("items").filter(|items| items.is_object()) {
            Some(child) => {
                Value::Array(items.into_iter().map(|item| declared(child, root, item)).collect())
            }
            None => Value::Array(items),
        },
        other => other,
    }
}

/// The largest integer that every double up to it holds exactly.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_992.0;

/// A number of a declared field as the TypeScript host sends it to SQL (ADR 0132). `JSON.stringify`
/// writes an integral double such as `2.0` as `2`, and a SQL function can read the field as an
/// integer. So an integral double up to 2^53 in magnitude becomes an integer. A larger integer
/// becomes its nearest double, as `JSON.parse` reads it. A negative zero becomes 0.
fn declared_number(value: Value) -> Value {
    let Value::Number(number) = &value else {
        return value;
    };
    let Some(float) = number.as_f64() else {
        return value;
    };
    if number.is_f64() {
        if float.fract() == 0.0 && float.abs() <= MAX_SAFE_INTEGER {
            // The double is an integer of at most 2^53 in magnitude, so the cast is exact.
            #[allow(clippy::cast_possible_truncation)]
            return Value::from(float as i64);
        }
        return value;
    }
    if float.abs() > MAX_SAFE_INTEGER {
        // `as_f64` rounds a 64-bit integer to the nearest double, with ties to even.
        return serde_json::Number::from_f64(float).map_or(value, Value::Number);
    }
    value
}

/// Whether a JSON number is an integer by its value, as JSON Schema defines it.
fn is_integer(value: &Value) -> bool {
    value.is_i64() || value.is_u64() || value.as_f64().is_some_and(|float| float.fract() == 0.0)
}

/// Whether a union branch is for the JSON type of `value`.
fn accepts_kind(branch: &Value, root: &Value, value: &Value) -> bool {
    if let Some(reference) = branch.get("$ref").and_then(Value::as_str) {
        let name = reference.trim_start_matches("#/$defs/");
        return root
            .get("$defs")
            .and_then(|definitions| definitions.get(name))
            .is_some_and(|resolved| accepts_kind(resolved, root, value));
    }
    if let Some(branches) = branch.get("anyOf").and_then(Value::as_array) {
        return branches.iter().any(|inner| accepts_kind(inner, root, value));
    }
    match branch.get("type").and_then(Value::as_str) {
        Some("object") => value.is_object(),
        Some("array") => value.is_array(),
        Some("string") => value.is_string(),
        Some("integer") => is_integer(value),
        Some("number") => value.is_number(),
        Some("boolean") => value.is_boolean(),
        Some("null") => value.is_null(),
        _ => true,
    }
}

/// Validates one procedure's input. A procedure without a schema accepts no input.
fn validate_input(name: &str, input: &Value) -> Result<(), String> {
    static VALIDATORS: OnceLock<HashMap<String, Option<jsonschema::Validator>>> = OnceLock::new();
    let validators = VALIDATORS.get_or_init(|| {
        let schemas: Map<String, Value> =
            serde_json::from_str(v1_generated::INPUT_SCHEMAS).expect("generated input schemas");
        schemas
            .into_iter()
            .map(|(name, schema)| {
                let validator = (!schema.is_null()).then(|| {
                    jsonschema::options()
                        .with_draft(jsonschema::Draft::Draft202012)
                        .should_validate_formats(false)
                        .build(&schema)
                        .expect("generated input schema compiles")
                });
                (name, validator)
            })
            .collect()
    });
    match validators.get(name) {
        None => Err(format!("unknown dashboard procedure {name:?}")),
        Some(None) if input.is_null() => Ok(()),
        Some(None) => Err(format!("{name} does not accept input")),
        Some(Some(validator)) => match validator.iter_errors(input).next() {
            None => Ok(()),
            Some(error) => Err(format!("{}: {error}", error.instance_path())),
        },
    }
}

/// A mutation's `Origin` must name this request's scheme and host.
fn same_origin(parts: &http::request::Parts, scheme: &str, host: &str) -> bool {
    // Two `Origin` headers name no single origin, so neither one can pass.
    if parts.headers.get_all(ORIGIN).iter().count() != 1 {
        return false;
    }
    let Some(raw) = parts.headers.get(ORIGIN).and_then(|value| value.to_str().ok()) else {
        return false;
    };
    let Ok(origin) = raw.parse::<http::Uri>() else {
        return false;
    };
    match (origin.scheme_str(), origin.authority()) {
        // An origin is a scheme and an authority, with no path, query, fragment, or user.
        (Some(origin_scheme), Some(authority))
            if raw.eq_ignore_ascii_case(&format!("{origin_scheme}://{authority}"))
                && !authority.as_str().contains('@') =>
        {
            // Letter case and a default port do not change an origin.
            canonical_host(authority.as_str(), &origin_scheme.to_ascii_lowercase())
                == canonical_host(host, scheme)
        }
        _ => false,
    }
}

/// A browser sends `Origin` on every cross-origin fetch, so a host CORS policy cannot expose a
/// read to a foreign page. A top-level navigation sends none.
fn cross_origin_read(parts: &http::request::Parts, scheme: &str, host: &str) -> bool {
    parts.headers.contains_key(ORIGIN) && !same_origin(parts, scheme, host)
}

fn cross_origin_refusal() -> Response {
    json_response(403, &json!({ "error": "A same-origin request is required" }))
}

fn asset(name: &str) -> Response {
    let clean = name.split('/').all(|segment| !matches!(segment, "" | "." | ".."));
    let files = match bundle() {
        Ok(files) => files,
        Err(message) => return json_response(500, &json!({ "error": message })),
    };
    let Some(data) = files.get(&format!("app/{name}")).filter(|_| clean) else {
        return json_response(404, &json!({ "error": "Not Found" }));
    };
    let content_type = match name.rsplit_once('.').map(|(_, extension)| extension) {
        Some("css") => "text/css; charset=utf-8",
        Some("html") => "text/html; charset=utf-8",
        Some("js") => "text/javascript; charset=utf-8",
        Some("png") => "image/png",
        Some("svg") => "image/svg+xml",
        Some("woff2") => "font/woff2",
        _ => "application/octet-stream",
    };
    let mut response = response(200, content_type, data.clone());
    let immutable = http::HeaderValue::from_static("public, max-age=31536000, immutable");
    response.headers_mut().insert(CACHE_CONTROL, immutable);
    response
}

/// The browser bundle, unpacked once from the archive `bundle.json` names.
fn bundle() -> Result<&'static HashMap<String, bytes::Bytes>, String> {
    static FILES: OnceLock<Result<HashMap<String, bytes::Bytes>, String>> = OnceLock::new();
    const MANIFEST: &[u8] = include_bytes!("../../dashboard/bundle.json");
    const ARCHIVE_NAME: &str = "read-surface-1.tar.gz";
    const ARCHIVE: &[u8] = include_bytes!("../../dashboard/read-surface-1.tar.gz");
    let unpack = || -> Result<HashMap<String, bytes::Bytes>, String> {
        let manifest: Value =
            serde_json::from_slice(MANIFEST).map_err(|error| error.to_string())?;
        if manifest["archive"] != ARCHIVE_NAME {
            return Err(format!("dashboard bundle names archive {}", manifest["archive"]));
        }
        let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(ARCHIVE));
        let mut files = HashMap::new();
        for entry in archive.entries().map_err(|error| error.to_string())? {
            let mut entry = entry.map_err(|error| error.to_string())?;
            if !entry.header().entry_type().is_file() {
                continue;
            }
            let name = entry.path().map_err(|error| error.to_string())?;
            let name = name.to_string_lossy().trim_start_matches("./").to_string();
            let mut data = Vec::new();
            entry.read_to_end(&mut data).map_err(|error| error.to_string())?;
            files.insert(name, data.into());
        }
        if !files.contains_key("app/index.html") {
            return Err("dashboard bundle has no app/index.html".into());
        }
        Ok(files)
    };
    FILES.get_or_init(unpack).as_ref().map_err(Clone::clone)
}

/// Joins the non-empty segments of a mount path; the root mount is empty.
fn normalize_path(value: &str) -> String {
    value
        .split('/')
        .filter(|segment| !segment.is_empty())
        .map(|segment| format!("/{segment}"))
        .collect()
}

/// Lowercases a `host[:port]` and drops the scheme's default port, so one address has one
/// spelling.
fn canonical_host(host: &str, scheme: &str) -> String {
    let scheme = scheme.to_ascii_lowercase();
    let host = host.to_ascii_lowercase();
    let default_port = match scheme.as_str() {
        "http" => "80",
        "https" => "443",
        _ => "",
    };
    match split_host_port(&host) {
        Some((name, port)) if port == default_port => {
            let name = if name.contains(':') { format!("[{name}]") } else { name.to_string() };
            format!("{scheme}://{name}")
        }
        _ => format!("{scheme}://{host}"),
    }
}

fn split_host_port(host: &str) -> Option<(&str, &str)> {
    if let Some(rest) = host.strip_prefix('[') {
        let (name, after) = rest.split_once(']')?;
        return Some((name, after.strip_prefix(':')?));
    }
    let (name, port) = host.rsplit_once(':')?;
    (!name.contains(':')).then_some((name, port))
}

/// Serializes JSON for an inline script, escaping what could close the element or the string.
fn script_json(value: &Value) -> String {
    value
        .to_string()
        .replace('<', "\\u003c")
        .replace('>', "\\u003e")
        .replace('&', "\\u0026")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}

fn escape_html(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#x27;")
}

fn response(status: u16, content_type: &'static str, body: bytes::Bytes) -> Response {
    let mut response = http::Response::new(Full::new(body));
    *response.status_mut() =
        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    response.headers_mut().insert(CONTENT_TYPE, http::HeaderValue::from_static(content_type));
    response
}

fn json_response(status: u16, value: &Value) -> Response {
    response(status, "application/json; charset=utf-8", value.to_string().into())
}

fn rpc_error(error: RpcError) -> Response {
    let mut body = json!({
        "defined": false,
        "code": error.code,
        "status": error.status,
        "message": error.message,
    });
    if let Some(data) = error.data {
        body["data"] = data;
    }
    json_response(error.status, &json!({ "json": body }))
}

/// Answers a failed compatibility check. Only a verdict reaches the browser: a driver error can
/// name the database host, user, or path, so it stays in the log.
fn compatibility_failure(error: &Error) -> Response {
    if matches!(error, Error::Compatibility { .. }) {
        return json_response(503, &json!({ "error": error.to_string() }));
    }
    crate::telemetry::log_event!(error, error = %error, "dashboard schema compatibility check failed");
    json_response(503, &json!({ "error": UNVERIFIED_COMPATIBILITY }))
}

/// The answer to a compatibility check that failed without a verdict.
const UNVERIFIED_COMPATIBILITY: &str =
    "Unable to verify Workhorse schema compatibility because the database query failed.";

#[cfg(test)]
mod tests {
    use super::*;

    /// The host reads each JSON number as the nearest double, with ties to even, as `JSON.parse`
    /// does. statsExport truncates windowDays and pairLimit, so a double next to the nearest one
    /// can select another window. Without the `float_roundtrip` feature, serde_json gives
    /// 1.0000000000000002 for the first tie and 0 for the token just past half the smallest
    /// subnormal double.
    #[tokio::test]
    async fn reads_each_stats_export_number_as_the_nearest_double() {
        let half = "2.4703282292062327208828439643411068618252990130716238221279284125033775363510437593264991818081799618989828234772285886546332835517796989819938739800539093906315035659515570226392290858392449105184435931802849936536152500319370457678249219365623669863658480757001585769269903706311928279558551332927834338409351978015531246597263579574622766465272827220056374006485499977096599470454020828166226237857393450736339007967761930577506740176324673600968951340535537458516661134223766678604162159680461914467291840300530057530849048765391711386591646239524912623653881879636239373280423891018672348497668235089863388587925628302755995657524455507255189313690836254779186948667994968324049705821028513185451396213837722826145437693412532098591327667236328125e-324";
        let past_half = half.replace("328125e-324", "328126e-324");
        let cases = [
            ("1.00000000000000011102230246251565404236316680908203125", 1.0),
            ("1.99999999999999988897769753748434595763683319091796875", 2.0),
            (half, 0.0),
            (past_half.as_str(), 5e-324),
            ("0e2147483648", 0.0),
        ];
        for (token, expected) in cases {
            let body =
                format!(r#"{{"json":{{"windowDays":{token},"pairLimit":{token},"grain":"day"}}}}"#);
            let input =
                read_input("statsExport", Full::new(bytes::Bytes::from(body))).await.unwrap();
            assert_eq!(input["windowDays"].as_f64(), Some(expected), "{token}");
            assert_eq!(input["pairLimit"].as_f64(), Some(expected), "{token}");
            assert_eq!(input["grain"], "day");
        }
    }

    /// A declared number reads as its double. `JSON.stringify` writes an integral double as an
    /// integer, and a SQL function can read the field as an integer (ADR 0132). A number past the
    /// double range is `BAD_REQUEST` in each field, also in free JSON.
    #[tokio::test]
    async fn sends_a_declared_integral_number_as_an_integer() {
        let body = r#"{"json":{"page":1.0000000000000001,"pageSize":0.5e2,"priority":-1e-20000}}"#;
        let input = read_input("tasks", Full::new(bytes::Bytes::from(body))).await.unwrap();
        assert_eq!(
            serde_json::to_string(&input).unwrap(),
            r#"{"page":1,"pageSize":50,"priority":0}"#
        );
        let page = Full::new(bytes::Bytes::from(r#"{"json":{"page":1.5}}"#));
        assert!(read_input("tasks", page).await.is_err());
        let overflow = format!(r#"{{"json":{{"queue":"q","undeclared":[{}]}}}}"#, "9".repeat(400));
        assert!(read_input("tasks", Full::new(bytes::Bytes::from(overflow))).await.is_err());
    }

    /// Free JSON keeps each number as `serde_json` read it. The declared filter must not make a
    /// payload integer above 2^53 a double.
    #[tokio::test]
    async fn keeps_each_number_of_free_json() {
        let body = r#"{"json":{"id":"00000000-0000-4000-8000-000000000001","name":"n","payload":{"n":9007199254740993,"u":12345678901234567890,"f":1.0},"idempotencyKey":"k","audit":{"actor":"a","reason":"r","requestId":"q"}}}"#;
        let input = read_input("signalTask", Full::new(bytes::Bytes::from(body))).await.unwrap();
        assert_eq!(
            serde_json::to_string(&input["payload"]).unwrap(),
            r#"{"f":1.0,"n":9007199254740993,"u":12345678901234567890}"#
        );
    }

    #[test]
    fn canonical_host_drops_only_the_default_port() {
        assert_eq!(canonical_host("Example.COM:80", "http"), "http://example.com");
        assert_eq!(canonical_host("Example.COM:80", "HTTP"), "http://example.com");
        assert_eq!(canonical_host("example.com:443", "http"), "http://example.com:443");
        assert_eq!(canonical_host("[::1]:443", "https"), "https://[::1]");
        assert_eq!(canonical_host("[::1]:443", "HTTPS"), "https://[::1]");
        assert_eq!(canonical_host("[::1]:8443", "https"), "https://[::1]:8443");
        assert_eq!(canonical_host("example.com", "https"), "https://example.com");
    }

    #[test]
    fn normalizes_mount_paths() {
        assert_eq!(normalize_path("workhorse//admin/"), "/workhorse/admin");
        assert_eq!(normalize_path("/"), "");
    }

    #[test]
    fn escapes_runtime_config_for_an_inline_script() {
        let value = json!({ "auditActor": "</script><script>alert(1)</script>&" });
        assert!(!script_json(&value).contains('<'));
        assert_eq!(serde_json::from_str::<Value>(&script_json(&value)).unwrap(), value);
    }

    async fn error_message(response: Response) -> Value {
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        serde_json::from_slice::<Value>(&bytes).unwrap()["error"].clone()
    }

    #[tokio::test]
    async fn reports_only_a_compatibility_verdict() {
        let refusal =
            Error::Compatibility { code: crate::compatibility::CompatibilityCode::SchemaTooOld };
        let message = error_message(compatibility_failure(&refusal)).await;
        assert_eq!(message, json!(refusal.to_string()));
        let unreachable = Error::invalid("could not connect to db.internal:5432");
        let message = error_message(compatibility_failure(&unreachable)).await;
        assert_eq!(message, json!(UNVERIFIED_COMPATIBILITY));
    }

    #[test]
    fn unpacks_the_embedded_bundle() {
        let files = bundle().unwrap();
        let template = String::from_utf8_lossy(&files["app/index.html"]);
        assert!(template.contains("/*__WORKHORSE_RUNTIME_CONFIG__*/"));
    }

    #[test]
    fn every_contract_procedure_has_a_schema_entry() {
        for name in PROCEDURES {
            assert_ne!(
                validate_input(name, &Value::Null),
                Err(format!("unknown dashboard procedure {name:?}"))
            );
        }
    }

    #[test]
    fn semantic_validation_enforces_range_policy_and_non_blank_rules() {
        let audit = json!({ "actor": "ops", "reason": "maintenance", "requestId": "req-1" });

        // events rangeStart / rangeEnd pairing and ordering
        assert!(validate_semantic_input(
            "events",
            &json!({ "rangeStart": "2026-08-15T12:00:00.000Z" })
        )
        .is_err());
        assert!(validate_semantic_input(
            "events",
            &json!({ "rangeEnd": "2026-08-15T12:00:00.000Z" })
        )
        .is_err());
        assert!(validate_semantic_input(
            "events",
            &json!({
                "rangeStart": "2026-08-15T12:00:00.000Z",
                "rangeEnd": "2026-08-15T12:00:00.000Z",
            })
        )
        .is_err());
        assert!(validate_semantic_input(
            "events",
            &json!({
                "rangeStart": "2026-08-15T13:00:00.000Z",
                "rangeEnd": "2026-08-15T12:00:00.000Z",
            })
        )
        .is_err());
        assert!(validate_semantic_input(
            "events",
            &json!({
                "rangeStart": "2026-08-15T12:00:00.000Z",
                "rangeEnd": "2026-08-15T13:00:00.000Z",
            })
        )
        .is_ok());

        // Empty definition rejection
        for procedure in
            ["overrideMaintenancePolicy", "overrideRetentionPolicy", "previewRetentionPolicy"]
        {
            assert!(
                validate_semantic_input(procedure, &json!({ "definition": {}, "audit": audit }))
                    .is_err(),
                "{procedure} must reject empty definition"
            );
        }

        // statisticsRollupIntervalMs must be 0 or >= 1000 (including whole-number floats/exponents)
        assert!(validate_semantic_input(
            "overrideMaintenancePolicy",
            &json!({ "definition": { "statisticsRollupIntervalMs": 500 }, "audit": audit })
        )
        .is_err());
        for raw in [
            r#"{"definition":{"statisticsRollupIntervalMs":500.0},"audit":{"actor":"ops","reason":"m","requestId":"r1"}}"#,
            r#"{"definition":{"statisticsRollupIntervalMs":5e2},"audit":{"actor":"ops","reason":"m","requestId":"r1"}}"#,
        ] {
            let parsed: Value = serde_json::from_str(raw).unwrap();
            assert!(validate_input("overrideMaintenancePolicy", &parsed).is_ok());
            assert!(
                validate_semantic_input("overrideMaintenancePolicy", &parsed).is_err(),
                "{raw} must be rejected"
            );
        }
        for raw in [
            r#"{"definition":{"statisticsRollupIntervalMs":0.0},"audit":{"actor":"ops","reason":"m","requestId":"r1"}}"#,
            r#"{"definition":{"statisticsRollupIntervalMs":1e3},"audit":{"actor":"ops","reason":"m","requestId":"r1"}}"#,
        ] {
            let parsed: Value = serde_json::from_str(raw).unwrap();
            assert!(validate_input("overrideMaintenancePolicy", &parsed).is_ok());
            assert!(
                validate_semantic_input("overrideMaintenancePolicy", &parsed).is_ok(),
                "{raw} must be accepted"
            );
        }
        assert!(validate_semantic_input(
            "overrideMaintenancePolicy",
            &json!({ "definition": { "statisticsRollupIntervalMs": 0 }, "audit": audit })
        )
        .is_ok());
        assert!(validate_semantic_input(
            "overrideMaintenancePolicy",
            &json!({ "definition": { "statisticsRollupIntervalMs": 1000 }, "audit": audit })
        )
        .is_ok());

        // Whitespace-only strings are rejected
        assert!(validate_semantic_input(
            "setQueuePaused",
            &json!({ "queue": "   ", "paused": true, "audit": audit })
        )
        .is_err());
        assert!(validate_semantic_input(
            "setQueuePaused",
            &json!({
                "queue": "default",
                "paused": true,
                "audit": { "actor": "ops", "reason": "   ", "requestId": "req-1" },
            })
        )
        .is_err());
        assert!(validate_semantic_input(
            "overrideMaintenancePolicy",
            &json!({ "definition": { "timezone": "  " }, "audit": audit })
        )
        .is_err());
        assert!(validate_semantic_input("tasks", &json!({ "tags": ["ok", "   "] })).is_err());
        assert!(validate_semantic_input("events", &json!({ "search": " \t " })).is_err());
    }
}
