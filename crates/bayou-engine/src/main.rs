//! The BayouDB ingest server binary.

use std::net::SocketAddr;

use anyhow::Context as _;
use bayou_clickhouse::{ClickHouseConfig, MetricWriter, SchemaCheckError};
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
    let snapshot_client = SnapshotClient::new(sync_config);
    let validation_ingest_token =
        validation_ingest_token_from_env().context("read validation ingestion configuration")?;
    let sampling_enabled = sampling_enabled_from_env().context("read sampling configuration")?;

    let config = ClickHouseConfig::from_env().context("read ClickHouse configuration")?;
    let clickhouse_url = config.url.clone();
    let database = config.database.clone();
    let write_concurrency = config.write_concurrency;
    let writer = MetricWriter::new(config).context("build the ClickHouse writer")?;

    check_schema(&writer).await?;

    let addr: SocketAddr = std::env::var(ENV_ADDR)
        .unwrap_or_else(|_| DEFAULT_ADDR.to_owned())
        .parse()
        .with_context(|| format!("{ENV_ADDR} is not a socket address"))?;

    validate_ingress_bind(addr).context("validate ingestion TLS boundary")?;

    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .with_context(|| format!("bind {addr}"))?;

    let state = EngineState::new(writer)
        .with_validation_ingest_token(validation_ingest_token)
        .with_sampling_enabled(sampling_enabled);
    let snapshot_state = state.snapshot_state();
    tokio::spawn(bayou_engine::poller::run(snapshot_client, snapshot_state));

    tracing::info!(
        %addr,
        clickhouse = %clickhouse_url,
        %database,
        snapshot = %snapshot_url,
        body_limit_bytes = MAX_BODY_BYTES,
        max_in_flight = MAX_IN_FLIGHT_REQUESTS,
        write_concurrency = write_concurrency,
        sampling_enabled,
        "bayou-engine listening"
    );

    axum::serve(listener, router(state))
        .await
        .context("serve")?;
    Ok(())
}

/// Verify at startup that the deployed materialized view builds sketches at the
/// pinned relative accuracy.
///
/// The two failures are treated differently on purpose.
///
/// * **Drift or a missing view is fatal.** A view built at another accuracy
///   silently repoints every sketch it writes, the coarser mapping wins every
///   future merge, and the original values are unrecoverable. Starting anyway
///   would mean corrupting data for as long as the process runs. Refusing to
///   start is the loud failure that condition deserves.
/// * **An unreachable server is not.** "ClickHouse is down right now" is
///   exactly the condition this engine is designed to report to producers
///   rather than hide, and it cannot report anything if it refuses to boot.
///   The check is logged and the engine serves.
async fn check_schema(writer: &MetricWriter) -> anyhow::Result<()> {
    match writer.verify_sketch_accuracy().await {
        Ok(accuracy) => {
            tracing::info!(relative_accuracy = accuracy.as_f64(), "schema verified");
            Ok(())
        }
        Err(SchemaCheckError::Query(e)) => {
            tracing::warn!(
                error = %e,
                "could not verify the deployed schema; starting anyway and reporting write \
                 failures to producers"
            );
            Ok(())
        }
        Err(fatal) => Err(anyhow::Error::new(fatal)
            .context("the deployed ClickHouse schema is not the one this engine writes against")),
    }
}
