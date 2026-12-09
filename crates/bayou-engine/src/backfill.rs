//! Creation-only replay. Claimed jobs are never retried after an ambiguous write.
use crate::{
    batch::Batch,
    poller::SnapshotClient,
    snapshot::{RuntimeSnapshot, SnapshotState, WireSnapshot},
    storage::RuntimeStorage,
};
use bayou_clickhouse::{ArchivedEvent, AsyncInsertMode};
use bayou_core::MetricRow;
use serde::Deserialize;
use serde_json::json;
use std::{sync::Arc, time::Duration};
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Job {
    id: Uuid,
    claim_token: Uuid,
    from_ms: i64,
    to_ms: i64,
    snapshot: serde_json::Value,
}
#[derive(Default)]
struct Progress {
    scanned: usize,
    committed: usize,
}

impl SnapshotClient {
    async fn job_command(&self, body: serde_json::Value) -> Result<Vec<u8>, &'static str> {
        let url = self.url.join("backfills").map_err(|_| "invalid_job")?;
        let mut response = self
            .http
            .post(url)
            .header("authorization", &self.authorization)
            .json(&body)
            .send()
            .await
            .map_err(|_| "worker_interrupted")?;
        if !response.status().is_success() {
            return Err("worker_interrupted");
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| "worker_interrupted")? {
            if bytes.len() + chunk.len() > 16 * 1024 * 1024 {
                return Err("invalid_job");
            }
            bytes.extend(chunk);
        }
        Ok(bytes)
    }

    async fn progress(
        &self,
        job: &Job,
        progress: &Progress,
        terminal: Option<Result<(), &'static str>>,
    ) -> Result<(), &'static str> {
        self.job_command(
            json!({"action": if terminal.is_some() {"finish"} else {"progress"},
            "id":job.id,"claimToken":job.claim_token,"scannedEvents":progress.scanned,
            "committedRows":progress.committed,
            "status":if terminal.is_some_and(|result| result.is_ok()) {"completed"} else {"failed"},
            "errorCode":terminal.and_then(Result::err)}),
        )
        .await?;
        Ok(())
    }
}

/// Parse original JSON directly, then reuse the live evaluator with each archived clock.
pub fn extract_page(
    schedule: &crate::RuntimeSchedule,
    page: &[ArchivedEvent],
) -> Result<Vec<MetricRow>, &'static str> {
    let batch = Batch::parse_records(page.iter().map(|event| event.payload.as_str()))
        .map_err(|_| "evaluation_failed")?;
    if !batch.rejected().is_empty() {
        return Err("evaluation_failed");
    }
    crate::rule::evaluate_with_clock(schedule, batch.events(), |event| {
        page[event.index()].received_at_ms.div_euclid(1000)
    })
    .map(|output| output.rows)
    .map_err(|_| "evaluation_failed")
}

async fn replay(
    client: &SnapshotClient,
    job: &Job,
    storage: &RuntimeStorage,
    progress: &mut Progress,
) -> Result<(), &'static str> {
    if job.from_ms < 0 || job.from_ms >= job.to_ms || job.to_ms - job.from_ms > 168 * 3_600_000 {
        return Err("invalid_job");
    }
    let wire: WireSnapshot = serde_json::from_value(
        json!({"schemaVersion":crate::snapshot::SNAPSHOT_SCHEMA_VERSION,
        "snapshotVersion":"1","storage":null,"tenants":[job.snapshot]}),
    )
    .map_err(|_| "invalid_job")?;
    let root = RuntimeSnapshot::try_from(wire).map_err(|_| "invalid_job")?;
    let snapshot = root.tenants.values().next().ok_or("invalid_job")?;
    if snapshot.schedule.definition_count() != 1 {
        return Err("invalid_job");
    }
    let tenant = snapshot.tenant_id.as_deref().ok_or("invalid_job")?;
    let descriptors: Vec<_> = snapshot
        .archive_retention
        .keys()
        .map(|id| id.as_uuid())
        .collect();
    if descriptors.is_empty() {
        return Err("invalid_job");
    }
    let mut cursor = (job.from_ms - 1, Uuid::nil());
    let mut bytes = 0usize;
    loop {
        let page = storage
            .archive
            .page(tenant, &descriptors, job.from_ms, job.to_ms, cursor)
            .await
            .map_err(|_| "read_failed")?;
        if page.is_empty() {
            return Ok(());
        }
        bytes += page.iter().map(|event| event.payload.len()).sum::<usize>();
        if progress.scanned + page.len() > 1_000_000 || bytes > 1024 * 1024 * 1024 {
            return Err("limit_exceeded");
        }
        let rows = extract_page(&snapshot.schedule, &page)?;
        if progress.committed + rows.len() > 100_000_000 {
            return Err("limit_exceeded");
        }
        progress.scanned += page.len();
        let outcome = storage
            .writer
            .write(tenant, &rows, AsyncInsertMode::WaitForFlush)
            .await;
        progress.committed += outcome
            .committed()
            .map(|group| group.row_indices.len())
            .sum::<usize>();
        if !outcome.is_complete_success() {
            return Err("write_failed");
        }
        client.progress(job, progress, None).await?;
        let last = page.last().ok_or("read_failed")?;
        cursor = (last.received_at_ms, last.event_id);
    }
}

