//! Engine control-plane synchronization configuration.

use std::time::Duration;

use reqwest::Url;

pub const ENV_CONTROL_PLANE_URL: &str = "BAYOU_CONTROL_PLANE_URL";
pub const ENV_SYNC_TOKEN: &str = "BAYOU_ENGINE_SYNC_TOKEN";
pub const ENV_VALIDATION_INGEST_TOKEN: &str = "BAYOU_VALIDATION_INGEST_TOKEN";
pub const ENV_TRUSTED_TLS_PROXY: &str = "BAYOU_TRUSTED_TLS_PROXY";
pub const ENV_SAMPLING_ENABLED: &str = "BAYOU_SAMPLING_ENABLED";
const ENV_DEMO_MODE: &str = "BAYOU_DEMO_MODE";
pub const POLL_MIN: Duration = Duration::from_secs(5);
pub const POLL_MAX: Duration = Duration::from_secs(10);

#[derive(Clone)]
pub struct SyncConfig {
    pub snapshot_url: Url,
    pub token: String,
}

impl std::fmt::Debug for SyncConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SyncConfig")
            .field("snapshot_url", &self.snapshot_url)
            .field("token", &"[REDACTED]")
            .finish()
    }
}

#[derive(Debug, thiserror::Error)]
pub enum SyncConfigError {
    #[error("{ENV_CONTROL_PLANE_URL} is required")]
    MissingUrl,
    #[error("{ENV_CONTROL_PLANE_URL} is not a valid URL: {0}")]
    InvalidUrl(#[source] url::ParseError),
    #[error("{ENV_CONTROL_PLANE_URL} must use HTTPS outside loopback development")]
    TlsRequired,
    #[error("{ENV_SYNC_TOKEN} is required and must not be empty")]
    MissingToken,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum ValidationIngestConfigError {
    #[error("{ENV_VALIDATION_INGEST_TOKEN} is required and must not be empty")]
    MissingToken,
}

#[derive(Debug, thiserror::Error)]
pub enum IngressConfigError {
    #[error("{ENV_TRUSTED_TLS_PROXY} must be either true or false")]
    InvalidTrustedTlsProxy,
    #[error(
        "non-loopback ingestion requires {ENV_TRUSTED_TLS_PROXY}=true and TLS termination at a trusted private ingress"
    )]
    TrustedTlsProxyRequired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("{ENV_SAMPLING_ENABLED} must be either true or false")]
pub struct SamplingConfigError;

impl SyncConfig {
    pub fn from_env() -> Result<Self, SyncConfigError> {
        let raw_url =
            std::env::var(ENV_CONTROL_PLANE_URL).map_err(|_| SyncConfigError::MissingUrl)?;
        let base = Url::parse(&raw_url).map_err(SyncConfigError::InvalidUrl)?;
        if base.scheme() != "https" && !is_loopback(&base) {
            return Err(SyncConfigError::TlsRequired);
        }
        let snapshot_url = base
            .join("/api/engine/snapshot")
            .map_err(SyncConfigError::InvalidUrl)?;
        let token = std::env::var(ENV_SYNC_TOKEN)
            .ok()
            .filter(|value| !value.is_empty())
            .ok_or(SyncConfigError::MissingToken)?;
        Ok(Self {
            snapshot_url,
            token,
        })
    }
}

pub fn validation_ingest_token_from_env() -> Result<String, ValidationIngestConfigError> {
    std::env::var(ENV_VALIDATION_INGEST_TOKEN)
        .ok()
        .filter(|value| !value.is_empty())
        .ok_or(ValidationIngestConfigError::MissingToken)
}

/// Whether this engine process may plan raw-event samples.
///
/// Sampling is part of the default authoring experience. Deployments with a
/// stricter data-retention boundary can turn it off explicitly at startup;
/// malformed values fail startup instead of silently choosing a policy.
pub fn sampling_enabled_from_env() -> Result<bool, SamplingConfigError> {
    parse_sampling_enabled(std::env::var(ENV_SAMPLING_ENABLED))
}

