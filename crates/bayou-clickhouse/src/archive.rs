//! Acknowledged raw event archives. Replay never uses the representative sample table.
use crate::ClickHouseConfig;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize)]
pub struct ArchiveRow {
    pub tenant_id: String,
    pub descriptor_id: Uuid,
    pub event_id: Uuid,
    pub received_at_ms: i64,
    pub expires_at_ms: i64,
    pub payload: String,
}

#[derive(Debug, Deserialize)]
pub struct ArchivedEvent {
    pub event_id: Uuid,
    pub received_at_ms: i64,
    pub payload: String,
}

#[derive(Clone, Debug)]
pub struct ArchiveStore {
    client: reqwest::Client,
    config: ClickHouseConfig,
}

#[derive(Debug, thiserror::Error)]
#[error("archive storage operation failed")]
pub struct ArchiveError;

impl ArchiveStore {
    pub fn new(config: ClickHouseConfig) -> Result<Self, ArchiveError> {
        Ok(Self {
            client: reqwest::Client::builder()
                .timeout(config.request_timeout)
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .build()
                .map_err(|_| ArchiveError)?,
            config,
        })
    }

    fn request(&self, query: &str) -> reqwest::RequestBuilder {
        self.client
            .post(&self.config.url)
            .basic_auth(&self.config.user, Some(&self.config.password))
            .query(&[
                ("database", self.config.database.as_str()),
                ("query", query),
            ])
    }

    /// No automatic retry: a transport failure can follow a committed insert.
    pub async fn write(&self, rows: &[ArchiveRow]) -> Result<(), ArchiveError> {
        // Chunk by encoded bytes as well as count. The caller bounds total retained data.
        let mut body = Vec::new();
        for row in rows {
            let mut encoded = serde_json::to_vec(row).map_err(|_| ArchiveError)?;
            encoded.push(b'\n');
            if !body.is_empty() && body.len() + encoded.len() > 8 * 1024 * 1024 {
                self.insert(std::mem::take(&mut body)).await?;
            }
            body.extend(encoded);
        }
        if !body.is_empty() {
            self.insert(body).await?;
        }
        Ok(())
    }

    async fn insert(&self, body: Vec<u8>) -> Result<(), ArchiveError> {
        let response = self.request("INSERT INTO event_archive (tenant_id, descriptor_id, event_id, received_at_ms, expires_at_ms, payload) FORMAT JSONEachRow")
            .query(&[("async_insert", "1"), ("wait_for_async_insert", "1"), ("wait_end_of_query", "1")])
            .body(body).send().await.map_err(|_| ArchiveError)?;
        if !response.status().is_success()
            || response
                .headers()
                .contains_key("x-clickhouse-exception-code")
        {
            return Err(ArchiveError);
        }
        Ok(())
    }

    /// Keyset pagination groups overlapping descriptor copies BEFORE LIMIT.
    /// Expiration is enforced even when TTL merges have not physically removed rows.
    pub async fn page(
        &self,
        tenant: &str,
        descriptors: &[Uuid],
        from_ms: i64,
        to_ms: i64,
        cursor: (i64, Uuid),
    ) -> Result<Vec<ArchivedEvent>, ArchiveError> {
        let query = "SELECT event_id, received_at_ms, any(payload) AS payload FROM event_archive \
            WHERE tenant_id = {tenant:String} AND descriptor_id IN {descriptors:Array(UUID)} \
            AND received_at_ms >= {from:Int64} AND received_at_ms < {to:Int64} \
            AND expires_at_ms > toUnixTimestamp64Milli(now64(3)) \
            AND (received_at_ms, event_id) > ({cursor_time:Int64}, {cursor_id:UUID}) \
            GROUP BY received_at_ms, event_id ORDER BY received_at_ms, event_id LIMIT 64 \
            SETTINGS max_execution_time=20, max_memory_usage=134217728, max_rows_to_read=10000000, \
            max_bytes_to_read=1073741824, read_overflow_mode='throw', \
            output_format_json_quote_64bit_integers=0 FORMAT JSONEachRow";
        let ids = format!(
            "[{}]",
            descriptors
                .iter()
                .map(|id| format!("'{id}'"))
                .collect::<Vec<_>>()
                .join(",")
        );
        let mut response = self
            .request(query)
            .header(reqwest::header::CONTENT_LENGTH, "0")
            .query(&[
                ("param_tenant", tenant.to_owned()),
                ("param_descriptors", ids),
                ("param_from", from_ms.to_string()),
                ("param_to", to_ms.to_string()),
                ("param_cursor_time", cursor.0.to_string()),
                ("param_cursor_id", cursor.1.to_string()),
                ("wait_end_of_query", "1".to_owned()),
            ])
            .send()
            .await
            .map_err(|_| ArchiveError)?;
        if !response.status().is_success()
            || response
                .headers()
                .contains_key("x-clickhouse-exception-code")
        {
            return Err(ArchiveError);
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| ArchiveError)? {
            if bytes.len() + chunk.len() > 32 * 1024 * 1024 {
                return Err(ArchiveError);
            }
            bytes.extend(chunk);
        }
        bytes
            .split(|byte| *byte == b'\n')
            .filter(|line| !line.is_empty())
            .map(|line| serde_json::from_slice(line).map_err(|_| ArchiveError))
            .collect()
    }
}
