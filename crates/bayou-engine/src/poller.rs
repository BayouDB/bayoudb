//! Authenticated ETag polling with last-known-good semantics.

use std::time::Duration;

use reqwest::header::{AUTHORIZATION, ETAG, IF_NONE_MATCH};
use reqwest::{Client, StatusCode, Url};

use crate::config::{POLL_MAX, POLL_MIN, SyncConfig};
use crate::snapshot::{
    RuntimeSnapshot, SnapshotBuildError, SnapshotInstallOutcome, SnapshotState, WireSnapshot,
};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
pub const MAX_SNAPSHOT_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PollOutcome {
    NotModified,
    Swapped { version: u64 },
}

#[derive(Clone)]
pub struct SnapshotClient {
    pub(crate) http: Client,
    pub(crate) url: Url,
    pub(crate) authorization: String,
}

impl SnapshotClient {
    #[must_use]
    pub fn new(config: SyncConfig) -> Self {
        Self::build(config, Vec::new())
            .expect("static snapshot HTTP client configuration must be valid")
    }

    /// Extend the default trust roots for private control-plane ingress. TLS
    /// hostname verification remains enabled and redirects remain forbidden.
    pub fn with_ca_bundle(config: SyncConfig, pem: &[u8]) -> anyhow::Result<Self> {
        let certificates = reqwest::Certificate::from_pem_bundle(pem)?;
        anyhow::ensure!(!certificates.is_empty(), "control-plane CA bundle is empty");
        Ok(Self::build(config, certificates)?)
    }