fn parse_sampling_enabled(
    value: Result<String, std::env::VarError>,
) -> Result<bool, SamplingConfigError> {
    match value {
        Ok(value) if value.eq_ignore_ascii_case("true") => Ok(true),
        Ok(value) if value.eq_ignore_ascii_case("false") => Ok(false),
        Ok(_) | Err(std::env::VarError::NotUnicode(_)) => Err(SamplingConfigError),
        Err(std::env::VarError::NotPresent) => Ok(true),
    }
}

fn is_loopback(url: &Url) -> bool {
    matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "::1"))
}

pub fn validate_ingress_bind(addr: std::net::SocketAddr) -> Result<(), IngressConfigError> {
    let trusted_tls_proxy = match std::env::var(ENV_TRUSTED_TLS_PROXY) {
        Ok(value) if value.eq_ignore_ascii_case("true") => true,
        Ok(value) if value.eq_ignore_ascii_case("false") || value.is_empty() => false,
        Ok(_) => return Err(IngressConfigError::InvalidTrustedTlsProxy),
        Err(std::env::VarError::NotPresent) => false,
        Err(std::env::VarError::NotUnicode(_)) => {
            return Err(IngressConfigError::InvalidTrustedTlsProxy);
        }
    };
    let demo_mode = matches!(std::env::var(ENV_DEMO_MODE).as_deref(), Ok("1"));
    validate_ingress_bind_with(addr, trusted_tls_proxy, demo_mode)
}

fn validate_ingress_bind_with(
    addr: std::net::SocketAddr,
    trusted_tls_proxy: bool,
    demo_mode: bool,
) -> Result<(), IngressConfigError> {
    if !addr.ip().is_loopback() && !(trusted_tls_proxy || demo_mode) {
        return Err(IngressConfigError::TrustedTlsProxyRequired);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn production_http_is_rejected_but_loopback_http_is_available_for_development() {
        let production = Url::parse("http://control.example.com").unwrap();
        let local = Url::parse("http://127.0.0.1:3000").unwrap();
        assert!(!is_loopback(&production));
        assert!(is_loopback(&local));
    }

    #[test]
    fn demo_mode_does_not_allow_plaintext_remote_control_plane_sync() {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "config::tests::demo_mode_remote_sync_child",
                "--nocapture",
            ])
            .env("BAYOU_DEMO_REMOTE_SYNC_CHILD", "1")
            .env(ENV_DEMO_MODE, "1")
            .env(ENV_CONTROL_PLANE_URL, "http://192.0.2.10:3100")
            .env(ENV_SYNC_TOKEN, "test-sync-token")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "child test failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    fn demo_mode_remote_sync_child() {
        if std::env::var("BAYOU_DEMO_REMOTE_SYNC_CHILD").as_deref() != Ok("1") {
            return;
        }
        assert!(matches!(
            SyncConfig::from_env(),
            Err(SyncConfigError::TlsRequired)
        ));
    }

    #[test]
    fn ingestion_requires_an_explicit_tls_proxy_for_non_loopback_binds() {
        let local = "127.0.0.1:8080".parse().unwrap();
        let public = "0.0.0.0:8080".parse().unwrap();
        assert!(validate_ingress_bind_with(local, false, false).is_ok());
        assert!(matches!(
            validate_ingress_bind_with(public, false, false),
            Err(IngressConfigError::TrustedTlsProxyRequired)
        ));
        assert!(validate_ingress_bind_with(public, true, false).is_ok());
        assert!(validate_ingress_bind_with(public, false, true).is_ok());
    }

    #[test]
    fn debug_output_redacts_the_service_credential() {
        let config = SyncConfig {
            snapshot_url: Url::parse("https://control.example.com/api/engine/snapshot").unwrap(),
            token: "do-not-log-me".to_owned(),
        };
        let rendered = format!("{config:?}");
        assert!(!rendered.contains("do-not-log-me"));
        assert!(rendered.contains("[REDACTED]"));
    }

    #[test]
    fn sampling_defaults_on_and_accepts_only_boolean_values() {
        assert_eq!(
            parse_sampling_enabled(Err(std::env::VarError::NotPresent)),
            Ok(true)
        );
        assert_eq!(parse_sampling_enabled(Ok("TRUE".into())), Ok(true));
        assert_eq!(parse_sampling_enabled(Ok("false".into())), Ok(false));
        assert_eq!(
            parse_sampling_enabled(Ok("0".into())),
            Err(SamplingConfigError)
        );
    }
}
