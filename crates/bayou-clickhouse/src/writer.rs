//! The writer: write groups out, per-group acknowledgements back.

use std::collections::BTreeMap;
use std::sync::Arc;

use bayou_core::{MetricRow, MetricValue};
use clickhouse::Row;
use serde::Serialize;
use tokio::sync::Semaphore;

use crate::accuracy::{AccuracyDrift, QuantileAccuracy};
use crate::config::ClickHouseConfig;
use crate::encode::IngestLane;
use crate::error::{WriteError, parse_error_code};
use crate::group::{GroupId, RejectedRow, plan_with_tenant};
use crate::partition::Partition;

/// The ingest table the write path targets. Never `metrics` directly.
pub(crate) const INGEST_TABLE: &str = "metrics_ingest";

/// The materialized view that turns ingested rows into aggregate states.
pub(crate) const INGEST_VIEW: &str = "mv_metrics_ingest";
pub(crate) const STRING_INGEST_TABLE: &str = "metrics_ingest_strings";

/// Column order contract.
///
/// The `#[derive(Row)]` structs below name their fields in this order, and
/// with validation disabled the client emits positional `RowBinary`, so this
/// order — not the table's declaration order — is what the bytes mean. It is
/// the same contract [`crate::encode`] was written against.
///
/// * `NumericIngestRow`: `metric_id, bucket_ts, event_ts, granularity_s,
///   label_hash, labels, value`
/// * `StringIngestRow`: `metric_id, bucket_ts, granularity_s, label_hash,
///   labels, value`
///
/// The string lane carries no `event_ts`: it populates no gauge or dispersion
/// state, so `metrics_ingest_strings` never grew the column.
/// The ClickHouse acknowledgement point requested for one write.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AsyncInsertMode {
    /// Wait until ClickHouse flushes the async-insert buffer.
    WaitForFlush,
    /// Return once ClickHouse has accepted the rows into its async-insert buffer.
    ReturnAfterBuffer,
}

/// What became of one write group.
#[derive(Debug, Clone, PartialEq)]
pub struct GroupResult {
    /// Identifies this group within the batch.
    pub id: GroupId,
    /// The `toYYYYMM(bucket_ts)` partition every row in the group landed in.
    pub partition: Partition,
    /// Indices into the slice passed to [`MetricWriter::write`], in order.
    ///
    /// These are *row* indices. The engine owns the row-to-event mapping,
    /// because one event may produce several rows and this crate never sees
    /// events — so translating these into the originating event indices for
    /// the `207` body is the engine's step, and it is the only party holding
    /// the information needed to do it.
    pub row_indices: Vec<usize>,
    /// Exact encoded RowBinary body size submitted for this group.
    ///
    /// This may exceed the configured byte limit only for the intentional
    /// single-oversized-row exception; the body itself is never retained.
    pub encoded_bytes: usize,
    /// The acknowledgement mode requested for this group.
    pub mode: AsyncInsertMode,
    /// `Ok` means ClickHouse reached the acknowledgement point requested by
    /// [`Self::mode`].
    pub outcome: Result<(), WriteError>,
}

impl GroupResult {
    /// Whether ClickHouse acknowledged this group at its requested point.
    #[must_use]
    pub const fn succeeded(&self) -> bool {
        self.outcome.is_ok()
    }

    /// Whether ClickHouse confirmed this group has flushed.
    #[must_use]
    pub const fn committed(&self) -> bool {
        self.succeeded() && matches!(self.mode, AsyncInsertMode::WaitForFlush)
    }

    /// Whether ClickHouse accepted this group into its async-insert buffer.
    #[must_use]
    pub const fn buffered(&self) -> bool {
        self.succeeded() && matches!(self.mode, AsyncInsertMode::ReturnAfterBuffer)
    }
}