pub async fn run(client: SnapshotClient, state: SnapshotState) {
    loop {
        let root = state.load();
        if let Some(storage) = root
            .storage
            .as_ref()
            .filter(|storage| storage.is_ready())
            .cloned()
            && let Err(code) = claim_and_run(&client, storage).await
        {
            tracing::warn!(
                code,
                "backfill worker operation failed; no automatic replay"
            );
        }
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
}

async fn claim_and_run(
    client: &SnapshotClient,
    storage: Arc<RuntimeStorage>,
) -> Result<(), &'static str> {
    let bytes = client.job_command(json!({"action":"claim","connectionId":storage.connection.connection_id,"revision":storage.connection.revision})).await?;
    #[derive(Deserialize)]
    struct Claimed {
        job: Option<Job>,
    }
    let Some(job) = serde_json::from_slice::<Claimed>(&bytes)
        .map_err(|_| "invalid_job")?
        .job
    else {
        return Ok(());
    };
    let mut progress = Progress::default();
    let result = tokio::time::timeout(
        Duration::from_secs(15 * 60),
        replay(client, &job, &storage, &mut progress),
    )
    .await
    .unwrap_or(Err("worker_interrupted"));
    client.progress(&job, &progress, Some(result)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    pub(super) fn snapshot() -> RuntimeSnapshot {
        let wire: WireSnapshot = serde_json::from_value(json!({
            "schemaVersion":6,"snapshotVersion":"1","storage":null,
            "tenants":[{"tenantId":"default","ingestionApiKeys":[],
                "descriptors":[{"descriptorId":"00000000-0000-0000-0000-000000000001","selectors":[{"path":"kind"}],"archiveRetentionHours":24}],
                "definitions":[{"definitionId":"00000000-0000-0000-0000-000000000002","metricId":"00000000-0000-0000-0000-000000000003","version":1,
                    "valueExpression":"item.value","filterExpression":null,"valueType":"numeric","granularitySeconds":30,
                    "rowSource":{"kind":"array","expression":"items"},"labels":[],"timestampSource":{"kind":"wallClock"},
                    "descriptors":[{"descriptorId":"00000000-0000-0000-0000-000000000001","keyBinding":[{"path":"kind","values":[{"type":"string","value":"measure"}]}]}]}]}]
        })).unwrap();
        RuntimeSnapshot::try_from(wire).unwrap()
    }
    #[test]
    fn replay_keeps_decimals_arrays_bindings_and_original_arrival_time() {
        let root = snapshot();
        let schedule = &root.tenants["default"].schedule;
        let page = vec![
            ArchivedEvent {
                event_id: Uuid::new_v4(),
                received_at_ms: 1_800_000_001_000,
                payload: r#"{"kind":"measure","items":[{"value":42.5},{"value":0.125}]}"#
                    .to_owned(),
            },
            ArchivedEvent {
                event_id: Uuid::new_v4(),
                received_at_ms: 1_800_000_060_000,
                payload: r#"{"kind":"measure","items":[{"value":7.25}]}"#.to_owned(),
            },
            ArchivedEvent {
                event_id: Uuid::new_v4(),
                received_at_ms: 1_800_000_090_000,
                payload: r#"{"kind":"other","items":[{"value":99}]}"#.to_owned(),
            },
        ];
        let rows = extract_page(schedule, &page).unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].event_ts(), 1_800_000_001);
        assert_eq!(rows[2].event_ts(), 1_800_000_060);
        assert_eq!(rows[0].value(), &bayou_core::MetricValue::Numeric(42.5));
        assert_eq!(rows[1].value(), &bayou_core::MetricValue::Numeric(0.125));
    }
    #[test]
    fn corrupt_archived_event_fails_instead_of_silently_skipping() {
        let root = snapshot();
        let page = [ArchivedEvent {
            event_id: Uuid::new_v4(),
            received_at_ms: 0,
            payload: "null".to_owned(),
        }];
        assert_eq!(
            extract_page(&root.tenants["default"].schedule, &page),
            Err("evaluation_failed")
        );
    }
}

