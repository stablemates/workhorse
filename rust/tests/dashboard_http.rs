//! The dashboard service's HTTP behavior inside a host application.
//!
//! Requests refused before the compatibility check run against a pool whose database is never
//! reached. The rest run in a scratch database, as the other PostgreSQL tests do.
mod support;

use std::convert::Infallible;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use axum::body::{Body, HttpBody};
use axum::routing::get;
use axum::Router;
use serde_json::{json, Value};
use tokio_postgres::NoTls;
use tower::ServiceExt;
use workhorse::dashboard::http::{self, header, Request, StatusCode};
use workhorse::dashboard::http_body_util::BodyExt;
use workhorse::dashboard::{self, Authorization, DashboardOptions, Principal};
use workhorse::policies::{RateLimit, RateLimitPolicyDefinition};
use workhorse::{EnqueueOptions, EnqueueRequest, Queue};

type Pool = deadpool_postgres::Pool;

fn pool(url: &str) -> Pool {
    let manager = deadpool_postgres::Manager::new(url.parse().unwrap(), NoTls);
    Pool::builder(manager).max_size(2).build().unwrap()
}

/// A pool that fails if a request reaches PostgreSQL.
fn unreachable_pool() -> Pool {
    pool("postgresql://nobody@127.0.0.1:1/unreachable?connect_timeout=1")
}

fn principal(actor: &str) -> dashboard::Authorize {
    let actor = actor.to_owned();
    dashboard::authorize(move |_parts| {
        let actor = actor.clone();
        async move { Authorization::Principal(Principal { actor }) }
    })
}

fn options(pool: Pool, actor: &str) -> DashboardOptions<Pool> {
    let mut options = DashboardOptions::new(pool, principal(actor));
    options.environment = "test".into();
    options
}

/// A `meta` extension that reports the actor the service attributed the request to.
fn reporting_meta(options: &mut DashboardOptions<Pool>) {
    let meta = dashboard::procedure(|_input: Value, actor: String| async move {
        Ok(json!({ "environment": "test", "actor": actor }))
    });
    options.procedures.insert("meta".into(), meta);
}

fn request(method: &str, uri: &str, body: Value) -> Request<Body> {
    Request::builder()
        .method(method)
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(serde_json::to_vec(&body).unwrap()))
        .unwrap()
}

fn mutation(uri: &str, origin: &str, body: Value) -> Request<Body> {
    let mut request = request("POST", uri, body);
    request.headers_mut().insert(header::ORIGIN, origin.parse().unwrap());
    request
}

async fn send<S, B>(service: S, request: Request<Body>) -> (StatusCode, String)
where
    S: tower::Service<Request<Body>, Response = http::Response<B>, Error = Infallible>,
    B: HttpBody,
    B::Error: std::fmt::Debug,
{
    let response = service.oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (status, String::from_utf8(bytes.to_vec()).unwrap())
}

async fn send_json<S, B>(service: S, request: Request<Body>) -> (StatusCode, Value)
where
    S: tower::Service<Request<Body>, Response = http::Response<B>, Error = Infallible>,
    B: HttpBody,
    B::Error: std::fmt::Debug,
{
    let (status, body) = send(service, request).await;
    (status, serde_json::from_str(&body).unwrap_or_else(|_| panic!("not JSON: {body}")))
}

fn location<B>(response: &http::Response<B>) -> &str {
    response.headers()[header::LOCATION].to_str().unwrap()
}

/// Procedures that change state, in contract order.
const MUTATIONS: [&str; 19] = [
    "enqueueTest",
    "setSchedulePaused",
    "setQueuePaused",
    "purgeQueue",
    "setQueueTier",
    "setQueueHistory",
    "setWorkerPaused",
    "overrideMaintenancePolicy",
    "revertMaintenancePolicy",
    "overrideRetentionPolicy",
    "revertRetentionPolicy",
    "runTaskNow",
    "cancelTask",
    "signalTask",
    "completeHumanWait",
    "redriveTask",
    "redriveDeadLetters",
    "previewRedriveDeadLetters",
    "cancelTaskGroup",
];

fn audit() -> Value {
    json!({ "actor": "forged", "reason": "incident 42", "requestId": "request-1" })
}

