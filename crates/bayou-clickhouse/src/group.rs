//! Write groups: the unit of atomicity and the unit of acknowledgement.
//!
//! From docs/architecture/engine.md § *Delivery Semantics*: rows are grouped by ClickHouse
//! partition, then chunked below the configured single-block limits. Each
//! single-partition, single-block chunk is a **write group**, submitted on its
//! own request and acknowledged on its own.
//!
//! # Why partition is the grouping key
//!
//! A block spanning *n* partitions becomes *n* parts, and ClickHouse commits
//! those parts one at a time. Such a write is therefore not atomic, and when
//! it fails partway there is no way to say from the client which rows landed.
//! Confining a group to one partition makes it exactly one part, so "the
//! request succeeded" and "these rows are stored" mean the same thing — which
//! is the property the whole `207 Multi-Status` response design rests on.
//!
//! The partition is derived from `toYYYYMM(bucket_ts)` per row. Nothing here
//! assumes how many partitions a batch spans: late arrival is unbounded by
//! design, so one request may carry a single month or several years.

use bayou_core::MetricRow;

use crate::encode::{IngestLane, encode_row};
use crate::partition::{BucketTimestampOutOfRange, Partition};

/// Identifies a write group within one call to
/// [`crate::MetricWriter::write`].
///
/// Scoped to the call, not globally unique: the engine correlates these with
/// the request it is answering, and a value that had to be unique across
/// processes would need coordination this crate has no reason to own.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct GroupId(usize);

impl GroupId {
    /// The group's index within the batch.
    #[must_use]
    pub const fn as_usize(self) -> usize {
        self.0
    }

    /// Build an id for synthetic outcomes in downstream telemetry tests.
    ///
    /// The write path never uses this — [`plan`] assigns ids from the group's
    /// own position, so an id always indexes the group it names.
    #[doc(hidden)]
    pub const fn from_index(index: usize) -> Self {
        Self(index)
    }
}

impl std::fmt::Display for GroupId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "g{}", self.0)
    }
}

/// A single-partition, single-block chunk of rows, encoded and ready to send.
pub(crate) struct WriteGroup {
    pub(crate) id: GroupId,
    pub(crate) partition: Partition,
    pub(crate) lane: IngestLane,
    /// Indices into the slice the caller passed to
    /// [`crate::MetricWriter::write`], in the order they appeared.
    pub(crate) row_indices: Vec<usize>,
    pub(crate) encoded_bytes: usize,
}

/// A row that never reached a group because it cannot be written at all.
#[derive(Debug, Clone, PartialEq)]
pub struct RejectedRow {
    /// Index into the slice the caller passed to
    /// [`crate::MetricWriter::write`].
    pub row_index: usize,
    /// Why the row is unwritable.
    pub reason: RowRejection,
}

/// Why a row cannot be written, as opposed to why a write failed.
///
/// Separate from [`crate::WriteError`] on purpose. A write error may be
/// retryable; a rejection never is, because the row itself is the problem and
/// resending identical bytes cannot change the outcome. Collapsing the two
/// would tell the engine to retry something that can only fail again.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum RowRejection {
    /// `bucket_ts` is outside the range `DateTime('UTC')` can store.
    ///
    /// ClickHouse would saturate rather than complain, so this is caught here
    /// — the last point at which the true value still exists.
    #[error(transparent)]
    BucketTimestampOutOfRange(#[from] BucketTimestampOutOfRange),
    /// A numeric observation's unrounded timestamp cannot be stored.
    #[error(
        "event_ts {event_ts} is outside the range DateTime('UTC') can store (0 ..= 4294967295)"
    )]
    EventTimestampOutOfRange { event_ts: i64 },
}

/// A stable, low-cardinality reason name for observability counters.
impl RowRejection {
    #[must_use]
    pub const fn reason(&self) -> &'static str {
        match self {
            Self::BucketTimestampOutOfRange(_) => "bucket_ts_out_of_range",
            Self::EventTimestampOutOfRange { .. } => "event_ts_out_of_range",
        }
    }
}

/// How large a single write group may get.
///
/// Both defaults are grounded in this server's own settings rather than
/// guessed; see [`crate::ClickHouseConfig`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct GroupLimits {
    pub(crate) max_rows: usize,
    pub(crate) max_bytes: usize,
}

