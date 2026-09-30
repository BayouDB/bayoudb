//! Best-effort raw-event sample writes, independent of metric acknowledgements.

use crate::ClickHouseConfig;
use std::collections::BTreeMap;
use std::sync::Arc;
use uuid::Uuid;

const TABLE: &str = "event_key_samples";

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
    pub tenant_id: String,
    pub scope_kind: SampleScopeKind,
    pub scope_id: Uuid,
    /// The catalog's identity within the scope: `bayou_core::SampleKey::hash`.
    ///
    /// `event_key_samples` is a `ReplacingMergeTree` sorted on this column, so
    /// it decides which rows are *the same combination* and collapse into one.
    /// A value that is not the engine's full 128-bit hash therefore merges
    /// unrelated event identities into one plausible-looking catalog entry —
    /// see the encoding note on [`SampleWriter::write`].
    pub key_hash: u128,
    /// Key path -> JSON-encoded scalar (descriptor scope) or JSON-encoded type
    /// name (unmatched scope): `bayou_core::SampleKey::values`.
    ///
    /// A `BTreeMap` because it arrives as one and the ordering is what makes
    /// the encoded `Map(String, String)` byte-deterministic.
    pub key_values: BTreeMap<String, String>,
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
            .redirect(reqwest::redirect::Policy::none())
            // Sample traffic is sparse enough to outlive ClickHouse's
            // deployment-configurable HTTP keep-alive timeout. Reusing that
            // half-closed socket drops the first best-effort write after idle.
            .pool_max_idle_per_host(0)
            // A timed-out POST may already have committed; never replay it.
            .retry(reqwest::retry::never())
            .build()
            .map_err(|error| SampleWriteError::Client(error.to_string()))?;
        Ok(Self {
            inner: Arc::new(Inner { http, config }),
        })
    }

    /// One acknowledged insert. Callers deliberately do not couple this result
    /// to the producer-facing metric acknowledgement.
    ///
    /// # `key_hash` goes on the wire as a quoted decimal string
    ///
    /// `key_hash` is `UInt128`, and **JSON has no interoperable 128-bit
    /// integer**. Emitting it as a bare JSON number is correct for exactly as
    /// long as every parser between here and the server keeps it in an integer:
    /// anything that routes the number through an IEEE-754 double — which is
    /// what a JSON value *is* in most languages — rounds it silently, and the
    /// result is a valid-looking hash that collides with whatever else rounded
    /// to the same value. Because the hash is the `ReplacingMergeTree` sort
    /// key, that collision does not error; it merges two unrelated event
    /// identities into one catalog entry.
    ///
    /// So the number is never a JSON number. It is decimal text, which
    /// ClickHouse parses into `UInt128` exactly across the full range
    /// (verified against 26.3 with `u128::MAX`), and which is symmetric with
    /// the read path — the catalog selects `toString(key_hash)` and hands the
    /// control plane the same decimal string.
    ///
    /// `input_format_json_read_numbers_as_strings=1` is set on the request
    /// below. It is the server default today and quoted integers parse without
    /// it, so it is a pin rather than a fix: stating it keeps a deployment that
    /// flipped the default from rejecting every sample write.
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
                "tenant_id": row.tenant_id,
                "sample_scope_kind": row.scope_kind.as_str(),
                "sample_scope_id": row.scope_id.to_string(),
                // Decimal text, never a JSON number. See the note above.
                "key_hash": row.key_hash.to_string(),
                "key_values": &row.key_values,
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
                ("input_format_json_read_numbers_as_strings", "1"),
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn row() -> SampleRow {
        SampleRow {
            tenant_id: "default".to_owned(),
            scope_kind: SampleScopeKind::Descriptor,
            scope_id: Uuid::from_u128(1),
            key_hash: 2,
            key_values: BTreeMap::new(),
            sampled_at_millis: 1,
            sample_id: Uuid::from_u128(3),
            payload: "{}".to_owned(),
            expires_at_millis: 2,
        }
    }

    async fn read_headers(stream: &mut tokio::net::TcpStream) {
        let mut request = Vec::new();
        let mut chunk = [0_u8; 512];
        while !request.windows(4).any(|bytes| bytes == b"\r\n\r\n") {
            let read = stream.read(&mut chunk).await.unwrap();
            assert_ne!(read, 0, "client closed before sending request headers");
            request.extend_from_slice(&chunk[..read]);
        }
    }

    #[tokio::test]
    async fn sample_writer_does_not_reuse_idle_connections() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let accepted = Arc::new(AtomicUsize::new(0));
        let server_accepted = accepted.clone();
        let server = tokio::spawn(async move {
            let mut held_connections = Vec::new();
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().await.unwrap();
                server_accepted.fetch_add(1, Ordering::SeqCst);
                read_headers(&mut stream).await;
                stream
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
                    .await
                    .unwrap();
                // Keep each connection open but stop serving it. A pooled
                // client will reuse this unusable socket and time out; a
                // no-idle-pool client establishes the next connection.
                held_connections.push(stream);
            }
            std::future::pending::<()>().await;
        });
        let writer = SampleWriter::new(ClickHouseConfig {
            url: format!("http://{address}"),
            request_timeout: Duration::from_millis(250),
            ..ClickHouseConfig::default()
        })
        .unwrap();

        writer.write(&[row()]).await.unwrap();
        let second = writer.write(&[row()]).await;
        server.abort();

        second.expect("second sample write reused an unusable idle connection");
        assert_eq!(accepted.load(Ordering::SeqCst), 2);
    }
}
