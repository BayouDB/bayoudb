//! The `/ingest` response body, and the status code that goes with it.
//!
//! Two independent things are reported here and they must not be conflated:
//!
//! * **Validation** — which elements converted and which did not. Per architecture documentation
//!   § *Partial Failure* this is an ordinary `200` response carrying
//!   `{ "accepted": …, "rejected": [{ "index": …, "code": … }] }`. A rejected
//!   element is a producer bug the producer must fix; nothing about it is
//!   retryable and nothing about it says the request failed.
//!
//! * **Delivery** — which write groups ClickHouse acknowledged. Per architecture documentation
//!   § *Delivery Semantics* this is what moves the status code: `207` when some
//!   groups committed and others did not, a retryable `5xx` when none did.
//!
//! # The taxonomy here is `bayou-clickhouse`'s, rendered
//!
//! Nothing in this module decides whether a failure is retryable or what kind
//! of failure it was. [`bayou_clickhouse::WriteError::is_retryable`] and
//! [`bayou_clickhouse::WriteError::kind`] answer both, and exist precisely so
//! the engine does not have to grep a message to build its `207`. This module
//! translates them onto the wire and translates *row* indices into *event*
//! indices — which is the one piece of the picture `bayou-clickhouse` cannot
//! hold, because it never sees an event.
//!
//! Note that `is_retryable` is deliberately optimistic: the write path treats
//! every ClickHouse error code it does not recognise as retryable, because a
//! needless retry costs a duplicate — an accepted outcome — while wrongly
//! giving up costs data. So [`RetryAdvice`] is advice, not a promise that a
//! retry will succeed, and nothing here assumes otherwise.

use std::collections::BTreeMap;
use bayou_clickhouse::{Disposition, GroupResult, WriteOutcome};
use serde::Serialize;

use crate::batch::RejectedEvent;

/// What a caller is told about retrying, on any response with a retryable
/// failure in it.
///
/// The duplication caveat is not a disclaimer, it is the contract: architecture documentation
/// § *Delivery Semantics* commits to at-least-once and states that v1 does not
/// promise idempotent retries. If one source event produced rows in both a
/// committed and a failed group, retrying that event re-writes the committed
/// rows too, and `AggregatingMergeTree` aggregates rather than replaces — so
/// `SUM`/`COUNT`/`AVG` inflate. That is the accepted cost of not carrying dedup
/// state in a stateless engine, and a caller is entitled to know it before
/// retrying rather than after.
pub const RETRY_NOTE: &str = "At-least-once: retry only these events. \
     v1 does not promise idempotent retries, so an event that also produced rows in a committed \
     group will duplicate those rows, inflating sum/count/avg for their series.";

/// One write group's fate, as reported to the caller.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct GroupReport {
    /// The group's id within this request, e.g. `g0`.
    pub group: String,
    /// The `toYYYYMM(bucket_ts)` partition, as ClickHouse names it.
    pub partition: String,
    /// The original array indices of the events whose rows are in this group.
    ///
    /// Ascending and deduplicated. This is the actionable half of the response:
    /// a caller retries the events named by failed groups and nothing else.
    pub event_indices: Vec<usize>,
    /// Whether ClickHouse acknowledged these rows as stored.
    pub committed: bool,
    /// Whether resending could plausibly succeed. Absent on a committed group.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retryable: Option<bool>,
    /// A stable, low-cardinality failure name: `transport`, `timeout`, `server`.
    /// Detailed ClickHouse messages remain operator-side in logs only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_kind: Option<&'static str>,
}

impl GroupReport {
    fn from_group(group: &GroupResult, row_events: &[usize]) -> Self {
        let (retryable, error_kind) = match &group.outcome {
            Ok(()) => (None, None),
            Err(e) => (Some(e.is_retryable()), Some(e.kind())),
        };
        Self {
            group: group.id.to_string(),
            partition: group.partition.to_string(),
            event_indices: event_indices(&group.row_indices, row_events),
            committed: group.committed(),
            retryable,
            error_kind,
        }
    }
}

/// A row that could not be written at all, reported against its event.
///
/// Never retryable: the row itself is the problem, so resending identical bytes
/// can only fail again. Distinct from a failed group for exactly that reason.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct UnwritableRow {
    pub event_index: usize,
    pub code: &'static str,
    pub message: String,
}