/// One partition's encoded rows, accumulated in arrival order.
///
/// A `Vec` of these rather than a map keyed by partition: a batch spans a
/// handful of partitions in practice, so the linear scan is cheaper than
/// hashing, and it preserves first-appearance ordering for free — which is
/// what makes the resulting group order stable and a failing batch
/// reproducible.
struct PartitionBucket {
    partition: Partition,
    lane: IngestLane,
    /// `(index into the caller's slice, that row's RowBinary encoded length)`.
    rows: Vec<(usize, usize)>,
}

/// The result of splitting a batch: groups to send, plus rows that cannot be.
pub(crate) struct Plan {
    pub(crate) groups: Vec<WriteGroup>,
    pub(crate) rejected: Vec<RejectedRow>,
}

/// Split a batch into write groups.
///
/// Rows are bucketed by partition in first-appearance order — so the resulting
/// group order is stable and reproducible for a given input, which makes a
/// failing batch reproducible too — and each partition's rows are then chunked
/// to the limits.
#[cfg(test)]
pub(crate) fn plan(rows: &[MetricRow], limits: GroupLimits) -> Plan {
    plan_with_overhead(rows, limits, 0)
}

pub(crate) fn plan_with_tenant(rows: &[MetricRow], limits: GroupLimits, tenant_id: &str) -> Plan {
    let mut n = tenant_id.len();
    let mut prefix = 1;
    while n >= 128 {
        n >>= 7;
        prefix += 1;
    }
    plan_with_overhead(rows, limits, tenant_id.len() + prefix)
}

