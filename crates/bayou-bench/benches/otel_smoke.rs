//! Opt-in real Rust SDK -> OTLP smoke producer for the observability runbook.

use std::time::Duration;

use tracing_subscriber::layer::SubscriberExt as _;
use tracing_subscriber::util::SubscriberInitExt as _;

#[tokio::main]
async fn main() {
    if std::env::var_os("BAYOU_RUN_OTEL_SMOKE").is_none() {
        eprintln!(
            "otel_smoke skipped (set BAYOU_RUN_OTEL_SMOKE=1 and OTEL_EXPORTER_OTLP_ENDPOINT)"
        );
        return;
    }
    let otel = bayou_engine::otel::OtelMetrics::from_env()
        .expect("valid OTel configuration")
        .expect("OTEL_EXPORTER_OTLP_ENDPOINT is required");
    tracing_subscriber::registry()
        .with(tracing_subscriber::EnvFilter::new("bayou::metrics=info"))
        .with(tracing_subscriber::fmt::layer())
        .with(otel.layer())
        .init();
    bayou_engine::telemetry::record_unmatched_events(7);
    assert!(bayou_engine::telemetry::enabled());
    tokio::time::sleep(Duration::from_secs(2)).await;
    otel.force_flush().expect("export smoke metric");
    drop(otel);
}