    fn build(
        config: SyncConfig,
        certificates: Vec<reqwest::Certificate>,
    ) -> Result<Self, reqwest::Error> {
        let mut builder = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT);
        for certificate in certificates {
            builder = builder.add_root_certificate(certificate);
        }
        Ok(Self {
            http: builder.build()?,
            url: config.snapshot_url,
            authorization: format!("Bearer {}", config.token),
        })
    }

    pub async fn poll_once(&self, state: &SnapshotState) -> Result<PollOutcome, SnapshotPollError> {
        let current = state.load();
        let current_etag = snapshot_etag(current.version.get());
        let mut response = self
            .http
            .get(self.url.clone())
            .header(AUTHORIZATION, &self.authorization)
            .header(IF_NONE_MATCH, &current_etag)
            .send()
            .await?;

        if response.status() == StatusCode::NOT_MODIFIED {
            let etag = response
                .headers()
                .get(ETAG)
                .and_then(|value| value.to_str().ok())
                .ok_or(SnapshotPollError::MissingEtag)?;
            if etag != current_etag {
                return Err(SnapshotPollError::EtagMismatch {
                    header: etag.to_owned(),
                    body: current.version.get(),
                });
            }
            if let Some(storage) = &current.storage {
                storage.verify().await;
            }
            return Ok(PollOutcome::NotModified);
        }
        if response.status() != StatusCode::OK {
            return Err(SnapshotPollError::HttpStatus(response.status()));
        }

        let etag = response
            .headers()
            .get(ETAG)
            .and_then(|value| value.to_str().ok())
            .ok_or(SnapshotPollError::MissingEtag)?
            .to_owned();
        if response
            .content_length()
            .is_some_and(|length| length > MAX_SNAPSHOT_BYTES as u64)
        {
            return Err(SnapshotPollError::ResponseTooLarge);
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            if bytes.len().saturating_add(chunk.len()) > MAX_SNAPSHOT_BYTES {
                return Err(SnapshotPollError::ResponseTooLarge);
            }
            bytes.extend_from_slice(&chunk);
        }
        let wire: WireSnapshot = serde_json::from_slice(&bytes)?;
        let next = RuntimeSnapshot::try_from(wire)?;
        let expected_etag = snapshot_etag(next.version.get());
        if etag != expected_etag {
            return Err(SnapshotPollError::EtagMismatch {
                header: etag,
                body: next.version.get(),
            });
        }
        if next.version < current.version {
            return Err(SnapshotPollError::OlderSnapshot {
                current: current.version.get(),
                received: next.version.get(),
            });
        }
        if next.version == current.version {
            return Ok(PollOutcome::NotModified);
        }

        let version = next.version.get();
        // Every row has been deserialized and validated before this monotonic
        // pointer replacement. The store rechecks its current version under a
        // narrow install lock so concurrent polls cannot roll it backward.
        match state.install_if_newer(next) {
            SnapshotInstallOutcome::Installed(_) => {
                if let Some(storage) = &state.load().storage {
                    storage.verify().await;
                }
                Ok(PollOutcome::Swapped { version })
            }
            SnapshotInstallOutcome::InvalidStorage => {
                Err(SnapshotPollError::Build(SnapshotBuildError::Storage))
            }
            SnapshotInstallOutcome::Retained { current } if current.get() == version => {
                Ok(PollOutcome::NotModified)
            }
            SnapshotInstallOutcome::Retained { current } => Err(SnapshotPollError::OlderSnapshot {
                current: current.get(),
                received: version,
            }),
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum SnapshotPollError {
    #[error("snapshot transport failed: {0}")]
    Transport(#[from] reqwest::Error),
    #[error("snapshot endpoint returned {0}")]
    HttpStatus(StatusCode),
    #[error("snapshot response is missing ETag")]
    MissingEtag,
    #[error("snapshot response exceeds the {MAX_SNAPSHOT_BYTES}-byte limit")]
    ResponseTooLarge,
    #[error("snapshot ETag {header:?} does not match body version {body}")]
    EtagMismatch { header: String, body: u64 },
    #[error("snapshot JSON is invalid")]
    Json(#[from] serde_json::Error),
    #[error("snapshot cannot be built: {0}")]
    Build(#[from] SnapshotBuildError),
    #[error("snapshot version {received} is older than current version {current}")]
    OlderSnapshot { current: u64, received: u64 },
}

#[must_use]
pub fn jitter_duration<R: rand::Rng + ?Sized>(rng: &mut R) -> Duration {
    rng.random_range(POLL_MIN..=POLL_MAX)
}

pub async fn run(client: SnapshotClient, state: SnapshotState) {
    loop {
        match client.poll_once(&state).await {
            Ok(PollOutcome::Swapped { version }) => {
                tracing::info!(snapshot_version = version, "engine snapshot replaced");
            }
            Ok(PollOutcome::NotModified) => {
                tracing::debug!(
                    snapshot_version = state.load().version.get(),
                    "engine snapshot unchanged"
                );
            }
            Err(error) => {
                // The state is deliberately untouched on every error path.
                tracing::warn!(%error, snapshot_version = state.load().version.get(), "snapshot refresh failed; retaining last-known-good");
            }
        }

        let delay = jitter_duration(&mut rand::rng());
        tokio::time::sleep(delay).await;
    }
}

fn snapshot_etag(version: u64) -> String {
    format!("\"bayou-snapshot-{version}\"")
}

#[cfg(test)]
mod tests {
    use rand::SeedableRng as _;

    use super::*;

    #[test]
    fn an_empty_private_ca_bundle_fails_startup() {
        let config = SyncConfig {
            snapshot_url: Url::parse("https://console.example.com/api/engine/snapshot").unwrap(),
            token: "sync-secret".to_owned(),
        };
        assert!(SnapshotClient::with_ca_bundle(config, b"").is_err());
    }

    #[test]
    fn jitter_stays_inside_the_documented_window_and_varies() {
        let mut rng = rand::rngs::StdRng::seed_from_u64(42);
        let delays: Vec<_> = (0..64).map(|_| jitter_duration(&mut rng)).collect();
        assert!(
            delays
                .iter()
                .all(|delay| *delay >= POLL_MIN && *delay <= POLL_MAX)
        );
        assert!(delays.windows(2).any(|pair| pair[0] != pair[1]));
    }
}