fn plan_with_overhead(rows: &[MetricRow], limits: GroupLimits, overhead: usize) -> Plan {
    let mut rejected = Vec::new();
    // Rows of one partition, in the order they arrived, each already encoded.
    let mut buckets: Vec<PartitionBucket> = Vec::new();

    for (row_index, row) in rows.iter().enumerate() {
        match encode_row(row) {
            Ok(mut encoded) => {
                encoded.byte_len += overhead;
                let bucket = match buckets.iter_mut().find(|bucket| {
                    bucket.partition == encoded.partition && bucket.lane == encoded.lane
                }) {
                    Some(bucket) => bucket,
                    None => {
                        buckets.push(PartitionBucket {
                            partition: encoded.partition,
                            lane: encoded.lane,
                            rows: Vec::new(),
                        });
                        buckets.last_mut().expect("just pushed")
                    }
                };
                bucket.rows.push((row_index, encoded.byte_len));
            }
            Err(reason) => rejected.push(RejectedRow { row_index, reason }),
        }
    }

    let mut groups = Vec::new();
    for PartitionBucket {
        partition,
        lane,
        rows,
    } in buckets
    {
        let mut row_indices = Vec::new();
        let mut encoded_bytes: usize = 0;

        for (row_index, bytes) in rows {
            // Close the current group before it would exceed either limit —
            // but never emit an empty one, so a single row larger than
            // `max_bytes` still gets its own group and its own honest error
            // from the server rather than being silently dropped here.
            let would_exceed =
                row_indices.len() >= limits.max_rows || encoded_bytes + bytes > limits.max_bytes;
            if would_exceed && !row_indices.is_empty() {
                groups.push(WriteGroup {
                    id: GroupId(groups.len()),
                    partition,
                    lane,
                    row_indices: std::mem::take(&mut row_indices),
                    encoded_bytes,
                });
                encoded_bytes = 0;
            }
            row_indices.push(row_index);
            encoded_bytes += bytes;
        }

        if !row_indices.is_empty() {
            groups.push(WriteGroup {
                id: GroupId(groups.len()),
                partition,
                lane,
                row_indices,
                encoded_bytes,
            });
        }
    }

    Plan { groups, rejected }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bayou_core::{Granularity, LabelSet, MetricId};

    const JAN_2026: i64 = 1_767_225_600;
    const FEB_2026: i64 = 1_769_904_000;
    const MAR_2026: i64 = 1_772_323_200;

    fn row(bucket_ts: i64, value: f64) -> MetricRow {
        MetricRow::new(
            MetricId::from_u128(1),
            bucket_ts,
            bucket_ts,
            Granularity::BAYOU,
            LabelSet::from_pairs([("region", "us-east")]),
            value,
        )
    }

    fn generous() -> GroupLimits {
        GroupLimits {
            max_rows: 1_000_000,
            max_bytes: 64 * 1024 * 1024,
        }
    }

    #[test]
    fn rows_in_one_partition_form_one_group() {
        let rows = vec![row(JAN_2026, 1.0), row(JAN_2026 + 60, 2.0)];
        let plan = plan(&rows, generous());
        assert_eq!(plan.groups.len(), 1);
        assert_eq!(plan.groups[0].partition, Partition::of(JAN_2026).unwrap());
        assert_eq!(plan.groups[0].row_indices, vec![0, 1]);
        assert_eq!(
            plan.groups[0].encoded_bytes,
            encode_row(&rows[0]).unwrap().byte_len + encode_row(&rows[1]).unwrap().byte_len
        );
        assert!(plan.groups[0].encoded_bytes <= generous().max_bytes);
        assert!(plan.rejected.is_empty());
    }

    #[test]
    fn rows_in_different_partitions_never_share_a_group() {
        let rows = vec![
            row(JAN_2026, 1.0),
            row(FEB_2026, 2.0),
            row(JAN_2026 + 60, 3.0),
            row(MAR_2026, 4.0),
        ];
        let plan = plan(&rows, generous());
        assert_eq!(plan.groups.len(), 3);
        assert_eq!(plan.groups[0].partition.as_u32(), 202601);
        assert_eq!(plan.groups[0].row_indices, vec![0, 2]);
        assert_eq!(plan.groups[1].partition.as_u32(), 202602);
        assert_eq!(plan.groups[1].row_indices, vec![1]);
        assert_eq!(plan.groups[2].partition.as_u32(), 202603);
        assert_eq!(plan.groups[2].row_indices, vec![3]);
    }

    #[test]
    fn the_number_of_groups_follows_the_data_not_a_fixed_assumption() {
        // Forty months of late-arriving data: forty partitions, forty groups.
        let mut rows = Vec::new();
        let mut t = JAN_2026;
        for i in 0..40 {
            rows.push(row(t, f64::from(i)));
            t += 31 * 86_400;
        }
        let plan = plan(&rows, generous());
        let distinct: std::collections::BTreeSet<_> =
            plan.groups.iter().map(|g| g.partition).collect();
        assert_eq!(plan.groups.len(), distinct.len());
        assert!(
            plan.groups.len() >= 38,
            "expected roughly one group per month, got {}",
            plan.groups.len()
        );
    }

    #[test]
    fn group_ids_are_unique_and_index_the_groups_they_name() {
        let rows = vec![row(JAN_2026, 1.0), row(FEB_2026, 2.0), row(MAR_2026, 3.0)];
        let plan = plan(&rows, generous());
        for (i, group) in plan.groups.iter().enumerate() {
            assert_eq!(group.id, GroupId(i));
            assert_eq!(group.id.as_usize(), i);
        }
    }

    #[test]
    fn every_input_row_appears_in_exactly_one_group() {
        let rows: Vec<_> = (0..50)
            .map(|i| row(JAN_2026 + i64::from(i) * 200_000, f64::from(i)))
            .collect();
        let plan = plan(&rows, generous());
        let mut seen: Vec<usize> = plan
            .groups
            .iter()
            .flat_map(|g| g.row_indices.iter().copied())
            .collect();
        seen.sort_unstable();
        assert_eq!(seen, (0..50).collect::<Vec<_>>());
    }

    #[test]
    fn a_partition_is_chunked_when_it_exceeds_the_row_limit() {
        let rows: Vec<_> = (0..10).map(|i| row(JAN_2026, f64::from(i))).collect();
        let limits = GroupLimits {
            max_rows: 3,
            max_bytes: usize::MAX,
        };
        let plan = plan(&rows, limits);
        assert_eq!(plan.groups.len(), 4);
        assert_eq!(plan.groups[0].row_indices, vec![0, 1, 2]);
        assert_eq!(plan.groups[1].row_indices, vec![3, 4, 5]);
        assert_eq!(plan.groups[2].row_indices, vec![6, 7, 8]);
        assert_eq!(plan.groups[3].row_indices, vec![9]);
        // Chunking splits a partition; it never merges two.
        for group in &plan.groups {
            assert_eq!(group.partition.as_u32(), 202601);
        }
    }

    #[test]
    fn a_partition_is_chunked_when_it_exceeds_the_byte_limit() {
        let rows: Vec<_> = (0..8).map(|i| row(JAN_2026, f64::from(i))).collect();
        let one_row_len = encode_row(&rows[0]).unwrap().byte_len;
        let limits = GroupLimits {
            max_rows: usize::MAX,
            max_bytes: one_row_len * 3,
        };
        let plan = plan(&rows, limits);
        assert_eq!(plan.groups.len(), 3);
        assert_eq!(
            plan.groups
                .iter()
                .map(|group| group.encoded_bytes)
                .sum::<usize>(),
            one_row_len * rows.len(),
            "chunking must report every encoded byte exactly once"
        );
        assert_eq!(plan.groups[0].encoded_bytes, limits.max_bytes);
        for group in &plan.groups {
            assert!(
                group.encoded_bytes <= limits.max_bytes,
                "group body {} exceeds the byte limit",
                group.encoded_bytes
            );
        }
    }

    #[test]
    fn a_single_row_larger_than_the_byte_limit_still_gets_its_own_group() {
        // Never silently dropped. It goes to the server and fails honestly
        // there, or succeeds — either way the caller hears about it.
        let rows = vec![row(JAN_2026, 1.0)];
        let limits = GroupLimits {
            max_rows: 100,
            max_bytes: 1,
        };
        let plan = plan(&rows, limits);
        assert_eq!(plan.groups.len(), 1);
        assert_eq!(plan.groups[0].row_indices, vec![0]);
        assert_eq!(
            plan.groups[0].encoded_bytes,
            encode_row(&rows[0]).unwrap().byte_len
        );
        assert!(plan.groups[0].encoded_bytes > limits.max_bytes);
        assert!(plan.rejected.is_empty());
    }

    #[test]
    fn a_group_body_is_the_concatenation_of_its_rows_encodings() {
        let rows = vec![row(JAN_2026, 1.0), row(JAN_2026, 2.0)];
        let plan = plan(&rows, generous());
        assert_eq!(
            plan.groups[0].encoded_bytes,
            encode_row(&rows[0]).unwrap().byte_len + encode_row(&rows[1]).unwrap().byte_len
        );
    }

    #[test]
    fn an_unwritable_row_is_rejected_by_index_and_the_rest_still_group() {
        let rows = vec![row(JAN_2026, 1.0), row(-1, 2.0), row(FEB_2026, 3.0)];
        let plan = plan(&rows, generous());

        assert_eq!(plan.rejected.len(), 1);
        assert_eq!(plan.rejected[0].row_index, 1);
        assert_eq!(plan.rejected[0].reason.reason(), "bucket_ts_out_of_range");
        assert!(matches!(
            plan.rejected[0].reason,
            RowRejection::BucketTimestampOutOfRange(BucketTimestampOutOfRange { bucket_ts: -1 })
        ));

        // One poisoned row does not cost the other two their write.
        assert_eq!(plan.groups.len(), 2);
        assert_eq!(plan.groups[0].row_indices, vec![0]);
        assert_eq!(plan.groups[1].row_indices, vec![2]);
    }

    #[test]
    fn a_batch_of_only_unwritable_rows_produces_no_groups() {
        let rows = vec![row(-1, 1.0), row(i64::from(u32::MAX) + 1, 2.0)];
        let plan = plan(&rows, generous());
        assert!(plan.groups.is_empty());
        assert_eq!(plan.rejected.len(), 2);
    }

    #[test]
    fn an_empty_batch_produces_nothing_at_all() {
        let plan = plan(&[], generous());
        assert!(plan.groups.is_empty());
        assert!(plan.rejected.is_empty());
    }
}