#[tokio::test]
async fn a_nested_service_falls_through_to_the_host_routes() {
    let Some(database) = support::scratch_database("dashboard_http_nest").await else {
        return;
    };
    let dashboard = dashboard::handler(options(pool(database.url()), "operator@example.test"))
        .expect("dashboard service");
    let app = Router::new()
        .route("/health", get(|| async { "host health" }))
        .nest_service("/workhorse", dashboard)
        .fallback(|| async { (StatusCode::NOT_FOUND, "host fallback") });

    let redirect = app.clone().oneshot(request("GET", "/workhorse", Value::Null)).await.unwrap();
    assert_eq!(redirect.status(), StatusCode::FOUND);
    assert_eq!(location(&redirect), "/workhorse/tasks");

    let response =
        app.clone().oneshot(request("GET", "/workhorse/tasks", Value::Null)).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let page = String::from_utf8(response.into_body().collect().await.unwrap().to_bytes().to_vec())
        .expect("the page is UTF-8");
    assert!(page.contains(r#""auditActor":"operator@example.test""#), "{page}");
    assert!(page.contains(r#""basePath":"/workhorse""#), "{page}");
    let version = format!(r#""workhorseVersion":"{}""#, env!("CARGO_PKG_VERSION"));
    assert!(page.contains(&version), "{page}");

    let asset = page
        .split('"')
        .find_map(|part| part.strip_prefix("./assets/").filter(|name| name.ends_with(".js")))
        .map(|name| format!("/workhorse/assets/{name}"))
        .expect("the shell names a script asset");
    let response = app.clone().oneshot(request("GET", &asset, Value::Null)).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CONTENT_TYPE], "text/javascript; charset=utf-8");
    assert_eq!(response.headers()[header::CACHE_CONTROL], "public, max-age=31536000, immutable");

    let (status, body) =
        send(app.clone(), request("POST", "/workhorse/rpc/dashboard/meta", json!({}))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body.contains(r#""environment":"test""#), "{body}");

    assert_eq!(send(app.clone(), request("GET", "/health", Value::Null)).await.1, "host health");
    let (status, body) = send(app.clone(), request("GET", "/elsewhere", Value::Null)).await;
    assert_eq!((status, body.as_str()), (StatusCode::NOT_FOUND, "host fallback"));
    let (status, body) = send(app, request("GET", "/workhorsex", Value::Null)).await;
    assert_eq!((status, body.as_str()), (StatusCode::NOT_FOUND, "host fallback"));
}

#[tokio::test]
async fn a_root_mount_redirects_to_its_tasks_page() {
    let Some(database) = support::scratch_database("dashboard_http_root").await else {
        return;
    };
    let mut options = options(pool(database.url()), "operator@example.test");
    options.path = "/".into();
    let dashboard = dashboard::handler(options).unwrap();
    let response = dashboard.oneshot(request("GET", "https://example.test/", Value::Null)).await;
    let response = response.unwrap();
    assert_eq!(response.status(), StatusCode::FOUND);
    assert_eq!(location(&response), "/tasks");
}

#[tokio::test]
async fn authorization_runs_before_dispatch() {
    let unauthenticated = dashboard::authorize(|_parts| async { Authorization::Unauthenticated });
    let dashboard =
        dashboard::handler(DashboardOptions::new(unreachable_pool(), unauthenticated)).unwrap();
    let uri = "https://example.test/workhorse/rpc/dashboard/meta";
    let (status, body) = send_json(dashboard, request("POST", uri, json!({}))).await;
    assert_eq!((status, body), (StatusCode::UNAUTHORIZED, json!({ "error": "Unauthorized" })));

    let sign_in = dashboard::authorize(|_parts| async {
        let mut response = dashboard::Response::default();
        *response.status_mut() = StatusCode::SEE_OTHER;
        response.headers_mut().insert(header::LOCATION, "/sign-in".parse().unwrap());
        Authorization::Response(response)
    });
    let dashboard = dashboard::handler(DashboardOptions::new(unreachable_pool(), sign_in)).unwrap();
    let response =
        dashboard.oneshot(request("GET", "https://example.test/workhorse", Value::Null)).await;
    let response = response.unwrap();
    assert_eq!(response.status(), StatusCode::SEE_OTHER);
    assert_eq!(response.headers()[header::LOCATION], "/sign-in");
}

#[tokio::test]
async fn a_foreign_host_is_refused_before_authorization() {
    let authorized = Arc::new(AtomicUsize::new(0));
    let counter = authorized.clone();
    let authorize = dashboard::authorize(move |_parts| {
        counter.fetch_add(1, Ordering::SeqCst);
        async { Authorization::Unauthenticated }
    });
    let mut options = DashboardOptions::new(unreachable_pool(), authorize);
    options.allowed_hosts = vec!["127.0.0.1:4100".into(), "Dashboard.Example:80".into()];
    let dashboard = dashboard::handler(options).unwrap();

    let uri = "http://rebound.example:4100/workhorse/rpc/dashboard/queues";
    let (status, body) = send_json(dashboard.clone(), request("POST", uri, json!({}))).await;
    assert_eq!(status, StatusCode::MISDIRECTED_REQUEST);
    assert_eq!(body, json!({ "error": "Misdirected Request" }));
    assert_eq!(authorized.load(Ordering::SeqCst), 0);

    // A request without an absolute URI names its host in the Host header.
    let mut relative = request("GET", "/workhorse", Value::Null);
    relative.headers_mut().insert(header::HOST, "rebound.example".parse().unwrap());
    assert_eq!(send(dashboard.clone(), relative).await.0, StatusCode::MISDIRECTED_REQUEST);
    assert_eq!(authorized.load(Ordering::SeqCst), 0);

    for target in [
        "http://127.0.0.1:4100/workhorse",
        "http://DASHBOARD.example/workhorse",
        "http://dashboard.example:80/workhorse",
    ] {
        let status = send(dashboard.clone(), request("GET", target, Value::Null)).await.0;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{target}");
    }
    let mut listed = request("GET", "/workhorse", Value::Null);
    listed.headers_mut().insert(header::HOST, "127.0.0.1:4100".parse().unwrap());
    assert_eq!(send(dashboard, listed).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(authorized.load(Ordering::SeqCst), 4);
}

#[test]
fn an_allowed_host_must_be_a_bare_host() {
    for entry in ["http://127.0.0.1:4100/", "user@example.test", "example.test/path", ""] {
        let mut options = DashboardOptions::new(unreachable_pool(), principal("operator"));
        options.allowed_hosts = vec![entry.into()];
        let error = dashboard::handler(options).err().expect("a rejected allowed host");
        assert!(error.to_string().contains("host"), "{entry:?}: {error}");
    }
}

#[tokio::test]
async fn a_mutation_requires_the_same_origin() {
    let Some(database) = support::scratch_database("dashboard_http_origin").await else {
        return;
    };
    let dashboard = dashboard::handler(options(pool(database.url()), "operator")).unwrap();
    let uri = "https://example.test/workhorse/rpc/dashboard/purgeQueue";
    let input = json!({ "json": { "queue": "default", "audit": audit() } });
    for origin in ["https://attacker.test", "http://example.test"] {
        let request = mutation(uri, origin, input.clone());
        let (status, body) = send_json(dashboard.clone(), request).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{origin}");
        assert_eq!(body, json!({ "error": "A same-origin mutation request is required" }));
    }
    let mut doubled = mutation(uri, "https://example.test", input.clone());
    doubled.headers_mut().append(header::ORIGIN, "https://attacker.test".parse().unwrap());
    let (status, _) = send_json(dashboard.clone(), doubled).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a mutation with two Origin headers");
    let (status, _) = send_json(dashboard, request("POST", uri, input)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a mutation without an Origin header");
}

/// A host CORS policy with credentials would let a foreign page read these responses.
#[tokio::test]
async fn a_page_an_asset_or_a_read_requires_the_same_origin_when_it_names_one() {
    let Some(database) = support::scratch_database("dashboard_http_read_origin").await else {
        return;
    };
    let mut options = options(pool(database.url()), "operator");
    reporting_meta(&mut options);
    let dashboard = dashboard::handler(options).unwrap();
    let refusal = json!({ "error": "A same-origin request is required" });
    let base = "https://example.test/workhorse";
    for origin in ["https://attacker.test", "null", "not a url", ""] {
        for path in ["", "/tasks", "/assets/index.js"] {
            let mut request = request("GET", &format!("{base}{path}"), Value::Null);
            request.headers_mut().insert(header::ORIGIN, origin.parse().unwrap());
            let (status, body) = send_json(dashboard.clone(), request).await;
            assert_eq!((status, body), (StatusCode::FORBIDDEN, refusal.clone()), "{path} {origin}");
        }
        let read = mutation(&format!("{base}/rpc/dashboard/meta"), origin, json!({}));
        let (status, body) = send_json(dashboard.clone(), read).await;
        assert_eq!((status, body), (StatusCode::FORBIDDEN, refusal.clone()), "meta {origin}");
    }

    // Letter case and a default port do not change an origin, but a path or a user does.
    for (origin, want) in [
        ("https://example.test", StatusCode::OK),
        ("HTTPS://example.test", StatusCode::OK),
        ("https://example.test/", StatusCode::FORBIDDEN),
        ("https://user@example.test", StatusCode::FORBIDDEN),
    ] {
        let mut request = request("GET", &format!("{base}/tasks"), Value::Null);
        request.headers_mut().insert(header::HOST, "EXAMPLE.test:443".parse().unwrap());
        request.headers_mut().insert(header::ORIGIN, origin.parse().unwrap());
        let (status, _) = send(dashboard.clone(), request).await;
        assert_eq!(status, want, "{origin}");
    }

    // Two Origin headers name no single origin, so a foreign second value cannot hide.
    for (method, path) in [("GET", "/tasks"), ("POST", "/rpc/dashboard/meta")] {
        let mut request = request(method, &format!("{base}{path}"), json!({}));
        request.headers_mut().append(header::ORIGIN, "https://example.test".parse().unwrap());
        request.headers_mut().append(header::ORIGIN, "https://attacker.test".parse().unwrap());
        let (status, _) = send(dashboard.clone(), request).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{path} with two Origin headers");
    }

    // A navigation sends no Origin, and a same-origin fetch names this origin.
    for origin in [None, Some("https://example.test")] {
        let send_with = |method: &str, path: &str| {
            let mut request = request(method, &format!("{base}{path}"), json!({}));
            if let Some(origin) = origin {
                request.headers_mut().insert(header::ORIGIN, origin.parse().unwrap());
            }
            request
        };
        let (status, _) = send(dashboard.clone(), send_with("GET", "")).await;
        assert_eq!(status, StatusCode::FOUND, "{origin:?}");
        let (status, _) = send(dashboard.clone(), send_with("GET", "/tasks")).await;
        assert_eq!(status, StatusCode::OK, "{origin:?}");
        let read = send_with("POST", "/rpc/dashboard/meta");
        let (status, body) = send_json(dashboard.clone(), read).await;
        assert_eq!(status, StatusCode::OK, "{origin:?}");
        assert_eq!(body["json"]["environment"], "test");
    }
}

#[tokio::test]
async fn an_unconfigured_optional_procedure_is_forbidden() {
    let Some(database) = support::scratch_database("dashboard_http_optional").await else {
        return;
    };
    let dashboard = dashboard::handler(options(pool(database.url()), "operator")).unwrap();
    for procedure in ["enqueueTest", "setSchedulePaused"] {
        let uri = format!("https://example.test/workhorse/rpc/dashboard/{procedure}");
        let request = mutation(&uri, "https://example.test", json!({}));
        let (status, body) = send_json(dashboard.clone(), request).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{procedure}");
        assert_eq!(body["json"]["code"], "FORBIDDEN", "{procedure}");
        let message = format!("This dashboard host does not provide the {procedure} action");
        assert_eq!(body["json"]["message"], message, "{procedure}");
    }
    let uri = "https://example.test/workhorse/rpc/dashboard/unknown";
    let (status, body) = send_json(dashboard, request("POST", uri, json!({}))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["json"]["message"], "Procedure not found");
}

#[tokio::test]
async fn the_audit_actor_comes_from_the_principal_never_the_browser() {
    let Some(database) = support::scratch_database("dashboard_http_audit").await else {
        return;
    };
    let uri = "https://example.test/workhorse/rpc/dashboard/meta";

    // The authenticated principal names the actor.
    let mut principal_options = options(pool(database.url()), "operator@example.test");
    reporting_meta(&mut principal_options);
    let dashboard = dashboard::handler(principal_options).unwrap();
    let (status, body) = send_json(dashboard.clone(), request("POST", uri, json!({}))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["json"]["actor"], "operator@example.test");
    let (_, page) =
        send(dashboard, request("GET", "https://example.test/workhorse/tasks", Value::Null)).await;
    assert!(page.contains(r#""auditActor":"operator@example.test""#), "{page}");

    // The service overwrites the actor a browser sends with the principal's.
    let dashboard =
        dashboard::handler(options(pool(database.url()), "operator@example.test")).unwrap();
    let queue = Queue::new(pool(database.url()), "audited");
    queue.enqueue("audit.probe", &json!({}), EnqueueOptions::default()).await.unwrap();
    let purge = "https://example.test/workhorse/rpc/dashboard/setQueuePaused";
    let input = json!({ "json": { "queue": "audited", "paused": true, "audit": audit() } });
    let request = mutation(purge, "https://example.test", input);
    let (status, body) = send_json(dashboard, request).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let client = database.connect().await;
    let actor: String = client
        .query_one(
            "SELECT updated_by FROM workhorse.queue_control WHERE queue_name = 'audited'",
            &[],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(actor, "operator@example.test");

    // A principal without an actor cannot attribute a control action, so it is refused.
    let dashboard = dashboard::handler(options(pool(database.url()), "")).unwrap();
    let input = json!({ "json": { "queue": "audited", "paused": false, "audit": audit() } });
    let request = mutation(purge, "https://example.test", input);
    let (status, body) = send_json(dashboard, request).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["json"]["code"], "BAD_REQUEST");
    assert_eq!(body["json"]["message"], "actor must contain between 1 and 200 characters");
}

#[tokio::test]
async fn a_tier_switch_records_the_principal_and_reports_a_refusal() {
    let Some(database) = support::scratch_database("dashboard_http_tier").await else {
        return;
    };
    let dashboard =
        dashboard::handler(options(pool(database.url()), "operator@example.test")).unwrap();
    let call = |procedure: &str, input: Value| {
        let uri = format!("https://example.test/workhorse/rpc/dashboard/{procedure}");
        mutation(&uri, "https://example.test", json!({ "json": input }))
    };

    // The switch records the principal as the actor, never the actor the browser sends.
    let input = json!({ "queue": "tiered", "tier": "fast", "audit": audit() });
    let (status, body) = send_json(dashboard.clone(), call("setQueueTier", input)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["json"], json!({ "status": "set", "tier": "fast" }));
    let client = database.connect().await;
    let row = client
        .query_one(
            "SELECT tier, updated_by, reason FROM workhorse.queue_control \
             WHERE queue_name = 'tiered'",
            &[],
        )
        .await
        .unwrap();
    assert_eq!(row.get::<_, String>("tier"), "fast");
    assert_eq!(row.get::<_, String>("updated_by"), "operator@example.test");
    assert_eq!(row.get::<_, String>("reason"), "incident 42");

    // An omitted history setting keeps its value.
    let input = json!({ "queue": "tiered", "recordClaims": true, "audit": audit() });
    let (status, body) = send_json(dashboard.clone(), call("setQueueHistory", input)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["json"], json!({ "recordAttempts": false, "recordClaims": true }));

    // A rate-limit policy refuses a fast switch, and the queue stays on the full tier.
    let rate = RateLimit { limit: 1, interval_ms: 60_000, burst: 1 };
    let policy = RateLimitPolicyDefinition::new("limited", rate);
    let queue = Queue::new(pool(database.url()), "limited");
    queue.sync_rate_limit_policies("dashboard-tier", &[policy], true).await.unwrap();
    let input = json!({ "queue": "limited", "tier": "fast", "audit": audit() });
    let (status, body) = send_json(dashboard.clone(), call("setQueueTier", input)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["json"], json!({ "status": "rate_limit_policy", "tier": null }));
    let tier = client
        .query_opt("SELECT tier FROM workhorse.queue_control WHERE queue_name = 'limited'", &[])
        .await
        .unwrap()
        .map(|row| row.get::<_, String>(0));
    assert_ne!(tier.as_deref(), Some("fast"));

    // The request schema refuses a tier that does not exist.
    let input = json!({ "queue": "tiered", "tier": "medium", "audit": audit() });
    let (status, body) = send_json(dashboard, call("setQueueTier", input)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
}

#[tokio::test]
async fn roles_restrict_controls_before_dispatch() {
    let Some(database) = support::scratch_database("dashboard_roles").await else {
        return;
    };
    let mut invalid = options(pool(database.url()), "operator");
    invalid.admin_actors = Some(vec![" \t".into()]);
    assert!(dashboard::handler(invalid).is_err());
    for capped in [false, true] {
        let mut config = options(pool(database.url()), "operator");
        config.read_only = capped;
        config.admin_actors = Some(if capped { vec!["operator".into()] } else { vec![] });
        for name in ["custom", "enqueueTest"] {
            config.procedures.insert(
                name.into(),
                dashboard::procedure(|_, _| async { panic!("unexpected dispatch") }),
            );
        }
        let service = dashboard::handler(config).unwrap();
        let (_, page) =
            send(service.clone(), request("GET", "/workhorse/tasks", Value::Null)).await;
        assert!(page.contains(r#""demoTools":false"#));
        for (name, expected) in
            [("custom", StatusCode::NOT_FOUND), ("enqueueTest", StatusCode::FORBIDDEN)]
        {
            let uri = format!("https://example.test/workhorse/rpc/dashboard/{name}");
            let (status, _) =
                send(service.clone(), mutation(&uri, "https://example.test", json!({}))).await;
            assert_eq!(status, expected);
        }
    }
}

#[tokio::test]
async fn a_read_only_dashboard_reads_and_refuses_every_mutation() {
    let Some(database) = support::scratch_database("dashboard_http_read_only").await else {
        return;
    };
    let mut read_only = options(pool(database.url()), "operator");
    read_only.read_only = true;
    let dashboard = dashboard::handler(read_only).unwrap();

    let queues = "https://example.test/workhorse/rpc/dashboard/queues";
    let (status, body) = send_json(dashboard.clone(), request("POST", queues, json!({}))).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    for procedure in MUTATIONS {
        assert!(dashboard::PROCEDURES.contains(&procedure), "{procedure}");
        let uri = format!("https://example.test/workhorse/rpc/dashboard/{procedure}");
        let request = mutation(&uri, "https://example.test", json!({}));
        let (status, body) = send_json(dashboard.clone(), request).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{procedure}");
        assert_eq!(body["json"]["message"], "This dashboard is read-only", "{procedure}");
    }
}

#[tokio::test]
async fn a_task_cursor_round_trips_without_losing_precision() {
    let Some(database) = support::scratch_database("dashboard_http_cursor").await else {
        return;
    };
    let queue = Queue::new(pool(database.url()), "cursor");
    let requests = (0..26)
        .map(|index| EnqueueRequest::new("cursor.page", json!({ "index": index })))
        .collect();
    queue.enqueue_many(requests).await.unwrap();
    let dashboard = dashboard::handler(options(pool(database.url()), "operator")).unwrap();
    let uri = "https://example.test/workhorse/rpc/dashboard/tasksCursor";

    let first = json!({ "json": { "pageSize": 25 } });
    let (status, page) = send_json(dashboard.clone(), request("POST", uri, first)).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    let cursor = page["json"]["nextCursor"].clone();
    let updated_at = cursor["updatedAt"].as_str().expect("a cursor timestamp").to_owned();
    assert!(updated_at.split('.').nth(1).is_some_and(|fraction| fraction.len() == 7), "{cursor}");

    let second = json!({ "json": { "pageSize": 25, "cursor": cursor } });
    let (status, next) = send_json(dashboard, request("POST", uri, second)).await;
    assert_eq!(status, StatusCode::OK, "{next}");
    let ids = |page: &Value| -> Vec<String> {
        let items = page["json"]["tasks"].as_array().expect("a page of tasks");
        items.iter().map(|item| item["id"].as_str().unwrap().to_owned()).collect()
    };
    let mut seen = ids(&page);
    seen.extend(ids(&next));
    seen.sort();
    seen.dedup();
    assert_eq!(seen.len(), 26, "the second page repeated or skipped a task");
}

/// A body that the host cannot read gets a fixed message. The text of the body source's error can
/// name a path or an address, so it stays in the log. The size limit keeps its own message.
#[tokio::test]
async fn a_body_that_cannot_be_read_gets_a_fixed_message() {
    let Some(database) = support::scratch_database("dashboard_http_body_error").await else {
        return;
    };
    let mut options = options(pool(database.url()), "operator");
    reporting_meta(&mut options);
    let dashboard = dashboard::handler(options).unwrap();
    let uri = "https://example.test/workhorse/rpc/dashboard/meta";

    let marker = "body-source-marker /srv/private/decoder.rs:42";
    let chunks: Vec<Result<&'static [u8], std::io::Error>> =
        vec![Ok(b"{\"json\":".as_slice()), Err(std::io::Error::other(marker))];
    let failing = Request::builder()
        .method("POST")
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from_stream(futures_util::stream::iter(chunks)))
        .unwrap();
    let (status, body) = send(dashboard.clone(), failing).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(!body.contains("body-source-marker"), "{body}");
    assert_eq!(
        serde_json::from_str::<Value>(&body).unwrap(),
        json!({ "json": {
            "defined": false,
            "code": "BAD_REQUEST",
            "status": 400,
            "message": "Malformed request. Ensure the request body is properly formatted and the 'Content-Type' header is set correctly.",
        } })
    );

    let large = Request::builder()
        .method("POST")
        .uri(uri)
        .body(Body::from(vec![b' '; (2 << 20) + 1]))
        .unwrap();
    let (status, body) = send_json(dashboard.clone(), large).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["json"]["message"], "length limit exceeded");

    let malformed = Request::builder().method("POST").uri(uri).body(Body::from("{")).unwrap();
    let (status, body) = send_json(dashboard, malformed).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(body["json"]["message"].as_str().unwrap().starts_with("Malformed request."), "{body}");
}

/// A procedure error that is not a deliberate `RpcError` gets the fixed 500 answer, because its
/// text can name a path or an address.
#[tokio::test]
async fn an_unexpected_procedure_error_gets_the_fixed_500_answer() {
    let Some(database) = support::scratch_database("dashboard_http_procedure_error").await else {
        return;
    };
    let mut options = options(pool(database.url()), "operator");
    let failing = dashboard::procedure(|_input: Value, _actor: String| async move {
        let error =
            <serde_json::Error as serde::de::Error>::custom("procedure-marker db.internal:5432");
        Err(dashboard::ProcedureError::Client(workhorse::Error::Json(error)))
    });
    options.procedures.insert("meta".into(), failing);
    let dashboard = dashboard::handler(options).unwrap();
    let uri = "https://example.test/workhorse/rpc/dashboard/meta";
    let (status, body) = send(dashboard, request("POST", uri, json!({}))).await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert!(!body.contains("procedure-marker"), "{body}");
    assert_eq!(
        serde_json::from_str::<Value>(&body).unwrap(),
        json!({ "json": {
            "defined": false,
            "code": "INTERNAL_SERVER_ERROR",
            "status": 500,
            "message": "Internal server error",
        } })
    );
}

#[derive(Clone, Default)]
struct CapturedLog(Arc<std::sync::Mutex<Vec<u8>>>);

impl std::io::Write for CapturedLog {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// The TypeScript dashboard calls the queue, which writes one record for each cancel, signal, and
/// human wait. The Rust dashboard runs the statements itself, so it writes the same records.
#[tokio::test]
async fn a_dashboard_cancel_signal_and_human_wait_write_the_queue_records() {
    let Some(database) = support::scratch_database("dashboard_http_records").await else {
        return;
    };
    let log = CapturedLog::default();
    let _subscriber = tracing::subscriber::set_default({
        let log = log.clone();
        tracing_subscriber::fmt()
            .with_max_level(tracing::Level::INFO)
            .with_ansi(false)
            .with_writer(move || log.clone())
            .finish()
    });
    let dashboard = dashboard::handler(options(pool(database.url()), "operator")).unwrap();
    let missing = "00000000-0000-4000-8000-00000000dead";
    let base = "https://example.test/workhorse/rpc/dashboard";
    for (procedure, input) in [
        ("cancelTask", json!({ "id": missing, "audit": audit() })),
        (
            "signalTask",
            json!({ "id": missing, "name": "approval", "payload": { "secret": "never-log-this" },
                    "idempotencyKey": "key-1", "audit": audit() }),
        ),
        (
            "completeHumanWait",
            json!({ "id": missing, "name": "review", "result": { "secret": "never-log-this" },
                    "idempotencyKey": "key-2", "audit": audit() }),
        ),
    ] {
        let request = mutation(
            &format!("{base}/{procedure}"),
            "https://example.test",
            json!({ "json": input }),
        );
        let (status, body) = send_json(dashboard.clone(), request).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{procedure}: {body}");
    }

    let text = String::from_utf8_lossy(&log.0.lock().unwrap()).into_owned();
    for (event, fields) in [
        (
            "workhorse.task.cancellation_processed",
            [
                format!("workhorse.task.id={missing}"),
                "workhorse.task.state=\"not_found\"".to_owned(),
                "workhorse.operation.status=\"not_found\"".to_owned(),
            ],
        ),
        (
            "workhorse.task.signal_processed",
            [
                format!("workhorse.task.id={missing}"),
                "workhorse.signal.name=\"approval\"".to_owned(),
                "workhorse.signal.status=\"not_found\"".to_owned(),
            ],
        ),
        (
            "workhorse.task.human_wait_processed",
            [
                format!("workhorse.task.id={missing}"),
                "workhorse.human_wait.name=\"review\"".to_owned(),
                "workhorse.human_wait.status=\"not_found\"".to_owned(),
            ],
        ),
    ] {
        let marker = format!("event.name=\"{event}\"");
        let lines: Vec<_> = text.lines().filter(|line| line.contains(&marker)).collect();
        assert_eq!(lines.len(), 1, "{event}: {text}");
        assert!(lines[0].contains(" INFO "), "{}", lines[0]);
        for field in fields {
            assert!(lines[0].contains(&field), "{field} in {}", lines[0]);
        }
    }
    assert!(!text.contains("never-log-this"), "{text}");
}

#[tokio::test]
async fn method_not_allowed_sets_allow_post_and_uppercase_scheme_matches_allowed_host() {
    let Some(database) = support::scratch_database("dashboard_http_parity").await else { return };
    let mut opts = options(pool(database.url()), "operator");
    opts.allowed_hosts = vec!["example.test".into()];
    let dashboard = dashboard::handler(opts).unwrap();

    // 405 Method Not Allowed includes Allow: POST and uppercase URI scheme matches allowed_hosts.
    let get_rpc = Request::builder()
        .method("GET")
        .uri("HTTPS://example.test:443/workhorse/rpc/dashboard/meta")
        .body(Body::empty())
        .unwrap();
    let response = dashboard.clone().oneshot(get_rpc).await.unwrap();
    assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(response.headers().get(header::ALLOW).and_then(|v| v.to_str().ok()), Some("POST"));

    // Warm the health cache with one `queues` read, then poison `workhorse.queue_health_v1` so any
    // uncached fallback inside PostgreSQL fails with 500. Nearby `queues`, `settings`, and `system`
    // calls must succeed from the cached snapshot within its TTL.
    let warm =
        request("POST", "HTTPS://example.test:443/workhorse/rpc/dashboard/queues", json!({}));
    let (status, payload) = send_json(dashboard.clone(), warm).await;
    assert_eq!(status, StatusCode::OK, "warm queues: {payload}");

    database
        .connect()
        .await
        .batch_execute(
            "CREATE OR REPLACE FUNCTION workhorse.queue_health_v1(\
                 p_rejected_since timestamptz DEFAULT clock_timestamp() - interval '1 day'\
             ) RETURNS jsonb LANGUAGE plpgsql AS $$ \
             BEGIN RAISE EXCEPTION 'queue_health_v1 must not be called while cache is warm'; END; $$;",
        )
        .await
        .unwrap();

    for (procedure, body) in [
        ("queues", json!({})),
        ("settings", json!({})),
        ("system", json!({ "json": { "window": "1h" } })),
    ] {
        let req = request(
            "POST",
            &format!("HTTPS://example.test:443/workhorse/rpc/dashboard/{procedure}"),
            body,
        );
        let (status, payload) = send_json(dashboard.clone(), req).await;
        assert_eq!(status, StatusCode::OK, "{procedure}: {payload}");
        assert!(payload.get("json").is_some(), "{procedure}: {payload}");
    }
}
