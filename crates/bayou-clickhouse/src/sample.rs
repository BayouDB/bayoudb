//! Best-effort raw-event sample writes, independent of metric acknowledgements.

use crate::ClickHouseConfig;
use std::sync::Arc;
use uuid::Uuid;

const TABLE: &str = "event_samples";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SampleScopeKind {
    Descriptor,
    Unmatched,
}

impl SampleScopeKind {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Descriptor => "descriptor",
            Self::Unmatched => "unmatched",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SampleRow {
    pub scope_kind: SampleScopeKind,
    pub scope_id: Uuid,
    pub sampled_at_millis: i64,
    pub sample_id: Uuid,
    pub payload: String,
    pub expires_at_millis: i64,
}

#[derive(Debug, Clone)]
pub struct SampleWriter {
    inner: Arc<Inner>,
}

#[derive(Debug)]
struct Inner {
    http: reqwest::Client,
    config: ClickHouseConfig,
}

#[derive(Debug, thiserror::Error)]
pub enum SampleWriteError {
    #[error("could not build ClickHouse sample client: {0}")]
    Client(String),
    #[error("could not encode sample row: {0}")]
    Encode(String),
    #[error("sample write transport failure: {0}")]
    Transport(String),
    #[error("ClickHouse rejected sample write with HTTP status {status}")]
    Server { status: u16 },
}

impl SampleWriter {
    pub fn new(config: ClickHouseConfig) -> Result<Self, SampleWriteError> {
        let http = reqwest::Client::builder()
            .timeout(config.request_timeout)
            .build()
            .map_err(|error| SampleWriteError::Client(error.to_string()))?;
        Ok(Self {
            inner: Arc::new(Inner { http, config }),
        })
    }

    /// One acknowledged insert. Callers deliberately do not couple this result
    /// to the producer-facing metric acknowledgement.
    pub async fn write(&self, rows: &[SampleRow]) -> Result<(), SampleWriteError> {
        if rows.is_empty() {
            return Ok(());
        }
        let mut body = String::new();
        for row in rows {
            let timestamp = |millis| {
                chrono::DateTime::from_timestamp_millis(millis)
                    .map(|value| value.format("%Y-%m-%d %H:%M:%S%.3f").to_string())
                    .ok_or_else(|| {
                        SampleWriteError::Encode("sample timestamp is out of range".to_owned())
                    })
            };
            let object = serde_json::json!({
                "sample_scope_kind": row.scope_kind.as_str(),
                "sample_scope_id": row.scope_id.to_string(),
                "sampled_at": timestamp(row.sampled_at_millis)?,
                "sample_id": row.sample_id.to_string(),
                "payload": row.payload,
                "expires_at": timestamp(row.expires_at_millis)?,
            });
            body.push_str(
                &serde_json::to_string(&object)
                    .map_err(|error| SampleWriteError::Encode(error.to_string()))?,
            );
            body.push('\n');
        }
        let statement = format!("INSERT INTO {TABLE} FORMAT JSONEachRow");
        let response = self
            .inner
            .http
            .post(&self.inner.config.url)
            .query(&[
                ("database", self.inner.config.database.as_str()),
                ("async_insert", "1"),
                ("wait_for_async_insert", "1"),
                ("query", statement.as_str()),
            ])
            .basic_auth(&self.inner.config.user, Some(&self.inner.config.password))
            .body(body)
            .send()
            .await
            .map_err(|error| SampleWriteError::Transport(error.to_string()))?;
        if response.status().is_success() {
            return Ok(());
        }
        let status = response.status().as_u16();
        // Never retain the response body: parser diagnostics may echo the raw
        // payload, which samples must not place in logs or client errors.
        Err(SampleWriteError::Server { status })
    }
}
