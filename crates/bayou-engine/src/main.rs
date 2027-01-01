//! The BayouDB ingest server binary.

use std::net::SocketAddr;

use anyhow::Context as _;
use bayou_engine::{
    DEFAULT_LOG_FILTER, EngineState, MAX_BODY_BYTES, MAX_IN_FLIGHT_REQUESTS, SnapshotClient,
    SyncConfig, router, sampling_enabled_from_env, validate_ingress_bind,
    validation_ingest_token_from_env,
};
use tracing_subscriber::EnvFilter;
use tracing_subscriber::layer::SubscriberExt as _;
use tracing_subscriber::util::SubscriberInitExt as _;

/// Where the server listens. IPv4 by default — the same reasoning as
/// `bayou-clickhouse`'s host default, from the other side.
const DEFAULT_ADDR: &str = "127.0.0.1:8080";
const ENV_ADDR: &str = "BAYOU_ENGINE_ADDR";

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    // Export is opt-in. Setting an OTLP endpoint installs the real OTel metrics
    // layer; RUST_LOG still controls whether the dedicated metric callsites are
    // enabled. The documented deployment sets both explicitly.
    let otel =
        bayou_engine::otel::OtelMetrics::from_env().context("configure OpenTelemetry metrics")?;
    let filter =
        EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new(DEFAULT_LOG_FILTER));
    let subscriber = tracing_subscriber::registry()
        .with(filter)
        .with(tracing_subscriber::fmt::layer());
    if let Some(otel) = otel.as_ref() {
        subscriber.with(otel.layer()).init();
    } else {
        subscriber.init();
    }

    let sync_config = SyncConfig::from_env().context("read engine sync configuration")?;
    let snapshot_url = sync_config.snapshot_url.clone();
    let snapshot_client = match std::env::var("BAYOU_CONTROL_PLANE_CA_FILE") {
        Ok(path) => {
            let pem = std::fs::read(path).context("read control-plane CA bundle")?;
            SnapshotClient::with_ca_bundle(sync_config, &pem)
                .context("configure control-plane CA trust")?
        }
        Err(std::env::VarError::NotPresent) => SnapshotClient::new(sync_config),
        Err(error) => return Err(error).context("read control-plane CA file setting"),
    };
    let validation_ingest_token =
        validation_ingest_token_from_env().context("read validation ingestion configuration")?;
    let sampling_enabled = sampling_enabled_from_env().context("read sampling configuration")?;

    let addr: SocketAddr = std::env::var(ENV_ADDR)
        .unwrap_or_else(|_| DEFAULT_ADDR.to_owned())
        .parse()
        .with_context(|| format!("{ENV_ADDR} is not a socket address"))?;

    validate_ingress_bind(addr).context("validate ingestion TLS boundary")?;

    let grpc_addr: SocketAddr = std::env::var("BAYOU_ENGINE_GRPC_ADDR")
        .unwrap_or_else(|_| "127.0.0.1:9090".into())
        .parse()
        .context("invalid BAYOU_ENGINE_GRPC_ADDR")?;
    validate_ingress_bind(grpc_addr).context("validate gRPC TLS boundary")?;
    // Reserve a fixed port before the OS can allocate it to the other listener.
    let bind = async |address: SocketAddr, protocol: &str| {
        tokio::net::TcpListener::bind(address)
            .await
            .with_context(|| format!("bind {protocol} {address}"))
    };
    let (listener, grpc_listener) = if addr.port() == 0 && grpc_addr.port() != 0 {
        let grpc = bind(grpc_addr, "gRPC").await?;
        (bind(addr, "HTTP").await?, grpc)
    } else {
        (bind(addr, "HTTP").await?, bind(grpc_addr, "gRPC").await?)
    };

    let addr = listener.local_addr().context("read HTTP address")?;
    let grpc_addr = grpc_listener.local_addr().context("read gRPC address")?;

    let write_concurrency: usize = std::env::var("CLICKHOUSE_WRITE_CONCURRENCY")
        .unwrap_or_else(|_| {
            bayou_clickhouse::ClickHouseConfig::default()
                .write_concurrency
                .to_string()
        })
        .parse()
        .context("CLICKHOUSE_WRITE_CONCURRENCY must be a positive integer")?;
    anyhow::ensure!(
        write_concurrency > 0,
        "CLICKHOUSE_WRITE_CONCURRENCY must be positive"
    );
    let state = EngineState::with_write_concurrency(write_concurrency)
        .with_validation_ingest_token(validation_ingest_token)
        .with_sampling_enabled(sampling_enabled);
    let snapshot_state = state.snapshot_state();
    tokio::spawn(bayou_engine::backfill::run(
        snapshot_client.clone(),
        snapshot_state.clone(),
    ));
    tokio::spawn(bayou_engine::poller::run(snapshot_client, snapshot_state));

    if std::env::var("BAYOU_DEMO_MODE").as_deref() == Ok("1") {
        println!("Demo gRPC ingest listening on {grpc_addr}");
    }
    tracing::info!(
        %addr, %grpc_addr,
        snapshot = %snapshot_url,
        body_limit_bytes = MAX_BODY_BYTES,
        max_in_flight = MAX_IN_FLIGHT_REQUESTS,
        write_concurrency,
        sampling_enabled,
        "bayou-engine listening"
    );

    let (shutdown, stop) = tokio::sync::watch::channel(());
    tokio::spawn(async move {
        shutdown_signal().await;
        drop(shutdown);
    });
    serve(
        listener,
        router(state.clone()),
        grpc_listener,
        bayou_engine::grpc::router(state),
        stop,
    )
    .await
}

