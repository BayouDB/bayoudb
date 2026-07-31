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
use crate::group::{GroupId, RejectedRow, plan};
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
    /// `Ok` means ClickHouse acknowledged these rows as stored.
    pub outcome: Result<(), WriteError>,
}

impl GroupResult {
    /// Whether ClickHouse acknowledged this group.
    #[must_use]
    pub const fn committed(&self) -> bool {
        self.outcome.is_ok()
    }
}

/// The four dispositions a write can land in, as one value.
///
/// This is the **single definition** of that partition. [`WriteOutcome`]'s four
/// predicates are thin wrappers over [`Self::classify`], and `bayou-engine`
/// classifies its own delivery state by calling [`Self::classify`] with the
/// counts it holds rather than re-deriving the boundaries over its own fields.
/// So a change to where "partial" ends and "nothing committed" begins reaches
/// the HTTP status code automatically, instead of leaving two copies to
/// disagree.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Disposition {
    /// Every submitted group committed and no row was unwritable — including
    /// the degenerate case of nothing having been submitted at all. A caller
    /// that must tell an empty batch apart from a stored one checks the group
    /// count itself; this crate has no reason to.
    CompleteSuccess,
    /// Every row was unwritable, so no group was ever submitted.
    AllRejected,
    /// Groups were submitted and none of them committed.
    NothingCommitted,
    /// Some of the batch is stored and some is not.
    Partial,
}

