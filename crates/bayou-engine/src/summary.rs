//! Bounded operational telemetry. No payloads, replay, or acknowledgement coupling.
use crate::rule::Extracted;
use bayou_clickhouse::{SummaryRow, SummaryWriter};
use std::sync::mpsc::{SyncSender, sync_channel};

const CAPACITY: usize = 16_384;
const WRITE_BATCH: usize = 4_096;
#[derive(Clone)]
pub struct SummaryQueue(SyncSender<(SummaryWriter, SummaryRow)>);
impl SummaryQueue {
    pub fn new() -> Self {
        let (sender, receiver) = sync_channel::<(SummaryWriter, SummaryRow)>(CAPACITY);
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("build summary runtime");
        std::thread::Builder::new()
            .name("bayou-summary-writer".into())
            .spawn(move || {
                while let Ok(first) = receiver.recv() {
                    let mut batches: Vec<(SummaryWriter, Vec<SummaryRow>)> =
                        vec![(first.0, vec![first.1])];
                    // Coalesce the backlog while retaining each snapshot's exact destination.
                    for (writer, row) in receiver.try_iter().take(WRITE_BATCH - 1) {
                        if let Some((_, rows)) =
                            batches.iter_mut().find(|(w, _)| w.same_connection(&writer))
                        {
                            rows.push(row);
                        } else {
                            batches.push((writer, vec![row]));
                        }
                    }
                    for (writer, rows) in batches {
                        if let Err(error) = runtime.block_on(writer.write(&rows)) {
                            tracing::warn!(
                                rows = rows.len(),
                                error,
                                "ingest overview counters lost"
                            );
                        }
                    }
                }
            })
            .expect("spawn summary writer");
        Self(sender)
    }
    pub fn enqueue(&self, writer: &SummaryWriter, row: SummaryRow) {
        if self.0.try_send((writer.clone(), row)).is_err() {
            tracing::warn!("ingest overview queue full or closed; counter lost");
        }
    }
}

pub fn traffic(tenant: &str, millis: i64, accepted: usize, rejected: usize) -> SummaryRow {
    SummaryRow {
        tenant_id: tenant.to_owned(),
        metric_id: uuid::Uuid::nil().to_string(),
        minute: millis / 60_000 * 60,
        received: (accepted + rejected) as u64,
        accepted: accepted as u64,
        rejected: rejected as u64,
        ..Default::default()
    }
}

pub fn extraction(tenant: &str, millis: i64, extracted: &Extracted) -> Vec<SummaryRow> {
    let mut traffic = traffic(tenant, millis, 0, 0);
    traffic.unmatched = extracted
        .resolutions
        .iter()
        .filter(|r| r.descriptor_ids.is_empty())
        .count() as u64;
    let mut rows = Vec::with_capacity(extracted.definitions.len() + 1);
    if traffic.unmatched > 0 {
        rows.push(traffic);
    }
    rows.extend(extracted.definitions.iter().map(|s| SummaryRow {
        tenant_id: tenant.to_owned(),
        metric_id: s.metric_id.to_string(),
        minute: millis / 60_000 * 60,
        evaluated: s.evaluated as u64,
        filter_skipped: s.filter_skipped as u64,
        filter_failed: s.filter_failed as u64,
        extraction_failed: s.extraction_failures.values().sum::<usize>() as u64,
        value_missed: s.value_misses as u64,
        emitted: s.rows_emitted as u64,
        ..Default::default()
    }));
    rows
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saturated_queue_does_not_block_or_replace_pending_counters() {
        let (sender, receiver) = sync_channel(1);
        let queue = SummaryQueue(sender);
        let writer = SummaryWriter::new(Default::default()).unwrap();
        queue.enqueue(&writer, traffic("one", 60_000, 2, 1));
        queue.enqueue(&writer, traffic("two", 60_000, 3, 0));
        let (_, row) = receiver.try_recv().unwrap();
        assert_eq!(row.tenant_id, "one");
        assert_eq!((row.received, row.accepted, row.rejected), (3, 2, 1));
        assert!(receiver.try_recv().is_err());
    }
}