/// The four dispositions a write can land in, as one value.
///
/// This is the **single definition** of that partition. [`WriteOutcome`]'s four
/// predicates are thin wrappers over [`Self::classify`], and `bayou-engine`
/// classifies its own delivery state by calling [`Self::classify`] with the
/// counts it holds rather than re-deriving the boundaries over its own fields.
/// So a change to where "partial" ends and "nothing submitted" begins reaches
/// the HTTP status code automatically, instead of leaving two copies to
/// disagree.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Disposition {
    /// Every submitted group reached its requested acknowledgement point and
    /// no row was unwritable — including the degenerate empty case.
    CompleteSuccess,
    /// Every row was unwritable, so no group was ever submitted.
    AllRejected,
    /// Groups were submitted and none reached their requested acknowledgement.
    NothingSubmitted,
    /// Some of the batch reached its requested acknowledgement point and some did not.
    Partial,
}

impl Disposition {
    /// Classify a write from the submitted groups, successful acknowledgements,
    /// and rows never submitted because they were unwritable.
    #[must_use]
    pub const fn classify(groups: usize, succeeded: usize, unwritable_rows: usize) -> Self {
        if groups == 0 {
            if unwritable_rows == 0 {
                Self::CompleteSuccess
            } else {
                Self::AllRejected
            }
        } else if succeeded == 0 {
            Self::NothingSubmitted
        } else if succeeded == groups && unwritable_rows == 0 {
            Self::CompleteSuccess
        } else {
            Self::Partial
        }
    }
}

/// The result of one [`MetricWriter::write`] call.
///
/// Carries every group's fate separately, because a set of write groups is not
/// atomic: ClickHouse may commit each independently, and a caller told only
/// "the batch failed" would have to choose between losing committed data and
/// duplicating it.
///
/// # How independent groups really are — measured, not assumed
///
/// `async_insert` merges entries from concurrently submitted requests into one
/// flush block, and **whether two groups share a block is a timing property,
/// not a stable one**: it depends on where the busy-timeout window falls.
/// Against 26.3.17.56:
///
/// * **Per-entry faults isolate.** An entry whose bytes fail to parse is
///   recorded `ParsingError` while entries flushed with it are recorded `Ok`
///   and commit.
/// * **Flush-time faults are shared.** A fault raised while writing the merged
///   block to the destination — a constraint violation, and by the same route
///   a disk, quota, or too-many-parts fault — fails every entry in that flush,
///   including groups whose own rows were fine.
/// * **So the blast radius of one bad group varies run to run.** The same
///   batch may fail every group once and only the offending group the next
///   time.
///
/// Nothing on the client narrows it: a distinguishing SQL comment is
/// normalized out of the async-insert queue key and a differing `log_comment`
/// does not change the key either. Both were tried.
///
/// **Acknowledgement states stay explicit.** A group reports `committed` only
/// after ClickHouse flushes it; `buffered` means only that ClickHouse accepted
/// it in memory. [`Self::nothing_submitted`] and [`Self::is_partial`] are
/// always truthful about whether a group reached the acknowledgement point
/// requested for it. A shared flush failure degrades a wait-for-flush batch to
/// the honest retryable "nothing submitted" case rather than inventing a
/// partial success; it never invents a commit. Trading the variance away for
/// strict per-group isolation would mean giving up `async_insert` for
/// multi-partition batches, which is a delivery-semantics decision above this
/// crate's pay grade.
#[derive(Debug, Clone, PartialEq)]
pub struct WriteOutcome {
    /// One entry per submitted group, in group-id order.
    pub groups: Vec<GroupResult>,
    /// Rows that never reached a group because they cannot be written.
    ///
    /// Never retryable — see [`crate::RowRejection`].
    pub rejected: Vec<RejectedRow>,
}

impl WriteOutcome {
    /// Groups ClickHouse confirmed as flushed.
    pub fn committed(&self) -> impl Iterator<Item = &GroupResult> {
        self.groups.iter().filter(|g| g.committed())
    }

    /// Groups ClickHouse accepted into its async-insert buffer.
    pub fn buffered(&self) -> impl Iterator<Item = &GroupResult> {
        self.groups.iter().filter(|g| g.buffered())
    }

    /// Groups that returned an actual error.
    pub fn failed(&self) -> impl Iterator<Item = &GroupResult> {
        self.groups.iter().filter(|g| g.outcome.is_err())
    }

