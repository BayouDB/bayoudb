//! Operational counters, separate from producer delivery receipts.
use crate::ClickHouseConfig;
use serde::Serialize;
use std::sync::Arc;

#[derive(Debug, Clone, Default, Serialize)]
pub struct SummaryRow {
    pub tenant_id: String,
    pub metric_id: String,
    pub minute: i64,
    pub received: u64,
    pub accepted: u64,
    pub rejected: u64,
    pub unmatched: u64,
    pub evaluated: u64,
    pub filter_skipped: u64,
    pub filter_failed: u64,
    pub extraction_failed: u64,
    pub value_missed: u64,
    pub emitted: u64,
}

#[derive(Clone)]
pub struct SummaryWriter(Arc<Inner>);
struct Inner {
    http: reqwest::Client,
    config: ClickHouseConfig,
}
impl SummaryWriter {
    pub fn new(config: ClickHouseConfig) -> Result<Self, reqwest::Error> {
        let http = reqwest::Client::builder()
            .timeout(config.request_timeout)
            .redirect(reqwest::redirect::Policy::none())
            .pool_max_idle_per_host(0)
            .retry(reqwest::retry::never())
            .build()?;
        Ok(Self(Arc::new(Inner { http, config })))
    }
    pub fn same_connection(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
    pub async fn write(&self, rows: &[SummaryRow]) -> Result<(), &'static str> {
        if rows.is_empty() {
            return Ok(());
        }
        let mut body = String::new();
        for row in rows {
            body.push_str(&serde_json::to_string(row).map_err(|_| "counter encoding failed")?);
            body.push('\n');
        }
        let response = self
            .0
            .http
            .post(&self.0.config.url)
            .query(&[
                ("database", self.0.config.database.as_str()),
                ("query", "INSERT INTO ingest_summary FORMAT JSONEachRow"),
                ("async_insert", "1"),
                ("wait_for_async_insert", "1"),
                ("wait_end_of_query", "1"),
            ])
            .basic_auth(&self.0.config.user, Some(&self.0.config.password))
            .body(body)
            .send()
            .await
            .map_err(|_| "counter transport failed")?;
        if response.status().is_success()
            && !response
                .headers()
                .contains_key("x-clickhouse-exception-code")
        {
            Ok(())
        } else {
            Err("counter insert failed")
        }
    }
}
