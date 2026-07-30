//! The row handed to the ClickHouse writer.

use serde_json::Value;

use crate::bucket::{Granularity, bucket_start};
use crate::extract::{JsonKind, JsonPath, NumericExtraction, extract_numeric};
use crate::labels::LabelSet;
use crate::metric_id::MetricId;

/// One extracted row, ready for the `metrics` table.
///
/// Deliberately free of ClickHouse types and of `serde` derives — the wire
/// encoding is `bayou-clickhouse`'s problem, and a `Serialize` impl added here
/// for convenience would quietly become a format contract.
///
/// # The `label_hash` / `labels` invariant is enforced, not documented
///
/// `label_hash` is always `labels.label_hash()` for the `labels` on the same
/// row. A row where those two disagree is precisely the silent-series-merge
/// corruption this design exists to prevent: `AggregatingMergeTree` collapses
/// on the sort key, so a wrong `label_hash` either merges two unrelated series
/// or splits one, and the stored `labels` map still looks perfectly plausible
/// afterwards.
///
/// So the fields are **private** and there is no way to set `label_hash`
/// independently. [`MetricRow::new`] and [`extract_row`] compute it from the
/// labels themselves; neither accepts it as an argument. Read the fields
/// through the accessors, or take ownership of them with
/// [`MetricRow::into_parts`].
///
/// This is private fields rather than `#[non_exhaustive]` on purpose:
/// `#[non_exhaustive]` blocks struct-literal construction but still permits
/// `row.label_hash = 0` on a row obtained legitimately, which leaves the
/// invariant merely inconvenient to break instead of impossible.
///
/// `bucket_ts` is likewise already rounded — use [`extract_row`] to have the
/// rounding done for you. `event_ts` is the same observation's **unrounded**
/// timestamp: it is what `mv_metrics_ingest` orders `num_first` / `num_last`
/// by, and it is carried rather than recomputed because rounding is lossy.
#[derive(Debug, Clone, PartialEq)]
pub struct MetricRow {
    metric_id: MetricId,
    bucket_ts: i64,
    event_ts: i64,
    granularity: Granularity,
    labels: LabelSet,
    label_hash: u128,
    value: MetricValue,
}

/// The exact value lane a row is routed through.
#[derive(Debug, Clone, PartialEq)]
pub enum MetricValue {
    Numeric(f64),
    String(String),
}