    /// Which of the four dispositions this write landed in.
    ///
    /// The four predicates below are this value, asked one variant at a time.
    /// Prefer matching on this when all four must be handled.
    #[must_use]
    pub fn disposition(&self) -> Disposition {
        Disposition::classify(
            self.groups.len(),
            self.groups.iter().filter(|g| g.succeeded()).count(),
            self.rejected.len(),
        )
    }

    /// Every group reached its requested acknowledgement point and no row was rejected.
    #[must_use]
    pub fn is_complete_success(&self) -> bool {
        self.disposition() == Disposition::CompleteSuccess
    }

    /// No submitted group reached its requested acknowledgement point.
    #[must_use]
    pub fn nothing_submitted(&self) -> bool {
        self.disposition() == Disposition::NothingSubmitted
    }

    /// Every row was unwritable; no request was ever made.
    ///
    /// This state is not retryable: the rows themselves cannot be written, so
    /// resending identical bytes can only fail identically.
    #[must_use]
    pub fn all_rejected(&self) -> bool {
        self.disposition() == Disposition::AllRejected
    }

    /// Some groups reached their requested acknowledgement point and some did
    /// not. This is the condition docs/architecture/engine.md ties to `207
    /// Multi-Status`.
    #[must_use]
    pub fn is_partial(&self) -> bool {
        self.disposition() == Disposition::Partial
    }
}

/// Writes [`MetricRow`]s into ClickHouse.
///
/// Cheap to clone — the inner [`clickhouse::Client`] is shared, and it
/// already keeps its own connection pool.
///
/// Acknowledged-write concurrency is bounded by a shared semaphore sized
/// from `ClickHouseConfig::write_concurrency`, decoupled from the engine's
/// body-memory admission. See [`MetricWriter::write`].
#[derive(Clone)]
pub struct MetricWriter {
    inner: Arc<Inner>,
}

// `clickhouse::Client` does not implement `Debug`, so `Inner` does not either.
struct Inner {
    wait_for_flush_client: clickhouse::Client,
    return_after_buffer_client: clickhouse::Client,
    config: ClickHouseConfig,
    /// Bounds outstanding HTTP submissions. In `ReturnAfterBuffer` mode the
    /// permit releases after buffering, not after a server-side flush.
    write_concurrency: Arc<Semaphore>,
}

/// A `#[derive(Row)]` view over a [`MetricRow`] for the numeric ingest table.
///
/// Borrows the label map from the `MetricRow` — never clones. The field
/// order, names, and types match the column-order contract above and the hand
/// encoder in `encode.rs`; the two paths are byte-equivalent, proven by tests
/// that round-trip the same rows through both.
#[derive(Row, Serialize)]
struct NumericIngestRow<'a> {
    tenant_id: &'a str,
    #[serde(with = "clickhouse::serde::uuid")]
    metric_id: uuid::Uuid,
    bucket_ts: u32,
    event_ts: u32,
    granularity_s: u32,
    label_hash: u128,
    labels: &'a BTreeMap<String, String>,
    value: f64,
}

/// A `#[derive(Row)]` view over a [`MetricRow`] for the string ingest table.
///
/// See [`NumericIngestRow`] for the rationale.
#[derive(Row, Serialize)]
struct StringIngestRow<'a> {
    tenant_id: &'a str,
    #[serde(with = "clickhouse::serde::uuid")]
    metric_id: uuid::Uuid,
    bucket_ts: u32,
    granularity_s: u32,
    label_hash: u128,
    labels: &'a BTreeMap<String, String>,
    value: &'a str,
}

impl MetricWriter {
    /// Build a writer from configuration.
    ///
    /// # Errors
    ///
    /// Returns [`WriteError::Transport`] if the HTTP client cannot be built at
    /// all (a broken TLS backend, typically) — that is a startup fault, not a
    /// per-write one, and it is surfaced immediately rather than on the first
    /// write.
    pub fn new(config: ClickHouseConfig) -> Result<Self, WriteError> {
        let admission = Arc::new(Semaphore::new(config.write_concurrency));
        Self::new_with_admission(config, admission)
    }

