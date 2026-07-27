//! The row handed to the ClickHouse writer.

use serde_json::Value;

use crate::bucket::{Granularity, bucket_start};
use crate::extract::{JsonKind, JsonPath, NumericExtraction, extract_numeric};
use crate::labels::LabelSet;

/// One extracted row, ready for the `metrics` table.
///
/// Deliberately free of ClickHouse types and of `serde` derives — the wire
/// encoding is `bayou-clickhouse`'s problem, and a `Serialize` impl added here
/// for convenience would quietly become a format contract.
///
/// `bucket_ts` is already rounded and `label_hash` is already derived from
/// `labels`; both are invariants of construction. Build rows with
/// [`MetricRow::new`] or [`extract_row`] rather than by struct literal, so
/// `label_hash` cannot drift out of step with the labels it is supposed to
/// identify.
#[derive(Debug, Clone, PartialEq)]
pub struct MetricRow {
    /// Opaque metric-definition identity from the control plane.
    pub metric_id: String,
    /// Bucket start, Unix seconds UTC, already rounded to `granularity`.
    pub bucket_ts: i64,
    /// The bucket width this row was rounded to.
    pub granularity: Granularity,
    /// The full label set.
    pub labels: LabelSet,
    /// `labels.label_hash()`. Part of the table's sort key.
    pub label_hash: u128,
    /// The extracted measurement.
    pub value: f64,
}

impl MetricRow {
    /// Build a row, deriving `label_hash` from `labels`.
    ///
    /// `bucket_ts` is taken as given — use [`extract_row`] to have it rounded.
    #[must_use]
    pub fn new(
        metric_id: impl Into<String>,
        bucket_ts: i64,
        granularity: Granularity,
        labels: LabelSet,
        value: f64,
    ) -> Self {
        let label_hash = labels.label_hash();
        Self {
            metric_id: metric_id.into(),
            bucket_ts,
            granularity,
            labels,
            label_hash,
            value,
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
    metric_id: impl Into<String>,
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
        granularity,
        labels,
        value,
    ))
}