#[cfg(test)]
mod properties {
    use super::*;
    use bayou_core::{Granularity, LabelSet, MetricId, bucket_start};
    use hegel::{TestCase, generators as gs};

    #[hegel::test]
    fn write_planning_rejects_numeric_event_timestamps_even_when_the_bucket_fits(tc: TestCase) {
        let delta = tc.draw(gs::integers::<i64>().min_value(1).max_value(100_000));
        let granularity = Granularity::from_seconds(u32::MAX).unwrap();
        let event_ts = i64::from(u32::MAX) + delta;
        let bucket_ts = bucket_start(event_ts, granularity);
        let metric = MetricId::from_u128(1);
        let labels = LabelSet::new();
        let rows = [
            MetricRow::new(
                metric,
                bucket_ts,
                bucket_ts,
                granularity,
                labels.clone(),
                1.0,
            ),
            MetricRow::new(
                metric,
                bucket_ts,
                event_ts,
                granularity,
                labels.clone(),
                2.0,
            ),
            MetricRow::new_string(
                metric,
                bucket_ts,
                event_ts,
                granularity,
                labels,
                "no event_ts column",
            ),
        ];
        let plan = plan(
            &rows,
            GroupLimits {
                max_rows: 10,
                max_bytes: 1000,
            },
        );
        assert_eq!(
            plan.groups
                .iter()
                .flat_map(|group| group.row_indices.iter().copied())
                .collect::<Vec<_>>(),
            [0, 2]
        );
        assert_eq!(plan.rejected.len(), 1);
        assert_eq!(plan.rejected[0].row_index, 1);
        assert_eq!(plan.rejected[0].reason.reason(), "event_ts_out_of_range");
    }
}