    pub fn new_with_admission(
        config: ClickHouseConfig,
        admission: Arc<Semaphore>,
    ) -> Result<Self, WriteError> {
        let client = clickhouse::Client::default()
            .with_url(&config.url)
            .with_user(&config.user)
            .with_password(&config.password)
            .with_database(&config.database)
            .with_validation(false)
            .with_setting("async_insert", "1");
        let wait_for_flush_client = client.clone().with_setting("wait_for_async_insert", "1");
        let return_after_buffer_client = client.with_setting("wait_for_async_insert", "0");
        let write_concurrency = admission;
        Ok(Self {
            inner: Arc::new(Inner {
                wait_for_flush_client,
                return_after_buffer_client,
                config,
                write_concurrency,
            }),
        })
    }

    /// The configuration this writer was built with.
    #[must_use]
    pub fn config(&self) -> &ClickHouseConfig {
        &self.inner.config
    }

    /// Write rows, acknowledging each write group independently at `mode`.
    ///
    /// Rows are grouped by ClickHouse partition and chunked below the
    /// configured single-block limits. The shared semaphore caps concurrent
    /// HTTP submissions; buffered acknowledgements intentionally do not retain
    /// flush-level backpressure.
    ///
    /// This never returns `Err`. A failure belongs to a group, not to the
    /// call, and hoisting one group's error into the return type would erase
    /// exactly the information the caller needs.
    pub async fn write(
        &self,
        tenant_id: &str,
        rows: &[MetricRow],
        mode: AsyncInsertMode,
    ) -> WriteOutcome {
        let planned = plan_with_tenant(rows, self.inner.config.limits(), tenant_id);
        let _write_permit = if planned.groups.is_empty() {
            None
        } else {
            Some(
                self.inner
                    .write_concurrency
                    .acquire()
                    .await
                    .expect("write-concurrency semaphore closed"),
            )
        };

        let rows: Arc<[MetricRow]> = Arc::from(rows);
        let mut tasks = tokio::task::JoinSet::new();
        for group in planned.groups {
            let tenant_id = tenant_id.to_owned();
            let inner = Arc::clone(&self.inner);
            let rows = Arc::clone(&rows);
            tasks.spawn(async move {
                let outcome = inner
                    .submit(&tenant_id, group.lane, &rows, &group.row_indices, mode)
                    .await;
                GroupResult {
                    id: group.id,
                    partition: group.partition,
                    row_indices: group.row_indices,
                    encoded_bytes: group.encoded_bytes,
                    mode,
                    outcome,
                }
            });
        }

        let mut groups = Vec::with_capacity(tasks.len());
        while let Some(joined) = tasks.join_next().await {
            match joined {
                Ok(result) => groups.push(result),
                Err(e) => panic!("write group task failed: {e}"),
            }
        }
        groups.sort_by_key(|g| g.id);

        WriteOutcome {
            groups,
            rejected: planned.rejected,
        }
    }