async fn serve(
    listener: tokio::net::TcpListener,
    http_router: axum::Router,
    grpc_listener: tokio::net::TcpListener,
    grpc_router: axum::Router,
    mut stop: tokio::sync::watch::Receiver<()>,
) -> anyhow::Result<()> {
    let mut grpc_stop = stop.clone();
    let grpc = axum::serve(bayou_engine::grpc::listener(grpc_listener), grpc_router)
        .with_graceful_shutdown(async move {
            let _ = grpc_stop.changed().await;
        });
    let http = axum::serve(listener, http_router).with_graceful_shutdown(async move {
        let _ = stop.changed().await;
    });
    tokio::try_join!(async { http.await }, async { grpc.await }).context("serve ingestion")?;
    Ok(())
}

async fn shutdown_signal() {
    let interrupt = async {
        tokio::signal::ctrl_c()
            .await
            .expect("install Ctrl-C handler");
    };
    #[cfg(unix)]
    let terminate = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("install SIGTERM handler")
            .recv()
            .await;
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        () = interrupt => {},
        () = terminate => {},
    }
    tracing::info!("shutdown requested; draining in-flight HTTP and gRPC requests");
}

#[tokio::test]
async fn shutdown_drains_both_listeners() {
    use axum::{
        extract::Request,
        middleware::{self, Next},
    };
    use bayou_engine::grpc::v1::{PublishRequest, ingest_service_client::IngestServiceClient};
    use std::sync::Arc;
    use tokio::{
        net::TcpListener,
        sync::{Barrier, watch},
    };

    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        let http = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let grpc = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let http_addr = http.local_addr().unwrap();
        let grpc_addr = grpc.local_addr().unwrap();
        let gate = Arc::new(Barrier::new(3));
        let requests = gate.clone();
        let hold = middleware::from_fn(move |request: Request, next: Next| {
            let gate = requests.clone();
            async move {
                gate.wait().await;
                gate.wait().await;
                next.run(request).await
            }
        });
        let state = EngineState::unconfigured();
        let (shutdown, stop) = watch::channel(());
        let server = tokio::spawn(serve(
            http,
            router(state.clone()).layer(hold.clone()),
            grpc,
            bayou_engine::grpc::router(state).layer(hold),
            stop,
        ));
        let mut client = IngestServiceClient::connect(format!("http://{grpc_addr}"))
            .await
            .unwrap();
        let health = tokio::spawn(reqwest::get(format!("http://{http_addr}/health")));
        let publish = tokio::spawn(async move { client.publish(PublishRequest::default()).await });
        gate.wait().await;
        shutdown.send(()).unwrap();
        shutdown.closed().await;
        assert!(!server.is_finished());
        gate.wait().await;
        assert_eq!(health.await.unwrap().unwrap().status(), 200);
        let error = publish.await.unwrap().unwrap_err();
        assert_eq!(error.code(), tonic::Code::Unavailable);
        assert_eq!(error.message(), "snapshot_unavailable");
        server.await.unwrap().unwrap();
        for addr in [http_addr, grpc_addr] {
            assert!(tokio::net::TcpStream::connect(addr).await.is_err());
        }
    })
    .await
    .expect("HTTP and gRPC listeners failed to drain");
}
