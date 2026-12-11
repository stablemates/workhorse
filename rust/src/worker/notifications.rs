//! The `LISTEN workhorse_tasks` connection that wakes idle workers early. All workers on one pool
//! identity share it (`shared::SharedListener`).
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use futures_util::future::BoxFuture;
use futures_util::{FutureExt, StreamExt};
use tokio_postgres::tls::{MakeTlsConnect, TlsConnect};
use tokio_postgres::{AsyncMessage, NoTls, Socket};
use tokio_util::sync::CancellationToken;

const LISTEN: &str = "LISTEN workhorse_tasks";
const UNLISTEN: &str = "UNLISTEN workhorse_tasks";
const RECONNECT_INITIAL: Duration = Duration::from_millis(100);
const RECONNECT_MAXIMUM: Duration = Duration::from_secs(5);
const CLEANUP_TIMEOUT: Duration = Duration::from_secs(1);
/// The `error.type` of a listener connection that closed without an error.
const CONNECTION_CLOSED: &str = "ConnectionClosed";

/// The `error.type` of a driver error, as the `Error` of the SDK names it.
fn postgres_error_type(error: tokio_postgres::Error) -> String {
    crate::Error::from(error).type_name()
}

/// Owns the task that drives the listener's connection, and aborts it when dropped.
///
/// Shutdown can abort the listener while a statement waits. The connection must close with it.
struct Driver(tokio::task::JoinHandle<()>);

impl Drop for Driver {
    fn drop(&mut self) {
        self.0.abort();
    }
}

struct Connected {
    client: tokio_postgres::Client,
    received: tokio::sync::mpsc::UnboundedReceiver<Result<String, String>>,
    driver: Driver,
}

trait Connector: Send + Sync + 'static {
    fn connect(
        &self,
        config: tokio_postgres::Config,
    ) -> BoxFuture<'static, Result<Connected, tokio_postgres::Error>>;
}

struct TlsConnector<T>(T);

impl<T> Connector for TlsConnector<T>
where
    T: MakeTlsConnect<Socket> + Clone + Send + Sync + 'static,
    T::TlsConnect: Send + 'static,
    T::Stream: Send + 'static,
    <T::TlsConnect as TlsConnect<Socket>>::Future: Send,
{
    fn connect(
        &self,
        config: tokio_postgres::Config,
    ) -> BoxFuture<'static, Result<Connected, tokio_postgres::Error>> {
        let tls = self.0.clone();
        async move {
            let (client, mut connection) = config.connect(tls).await?;
            let (sender, received) = tokio::sync::mpsc::unbounded_channel();
            let driver = Driver(tokio::spawn(async move {
                let mut messages =
                    futures_util::stream::poll_fn(move |context| connection.poll_message(context));
                while let Some(message) = messages.next().await {
                    match message {
                        Ok(AsyncMessage::Notification(notification)) => {
                            let _ = sender.send(Ok(notification.payload().to_owned()));
                        }
                        Ok(_) => {}
                        Err(error) => {
                            let _ = sender.send(Err(postgres_error_type(error)));
                            return;
                        }
                    }
                }
                let _ = sender.send(Err(CONNECTION_CLOSED.into()));
            }));
            Ok(Connected { client, received, driver })
        }
        .boxed()
    }
}

/// A caller-supplied TLS connector for the worker's `LISTEN` notification connection.
///
/// Construct one from any `tokio_postgres` TLS connector, such as `tokio_postgres_rustls` or
/// `postgres_native_tls`, and pass it via [`WorkerOptions::listen_tls`](crate::WorkerOptions::listen_tls).
#[derive(Clone)]
pub struct ListenTls {
    connector: Arc<dyn Connector>,
}

impl ListenTls {
    /// Wraps a `tokio_postgres` TLS connector for the notification listener.
    pub fn new<T>(tls: T) -> Self
    where
        T: MakeTlsConnect<Socket> + Clone + Send + Sync + 'static,
        T::TlsConnect: Send + 'static,
        T::Stream: Send + 'static,
        <T::TlsConnect as TlsConnect<Socket>>::Future: Send,
    {
        Self { connector: Arc::new(TlsConnector(tls)) }
    }

    pub(super) fn same_connector(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.connector, &other.connector)
    }
}