#[cfg(test)]
#[hegel::test]
fn replay_requires_one_complete_object_per_archived_record(tc: hegel::TestCase) {
    use hegel::generators as gs;

    let whitespace = tc.draw(gs::text().alphabet(" \t\n\r").max_size(8));
    let raw = match tc.draw(gs::integers::<u8>().max_value(3)) {
        0 => "",
        1 => "null",
        2 => "[]",
        _ => "{}, {}",
    };
    let root = tests::snapshot();
    let before = tc.draw(gs::integers::<u8>().max_value(3));
    let after = tc.draw(gs::integers::<u8>().max_value(3));
    let page: Vec<_> = (0..=before + after)
        .map(|index| ArchivedEvent {
            event_id: Uuid::from_u128(u128::from(index)),
            received_at_ms: i64::from(index) * 30_000,
            payload: if index == before {
                format!("{whitespace}{raw}{whitespace}")
            } else {
                r#"{"kind":"measure","items":[{"value":1}]}"#.to_owned()
            },
        })
        .collect();
    assert_eq!(
        extract_page(&root.tenants["default"].schedule, &page),
        Err("evaluation_failed")
    );
}

#[cfg(test)]
#[hegel::test]
fn replay_preserves_per_record_clocks_and_row_order_across_page_splits(tc: hegel::TestCase) {
    use bayou_core::MetricValue;
    use hegel::generators as gs;

    let offsets = tc.draw(gs::vecs(gs::integers::<u32>()).max_size(12));
    let split = tc.draw(gs::integers::<usize>().max_value(offsets.len()));
    let root = tests::snapshot();
    let schedule = &root.tenants["default"].schedule;
    let mut page = Vec::new();
    let mut expected = Vec::new();
    for (index, seconds) in offsets.into_iter().enumerate() {
        let matches = tc.draw(gs::booleans());
        let fraction = tc.draw(gs::integers::<i16>());
        let millis = tc.draw(gs::integers::<i64>().max_value(999).min_value(0));
        let kind = if matches { "measure" } else { "other" };
        let value = rust_decimal::Decimal::new(i64::from(fraction) * 125, 3);
        page.push(ArchivedEvent {
            event_id: Uuid::from_u128(index as u128),
            received_at_ms: i64::from(seconds) * 1000 + millis,
            payload: format!(r#"{{"kind":"{kind}","items":[{{"value":{value}}}]}}"#),
        });
        if matches {
            expected.push((
                i64::from(seconds),
                i64::from(seconds / 30 * 30),
                MetricValue::Numeric(f64::from(fraction) / 8.0),
            ));
        }
    }
    let rows = extract_page(schedule, &page).unwrap();
    assert_eq!(
        rows.iter()
            .map(|row| (row.event_ts(), row.bucket_ts(), row.value().clone()))
            .collect::<Vec<_>>(),
        expected
    );
    let mut split_rows = extract_page(schedule, &page[..split]).unwrap();
    split_rows.extend(extract_page(schedule, &page[split..]).unwrap());
    assert_eq!(rows, split_rows);
}