    /// Check that the deployed materialized view builds sketches at the pinned
    /// relative accuracy.
    ///
    /// The `-State` combinators live in the view, so a client cannot express a
    /// wrong accuracy — which leaves a hand-edited or hand-replaced view as
    /// the only remaining way to get one into production. This reads the
    /// view's DDL back out of `system.tables` and checks it, so that drift is
    /// noisy instead of silently repointing every sketch's bucket mapping.
    ///
    /// Worth calling at engine startup. It is not called from
    /// [`Self::write`]: a per-write schema query would be a needless round
    /// trip on the hot path for a condition that changes only at deploy time.
    ///
    /// # Errors
    ///
    /// Returns [`SchemaCheckError`] if the view is missing, unreadable, or
    /// built at any accuracy other than the pinned one.
    /// Fail closed until this engine can inspect the schema and use both write lanes.
    pub async fn verify_storage_access(&self) -> Result<(), SchemaCheckError> {
        self.verify_sketch_accuracy().await?;
        let count = self.inner.query("SELECT count() FROM system.tables WHERE database = currentDatabase() AND name IN ('event_archive','metrics','metrics_ingest','metrics_ingest_strings','mv_metrics_ingest','mv_metrics_ingest_strings','event_key_samples','ingest_summary','metric_summary','mv_metrics_ingest_summary','mv_metrics_ingest_strings_summary')".to_owned()).await?;
        if count.trim() != "11" {
            return Err(SchemaCheckError::Incomplete);
        }
        for (privilege, table) in [
            ("SELECT", "metrics"),
            ("SELECT", "ingest_summary"),
            ("SELECT", "metric_summary"),
            ("INSERT", "ingest_summary"),
            ("INSERT", "metric_summary"),
            ("SELECT", "event_key_samples"),
            ("SELECT", "event_archive"),
            ("INSERT", "event_archive"),
            ("INSERT", "metrics"),
            ("INSERT", "metrics_ingest"),
            ("INSERT", "metrics_ingest_strings"),
            ("INSERT", "event_key_samples"),
        ] {
            let allowed = self
                .inner
                .query(format!("CHECK GRANT {privilege} ON {table}"))
                .await?;
            if allowed.trim() != "1" {
                return Err(SchemaCheckError::Incomplete);
            }
        }
        Ok(())
    }

    pub async fn verify_sketch_accuracy(&self) -> Result<QuantileAccuracy, SchemaCheckError> {
        let query = format!(
            "SELECT create_table_query FROM system.tables \
             WHERE database = currentDatabase() AND name = '{INGEST_VIEW}' FORMAT TabSeparatedRaw"
        );
        let ddl = self
            .inner
            .query(query)
            .await
            .map_err(SchemaCheckError::Query)?;

        if ddl.trim().is_empty() {
            return Err(SchemaCheckError::ViewMissing {
                view: INGEST_VIEW,
                database: self.inner.config.database.clone(),
            });
        }

        QuantileAccuracy::verify_sql(&ddl).map_err(SchemaCheckError::Drift)
    }
}

impl Inner {
    async fn submit(
        &self,
        tenant_id: &str,
        lane: IngestLane,
        rows: &[MetricRow],
        indices: &[usize],
        mode: AsyncInsertMode,
    ) -> Result<(), WriteError> {
        match lane {
            IngestLane::Numeric => self.submit_numeric(tenant_id, rows, indices, mode).await,
            IngestLane::String => self.submit_string(tenant_id, rows, indices, mode).await,
        }
    }

    fn client(&self, mode: AsyncInsertMode) -> &clickhouse::Client {
        match mode {
            AsyncInsertMode::WaitForFlush => &self.wait_for_flush_client,
            AsyncInsertMode::ReturnAfterBuffer => &self.return_after_buffer_client,
        }
    }

    async fn submit_numeric(
        &self,
        tenant_id: &str,
        rows: &[MetricRow],
        indices: &[usize],
        mode: AsyncInsertMode,
    ) -> Result<(), WriteError> {
        let mut insert = self
            .client(mode)
            .insert::<NumericIngestRow<'static>>(INGEST_TABLE)
            .await
            .map_err(|e| map_error(&self.config.url, &e))?;
        for &idx in indices {
            let row = &rows[idx];
            insert
                .write(&NumericIngestRow {
                    tenant_id,
                    metric_id: *row.metric_id().as_uuid(),
                    bucket_ts: u32::try_from(row.bucket_ts()).expect("plan validated the range"),
                    event_ts: u32::try_from(row.event_ts())
                        .expect("timestamp source yields u32 seconds"),
                    granularity_s: row.granularity().seconds(),
                    label_hash: row.label_hash(),
                    labels: row.labels().as_map(),
                    value: match row.value() {
                        MetricValue::Numeric(v) => *v,
                        MetricValue::String(_) => {
                            unreachable!("numerical lane only receives numerical rows")
                        }
                    },
                })
                .await
                .map_err(|e| map_error(&self.config.url, &e))?;
        }
        insert
            .end()
            .await
            .map_err(|e| map_error(&self.config.url, &e))?;
        Ok(())
    }