#[cfg(test)]
#[hegel::test]
fn write_groups_follow_first_appearance_and_greedy_limits(tc: hegel::TestCase) {
    use bayou_core::{Granularity, LabelSet, MetricId, MetricValue};
    use hegel::generators as gs;

    let kinds = tc.draw(gs::vecs(gs::integers::<usize>().max_value(6)).max_size(30));
    let mut rows = Vec::new();
    let mut sizes = Vec::new();
    let mut partitions = Vec::new();
    let mut rejected = Vec::new();
    let max_rows = tc.draw(gs::integers::<usize>().min_value(1).max_value(6));
    let max_bytes = tc.draw(gs::integers::<usize>().min_value(1).max_value(800));
    let tenant_len = tc.draw(gs::integers::<usize>().min_value(125).max_value(130));
    let tenant_bytes = tenant_len + if tenant_len < 128 { 1 } else { 2 };
    for (index, kind) in kinds.into_iter().enumerate() {
        let (date, month) = [
            (0, 197001),
            (2_678_400, 197002),
            (5_097_600, 197003),
            (-1, 0),
        ][kind / 2];
        let (value, bytes, lane) = if kind % 2 == 0 {
            (MetricValue::Numeric(1.0), 53, IngestLane::Numeric)
        } else {
            let len = tc.draw(gs::integers::<usize>().min_value(125).max_value(130));
            (
                MetricValue::String("x".repeat(len)),
                41 + len + if len < 128 { 1 } else { 2 },
                IngestLane::String,
            )
        };
        rows.push(MetricRow::new_typed(
            MetricId::from_u128(1),
            date,
            date,
            Granularity::BAYOU,
            LabelSet::new(),
            value,
        ));
        sizes.push(tenant_bytes + bytes);
        partitions.push((month, lane));
        if month == 0 {
            rejected.push(index);
        }
    }
    let plan = plan_with_tenant(
        &rows,
        GroupLimits {
            max_rows,
            max_bytes,
        },
        &"t".repeat(tenant_len),
    );
    assert_eq!(
        plan.rejected
            .iter()
            .map(|r| r.row_index)
            .collect::<Vec<_>>(),
        rejected
    );
    let mut keys = Vec::new();
    for &key in &partitions {
        if key.0 != 0 && !keys.contains(&key) {
            keys.push(key);
        }
    }
    let mut groups = plan.groups.iter().peekable();
    let mut id = 0;
    for key in keys {
        let expected: Vec<_> = partitions
            .iter()
            .enumerate()
            .filter(|&(_, &k)| k == key)
            .map(|(i, _)| i)
            .collect();
        let mut covered = Vec::new();
        let mut previous: Option<(usize, usize)> = None;
        while groups
            .peek()
            .is_some_and(|group| (group.partition.as_u32(), group.lane) == key)
        {
            let group = groups.next().unwrap();
            assert!(!group.row_indices.is_empty());
            let bytes: usize = group.row_indices.iter().map(|&i| sizes[i]).sum();
            let count = group.row_indices.len();
            assert_eq!(group.encoded_bytes, bytes);
            assert!(count <= max_rows && (bytes <= max_bytes || count == 1));
            if let Some((prior_count, prior_bytes)) = previous {
                assert!(
                    prior_count == max_rows
                        || prior_bytes + sizes[group.row_indices[0]] > max_bytes
                );
            }
            assert_eq!(group.id.as_usize(), id);
            id += 1;
            previous = Some((count, bytes));
            covered.extend_from_slice(&group.row_indices);
        }
        assert_eq!(covered, expected);
    }
    assert!(groups.next().is_none());
}
