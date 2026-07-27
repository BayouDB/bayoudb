//! Phase 1's extraction rule: one JSON path to one numeric value.
//!
//! One rule, hardcoded, and that is the whole of this phase's extraction
//! scope. There is no Zen dependency, no definition index, and no snapshot
//! polling — those are Phase 2, and building them now would mean designing the
//! definition model from inside the ingest handler.
//!
//! What the rule fixes, and where each part goes when Phase 2 replaces it:
//!
//! | Phase 1 | Phase 2+ |
//! | --- | --- |
//! | one hardcoded `metric_id` | the control plane's definition identity |
//! | `$.value`, walked by [`bayou_core::JsonPath`] | a Zen expression |
//! | the engine's wall clock | per-definition timestamp sourcing |
//! | 30s for everything | per-definition granularity |
//! | no labels | labels drawn from descriptor paths |
//!
//! # An event that carries no value is not an error
//!
//! Most events will not match most definitions — that is the normal steady
//! state of this system, not a fault. So an event whose `$.value` is missing or
//! non-numeric is **accepted and produces no row**. It is not reported as a
//! rejected element, because plan.md fixes exactly one element-level reason
//! code for this phase (`event_must_be_object`) and a miss is not it. The
//! response's `rows` count is what tells a producer that its events arrived and
//! matched nothing.

use bayou_core::{ExtractionFailure, Granularity, JsonPath, LabelSet, MetricRow, extract_row};

use crate::batch::Event;

/// The metric every Phase 1 row is written under.
pub const METRIC_ID: &str = "phase1.value";

/// The one path Phase 1 extracts from.
pub const VALUE_PATH: &str = "$.value";

/// The bucket width Phase 1 writes everything at: `Granularity::BAYOU`, 30s.
pub const GRANULARITY: Granularity = Granularity::BAYOU;

/// The compiled rule.
///
/// Holds the parsed [`JsonPath`] rather than the string, so the path is walked
/// per event but parsed once per process. Built at startup and shared.
#[derive(Debug, Clone)]
pub struct ExtractionRule {
    metric_id: &'static str,
    value_path: JsonPath,
    granularity: Granularity,
}

impl ExtractionRule {
    /// Phase 1's rule.
    ///
    /// # Panics
    ///
    /// If [`VALUE_PATH`] stops being a path this crate can parse. That is a
    /// compile-time constant, so a panic here is a bug in this file rather than
    /// anything a request could cause — and it fires at startup, not on the
    /// first event.
    #[must_use]
    pub fn phase_one() -> Self {
        Self {
            metric_id: METRIC_ID,
            value_path: JsonPath::parse(VALUE_PATH)
                .unwrap_or_else(|e| panic!("`{VALUE_PATH}` is not a valid path: {e}")),
            granularity: GRANULARITY,
        }
    }

    /// The path this rule reads.
    #[must_use]
    pub fn value_path(&self) -> &JsonPath {
        &self.value_path
    }

    /// Apply the rule to one event.
    ///
    /// # Errors
    ///
    /// Returns [`ExtractionFailure`] when the event carries no number at the
    /// path. That is a miss, not a rejection — see the module documentation.
    pub fn apply(
        &self,
        event: &Event,
        event_unix_seconds: i64,
    ) -> Result<MetricRow, ExtractionFailure> {
        extract_row(
            self.metric_id,
            event.value(),
            &self.value_path,
            // Phase 1 writes no labels. An empty label set is a single series,
            // not an absent one — `LabelSet::label_hash` still yields a real
            // value for it. Labels from descriptor paths arrive in Phase 3.
            LabelSet::new(),
            event_unix_seconds,
            self.granularity,
        )
    }

    /// Apply the rule across a batch.
    ///
    /// One clock read for the whole request, passed in: every event in one
    /// batch then shares a timestamp, which is both cheaper and more coherent
    /// than letting a large batch straddle a bucket boundary partway through.
    #[must_use]
    pub fn apply_batch(&self, events: &[Event], event_unix_seconds: i64) -> Extracted {
        let mut rows = Vec::with_capacity(events.len());
        let mut row_events = Vec::with_capacity(events.len());
        let mut missed = 0;

        for event in events {
            match self.apply(event, event_unix_seconds) {
                Ok(row) => {
                    rows.push(row);
                    row_events.push(event.index());
                }
                Err(failure) => {
                    missed += 1;
                    tracing::debug!(
                        event_index = event.index(),
                        reason = failure.reason(),
                        "event matched no value"
                    );
                }
            }
        }

        Extracted {
            rows,
            row_events,
            missed,
        }
    }
}

/// What a batch extracted to.
#[derive(Debug, Clone, PartialEq)]
pub struct Extracted {
    /// The rows to write, in event order.
    pub rows: Vec<MetricRow>,
    /// `row_events[i]` is the array index of the event that produced `rows[i]`.
    ///
    /// This map is the engine's alone to hold: `bayou-clickhouse` reports write
    /// groups by *row* index and never sees an event, so translating a failed
    /// group back into the events a caller should retry is only possible here.
    /// Phase 1 is one row per event at most, but the map is kept rather than
    /// assumed — the moment a second definition matches an event, an identity
    /// mapping becomes silently wrong.
    pub row_events: Vec<usize>,
    /// Accepted events that carried no number at the path.
    pub missed: usize,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::batch::Batch;