impl std::fmt::Debug for ListenTls {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("ListenTls(..)")
    }
}

/// Listens until `stop` fires, and gives each notification payload to `deliver`. After each
/// successful `LISTEN`, and after the loss of a connection that listened, it calls
/// `deliver(None)`, so every subscriber claims once.
///
/// A pool cannot hand out a connection's notification stream, so the listener opens its own
/// connection from `config` using `tls` (or `NoTls` when `None`). It reconnects with a doubling
/// delay after a failure. `stop` also ends a connection or a `LISTEN` that the server never
/// answers, so a stalled server cannot hold the worker's teardown.
pub(super) async fn listen(
    config: tokio_postgres::Config,
    tls: Option<ListenTls>,
    deliver: impl Fn(Option<&str>) + Send + 'static,
    on_listening: impl Fn(bool) + Send + 'static,
    listening: Arc<AtomicBool>,
    stop: CancellationToken,
    log: crate::stdout_log::WorkerLog,
) {
    let connector: Arc<dyn Connector> = tls
        .map_or_else(|| Arc::new(TlsConnector(NoTls)) as Arc<dyn Connector>, |tls| tls.connector);
    let mut delay = RECONNECT_INITIAL;
    while !stop.is_cancelled() {
        let connected = tokio::select! {
            () = stop.cancelled() => return,
            connected = connector.connect(config.clone()) => connected,
        };
        // Each failure keeps only its error type: a record never holds the error text.
        let error = match connected {
            Err(error) => postgres_error_type(error),
            Ok(Connected { client, mut received, driver }) => {
                let listened = tokio::select! {
                    () = stop.cancelled() => {
                        return;
                    }
                    listened = client.batch_execute(LISTEN) => listened,
                };
                let error = match listened {
                    Err(error) => postgres_error_type(error),
                    Ok(()) => {
                        listening.store(true, Ordering::SeqCst);
                        delay = RECONNECT_INITIAL;
                        on_listening(true);
                        deliver(None);
                        loop {
                            tokio::select! {
                                () = stop.cancelled() => break String::new(),
                                message = received.recv() => match message {
                                    Some(Ok(payload)) => deliver(Some(&payload)),
                                    Some(Err(error)) => break error,
                                    None => break CONNECTION_CLOSED.into(),
                                },
                            }
                        }
                    }
                };
                let lost = listening.swap(false, Ordering::SeqCst);
                // A lost subscription wakes every subscriber once, after the flag is clear. So a
                // worker ends the wait that it chose while the subscription was live, and it polls
                // at the polling-only base again.
                if lost && !stop.is_cancelled() {
                    on_listening(false);
                    deliver(None);
                }
                if stop.is_cancelled() {
                    if let Ok(Err(error)) =
                        tokio::time::timeout(CLEANUP_TIMEOUT, client.batch_execute(UNLISTEN)).await
                    {
                        crate::stdout_log::worker_log!(
                            log,
                            warn,
                            _,
                            "task notification listener stopped",
                            error.type = %postgres_error_type(error)
                        );
                    }
                }
                drop(driver);
                error
            }
        };
        if stop.is_cancelled() {
            return;
        }
        crate::stdout_log::worker_log!(
            log,
            warn,
            _,
            "task notification listener stopped",
            error.type = %error
        );
        tokio::select! {
            () = stop.cancelled() => return,
            () = tokio::time::sleep(super::jitter(delay)) => {}
        }
        delay = (delay * 2).min(RECONNECT_MAXIMUM);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worker::tests::{silent_server, CapturedLog};

    /// A diagnostic record holds the error type, never the error text (docs/architecture/
    /// telemetry.md, "Log content limits"). The connection text names the host and the port.
    #[tokio::test]
    async fn a_failed_connection_logs_its_error_type_and_no_error_text() {
        let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = closed.local_addr().unwrap().port();
        drop(closed);
        let mut config = tokio_postgres::Config::new();
        config.host("127.0.0.1").port(port).user("unused").dbname("unused");
        let log = CapturedLog::default();
        let _subscriber = log.install();
        let stop = CancellationToken::new();
        let listener = tokio::spawn(listen(
            config,
            None,
            |_| {},
            |_| {},
            Arc::new(AtomicBool::new(false)),
            stop.clone(),
            crate::stdout_log::WorkerLog::off(),
        ));
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while !log.text().contains("task notification listener stopped") {
            assert!(tokio::time::Instant::now() < deadline, "no listener record");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        stop.cancel();
        listener.await.unwrap();
        let text = log.text();
        assert!(text.contains("error.type=Postgres"), "{text}");
        assert!(!text.contains(" error="), "{text}");
    }

    /// The reconnect delay carries the same ±10% jitter as the other SDKs. So a PostgreSQL restart
    /// does not reconnect a fleet of Rust listeners at the same moment.
    #[test]
    fn the_reconnect_delay_carries_jitter() {
        let mut delay = RECONNECT_INITIAL;
        loop {
            let (low, high) = (delay.mul_f64(0.9), delay.mul_f64(1.1));
            let waits: std::collections::HashSet<Duration> =
                (0..200).map(|_| crate::worker::jitter(delay)).collect();
            for wait in &waits {
                assert!(
                    *wait >= low && *wait <= high,
                    "reconnect delay {delay:?} waited {wait:?}, want {low:?} to {high:?}"
                );
            }
            assert!(waits.len() > 1, "reconnect delay {delay:?} waited one value 200 times");
            if delay == RECONNECT_MAXIMUM {
                break;
            }
            delay = (delay * 2).min(RECONNECT_MAXIMUM);
        }
    }

    /// SM-1028: a server that accepts the connection and never answers cannot hold teardown.
    #[tokio::test]
    async fn stop_ends_a_listener_whose_server_never_answers() {
        let (port, mut accepted) = silent_server();
        let mut config = tokio_postgres::Config::new();
        config.host("127.0.0.1").port(port).user("unused").dbname("unused");
        let stop = CancellationToken::new();
        let listening = Arc::new(AtomicBool::new(false));
        let listener = tokio::spawn(listen(
            config,
            None,
            |_| {},
            |_| {},
            Arc::clone(&listening),
            stop.clone(),
            crate::stdout_log::WorkerLog::off(),
        ));
        tokio::time::timeout(Duration::from_secs(5), accepted.recv())
            .await
            .expect("the listener never connected")
            .expect("the listener connected");
        stop.cancel();
        tokio::time::timeout(Duration::from_millis(500), listener)
            .await
            .expect("the listener waited on a server that never answers")
            .unwrap();
        assert!(!listening.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn custom_listen_tls_connector_is_invoked() {
        use std::sync::atomic::AtomicUsize;

        #[derive(Clone)]
        struct CountingTls(Arc<AtomicUsize>);

        #[derive(Debug)]
        struct TlsRefused;

        impl std::fmt::Display for TlsRefused {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("tls refused by test connector")
            }
        }

        impl std::error::Error for TlsRefused {}

        impl MakeTlsConnect<Socket> for CountingTls {
            type Stream = tokio_postgres::tls::NoTlsStream;
            type TlsConnect = tokio_postgres::tls::NoTls;
            type Error = TlsRefused;

            fn make_tls_connect(&mut self, _domain: &str) -> Result<Self::TlsConnect, Self::Error> {
                self.0.fetch_add(1, Ordering::SeqCst);
                Err(TlsRefused)
            }
        }

        let (port, mut accepted) = silent_server();
        let mut config = tokio_postgres::Config::new();
        config
            .host("127.0.0.1")
            .port(port)
            .user("unused")
            .dbname("unused")
            .ssl_mode(tokio_postgres::config::SslMode::Require);
        let calls = Arc::new(AtomicUsize::new(0));
        let tls = ListenTls::new(CountingTls(Arc::clone(&calls)));
        let stop = CancellationToken::new();
        let listener = tokio::spawn(listen(
            config,
            Some(tls),
            |_| {},
            |_| {},
            Arc::new(AtomicBool::new(false)),
            stop.clone(),
            crate::stdout_log::WorkerLog::off(),
        ));
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while calls.load(Ordering::SeqCst) == 0 {
            assert!(tokio::time::Instant::now() < deadline, "custom TLS connector was not invoked");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        // Dropping accepted / cancelling stop ends the listener cleanly.
        let _ = accepted.try_recv();
        stop.cancel();
        listener.await.unwrap();
        assert!(calls.load(Ordering::SeqCst) >= 1);
    }
}