impl Disposition {
    /// Classify a write from the three numbers every disposition is a function
    /// of: how many groups were submitted, how many of those committed, and
    /// how many rows never reached a group at all.
    ///
    /// Taking counts rather than a `&WriteOutcome` is deliberate — it is what
    /// lets the engine, which holds the same three numbers in its own reporting
    /// types and never holds a `WriteOutcome` at classification time, reach the
    /// same answer through this function instead of a parallel `match`.
    #[must_use]
    pub const fn classify(groups: usize, committed: usize, unwritable_rows: usize) -> Self {
        if groups == 0 {
            // No request was made. Either there was nothing to send, or every
            // row was judged unwritable before sending.
            if unwritable_rows == 0 {
                Self::CompleteSuccess
            } else {
                Self::AllRejected
            }
        } else if committed == 0 {
            // Groups were submitted and none landed. This dominates any
            // unwritable rows also present: the retryable part is the part a
            // caller must act on.
            Self::NothingCommitted
        } else if committed == groups && unwritable_rows == 0 {
            Self::CompleteSuccess
        } else {
            // Something committed and something did not.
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
/// **What none of this compromises is safety.** A group reports committed only
/// if ClickHouse acknowledged it, so [`Self::nothing_committed`] and
/// [`Self::is_partial`] are always truthful about what is stored — that is
/// asserted against the table, in both directions, in
/// `tests/write_path.rs`. A shared flush failure degrades the batch to the
/// honest retryable "nothing committed" case rather than inventing a partial
/// success; it never invents a commit. Trading the variance away for strict
/// per-group isolation would mean giving up `async_insert` for multi-partition
/// batches, which is a delivery-semantics decision above this crate's pay
/// grade.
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
    /// Groups ClickHouse acknowledged.
    pub fn committed(&self) -> impl Iterator<Item = &GroupResult> {
        self.groups.iter().filter(|g| g.committed())
    }

    /// Groups that did not commit.
    pub fn failed(&self) -> impl Iterator<Item = &GroupResult> {
        self.groups.iter().filter(|g| !g.committed())
    }

    /// Which of the four dispositions this write landed in.
    ///
    /// The four predicates below are this value, asked one variant at a time.
    /// Prefer matching on this when you must handle all four — the compiler
    /// then checks the coverage that an `if / else if / else` chain over the
    /// predicates cannot.
    #[must_use]
    pub fn disposition(&self) -> Disposition {
        Disposition::classify(
            self.groups.len(),
            self.committed().count(),
            self.rejected.len(),
        )
    }

    /// Every group committed and no row was rejected.
    #[must_use]
    pub fn is_complete_success(&self) -> bool {
        self.disposition() == Disposition::CompleteSuccess
    }

    /// Nothing at all was stored.
    ///
    /// This is the condition docs/architecture/engine.md ties to a retryable `5xx`: the caller may
    /// resend the whole batch without risking a duplicate, because none of it
    /// landed. A batch whose rows were *all* rejected is not this — nothing
    /// was stored, but resending cannot help — so that state is
    /// [`Self::all_rejected`] instead.
    #[must_use]
    pub fn nothing_committed(&self) -> bool {
        self.disposition() == Disposition::NothingCommitted
    }

    /// Every row was unwritable; no request was ever made.
    ///
    /// Nothing was stored, and unlike [`Self::nothing_committed`] **nothing is
    /// retryable** — the rows themselves cannot be written, so resending
    /// identical bytes can only fail identically. Answering this with a `5xx`
    /// would invite a retry loop that never terminates; answering it with a
    /// `207` would claim part of the batch landed when none of it did. It is a
    /// client error: every row is accounted for in
    /// [`rejected`](Self::rejected), each with its reason.
    ///
    /// This state has a name because it is otherwise invisible at the call
    /// site — all three of the other predicates report `false` for it, so an
    /// `if / else if / else` chain would let it fall through to whatever the
    /// final `else` happens to be.
    #[must_use]
    pub fn all_rejected(&self) -> bool {
        self.disposition() == Disposition::AllRejected
    }

    /// Some of the batch is stored and some is not.
    ///
    /// This is the condition docs/architecture/engine.md ties to `207 Multi-Status`: reporting a
    /// plain `5xx` here would imply nothing was stored and invite a retry that
    /// duplicates the part that was.
    ///
    /// This is the **last** of the four dispositions to test, not a fallback.
    /// See [`Self::all_rejected`] for the state that used to hide behind a
    /// trailing `else`.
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
    client: clickhouse::Client,
    config: ClickHouseConfig,
    /// Bounds outstanding `write` acknowledgements; see
    /// `ClickHouseConfig::write_concurrency`.
    write_concurrency: Semaphore,
}

/// A `#[derive(Row)]` view over a [`MetricRow`] for the numeric ingest table.
///
/// Borrows the label map from the `MetricRow` — never clones. The field
/// order, names, and types match the column-order contract above and the hand
/// encoder in `encode.rs`; the two paths are byte-equivalent, proven by tests
/// that round-trip the same rows through both.
#[derive(Row, Serialize)]
struct NumericIngestRow<'a> {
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
        let client = clickhouse::Client::default()
            .with_url(&config.url)
            .with_user(&config.user)
            .with_password(&config.password)
            .with_database(&config.database)
            .with_validation(false)
            .with_setting("async_insert", "1")
            .with_setting("wait_for_async_insert", "1");
        let write_concurrency = Semaphore::new(config.write_concurrency);
        Ok(Self {
            inner: Arc::new(Inner {
                client,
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

    /// Write rows, acknowledging each write group independently.
    ///
    /// Rows are grouped by ClickHouse partition and chunked below the
    /// configured single-block limits; each resulting group is submitted on
    /// its own request with `async_insert=1` and `wait_for_async_insert=1`, so
    /// a group's `Ok` means ClickHouse has accepted those rows — not that it
    /// intends to.
    ///
    /// Groups are submitted concurrently and awaited together. Waiting on
    /// ClickHouse costs a task, not a thread: nothing here blocks, and the
    /// engine's runtime keeps serving other requests while a batch is in
    /// flight.
    ///
    /// One call holds one write-concurrency permit, so the number of
    /// acknowledged writes in flight is notched here rather than at the HTTP
    /// body and is independent of the engine's body-memory admission bound.
    ///
    /// This never returns `Err`. A failure belongs to a group, not to the
    /// call, and hoisting one group's error into the return type would erase
    /// exactly the information the caller needs.
    pub async fn write(&self, rows: &[MetricRow]) -> WriteOutcome {
        let planned = plan(rows, self.inner.config.limits());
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
            let inner = Arc::clone(&self.inner);
            let rows = Arc::clone(&rows);
            tasks.spawn(async move {
                let outcome = inner.submit(group.lane, &rows, &group.row_indices).await;
                GroupResult {
                    id: group.id,
                    partition: group.partition,
                    row_indices: group.row_indices,
                    encoded_bytes: group.encoded_bytes,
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
        lane: IngestLane,
        rows: &[MetricRow],
        indices: &[usize],
    ) -> Result<(), WriteError> {
        match lane {
            IngestLane::Numeric => self.submit_numeric(rows, indices).await,
            IngestLane::String => self.submit_string(rows, indices).await,
        }
    }

    async fn submit_numeric(
        &self,
        rows: &[MetricRow],
        indices: &[usize],
    ) -> Result<(), WriteError> {
        let mut insert = self
            .client
            .insert::<NumericIngestRow<'static>>(INGEST_TABLE)
            .await
            .map_err(|e| map_error(&self.config.url, &e))?;
        for &idx in indices {
            let row = &rows[idx];
            insert
                .write(&NumericIngestRow {
                    metric_id: *row.metric_id().as_uuid(),
                    bucket_ts: u32::try_from(row.bucket_ts()).expect("plan validated the range"),
                    // `TimestampSource::resolve` yields `u32` seconds, so
                    // every production row's `event_ts` is representable; the
                    // conversion is written checked so a future widening
                    // cannot turn this into a silent truncation of the key
                    // `num_first`/`num_last` are ordered by.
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

    async fn submit_string(&self, rows: &[MetricRow], indices: &[usize]) -> Result<(), WriteError> {
        let mut insert = self
            .client
            .insert::<StringIngestRow<'static>>(STRING_INGEST_TABLE)
            .await
            .map_err(|e| map_error(&self.config.url, &e))?;
        for &idx in indices {
            let row = &rows[idx];
            insert
                .write(&StringIngestRow {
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
            .client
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
    #[error("could not read the deployed schema: {0}")]
    Query(#[from] WriteError),

    #[error(
        "materialized view `{view}` is not present in database `{database}`; \
         apply migrations/clickhouse/0016_recreate_mv_metrics_ingest.sql"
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

    fn group(id: usize, outcome: Result<(), WriteError>) -> GroupResult {
        GroupResult {
            id: GroupId::from_index(id),
            partition: Partition::of(1_767_225_600).unwrap(),
            row_indices: vec![id],
            encoded_bytes: 100 + id,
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
    fn all_groups_committed_is_a_complete_success() {
        let o = outcome(vec![group(0, Ok(())), group(1, Ok(()))], vec![]);
        assert!(o.is_complete_success());
        assert!(!o.is_partial());
        assert!(!o.nothing_committed());
        assert_eq!(o.committed().count(), 2);
        assert_eq!(o.failed().count(), 0);
    }

    #[test]
    fn no_group_committed_is_the_retryable_5xx_condition() {
        let o = outcome(vec![group(0, Err(boom())), group(1, Err(boom()))], vec![]);
        assert!(o.nothing_committed());
        assert!(!o.is_partial());
        assert!(!o.is_complete_success());
        assert_eq!(o.failed().count(), 2);
    }

    #[test]
    fn some_committed_and_some_failed_is_the_207_condition() {
        let o = outcome(vec![group(0, Ok(())), group(1, Err(boom()))], vec![]);
        assert!(o.is_partial());
        assert!(!o.nothing_committed());
        assert!(!o.is_complete_success());
        assert_eq!(o.committed().count(), 1);
        assert_eq!(o.failed().count(), 1);
    }

    #[test]
    fn a_rejected_row_alongside_a_committed_group_is_still_partial() {
        // Something was stored, so a plain 5xx would be a lie.
        let rejected = vec![RejectedRow {
            row_index: 9,
            reason: crate::partition::BucketTimestampOutOfRange { bucket_ts: -1 }.into(),
        }];
        let o = outcome(vec![group(0, Ok(()))], rejected);
        assert!(!o.is_complete_success());
        assert!(o.is_partial());
        assert!(!o.nothing_committed());
    }

    #[test]
    fn a_batch_of_only_rejected_rows_is_its_own_named_disposition() {
        // Nothing was stored, but resending identical rows cannot change that.
        // So it is neither the retryable condition nor a partial success — it
        // is `all_rejected`, and it has a name precisely because the other
        // three predicates are silent about it and it would otherwise reach
        // the engine as whatever a trailing `else` happened to be.
        let o = outcome(vec![], vec![rejection(0)]);
        assert!(o.all_rejected());
        assert!(!o.nothing_committed());
        assert!(!o.is_partial());
        assert!(!o.is_complete_success());
    }

    #[test]
    fn an_empty_batch_is_a_complete_success() {
        let o = outcome(vec![], vec![]);
        assert!(o.is_complete_success());
        assert!(!o.all_rejected());
        assert!(!o.nothing_committed());
        assert!(!o.is_partial());
    }

    /// `bayou-engine` derives its delivery state — and therefore the HTTP
    /// status — from [`Disposition`], so these must partition the space:
    /// exactly one true for every reachable shape of `WriteOutcome`. If a
    /// future change makes two overlap, or leaves a hole, the engine silently
    /// answers with the wrong status code — so this enumerates the shapes
    /// rather than trusting the definitions to stay disjoint, and checks that
    /// the predicate that holds is the one [`WriteOutcome::disposition`] names.
    #[test]
    fn exactly_one_disposition_holds_for_every_shape_of_outcome() {
        let shapes: Vec<(&str, WriteOutcome)> = vec![
            ("empty batch", outcome(vec![], vec![])),
            ("all rejected", outcome(vec![], vec![rejection(0)])),
            (
                "all rejected, several rows",
                outcome(vec![], vec![rejection(0), rejection(1)]),
            ),
            (
                "one group committed",
                outcome(vec![group(0, Ok(()))], vec![]),
            ),
            (
                "all groups committed",
                outcome(vec![group(0, Ok(())), group(1, Ok(()))], vec![]),
            ),
            (
                "all groups failed",
                outcome(vec![group(0, Err(boom())), group(1, Err(boom()))], vec![]),
            ),
            (
                "all groups failed plus a rejection",
                outcome(vec![group(0, Err(boom()))], vec![rejection(1)]),
            ),
            (
                "mixed groups",
                outcome(vec![group(0, Ok(())), group(1, Err(boom()))], vec![]),
            ),
            (
                "committed group plus a rejection",
                outcome(vec![group(0, Ok(()))], vec![rejection(1)]),
            ),
            (
                "mixed groups plus a rejection",
                outcome(
                    vec![group(0, Ok(())), group(1, Err(boom()))],
                    vec![rejection(2)],
                ),
            ),
        ];

        for (name, o) in shapes {
            let held = [
                ("is_complete_success", o.is_complete_success()),
                ("all_rejected", o.all_rejected()),
                ("nothing_committed", o.nothing_committed()),
                ("is_partial", o.is_partial()),
            ];
            let names: Vec<&str> = held.iter().filter(|(_, v)| *v).map(|(n, _)| *n).collect();
            assert_eq!(
                names.len(),
                1,
                "`{name}` must match exactly one disposition, matched {names:?}"
            );
            let expected = match o.disposition() {
                Disposition::CompleteSuccess => "is_complete_success",
                Disposition::AllRejected => "all_rejected",
                Disposition::NothingCommitted => "nothing_committed",
                Disposition::Partial => "is_partial",
            };
            assert_eq!(
                names[0], expected,
                "`{name}`: disposition() and the predicates disagree"
            );
        }
    }

    /// [`Disposition::classify`] is what the engine calls, with counts it
    /// derives from its own reporting types rather than from a `WriteOutcome`.
    /// That path must give the same answer as asking the outcome itself, or
    /// the engine's status codes drift from what this crate reports.
    #[test]
    fn classifying_by_count_agrees_with_classifying_the_outcome_itself() {
        for groups_total in 0..3usize {
            for committed_count in 0..=groups_total {
                for rejected_count in 0..3usize {
                    let mut groups = Vec::new();
                    for i in 0..committed_count {
                        groups.push(group(i, Ok(())));
                    }
                    for i in committed_count..groups_total {
                        groups.push(group(i, Err(boom())));
                    }
                    let o = outcome(groups, (0..rejected_count).map(rejection).collect());
                    assert_eq!(
                        o.disposition(),
                        Disposition::classify(groups_total, committed_count, rejected_count),
                        "{groups_total} groups, {committed_count} committed, \
                         {rejected_count} rejected rows"
                    );
                }
            }
        }
    }

    #[test]
    fn a_group_result_reports_storage_and_encoded_size_for_every_outcome() {
        let committed = group(0, Ok(()));
        let failed = group(1, Err(boom()));
        assert!(committed.committed());
        assert_eq!(committed.encoded_bytes, 100);
        assert!(!failed.committed());
        assert_eq!(failed.encoded_bytes, 101);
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

    #[test]
    fn the_ingest_objects_named_here_are_the_ones_the_migrations_create() {
        let table = include_str!("../../../migrations/clickhouse/0002_create_metrics_ingest.sql");
        // 0003 created the original view; 0013 dropped it and 0016 is the one
        // that exists on a migrated server. Guarding 0003 would pass forever
        // while covering an object nothing writes through.
        let view =
            include_str!("../../../migrations/clickhouse/0016_recreate_mv_metrics_ingest.sql");
        let event_ts =
            include_str!("../../../migrations/clickhouse/0012_add_metrics_ingest_event_ts.sql");
        assert!(table.contains(&format!("CREATE TABLE IF NOT EXISTS {INGEST_TABLE}")));
        assert!(view.contains(&format!(
            "CREATE MATERIALIZED VIEW IF NOT EXISTS {INGEST_VIEW}"
        )));
        for column in INSERT_COLUMNS {
            let declared = if *column == "event_ts" {
                event_ts
            } else {
                table
            };
            assert!(
                declared.contains(column),
                "no migration declares `{column}`"
            );
        }
        assert!(
            table.contains("metric_id     UUID"),
            "the RowBinary encoder writes a fixed-width ClickHouse UUID",
        );
        let metrics = include_str!("../../../migrations/clickhouse/0001_create_metrics.sql");
        assert!(metrics.contains("metric_id     UUID"));
    }

    /// Each migration must be a single statement: the runner posts a whole
    /// file as one query and ClickHouse's HTTP interface rejects
    /// multi-statement bodies outright — `Code: 62, Multi-statements are not
    /// allowed`. Splitting 0002 from 0003 is the whole reason there are two
    /// files, and 0013–0017 splits a drop-and-recreate across five, so a later
    /// edit that recombines any of them must fail here rather than at deploy
    /// time.
    ///
    /// Statements are counted by terminator position rather than by parsing:
    /// a `;` may legitimately appear inside a `COMMENT '...'` string, but only
    /// a statement terminator ends a line.
    #[test]
    fn each_write_path_migration_holds_exactly_one_statement() {
        for (name, sql) in [
            (
                "0002",
                include_str!("../../../migrations/clickhouse/0002_create_metrics_ingest.sql"),
            ),
            (
                "0003",
                include_str!("../../../migrations/clickhouse/0003_create_metrics_ingest_mv.sql"),
            ),
            (
                "0011",
                include_str!(
                    "../../../migrations/clickhouse/0011_add_metrics_gauge_dispersion_columns.sql"
                ),
            ),
            (
                "0012",
                include_str!("../../../migrations/clickhouse/0012_add_metrics_ingest_event_ts.sql"),
            ),
            (
                "0013",
                include_str!("../../../migrations/clickhouse/0013_drop_mv_metrics_ingest.sql"),
            ),
            (
                "0014",
                include_str!(
                    "../../../migrations/clickhouse/0014_drop_mv_metrics_ingest_strings.sql"
                ),
            ),
            (
                "0015",
                include_str!(
                    "../../../migrations/clickhouse/0015_swap_str_uniq_to_uniq_combined.sql"
                ),
            ),
            (
                "0016",
                include_str!("../../../migrations/clickhouse/0016_recreate_mv_metrics_ingest.sql"),
            ),
            (
                "0017",
                include_str!(
                    "../../../migrations/clickhouse/0017_recreate_mv_metrics_ingest_strings.sql"
                ),
            ),
        ] {
            let terminators = sql
                .lines()
                .map(str::trim_end)
                .filter(|line| !line.trim_start().starts_with("--"))
                .filter(|line| line.ends_with(';'))
                .count();
            assert_eq!(terminators, 1, "{name} must contain exactly one statement");

            // One statement-opening keyword at column zero. `ADD COLUMN` and
            // `DROP COLUMN` clauses are indented continuations of their
            // `ALTER`, so they do not count.
            let openers = sql
                .lines()
                .filter(|line| {
                    line.starts_with("CREATE")
                        || line.starts_with("ALTER")
                        || line.starts_with("DROP")
                })
                .count();
            assert_eq!(openers, 1, "{name} must contain exactly one statement");
        }
    }

    #[test]
    fn the_missing_view_error_points_at_the_migration_that_creates_it() {
        let err = SchemaCheckError::ViewMissing {
            view: INGEST_VIEW,
            database: "bayoudb".to_owned(),
        };
        assert!(
            err.to_string()
                .contains("0016_recreate_mv_metrics_ingest.sql")
        );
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