    /// 2026-07-26T12:00:07Z — deliberately not on a 30s boundary.
    const NOW: i64 = 1_785_067_207;

    fn batch(body: &str) -> Batch {
        Batch::parse(body.as_bytes()).unwrap()
    }

    #[test]
    fn the_rule_extracts_the_number_at_the_hardcoded_path() {
        let extracted =
            ExtractionRule::phase_one().apply_batch(batch(r#"{"value":42.5}"#).events(), NOW);
        assert_eq!(extracted.rows.len(), 1);
        assert_eq!(extracted.rows[0].value(), 42.5);
        assert_eq!(extracted.rows[0].metric_id(), METRIC_ID);
        assert_eq!(extracted.missed, 0);
    }

    #[test]
    fn the_bucket_is_the_wall_clock_floored_to_thirty_seconds() {
        let extracted =
            ExtractionRule::phase_one().apply_batch(batch(r#"{"value":1}"#).events(), NOW);
        let row = &extracted.rows[0];
        assert_eq!(row.granularity(), Granularity::BAYOU);
        assert_eq!(row.granularity().seconds(), 30);
        assert_eq!(row.bucket_ts(), NOW - (NOW % 30));
        assert_eq!(row.bucket_ts() % 30, 0);
        assert!(
            row.bucket_ts() <= NOW,
            "a bucket never starts after its event"
        );
    }

    #[test]
    fn every_event_in_one_batch_shares_the_same_bucket_read() {
        let extracted = ExtractionRule::phase_one().apply_batch(
            batch(r#"[{"value":1},{"value":2},{"value":3}]"#).events(),
            NOW,
        );
        let buckets: std::collections::BTreeSet<_> =
            extracted.rows.iter().map(MetricRow::bucket_ts).collect();
        assert_eq!(buckets.len(), 1);
    }

    #[test]
    fn phase_one_writes_no_labels_but_still_has_a_real_label_hash() {
        let extracted =
            ExtractionRule::phase_one().apply_batch(batch(r#"{"value":1}"#).events(), NOW);
        let row = &extracted.rows[0];
        assert!(row.labels().is_empty());
        assert_eq!(row.label_hash(), LabelSet::new().label_hash());
    }

    #[test]
    fn an_event_with_no_value_is_a_miss_not_a_rejection() {
        let b = batch(r#"[{"value":1},{"other":2},{"value":"7"},{"value":null}]"#);
        let extracted = ExtractionRule::phase_one().apply_batch(b.events(), NOW);

        assert_eq!(extracted.rows.len(), 1);
        assert_eq!(extracted.missed, 3);
        // Every element still converted; nothing was rejected.
        assert_eq!(b.accepted(), 4);
        assert!(b.rejected().is_empty());
    }

    #[test]
    fn a_numeric_looking_string_is_not_coerced() {
        // bayou-core's rule, asserted here because the engine depends on it:
        // coercion would hide exactly the producer inconsistency worth seeing.
        let extracted =
            ExtractionRule::phase_one().apply_batch(batch(r#"{"value":"42"}"#).events(), NOW);
        assert!(extracted.rows.is_empty());
        assert_eq!(extracted.missed, 1);
    }

    #[test]
    fn rows_carry_the_array_index_of_the_event_that_produced_them() {
        // Elements 1 and 3 miss, element 2 is not an object. The surviving rows
        // must still name their original positions.
        let b = batch(r#"[{"value":10},{"nope":1},"x",{"value":40},{"value":50}]"#);
        let extracted = ExtractionRule::phase_one().apply_batch(b.events(), NOW);

        assert_eq!(extracted.row_events, vec![0, 3, 4]);
        let values: Vec<f64> = extracted.rows.iter().map(MetricRow::value).collect();
        assert_eq!(values, vec![10.0, 40.0, 50.0]);
        assert_eq!(extracted.row_events.len(), extracted.rows.len());
    }

    #[test]
    fn an_empty_batch_extracts_nothing() {
        let extracted = ExtractionRule::phase_one().apply_batch(batch("[]").events(), NOW);
        assert!(extracted.rows.is_empty());
        assert!(extracted.row_events.is_empty());
        assert_eq!(extracted.missed, 0);
    }

    #[test]
    fn the_rule_is_the_one_this_phase_documents() {
        let rule = ExtractionRule::phase_one();
        assert_eq!(rule.value_path().as_str(), "$.value");
        assert_eq!(GRANULARITY.seconds(), 30);
    }

    #[test]
    fn a_nested_path_is_not_reachable_by_this_phases_rule() {
        // `$.value` is one segment. An event that nests its number elsewhere
        // misses; it does not silently find a different number.
        let extracted = ExtractionRule::phase_one()
            .apply_batch(batch(r#"{"payload":{"value":9}}"#).events(), NOW);
        assert!(extracted.rows.is_empty());
    }
}