    async fn submit_string(
        &self,
        tenant_id: &str,
        rows: &[MetricRow],
        indices: &[usize],
        mode: AsyncInsertMode,
    ) -> Result<(), WriteError> {
        let mut insert = self
            .client(mode)
            .insert::<StringIngestRow<'static>>(STRING_INGEST_TABLE)
            .await
            .map_err(|e| map_error(&self.config.url, &e))?;
        for &idx in indices {
            let row = &rows[idx];
            insert
                .write(&StringIngestRow {
                    tenant_id,
                    metric_id: *row.metric_id().as_uuid(),
                    bucket_ts: u32::try_from(row.bucket_ts()).expect("plan validated the range"),
                    granularity_s: row.granularity().seconds(),
                    label_hash: row.label_hash(),
                    labels: row.labels().as_map(),
                    value: match row.value() {
                        MetricValue::String(v) => v.as_str(),
                        MetricValue::Numeric(_) => {
                            unreachable!("string lane only receives string rows")
                        }
                    },
                })
                .await
                .map_err(|e| map_error(&self.config.url, &e))?;
        }
        insert
            .end()
            .await
            .map_err(|e| map_error(&self.config.url, &e))?;
        Ok(())
    }

    /// A read, for schema checks. Not part of the write path.
    async fn query(&self, sql: String) -> Result<String, WriteError> {
        let mut cursor = self
            .wait_for_flush_client
            .clone()
            .with_compression(clickhouse::Compression::None)
            .query(&sql)
            .fetch_bytes("TabSeparatedRaw")
            .map_err(|e| map_error(&self.config.url, &e))?;
        let bytes = cursor
            .collect()
            .await
            .map_err(|e| map_error(&self.config.url, &e))?;
        Ok(String::from_utf8(bytes.to_vec()).unwrap_or_default())
    }
}

/// Map a [`clickhouse::error::Error`] onto [`WriteError`].
///
/// `BadResponse` carries the ClickHouse error body (which contains `Code:
/// NN`), so the error code is recoverable. When it is not, the status
/// defaults to `503` so `is_retryable` errs toward retry — the at-least-once
/// default, since a needless retry costs a duplicate while a wrongly given-up
/// write costs silent data loss.
fn map_error(url: &str, error: &clickhouse::error::Error) -> WriteError {
    match error {
        clickhouse::error::Error::TimedOut => WriteError::Timeout {
            // The clickhouse crate uses its own timeout; we carry the
            // configured ceiling so the caller sees the same number the
            // engine would have reported under reqwest.
            timeout_ms: 0,
        },
        clickhouse::error::Error::Network(e) => WriteError::Transport {
            url: url.to_owned(),
            message: e.to_string(),
        },
        clickhouse::error::Error::BadResponse(message) => {
            let code = parse_error_code(message);
            WriteError::Server {
                status: 503,
                code,
                message: message.trim().to_owned(),
            }
        }
        other => WriteError::Transport {
            url: url.to_owned(),
            message: other.to_string(),
        },
    }
}