/// How a request ended, at the delivery layer.
///
/// Five states, and they are exhaustive over what a write can produce. The
/// enum exists so that every *consumer* of a delivery state — [`
/// IngestReport::http_status`] above all — has to match all of them, and
/// adding a sixth is a compile error at each such match rather than a silent
/// new path through an `else`.
///
/// That guarantee is about consumers, not about [`IngestReport::delivery`]:
/// the classifier maps `bayou-clickhouse`'s four [`Disposition`]s onto these
/// five, so a sixth variant would simply never be produced until that mapping
/// is taught to produce it. Nothing warns you there. What the compiler does
/// enforce is that every variant this enum has is answered with a status.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Delivery {
    /// No rows reached the write path at all.
    NothingToWrite,
    /// Every submitted group committed, and no row was unwritable.
    Committed,
    /// Some of the batch is stored and some is not.
    Partial,
    /// Groups were submitted and none committed. Resending is safe.
    NothingCommitted,
    /// Rows existed and every one was unwritable. Nothing was submitted, and
    /// resending them unchanged cannot help.
    AllRowsUnwritable,
}

/// What a caller should retry, and what retrying costs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RetryAdvice {
    /// Ascending, deduplicated event indices from every retryable failed group.
    pub event_indices: Vec<usize>,
    pub note: &'static str,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DiagnosticSampleScopeKind {
    Descriptor,
    Unmatched,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PlannedSampleDiagnostic {
    pub event_index: usize,
    pub scope_kind: DiagnosticSampleScopeKind,
    pub key_hash: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TargetSampleOutcome {
    NotMatched,
    RetentionDisabled,
    NotPlanned,
    Planned,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TargetSampleDiagnostic {
    pub outcome: TargetSampleOutcome,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_hash: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TargetOutcome {
    NotLoaded,
    NotCandidate,
    FilterSkipped,
    FilterFailed,
    ExtractionMissed,
    ExtractionFailed,
    RowPlanned,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TargetIngestDiagnostic {
    pub outcome: TargetOutcome,
    pub rows_planned: usize,
    pub rows_committed: usize,
    pub rows_failed: usize,
    pub rows_unwritable: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct IngestDiagnostics {
    pub snapshot_version: String,
    pub events_with_descriptor_match: usize,
    pub descriptor_matches: usize,
    pub candidate_evaluations: usize,
    pub filter_passed: usize,
    pub filter_skipped: usize,
    pub filter_failed: usize,
    pub extraction_missed: usize,
    pub extraction_failures: BTreeMap<&'static str, usize>,
    pub planned_sample_count: usize,
    pub planned_samples: Vec<PlannedSampleDiagnostic>,
    pub planned_samples_truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_sample: Option<TargetSampleDiagnostic>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<TargetIngestDiagnostic>,
}


/// The `/ingest` response body.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct IngestReport {
    /// Elements that converted.
    pub accepted: usize,
    /// Elements that did not, by original index and stable reason code.
    pub rejected: Vec<RejectedEvent>,
    /// Rows extracted from the accepted events.
    ///
    /// `accepted` above `rows` means events arrived and matched no value. That
    /// is the normal state of a system where most events match no definition,
    /// so it is a count rather than a per-event report — but it is the number
    /// that answers "my events are 200-ing and nothing appears in ClickHouse".
    pub rows: usize,
    /// Every write group this request produced, committed or not.
    pub groups: Vec<GroupReport>,
    /// Rows ClickHouse was never asked to store, because they are unwritable.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub unwritable_rows: Vec<UnwritableRow>,
    /// Present when some failure in this response is worth retrying.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry: Option<RetryAdvice>,
    /// Present only for the explicitly requested single-event diagnostic mode.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diagnostics: Option<IngestDiagnostics>,
}

impl IngestReport {
    /// Build the response from a batch's validation result and the writer's
    /// per-group acknowledgements.
    #[must_use]
    pub fn build(
        accepted: usize,
        rejected: Vec<RejectedEvent>,
        row_events: &[usize],
        outcome: &WriteOutcome,
    ) -> Self {
        let groups: Vec<GroupReport> = outcome
            .groups
            .iter()
            .map(|g| GroupReport::from_group(g, row_events))
            .collect();

        let unwritable_rows: Vec<UnwritableRow> = outcome
            .rejected
            .iter()
            .map(|r| UnwritableRow {
                event_index: event_of_row(r.row_index, row_events),
                code: r.reason.reason(),
                message: r.reason.to_string(),
            })
            .collect();

        let mut report = Self {
            accepted,
            rejected,
            rows: row_events.len(),
            groups,
            unwritable_rows,
            retry: None,
            diagnostics: None,
        };
        report.retry = report.retry_advice();
        report
    }

    /// Which delivery state this request ended in.
    ///
    /// **Derived from `bayou-clickhouse`'s [`Disposition`], not re-derived
    /// here.** [`Disposition::classify`] owns the boundaries between "every
    /// group committed", "every row unwritable", "nothing committed" and
    /// "partial"; this method calls it with the counts this report holds and
    /// then makes exactly one judgement of its own, which is to split
    /// [`Disposition::CompleteSuccess`] into [`Delivery::Committed`] and
    /// [`Delivery::NothingToWrite`]. The write path has no reason to
    /// distinguish a batch that stored everything from one that had nothing to
    /// store; `/ingest` does, because "my events are 200-ing and nothing
    /// appears in ClickHouse" is the question that state answers.
    ///
    /// That one split being the only engine-local judgement is the point. A
    /// future change to `is_partial` or `all_rejected` reaches this status code
    /// automatically instead of silently disagreeing with it — the duplication
    /// that made [`Delivery::AllRowsUnwritable`] possible in the first place is
    /// gone. That state is the one all three of the other predicates report
    /// `false` for, so chaining them with a trailing `else` let it fall into
    /// whichever branch happened to be last, which is precisely how it stayed
    /// invisible until a review found it.
    #[must_use]
    pub fn delivery(&self) -> Delivery {
        let committed = self.groups.iter().filter(|g| g.committed).count();

        match Disposition::classify(self.groups.len(), committed, self.unwritable_rows.len()) {
            // Nothing reached the write path: an empty batch, a batch whose
            // elements were all invalid, or one where every event missed the
            // extraction rule. Distinct from AllRowsUnwritable, which means
            // rows existed and were judged unwritable.
            Disposition::CompleteSuccess if self.groups.is_empty() => Delivery::NothingToWrite,
            Disposition::CompleteSuccess => Delivery::Committed,
            Disposition::AllRejected => Delivery::AllRowsUnwritable,
            Disposition::NothingCommitted => Delivery::NothingCommitted,
            Disposition::Partial => Delivery::Partial,
        }
    }

    /// The HTTP status this report is served with.
    ///
    /// * [`Delivery::Partial`] — `207`, per architecture documentation § *Delivery Semantics*.
    ///   Never a plain `5xx`, which would imply the whole request rolled back
    ///   and invite a retry that duplicates the part that did land.
    /// * [`Delivery::NothingCommitted`] — a `5xx`. `503` when resending could
    ///   plausibly work (ClickHouse unreachable, timed out, overloaded), `500`
    ///   when it could not (the bytes or the schema are wrong), because telling
    ///   a producer to retry something that can only fail again wastes its
    ///   events.
    /// * [`Delivery::AllRowsUnwritable`] — `422`. The request was well formed
    ///   and every row it produced was permanently unwritable. Not `207`:
    ///   nothing committed, so calling it partial would tell a producer some of
    ///   its data landed when none of it did. Not `5xx`: the fault is in the
    ///   rows, resending them unchanged fails identically, and a retryable
    ///   status would send the caller into a loop that cannot terminate. The
    ///   per-row detail is in `unwritable_rows`.
    /// * [`Delivery::Committed`] and [`Delivery::NothingToWrite`] — `200`,
    ///   whatever the element-level rejections say. Those are reported in the
    ///   body; they are not a failed request, and a batch with nothing to write
    ///   did not fail either.
    #[must_use]
    pub fn http_status(&self) -> u16 {
        match self.delivery() {
            Delivery::NothingToWrite | Delivery::Committed => 200,
            Delivery::Partial => 207,
            Delivery::AllRowsUnwritable => 422,
            Delivery::NothingCommitted => {
                if self.groups.iter().any(|g| g.retryable == Some(true)) {
                    503
                } else {
                    500
                }
            }
        }
    }

    /// The events worth resending, from every retryable failed group.
    ///
    /// Unwritable rows are excluded on purpose: they are permanent, so listing
    /// them would send a caller into a loop that cannot terminate.
    fn retry_advice(&self) -> Option<RetryAdvice> {
        let mut indices: Vec<usize> = self
            .groups
            .iter()
            .filter(|g| !g.committed && g.retryable == Some(true))
            .flat_map(|g| g.event_indices.iter().copied())
            .collect();

        if indices.is_empty() {
            return None;
        }
        indices.sort_unstable();
        indices.dedup();
        Some(RetryAdvice {
            event_indices: indices,
            note: RETRY_NOTE,
        })
    }
}

/// Translate a group's row indices into the event indices behind them.
///
/// Ascending and deduplicated, because one event may produce several rows in
/// one group and a caller retries events, not rows. Phase 1 is one row per
/// event, so the dedup is a no-op today — it is here because the moment a
/// second definition matches an event this becomes load-bearing, and a
/// duplicate index in a retry list is the kind of thing that survives review.
fn event_indices(row_indices: &[usize], row_events: &[usize]) -> Vec<usize> {
    let mut out: Vec<usize> = row_indices
        .iter()
        .map(|&row| event_of_row(row, row_events))
        .collect();
    out.sort_unstable();
    out.dedup();
    out
}

/// The event index behind one row index.
///
/// A row index outside the map is impossible — the writer only ever reports
/// indices into the slice it was handed — but it is not worth a panic in an
/// ingest handler, so it degrades to the row index itself and says so.
fn event_of_row(row_index: usize, row_events: &[usize]) -> usize {
    row_events.get(row_index).copied().unwrap_or_else(|| {
        tracing::error!(
            row_index,
            rows = row_events.len(),
            "write result named a row outside the batch; reporting the row index verbatim"
        );
        row_index
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn committed(group: &str, events: &[usize]) -> GroupReport {
        GroupReport {
            group: group.to_owned(),
            partition: "202607".to_owned(),
            event_indices: events.to_vec(),
            committed: true,
            retryable: None,
            error_kind: None,
        }
    }

    fn failed(group: &str, events: &[usize], retryable: bool) -> GroupReport {
        GroupReport {
            group: group.to_owned(),
            partition: "202607".to_owned(),
            event_indices: events.to_vec(),
            committed: false,
            retryable: Some(retryable),
            error_kind: Some(if retryable { "transport" } else { "server" }),
        }
    }

    fn report(groups: Vec<GroupReport>, unwritable: Vec<UnwritableRow>) -> IngestReport {
        let mut r = IngestReport {
            accepted: 0,
            rejected: Vec::new(),
            rows: 0,
            groups,
            unwritable_rows: unwritable,
            retry: None,
            diagnostics: None,
        };
        r.retry = r.retry_advice();
        r
    }

    fn unwritable(event_index: usize) -> UnwritableRow {
        UnwritableRow {
            event_index,
            code: "bucket_ts_out_of_range",
            message: "bucket_ts -1 is outside the range DateTime('UTC') can store".to_owned(),
        }
    }

    // -----------------------------------------------------------------------
    // Status selection — architecture documentation § Delivery Semantics
    // -----------------------------------------------------------------------

    #[test]
    fn everything_committed_is_a_two_hundred() {
        let r = report(vec![committed("g0", &[0]), committed("g1", &[1])], vec![]);
        assert_eq!(r.delivery(), Delivery::Committed);
        assert_eq!(r.http_status(), 200);
        assert!(r.retry.is_none());
    }

    #[test]
    fn nothing_to_write_is_a_two_hundred() {
        // An empty batch, or a batch where every event missed. Neither failed,
        // and neither is AllRowsUnwritable: no row ever existed to reject.
        let r = report(vec![], vec![]);
        assert_eq!(r.delivery(), Delivery::NothingToWrite);
        assert_eq!(r.http_status(), 200);
    }

    /// The state in which all three of `WriteOutcome`'s predicates report
    /// `false`. An `if / else if / else` over them drops it into the trailing
    /// arm; here it is named, and it must never be a 207.
    #[test]
    fn a_batch_whose_rows_are_all_unwritable_is_a_four_twenty_two() {
        let r = report(vec![], vec![unwritable(0), unwritable(1)]);
        assert_eq!(r.delivery(), Delivery::AllRowsUnwritable);
        assert_eq!(r.http_status(), 422);
        assert_ne!(
            r.http_status(),
            207,
            "nothing committed; this is not partial"
        );
        assert!(
            r.retry.is_none(),
            "unwritable rows are permanent; advising a retry would not terminate"
        );
        // The per-row detail is what makes the status actionable.
        assert_eq!(r.unwritable_rows.len(), 2);
    }

    #[test]
    fn all_rows_unwritable_is_distinguished_from_having_no_rows_at_all() {
        // Both store nothing. Only one of them is the producer's fault.
        assert_eq!(report(vec![], vec![]).delivery(), Delivery::NothingToWrite);
        assert_eq!(
            report(vec![], vec![unwritable(0)]).delivery(),
            Delivery::AllRowsUnwritable
        );
        assert_ne!(
            report(vec![], vec![]).http_status(),
            report(vec![], vec![unwritable(0)]).http_status()
        );
    }

    #[test]
    fn every_combination_of_groups_and_unwritable_rows_classifies_to_exactly_one_state() {
        // Exhaustiveness, asserted rather than assumed: no input shape may fall
        // through unclassified, and the classifier is total over the space.
        let cases: Vec<(IngestReport, Delivery)> = vec![
            (report(vec![], vec![]), Delivery::NothingToWrite),
            (
                report(vec![], vec![unwritable(0)]),
                Delivery::AllRowsUnwritable,
            ),
            (
                report(vec![committed("g0", &[0])], vec![]),
                Delivery::Committed,
            ),
            (
                report(vec![committed("g0", &[0])], vec![unwritable(1)]),
                Delivery::Partial,
            ),
            (
                report(vec![failed("g0", &[0], true)], vec![]),
                Delivery::NothingCommitted,
            ),
            (
                report(vec![failed("g0", &[0], true)], vec![unwritable(1)]),
                Delivery::NothingCommitted,
            ),
            (
                report(
                    vec![committed("g0", &[0]), failed("g1", &[1], true)],
                    vec![],
                ),
                Delivery::Partial,
            ),
        ];
        for (report, expected) in cases {
            assert_eq!(report.delivery(), expected, "{report:?}");
        }
    }

    /// The status code is a function of `bayou-clickhouse`'s disposition, and
    /// this pins that function over the whole space of shapes. It is the guard
    /// on the one thing this module still decides for itself: splitting
    /// `CompleteSuccess` in two. If a future change to the write path's
    /// boundaries — or to the split — moves a shape into a different
    /// disposition, it fails here rather than shipping a wrong status.
    #[test]
    fn the_status_code_follows_the_write_paths_own_disposition() {
        for groups_total in 0..3usize {
            for committed_count in 0..=groups_total {
                for unwritable_count in 0..3usize {
                    let mut groups = Vec::new();
                    for i in 0..committed_count {
                        groups.push(committed(&format!("g{i}"), &[i]));
                    }
                    for i in committed_count..groups_total {
                        groups.push(failed(&format!("g{i}"), &[i], true));
                    }
                    let r = report(groups, (0..unwritable_count).map(unwritable).collect());
                    let shape = format!(
                        "{groups_total} groups, {committed_count} committed, \
                         {unwritable_count} unwritable"
                    );

                    match Disposition::classify(groups_total, committed_count, unwritable_count) {
                        Disposition::CompleteSuccess => {
                            // Nothing failed, so nothing is worth a non-200 —
                            // whether or not there was anything to store.
                            assert_eq!(r.http_status(), 200, "{shape}");
                            assert_eq!(
                                r.groups.is_empty(),
                                r.delivery() == Delivery::NothingToWrite,
                                "{shape}: NothingToWrite is exactly the empty-groups half \
                                 of CompleteSuccess"
                            );
                        }
                        Disposition::AllRejected => {
                            assert_eq!(r.delivery(), Delivery::AllRowsUnwritable, "{shape}");
                            assert_eq!(r.http_status(), 422, "{shape}");
                        }
                        Disposition::NothingCommitted => {
                            assert_eq!(r.delivery(), Delivery::NothingCommitted, "{shape}");
                            // Every failed group here was built retryable.
                            assert_eq!(r.http_status(), 503, "{shape}");
                        }
                        Disposition::Partial => {
                            assert_eq!(r.delivery(), Delivery::Partial, "{shape}");
                            assert_eq!(r.http_status(), 207, "{shape}");
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn element_rejections_alone_never_move_the_status_off_two_hundred() {
        // architecture documentation shows `{accepted, rejected}` as the ordinary response shape.
        // A producer bug in one element is not a failed request.
        let mut r = report(vec![committed("g0", &[0])], vec![]);
        r.accepted = 999;
        r.rejected = vec![RejectedEvent {
            index: 41,
            code: crate::batch::EVENT_MUST_BE_OBJECT,
        }];
        assert_eq!(r.http_status(), 200);
    }

    #[test]
    fn some_committed_and_some_failed_is_a_two_hundred_and_seven() {
        let r = report(
            vec![committed("g0", &[0, 1]), failed("g1", &[2], true)],
            vec![],
        );
        assert_eq!(r.delivery(), Delivery::Partial);
        assert_eq!(r.http_status(), 207);
    }

    #[test]
    fn an_unwritable_row_alongside_a_committed_group_is_also_a_two_hundred_and_seven() {
        // Something was stored, so a 5xx — or a 422 — would be a lie.
        let r = report(vec![committed("g0", &[0])], vec![unwritable(1)]);
        assert_eq!(r.delivery(), Delivery::Partial);
        assert_eq!(r.http_status(), 207);
    }

    #[test]
    fn no_group_committed_is_a_retryable_five_oh_three() {
        let r = report(
            vec![failed("g0", &[0], true), failed("g1", &[1], true)],
            vec![],
        );
        assert_eq!(r.delivery(), Delivery::NothingCommitted);
        assert_eq!(r.http_status(), 503);
    }

    #[test]
    fn unwritable_rows_never_downgrade_a_retryable_total_failure() {
        // Groups were submitted and all failed; some rows were also unwritable.
        // The retryable half is what the caller must act on, so this stays a
        // 5xx rather than becoming the permanent 422.
        let r = report(vec![failed("g0", &[0], true)], vec![unwritable(1)]);
        assert_eq!(r.delivery(), Delivery::NothingCommitted);
        assert_eq!(r.http_status(), 503);
        assert_eq!(r.unwritable_rows.len(), 1);
    }

    #[test]
    fn no_group_committed_and_nothing_retryable_is_a_five_hundred() {
        // Malformed bytes or a wrong schema. Telling the producer to retry
        // would burn its events on something that can only fail again.
        let r = report(vec![failed("g0", &[0], false)], vec![]);
        assert_eq!(r.http_status(), 500);
        assert!(r.retry.is_none());
    }

    #[test]
    fn one_retryable_failure_among_permanent_ones_still_earns_the_five_oh_three() {
        let r = report(
            vec![failed("g0", &[0], false), failed("g1", &[1], true)],
            vec![],
        );
        assert_eq!(r.http_status(), 503);
    }

    // -----------------------------------------------------------------------
    // Retry advice
    // -----------------------------------------------------------------------

    #[test]
    fn retry_advice_names_only_the_events_in_retryable_failed_groups() {
        let r = report(
            vec![
                committed("g0", &[0, 1]),
                failed("g1", &[2, 3], true),
                failed("g2", &[4], false),
                failed("g3", &[5], true),
            ],
            vec![],
        );
        let advice = r.retry.as_ref().unwrap();
        assert_eq!(advice.event_indices, vec![2, 3, 5]);
    }

    #[test]
    fn retry_advice_excludes_unwritable_rows_because_they_are_permanent() {
        let r = report(vec![failed("g0", &[0], true)], vec![unwritable(9)]);
        assert_eq!(r.retry.as_ref().unwrap().event_indices, vec![0]);
    }

    #[test]
    fn retry_advice_states_the_at_least_once_duplication_cost() {
        let r = report(vec![failed("g0", &[0], true)], vec![]);
        let note = r.retry.as_ref().unwrap().note;
        assert!(
            note.contains("at-least-once") || note.contains("At-least-once"),
            "{note}"
        );
        assert!(note.contains("duplicate"), "{note}");
        assert!(note.contains("idempotent"), "{note}");
    }

    #[test]
    fn retry_advice_is_absent_when_there_is_nothing_worth_retrying() {
        assert!(report(vec![committed("g0", &[0])], vec![]).retry.is_none());
        assert!(
            report(vec![failed("g0", &[0], false)], vec![])
                .retry
                .is_none()
        );
    }

    #[test]
    fn retry_advice_is_sorted_and_deduplicated_across_groups() {
        let r = report(
            vec![failed("g0", &[5, 2], true), failed("g1", &[2, 0], true)],
            vec![],
        );
        assert_eq!(r.retry.as_ref().unwrap().event_indices, vec![0, 2, 5]);
    }

    // -----------------------------------------------------------------------
    // Row index -> event index
    // -----------------------------------------------------------------------

    #[test]
    fn row_indices_translate_into_the_event_indices_behind_them() {
        // Events 1 and 3 were rejected or missed, so rows 0,1,2 came from
        // events 0,2,4. A group holding rows 1 and 2 must name events 2 and 4.
        let row_events = [0, 2, 4];
        assert_eq!(event_indices(&[1, 2], &row_events), vec![2, 4]);
        assert_eq!(event_indices(&[0], &row_events), vec![0]);
        assert_eq!(event_indices(&[], &row_events), Vec::<usize>::new());
    }

    #[test]
    fn several_rows_from_one_event_name_that_event_once() {
        // Phase 1 cannot produce this; Phase 2's second definition can.
        let row_events = [7, 7, 9];
        assert_eq!(event_indices(&[0, 1, 2], &row_events), vec![7, 9]);
    }

    #[test]
    fn translated_event_indices_come_back_ascending_whatever_order_the_rows_were_in() {
        let row_events = [4, 0, 2];
        assert_eq!(event_indices(&[2, 0, 1], &row_events), vec![0, 2, 4]);
    }

    #[test]
    fn a_row_index_outside_the_batch_degrades_instead_of_panicking() {
        // Impossible from the writer, but an ingest handler must not panic on a
        // surprise. The value is reported verbatim rather than invented.
        assert_eq!(event_of_row(9, &[0, 1]), 9);
    }

    // -----------------------------------------------------------------------
    // Wire shape
    // -----------------------------------------------------------------------

    #[test]
    fn the_body_matches_the_shape_plan_md_specifies() {
        let mut r = report(vec![], vec![]);
        r.accepted = 998;
        r.rows = 998;
        r.rejected = vec![RejectedEvent {
            index: 41,
            code: crate::batch::EVENT_MUST_BE_OBJECT,
        }];
        let json = serde_json::to_value(&r).unwrap();

        assert_eq!(json["accepted"], 998);
        assert_eq!(
            json["rejected"],
            serde_json::json!([{ "index": 41, "code": "event_must_be_object" }])
        );
        // Absent rather than null when there is nothing to say.
        assert!(json.get("retry").is_none());
        assert!(json.get("unwritable_rows").is_none());
        assert!(json.get("diagnostics").is_none());
    }

    #[test]
    fn a_committed_group_carries_no_error_fields_at_all() {
        let json = serde_json::to_value(committed("g0", &[0, 1])).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "group": "g0",
                "partition": "202607",
                "event_indices": [0, 1],
                "committed": true
            })
        );
    }

    #[test]
    fn a_failed_group_carries_the_writers_own_kind_and_retryability() {
        let json = serde_json::to_value(failed("g1", &[2], true)).unwrap();
        assert_eq!(json["committed"], false);
        assert_eq!(json["retryable"], true);
        assert_eq!(json["error_kind"], "transport");
        assert!(json.get("error").is_none(), "server detail leaked: {json}");
    }
}