impl MetricValue {
    #[must_use]
    pub const fn kind(&self) -> MetricValueKind {
        match self {
            Self::Numeric(_) => MetricValueKind::Numeric,
            Self::String(_) => MetricValueKind::String,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MetricValueKind {
    Numeric,
    String,
}

/// The owned contents of a [`MetricRow`], from [`MetricRow::into_parts`].
///
/// Lets a writer take ownership of the `String` and `LabelSet` without
/// cloning. There is deliberately no way back: rebuilding a row goes through
/// [`MetricRow::new`], which recomputes `label_hash` rather than trusting the
/// one in here.
#[derive(Debug, Clone, PartialEq)]
pub struct MetricRowParts {
    pub metric_id: MetricId,
    pub bucket_ts: i64,
    pub event_ts: i64,
    pub granularity: Granularity,
    pub labels: LabelSet,
    pub label_hash: u128,
    pub value: MetricValue,
}

impl MetricRow {
    /// Build a row, deriving `label_hash` from `labels`.
    ///
    /// There is no variant of this that accepts a caller-supplied
    /// `label_hash`; see the type documentation for why.
    ///
    /// `bucket_ts` is taken as given — use [`extract_row`] to have it rounded
    /// from `event_ts`.
    #[must_use]
    pub fn new(
        metric_id: MetricId,
        bucket_ts: i64,
        event_ts: i64,
        granularity: Granularity,
        labels: LabelSet,
        value: f64,
    ) -> Self {
        Self::new_typed(
            metric_id,
            bucket_ts,
            event_ts,
            granularity,
            labels,
            MetricValue::Numeric(value),
        )
    }

    /// Build a string-valued row, deriving `label_hash` from `labels`.
    #[must_use]
    pub fn new_string(
        metric_id: MetricId,
        bucket_ts: i64,
        event_ts: i64,
        granularity: Granularity,
        labels: LabelSet,
        value: impl Into<String>,
    ) -> Self {
        Self::new_typed(
            metric_id,
            bucket_ts,
            event_ts,
            granularity,
            labels,
            MetricValue::String(value.into()),
        )
    }

    /// Build either value lane while preserving the row invariants.
    #[must_use]
    pub fn new_typed(
        metric_id: MetricId,
        bucket_ts: i64,
        event_ts: i64,
        granularity: Granularity,
        labels: LabelSet,
        value: MetricValue,
    ) -> Self {
        let label_hash = labels.label_hash();
        Self {
            metric_id,
            bucket_ts,
            event_ts,
            granularity,
            labels,
            label_hash,
            value,
        }
    }

    /// Opaque metric-definition identity from the control plane.
    #[must_use]
    pub const fn metric_id(&self) -> MetricId {
        self.metric_id
    }

    /// Bucket start, Unix seconds UTC, already rounded to `granularity`.
    #[must_use]
    pub fn bucket_ts(&self) -> i64 {
        self.bucket_ts
    }

    /// The observation's own timestamp, Unix seconds UTC, **not** rounded.
    ///
    /// `mv_metrics_ingest` orders `num_first` / `num_last` by
    /// `(event_ts, value)`; `bucket_ts` is too coarse to order within a bucket
    /// and `value` alone is not a timestamp.
    #[must_use]
    pub fn event_ts(&self) -> i64 {
        self.event_ts
    }

    /// The bucket width this row was rounded to.
    #[must_use]
    pub fn granularity(&self) -> Granularity {
        self.granularity
    }

    /// The full label set.
    #[must_use]
    pub fn labels(&self) -> &LabelSet {
        &self.labels
    }

    /// The label set's hash. Part of the table's sort key, and always
    /// consistent with [`MetricRow::labels`].
    #[must_use]
    pub fn label_hash(&self) -> u128 {
        self.label_hash
    }

    /// The extracted measurement, retaining its definition-declared type.
    #[must_use]
    pub const fn value(&self) -> &MetricValue {
        &self.value
    }

    /// Consume the row for its owned parts, avoiding a clone on the write
    /// path.
    #[must_use]
    pub fn into_parts(self) -> MetricRowParts {
        MetricRowParts {
            metric_id: self.metric_id,
            bucket_ts: self.bucket_ts,
            event_ts: self.event_ts,
            granularity: self.granularity,
            labels: self.labels,
            label_hash: self.label_hash,
            value: self.value,
        }
    }
}

/// Why an event produced no row.
///
/// Carries the path, because "some definition missed" is not actionable and
/// "`$.some.field` was a string" is.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ExtractionFailure {
    #[error("no value at `{path}`")]
    PathAbsent { path: String },
    #[error("value at `{path}` is {kind}, not a number")]
    NotNumeric { path: String, kind: JsonKind },
}

impl ExtractionFailure {
    /// A stable, low-cardinality reason name for observability counters.
    #[must_use]
    pub const fn reason(&self) -> &'static str {
        match self {
            Self::PathAbsent { .. } => "path_absent",
            Self::NotNumeric { .. } => "not_numeric",
        }
    }
}

/// The Phase 1 pipeline: parsed event in, writable row out.
///
/// Takes the event timestamp rather than reading a clock, which keeps this
/// crate free of IO and keeps the rounding testable. Phase 1's caller passes
/// wall-clock seconds; Phase 3 adds per-definition timestamp sourcing.
///
/// # Errors
///
/// Returns [`ExtractionFailure`] when the path holds no number.
pub fn extract_row(
    metric_id: MetricId,
    event: &Value,
    value_path: &JsonPath,
    labels: LabelSet,
    event_unix_seconds: i64,
    granularity: Granularity,
) -> Result<MetricRow, ExtractionFailure> {
    let value = match extract_numeric(event, value_path) {
        NumericExtraction::Numeric(value) => value,
        NumericExtraction::PathAbsent => {
            return Err(ExtractionFailure::PathAbsent {
                path: value_path.as_str().to_owned(),
            });
        }
        NumericExtraction::NotNumeric(kind) => {
            return Err(ExtractionFailure::NotNumeric {
                path: value_path.as_str().to_owned(),
                kind,
            });
        }
    };

    Ok(MetricRow::new(
        metric_id,
        bucket_start(event_unix_seconds, granularity),
        event_unix_seconds,
        granularity,
        labels,
        value,
    ))
}