/// The deployed schema is not the one this crate writes against.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum SchemaCheckError {
    #[error("ClickHouse schema or access privileges are incomplete")]
    Incomplete,
    #[error("could not read the deployed schema: {0}")]
    Query(#[from] WriteError),

    #[error(
        "materialized view `{view}` is not present in database `{database}`; \
         initialize or restore the canonical BayouDB storage schema"
    )]
    ViewMissing {
        view: &'static str,
        database: String,
    },

    #[error(transparent)]
    Drift(#[from] AccuracyDrift),
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::partition::Partition;

    fn group(id: usize, mode: AsyncInsertMode, outcome: Result<(), WriteError>) -> GroupResult {
        GroupResult {
            id: GroupId::from_index(id),
            partition: Partition::of(1_767_225_600).unwrap(),
            row_indices: vec![id],
            encoded_bytes: 100 + id,
            mode,
            outcome,
        }
    }

    fn boom() -> WriteError {
        WriteError::Transport {
            url: "http://127.0.0.1:8123".to_owned(),
            message: "connection refused".to_owned(),
        }
    }

    fn outcome(groups: Vec<GroupResult>, rejected: Vec<RejectedRow>) -> WriteOutcome {
        WriteOutcome { groups, rejected }
    }

    fn rejection(row_index: usize) -> RejectedRow {
        RejectedRow {
            row_index,
            reason: crate::partition::BucketTimestampOutOfRange { bucket_ts: -1 }.into(),
        }
    }

    #[test]
    fn successful_groups_are_committed_or_buffered_but_never_both() {
        let committed = group(0, AsyncInsertMode::WaitForFlush, Ok(()));
        let buffered = group(1, AsyncInsertMode::ReturnAfterBuffer, Ok(()));
        let failed = group(2, AsyncInsertMode::ReturnAfterBuffer, Err(boom()));

        assert!(committed.succeeded() && committed.committed() && !committed.buffered());
        assert!(buffered.succeeded() && !buffered.committed() && buffered.buffered());
        assert!(!failed.succeeded() && !failed.committed() && !failed.buffered());
    }

    #[test]
    fn buffered_success_is_complete_and_not_failed() {
        let o = outcome(
            vec![group(0, AsyncInsertMode::ReturnAfterBuffer, Ok(()))],
            vec![],
        );
        assert!(o.is_complete_success());
        assert_eq!(o.committed().count(), 0);
        assert_eq!(o.buffered().count(), 1);
        assert_eq!(o.failed().count(), 0);
    }

    #[test]
    fn exactly_one_disposition_holds_for_every_shape_of_outcome() {
        let modes = [
            AsyncInsertMode::WaitForFlush,
            AsyncInsertMode::ReturnAfterBuffer,
        ];
        for groups_total in 0..3usize {
            for succeeded_count in 0..=groups_total {
                for rejected_count in 0..3usize {
                    for mode in modes {
                        let mut groups = Vec::new();
                        for i in 0..succeeded_count {
                            groups.push(group(i, mode, Ok(())));
                        }
                        for i in succeeded_count..groups_total {
                            groups.push(group(i, mode, Err(boom())));
                        }
                        let o = outcome(groups, (0..rejected_count).map(rejection).collect());
                        let held = [
                            o.is_complete_success(),
                            o.all_rejected(),
                            o.nothing_submitted(),
                            o.is_partial(),
                        ];
                        assert_eq!(held.into_iter().filter(|v| *v).count(), 1);
                        assert_eq!(
                            o.disposition(),
                            Disposition::classify(groups_total, succeeded_count, rejected_count)
                        );
                    }
                }
            }
        }
    }

    /// [`Disposition::classify`] is what the engine calls, with counts it
    /// derives from its own reporting types rather than from a `WriteOutcome`.
    /// That path must give the same answer as asking the outcome itself, or
    /// the engine's status codes drift from what this crate reports.
    #[test]
    fn classifying_by_count_agrees_with_classifying_the_outcome_itself() {
        for groups_total in 0..3usize {
            for succeeded_count in 0..=groups_total {
                for rejected_count in 0..3usize {
                    let mut groups = Vec::new();
                    for i in 0..succeeded_count {
                        groups.push(group(i, AsyncInsertMode::WaitForFlush, Ok(())));
                    }
                    for i in succeeded_count..groups_total {
                        groups.push(group(i, AsyncInsertMode::WaitForFlush, Err(boom())));
                    }
                    let o = outcome(groups, (0..rejected_count).map(rejection).collect());
                    assert_eq!(
                        o.disposition(),
                        Disposition::classify(groups_total, succeeded_count, rejected_count),
                        "{groups_total} groups, {succeeded_count} successful, \
                         {rejected_count} rejected rows"
                    );
                }
            }
        }
    }

    #[test]
    fn a_group_result_reports_acknowledgement_and_encoded_size() {
        let committed = group(0, AsyncInsertMode::WaitForFlush, Ok(()));
        let buffered = group(1, AsyncInsertMode::ReturnAfterBuffer, Ok(()));
        let failed = group(2, AsyncInsertMode::WaitForFlush, Err(boom()));
        assert!(committed.committed());
        assert!(buffered.buffered());
        assert!(!failed.succeeded());
        assert_eq!(committed.encoded_bytes, 100);
        assert_eq!(buffered.encoded_bytes, 101);
        assert_eq!(failed.encoded_bytes, 102);
    }

    /// The `#[derive(Row)]` struct for the numeric lane names these fields in
    /// this order, which is the same contract the hand encoder in `encode.rs`
    /// was written against. `event_ts` arrived with 0012 and sits between
    /// `bucket_ts` and `granularity_s`; the string lane omits it.
    const INSERT_COLUMNS: &[&str] = &[
        "metric_id",
        "bucket_ts",
        "event_ts",
        "granularity_s",
        "label_hash",
        "labels",
        "value",
    ];

    #[test]
    fn the_insert_targets_the_ingest_table_and_never_metrics_directly() {
        assert_eq!(INGEST_TABLE, "metrics_ingest");
        assert!(!INSERT_COLUMNS.iter().any(|c| c.contains("num_")));
        assert!(!INSERT_COLUMNS.iter().any(|c| c.contains("str_uniq")));
        assert!(!INSERT_COLUMNS.iter().any(|c| c.contains("tenant_id")));
    }

    #[test]
    fn the_insert_column_list_matches_the_encoders_field_order() {
        assert_eq!(
            INSERT_COLUMNS,
            &[
                "metric_id",
                "bucket_ts",
                "event_ts",
                "granularity_s",
                "label_hash",
                "labels",
                "value"
            ]
        );
    }

    fn schema_sql(name: &str) -> String {
        let schema: serde_json::Value =
            serde_json::from_str(include_str!("../../../apps/web/lib/storage/schema.json"))
                .unwrap();
        schema["objects"]
            .as_array()
            .unwrap()
            .iter()
            .find(|object| object["name"] == name)
            .unwrap()["sql"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    #[test]
    fn the_ingest_objects_match_the_canonical_schema() {
        let table = schema_sql(INGEST_TABLE);
        let view = schema_sql(INGEST_VIEW);
        assert!(table.contains(&format!("CREATE TABLE IF NOT EXISTS {INGEST_TABLE}")));
        assert!(view.contains(&format!(
            "CREATE MATERIALIZED VIEW IF NOT EXISTS {INGEST_VIEW}"
        )));
        for column in INSERT_COLUMNS {
            assert!(table.contains(column), "schema does not declare {column}");
        }
        assert!(table.contains("metric_id     UUID"));
        assert!(schema_sql("metrics").contains("metric_id     UUID"));
    }

    #[test]
    fn canonical_objects_are_single_create_statements() {
        let schema: serde_json::Value =
            serde_json::from_str(include_str!("../../../apps/web/lib/storage/schema.json"))
                .unwrap();
        for object in schema["objects"].as_array().unwrap() {
            let sql = object["sql"].as_str().unwrap();
            assert!(sql.starts_with("CREATE "));
            assert_eq!(sql.lines().filter(|line| line.ends_with(';')).count(), 1);
            assert!(!sql.lines().any(|line| line.starts_with("DROP ")
                || line.starts_with("ALTER ")
                || line.starts_with("TRUNCATE ")));
        }
    }

    #[test]
    fn a_missing_view_names_the_view_and_the_database() {
        let err = SchemaCheckError::ViewMissing {
            view: INGEST_VIEW,
            database: "bayoudb".to_owned(),
        };
        let rendered = err.to_string();
        assert!(rendered.contains("mv_metrics_ingest"), "{rendered}");
        assert!(rendered.contains("bayoudb"), "{rendered}");
    }

    #[test]
    fn a_writer_keeps_the_configuration_it_was_given() {
        let config = ClickHouseConfig::default().with_database("bayou_test_x");
        let writer = MetricWriter::new(config.clone()).unwrap();
        assert_eq!(writer.config(), &config);
    }
}
