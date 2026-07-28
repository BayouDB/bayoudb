//! Optional OpenTelemetry metrics export for the engine.
//!
//! Export is disabled unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set. The standard
//! OTLP environment variable is intentionally the switch: local development
//! keeps the zero-exporter default while deployments can use any OTLP backend.

use std::time::Duration;

use anyhow::Context as _;
use opentelemetry::KeyValue;
use opentelemetry_sdk::Resource;
use opentelemetry_sdk::metrics::{PeriodicReader, SdkMeterProvider};

const ENV_ENDPOINT: &str = "OTEL_EXPORTER_OTLP_ENDPOINT";
const ENV_INTERVAL: &str = "OTEL_METRIC_EXPORT_INTERVAL";
const DEFAULT_INTERVAL_MS: u64 = 10_000;

/// The provider and tracing layer installed when OTLP export is configured.
pub struct OtelMetrics {
    provider: SdkMeterProvider,
}

impl OtelMetrics {
    /// Build an OTLP/HTTP metric exporter from standard OTel environment.
    ///
    /// Returns `None` when no endpoint is configured. Invalid explicit
    /// configuration is fatal rather than silently disabling observability.
    pub fn from_env() -> anyhow::Result<Option<Self>> {
        let Ok(endpoint) = std::env::var(ENV_ENDPOINT) else {
            return Ok(None);
        };
        if endpoint.trim().is_empty() {
            anyhow::bail!("{ENV_ENDPOINT} must not be empty when set");
        }
        let interval_ms = match std::env::var(ENV_INTERVAL) {
            Ok(value) => value
                .parse::<u64>()
                .with_context(|| format!("{ENV_INTERVAL} must be milliseconds"))?,
            Err(std::env::VarError::NotPresent) => DEFAULT_INTERVAL_MS,
            Err(error) => return Err(error).context(format!("read {ENV_INTERVAL}")),
        };
        if interval_ms == 0 {
            anyhow::bail!("{ENV_INTERVAL} must be greater than zero");
        }

        // The exporter reads the standard endpoint variable itself and applies
        // the OTLP/HTTP `/v1/metrics` path semantics. Do not replace this with
        // a builder endpoint override, whose value is an exact signal URL.
        drop(endpoint);
        let exporter = opentelemetry_otlp::MetricExporter::builder()
            .with_http()
            .build()
            .context("build OTLP/HTTP metric exporter")?;
        let reader = PeriodicReader::builder(exporter)
            .with_interval(Duration::from_millis(interval_ms))
            .build();
        let resource = Resource::builder()
            .with_attributes([
                KeyValue::new("service.name", "bayou-engine"),
                KeyValue::new("service.namespace", "bayoudb"),
            ])
            .build();
        let provider = SdkMeterProvider::builder()
            .with_resource(resource)
            .with_reader(reader)
            .build();
        opentelemetry::global::set_meter_provider(provider.clone());
        crate::telemetry::mark_otel_active();
        Ok(Some(Self { provider }))
    }

    /// Flush pending points, primarily for smoke tests and graceful shutdown.
    pub fn force_flush(&self) -> anyhow::Result<()> {
        self.provider
            .force_flush()
            .context("flush OpenTelemetry metrics")
    }

    #[must_use]
    pub fn layer<S>(&self) -> tracing_opentelemetry::MetricsLayer<S, SdkMeterProvider>
    where
        S: tracing::Subscriber + for<'span> tracing_subscriber::registry::LookupSpan<'span>,
    {
        tracing_opentelemetry::MetricsLayer::new(self.provider.clone())
    }
}

impl Drop for OtelMetrics {
    fn drop(&mut self) {
        if let Err(error) = self.provider.shutdown() {
            eprintln!("failed to shut down OpenTelemetry metrics provider: {error}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn constants_use_standard_otel_names() {
        assert_eq!(ENV_ENDPOINT, "OTEL_EXPORTER_OTLP_ENDPOINT");
        assert_eq!(ENV_INTERVAL, "OTEL_METRIC_EXPORT_INTERVAL");
        assert_eq!(DEFAULT_INTERVAL_MS, 10_000);
    }
}
