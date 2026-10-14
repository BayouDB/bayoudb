//! The write path against a real ClickHouse.
//!
//! Every test here creates and drops its own database (see `bayou-testkit`), so
//! nothing in this file ever touches the development `bayoudb.metrics`.
//!
//! All of them carry `#[ignore]`: a plain `cargo test` on a machine with no
//! stack running reports them as ignored rather than passing vacuously or
//! failing on a connection error. `--include-ignored` opts in.

use bayou_clickhouse::{
    AsyncInsertMode, ClickHouseConfig, MetricWriter, Partition, QuantileAccuracy, RowRejection,
    SchemaCheckError, WriteError,
};
use bayou_core::{Granularity, LabelSet, MetricId, MetricRow};

/// 2026-01-15T00:00:00Z — partition 202601.
const JAN: i64 = 1_768_435_200;
/// 2026-02-15T00:00:00Z — partition 202602.
const FEB: i64 = 1_771_113_600;
/// 2026-03-15T00:00:00Z — partition 202603.
const MAR: i64 = 1_773_532_800;

fn row(metric: &str, bucket_ts: i64, labels: LabelSet, value: f64) -> MetricRow {
    row_at(metric, bucket_ts, bucket_ts, labels, value)
}

/// A row whose observation timestamp is not its bucket start — the shape
/// `num_first` / `num_last` are ordered by.
fn row_at(metric: &str, bucket_ts: i64, event_ts: i64, labels: LabelSet, value: f64) -> MetricRow {
    let id = match metric {
        "checkout_latency" => MetricId::from_u128(1),
        "m" => MetricId::from_u128(2),
        "good" => MetricId::from_u128(3),
        "pre_epoch" => MetricId::from_u128(4),
        "post_2106" => MetricId::from_u128(5),
        other
            if other
                .strip_prefix('m')
                .is_some_and(|suffix| !suffix.is_empty()) =>
        {
            MetricId::from_u128(1_000 + other[1..].parse::<u128>().expect("numeric test suffix"))
        }
        other => panic!("unregistered test metric {other}"),
    };
    MetricRow::new(id, bucket_ts, event_ts, Granularity::BAYOU, labels, value)
}

fn us_east() -> LabelSet {
    LabelSet::from_pairs([("region", "us-east"), ("platform", "pc")])
}

// ---------------------------------------------------------------------------
// The round trip that decides the design: plain rows in, merged states out.
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn string_rows_populate_uniq_and_leave_every_numeric_state_empty() {
    let db = bayou_testkit::clickhouse().await;
    let writer = db.client();
    let metric_id = MetricId::from_u128(99);
    let rows = vec![
        MetricRow::new_string(
            metric_id,
            JAN,
            JAN,
            Granularity::SPILLWAY,
            LabelSet::new(),
            "east",
        ),
        MetricRow::new_string(
            metric_id,
            JAN,
            JAN + 1,
            Granularity::SPILLWAY,
            LabelSet::new(),
            "west",
        ),
        MetricRow::new_string(
            metric_id,
            JAN,
            JAN + 2,
            Granularity::SPILLWAY,
            LabelSet::new(),
            "east",
        ),
    ];
    let outcome = writer
        .write("default", &rows, AsyncInsertMode::WaitForFlush)
        .await;
    assert!(outcome.is_complete_success(), "{outcome:?}");

    // `uniqCombined(14)` is exact in the small regime, so 2 is still 2 — and
    // the numeric states stay empty, which is what `AggregateFunction` over
    // `SimpleAggregateFunction` exists to make representable.
    let read = db.scalar(&format!(
        "SELECT uniqCombinedMerge(14)(str_uniq), countMerge(num_count) FROM metrics WHERE metric_id = '{metric_id}'"
    )).await;
    assert_eq!(read, "2\t0");
}

/// Write through the real path, read back every aggregate — including a
/// percentile out of the sketch — and check the numbers.
#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn rows_written_through_the_ingest_view_read_back_as_merged_aggregates() {
    let db = bayou_testkit::clickhouse().await;
    let writer = db.client();

    // 1..=1000 into one bucket, so every aggregate has a known exact answer:
    // the true p50 is 500.5 and the population variance is (n^2 - 1)/12.
    //
    // `event_ts` cycles across the bucket's 30 seconds, so `first`/`last` are
    // decided by the timestamp half of the ordering key and then by the value
    // half among the observations sharing an extreme second — not by arrival
    // order, and not by min/max of the whole bucket.
    let rows: Vec<_> = (1..=1000)
        .map(|i| {
            row_at(
                "checkout_latency",
                JAN,
                JAN + i64::from((i - 1) % 30),
                us_east(),
                f64::from(i),
            )
        })
        .collect();

    let outcome = writer
        .write("default", &rows, AsyncInsertMode::WaitForFlush)
        .await;
    assert!(
        outcome.is_complete_success(),
        "write failed: {:?}",
        outcome.failed().collect::<Vec<_>>()
    );

    // Force the background merge so this asserts on genuinely merged states
    // rather than on query-time grouping over one part.
    db.optimize_metrics().await;

    let read = db
        .scalar(
            "SELECT
                 countMerge(num_count),
                 sumMerge(num_sum),
                 minMerge(num_min),
                 maxMerge(num_max),
                 avgMerge(num_avg),
                 argMinMerge(num_first),
                 argMaxMerge(num_last),
                 varPopMerge(num_var),
                 quantilesDDMerge(0.01, 0.5, 0.99, 0.999)(num_quantiles)
             FROM metrics
             WHERE metric_id = '00000000-0000-0000-0000-000000000001'",
        )
        .await;
    let fields: Vec<&str> = read.split('\t').collect();

    assert_eq!(fields[0], "1000", "countMerge");
    assert_eq!(fields[1].parse::<f64>().unwrap(), 500_500.0, "sumMerge");
    assert_eq!(fields[2].parse::<f64>().unwrap(), 1.0, "minMerge");
    assert_eq!(fields[3].parse::<f64>().unwrap(), 1000.0, "maxMerge");
    assert_eq!(fields[4].parse::<f64>().unwrap(), 500.5, "avgMerge");
    // Second JAN+0 holds i = 1, 31, ... 991; the tuple's value half picks 1.
    assert_eq!(fields[5].parse::<f64>().unwrap(), 1.0, "argMinMerge");
    // Second JAN+29 holds i = 30, 60, ... 990; the tuple's value half picks 990.
    assert_eq!(fields[6].parse::<f64>().unwrap(), 990.0, "argMaxMerge");
    assert_eq!(
        fields[7].parse::<f64>().unwrap(),
        83_333.25,
        "varPopMerge — population variance of 1..=1000"
    );

    // The sketch. This is the part that proves the states were built at all,
    // and built at the right accuracy: a DDSketch at relative accuracy 0.01
    // must land every quantile within 1% of the true value.
    let quantiles: Vec<f64> = fields[8]
        .trim_matches(['[', ']'])
        .split(',')
        .map(|s| s.trim().parse().unwrap())
        .collect();
    assert_eq!(quantiles.len(), 3, "p50, p99, p999 from one stored state");

    for (label, got, truth) in [
        ("p50", quantiles[0], 500.5),
        ("p99", quantiles[1], 990.0),
        ("p999", quantiles[2], 999.5),
    ] {
        let relative_error = (got - truth).abs() / truth;
        assert!(
            relative_error <= QuantileAccuracy::PINNED.as_f64(),
            "{label} = {got}, true {truth}, relative error {relative_error} \
             exceeds the pinned accuracy {}",
            QuantileAccuracy::PINNED.as_f64()
        );
    }
}

/// Ties on `event_ts` resolve the same way regardless of arrival order, and
/// the same way before and after a background merge.
///
/// This is the whole reason `num_first`/`num_last` are ordered by the
/// composite `(event_ts, value)` rather than by `event_ts` alone. `event_ts`
/// is whole seconds and the finest granularity preset is 5s, so ties are
/// routine. With a bare timestamp, `argMax` picks by arrival order *and
/// changes its mind after `OPTIMIZE FINAL`, silently.
///
/// The rows go out as three separate write batches so they land in three
/// parts, with the tied seconds split across them.
#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn tied_event_timestamps_resolve_identically_across_blocks_and_merges() {
    let db = bayou_testkit::clickhouse().await;
    let writer = db.client();

    // Two tied seconds: JAN+0 carries {10, 30} and JAN+2 carries {50, 90},
    // interleaved across the three blocks. `first` must be 10 (earliest
    // second, smaller value) and `last` must be 90 (latest second, larger
    // value) for every arrival order.
    let blocks = [
        vec![
            row_at("m", JAN, JAN + 2, us_east(), 90.0),
            row_at("m", JAN, JAN, us_east(), 30.0),
        ],
        vec![
            row_at("m", JAN, JAN, us_east(), 10.0),
            row_at("m", JAN, JAN + 1, us_east(), 70.0),
        ],
        vec![row_at("m", JAN, JAN + 2, us_east(), 50.0)],
    ];
    for block in &blocks {
        assert!(
            writer
                .write("default", block, AsyncInsertMode::WaitForFlush)
                .await
                .is_complete_success()
        );
    }

    let query = "SELECT argMinMerge(num_first), argMaxMerge(num_last), varPopMerge(num_var)
                 FROM metrics WHERE metric_id = '00000000-0000-0000-0000-000000000002'";
    let before = db.scalar(query).await;
    db.optimize_metrics().await;
    let after = db.scalar(query).await;

    assert_eq!(
        before, after,
        "a background merge changed the tie resolution"
    );
    let fields: Vec<&str> = after.split('\t').collect();
    assert_eq!(fields[0].parse::<f64>().unwrap(), 10.0, "first");
    assert_eq!(fields[1].parse::<f64>().unwrap(), 90.0, "last");
    // Population variance of {10, 30, 50, 70, 90}: mean 50, mean square
    // deviation 800.
    assert_eq!(fields[2].parse::<f64>().unwrap(), 800.0, "variance");
}

/// A single-observation bucket reads `variance` as `0`, not `nan`.
///
/// `varSamp` is undefined at n = 1 and returns `nan`, which the Query API
/// service rejects as upstream corruption — so a one-observation series, which
/// is routine at 5s granularity, would 500. `varPop` is why it does not.
#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn a_single_observation_bucket_has_zero_variance_rather_than_nan() {
    let db = bayou_testkit::clickhouse().await;
    let rows = vec![row("m", JAN, us_east(), 42.0)];
    assert!(
        db.client()
            .write("default", &rows, AsyncInsertMode::WaitForFlush)
            .await
            .is_complete_success()
    );

    let read = db
        .scalar(
            "SELECT argMinMerge(num_first), argMaxMerge(num_last),
                    varPopMerge(num_var), sqrt(varPopMerge(num_var))
             FROM metrics",
        )
        .await;
    assert_eq!(read, "42\t42\t0\t0");
}

/// The descriptive columns survive the trip, and the label map is intact.
#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn the_descriptive_columns_and_the_full_label_map_are_stored() {
    let db = bayou_testkit::clickhouse().await;
    let rows = vec![row("m", JAN, us_east(), 1.0)];
    assert!(
        db.client()
            .write("default", &rows, AsyncInsertMode::WaitForFlush)
            .await
            .is_complete_success()
    );

    let read = db
        .scalar(
            "SELECT tenant_id, granularity_s, toString(labels), toString(bucket_ts)
             FROM metrics LIMIT 1",
        )
        .await;
    let fields: Vec<&str> = read.split('\t').collect();
    assert_eq!(fields[0], "default", "tenant_id is supplied by the view");
    assert_eq!(fields[1], "30", "granularity_s");
    assert_eq!(fields[2], "{'platform':'pc','region':'us-east'}");
    assert_eq!(fields[3], "2026-01-15 00:00:00");
}

/// A string metric writes no numerics — but Phase 1 has none, so what this
/// asserts is that the numeric columns are genuinely populated and the string
/// column is genuinely empty, which is the distinction
/// `AggregateFunction`-over-`SimpleAggregateFunction` exists to preserve.
#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn the_unused_string_state_is_empty_rather_than_a_fabricated_zero() {
    let db = bayou_testkit::clickhouse().await;
    let rows = vec![row("m", JAN, LabelSet::new(), 7.0)];
    assert!(
        db.client()
            .write("default", &rows, AsyncInsertMode::WaitForFlush)
            .await
            .is_complete_success()
    );

    let read = db
        .scalar("SELECT countMerge(num_count), uniqCombinedMerge(14)(str_uniq) FROM metrics")
        .await;
    let fields: Vec<&str> = read.split('\t').collect();
    assert_eq!(fields[0], "1", "the numeric state was written");
    assert_eq!(fields[1], "0", "the string state was left empty");
}

// ---------------------------------------------------------------------------
// Write groups: partition-derived, independently acknowledged.
// ---------------------------------------------------------------------------

/// Two write groups in different partitions get separate acknowledgements.
///
/// "Separately", not "independently" — this injects no fault and asserts only
/// that each group is submitted, acknowledged, and stored on its own. It is
/// deliberately **not** a failure-isolation test: whether one group's failure
/// spares another is timing-dependent under `async_insert`, and the test that
/// covers that is
/// [`every_group_acknowledgement_agrees_with_what_is_actually_stored`].
#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn write_groups_in_different_partitions_are_acknowledged_separately() {
    let db = bayou_testkit::clickhouse().await;

    let rows = vec![
        row("m", JAN, us_east(), 1.0),
        row("m", FEB, us_east(), 2.0),
        row("m", JAN + 60, us_east(), 3.0),
        row("m", MAR, us_east(), 4.0),
    ];

    let outcome = db
        .client()
        .write("default", &rows, AsyncInsertMode::WaitForFlush)
        .await;

    // Three partitions in the batch, so three groups — derived from the data,
    // not from any assumption about how many partitions a batch spans.
    assert_eq!(outcome.groups.len(), 3);
    assert!(outcome.is_complete_success());

    let partitions: Vec<u32> = outcome
        .groups
        .iter()
        .map(|g| g.partition.as_u32())
        .collect();
    assert_eq!(partitions, vec![202601, 202602, 202603]);

    // Each group carries its own acknowledgement and its own originating rows.
    assert_eq!(outcome.groups[0].row_indices, vec![0, 2]);
    assert_eq!(outcome.groups[1].row_indices, vec![1]);
    assert_eq!(outcome.groups[2].row_indices, vec![3]);
    for group in &outcome.groups {
        assert!(group.committed(), "group {} did not commit", group.id);
        assert!(group.encoded_bytes > 0, "encoded size was discarded");
    }

    // And the server really did put them in three separate partitions.
    let stored = db
        .scalar(
            "SELECT groupArray(p) FROM (
                 SELECT DISTINCT partition AS p FROM system.parts
                 WHERE database = currentDatabase() AND table = 'metrics' AND active
                 ORDER BY p)",
        )
        .await;
    assert_eq!(stored, "['202601','202602','202603']");
}

/// Under a real server-side fault, every group's acknowledgement tells the
/// truth about whether its rows are stored.
///
/// # What this pins down, and why it is not the test one might expect
///
/// `async_insert` merges entries from concurrently submitted requests into one
/// flush block, and **whether two groups end up in the same block is a timing
/// property, not a stable one** — it depends on where the busy-timeout window
/// falls relative to the requests. All of the following was measured against
/// 26.3.17.56 rather than assumed:
///
/// * **Per-entry faults isolate.** An entry whose bytes fail to parse is
///   recorded `ParsingError` while entries flushed alongside it are recorded
///   `Ok` and commit.
/// * **Flush-time faults are shared.** A fault raised while the merged block
///   is written to the destination — a `CHECK` constraint here, and by the
///   same route a disk, quota, or too-many-parts fault — fails every entry in
///   that flush, including groups whose own rows were unobjectionable.
/// * **So the blast radius varies run to run.** The same batch, submitted
///   twice, may fail all three groups or only the offending one.
///
/// No client-side lever narrows it: a distinguishing SQL comment is normalized
/// out of the async-insert queue key and a differing `log_comment` does not
/// change the key either. Both were tried; both still shared a flush.
///
/// Asserting a particular blast radius would therefore be asserting a race.
/// What this asserts instead is the invariant that holds in every case and is
/// the one the `207` response depends on: **no group is ever acknowledged as
/// committed unless its rows really are stored, and none is reported failed
/// while its rows are stored.** The claim is checked against the table in both
/// directions.
#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn every_group_acknowledgement_agrees_with_what_is_actually_stored() {
    use std::collections::BTreeSet;

    let db = bayou_testkit::clickhouse().await;
    db.query("ALTER TABLE metrics ADD CONSTRAINT reject_feb CHECK toYYYYMM(bucket_ts) != 202602")
        .await;

    let rows = vec![
        row("m", JAN, us_east(), 1.0),
        row("m", FEB, us_east(), 2.0), // violates the constraint
        row("m", MAR, us_east(), 3.0),
    ];

    let outcome = db
        .client()
        .write("default", &rows, AsyncInsertMode::WaitForFlush)
        .await;

    // Three partitions, three groups, each with its own acknowledgement.
    assert_eq!(outcome.groups.len(), 3);
    assert!(!outcome.is_complete_success());

    // The offending group always fails, and it fails with the server's own
    // code — typed, not a string the engine would have to grep.
    let feb = outcome
        .groups
        .iter()
        .find(|g| g.partition == Partition::of(FEB).unwrap())
        .expect("a group for the February partition");
    assert!(!feb.committed(), "the constraint-violating group must fail");
    assert_eq!(feb.row_indices, vec![1], "the retryable source rows");
    match feb.outcome.as_ref().unwrap_err() {
        WriteError::Server { code, message, .. } => {
            assert_eq!(*code, Some(469), "VIOLATED_CONSTRAINT");
            assert!(message.contains("reject_feb"), "{message}");
        }
        other => panic!("expected a typed server error, got {other:?}"),
    }

    // Now the invariant: every claim matches storage, in both directions.
    let stored_raw = db
        .scalar(
            "SELECT groupArray(p) FROM (
                 SELECT DISTINCT toYYYYMM(bucket_ts) AS p FROM metrics ORDER BY p)",
        )
        .await;
    let stored: BTreeSet<u32> = stored_raw
        .trim_matches(['[', ']'])
        .split(',')
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.trim().parse().unwrap())
        .collect();

    for group in &outcome.groups {
        assert_eq!(
            group.committed(),
            stored.contains(&group.partition.as_u32()),
            "group {} (partition {}) reported committed={} but storage says {:?}",
            group.id,
            group.partition,
            group.committed(),
            stored
        );
    }

    // And the rejected partition really is absent.
    assert!(!stored.contains(&202602), "stored: {stored:?}");

    // Whatever the blast radius turned out to be, the disposition the engine
    // branches on must be one of the four, and it must be the one the stored
    // data supports. Both are checked against `stored`, not against the
    // predicates themselves.
    let dispositions = [
        outcome.is_complete_success(),
        outcome.all_rejected(),
        outcome.nothing_submitted(),
        outcome.is_partial(),
    ];
    assert_eq!(
        dispositions.iter().filter(|d| **d).count(),
        1,
        "exactly one disposition must hold, got {dispositions:?}"
    );
    assert!(
        !outcome.is_complete_success() && !outcome.all_rejected(),
        "a real group failed against a live server, and no row was unwritable"
    );
    if stored.is_empty() {
        assert!(outcome.nothing_submitted(), "nothing is stored");
    } else {
        assert!(outcome.is_partial(), "stored: {stored:?}");
    }
}

/// Removing the fault, the very same batch commits every group.
///
/// Without this, the test above would pass just as happily if the writer were
/// broken in some way that failed everything unconditionally.
#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn the_same_batch_commits_every_group_once_the_fault_is_removed() {
    let db = bayou_testkit::clickhouse().await;
    let rows = vec![
        row("m", JAN, us_east(), 1.0),
        row("m", FEB, us_east(), 2.0),
        row("m", MAR, us_east(), 3.0),
    ];

    let outcome = db
        .client()
        .write("default", &rows, AsyncInsertMode::WaitForFlush)
        .await;
    assert!(outcome.is_complete_success());
    assert_eq!(outcome.committed().count(), 3);
    assert_eq!(db.scalar("SELECT count() FROM metrics").await, "3");
}

/// The Rust reimplementation of `toYYYYMM` must agree with the server's, or
/// rows would be grouped into a partition they do not land in.
#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn rust_partitioning_agrees_with_the_servers_toyyyymm() {
    let db = bayou_testkit::clickhouse().await;

    let timestamps: Vec<i64> = vec![
        0,
        1,
        951_782_400,   // 2000-02-29
        1_767_225_599, // last second of 2025
        1_767_225_600, // first second of 2026
        JAN,
        FEB,
        MAR,
        2_147_483_647, // past the signed 32-bit boundary
        4_102_444_800, // 2100-01-01
        i64::from(u32::MAX),
    ];

    let list = timestamps
        .iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join(",");
    let server = db
        .scalar(&format!(
            "SELECT groupArray(toYYYYMM(toDateTime(t, 'UTC'))) \
             FROM (SELECT arrayJoin([{list}]) AS t)"
        ))
        .await;
    let expected: Vec<u32> = server
        .trim_matches(['[', ']'])
        .split(',')
        .map(|s| s.trim().parse().unwrap())
        .collect();

    let ours: Vec<u32> = timestamps
        .iter()
        .map(|&t| Partition::of(t).unwrap().as_u32())
        .collect();

    assert_eq!(ours, expected);
}

/// The chosen write path must actually engage `async_insert`. This is the
/// property that ruled out `INSERT ... SELECT`, which accepts the setting and
/// silently ignores it — so it is worth asserting rather than assuming.
#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn writes_go_through_the_asynchronous_insert_path() {
    let db = bayou_testkit::clickhouse().await;
    let rows = vec![row("m", JAN, us_east(), 1.0), row("m", FEB, us_east(), 2.0)];
    assert!(
        db.client()
            .write("default", &rows, AsyncInsertMode::WaitForFlush)
            .await
            .is_complete_success()
    );

    db.query("SYSTEM FLUSH LOGS").await;

    let entries = db
        .scalar(
            "SELECT count() FROM system.asynchronous_insert_log
             WHERE database = currentDatabase()
               AND table = 'metrics_ingest'
               AND status = 'Ok'
               AND format = 'RowBinary'",
        )
        .await;
    assert_eq!(
        entries, "2",
        "each write group should appear as its own acknowledged async insert"
    );
}

// ---------------------------------------------------------------------------
// The sketch-accuracy guard, against a real deployment.
// ---------------------------------------------------------------------------

/// A correctly migrated database passes the check.
#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn the_deployed_view_builds_sketches_at_the_pinned_accuracy() {
    let db = bayou_testkit::clickhouse().await;
    assert_eq!(
        db.client().verify_sketch_accuracy().await,
        Ok(QuantileAccuracy::PINNED)
    );
}

/// A view rebuilt at another accuracy is caught.
///
/// This is the guard's whole point. ClickHouse accepts the wrong state
/// silently, the coarser mapping wins every future merge, and the values are
/// unrecoverable — so the only defence is noticing that the deployed DDL is
/// not the DDL we ship. Here we deliberately deploy the corruption and assert
/// it is detected.
#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn a_view_rebuilt_at_the_wrong_accuracy_is_detected() {
    let db = bayou_testkit::clickhouse().await;
    let writer = db.client();
    assert!(writer.verify_sketch_accuracy().await.is_ok());

    db.query("DROP VIEW mv_metrics_ingest").await;
    db.query(
        // Everything but the sketch accuracy matches 0016. The new
        // gauge/dispersion states and the `uniqCombined(14)` state are carried
        // across verbatim: get either wrong and the insert below fails on a
        // column-type mismatch, and this test reports that instead of the
        // accuracy drift it exists to prove.
        "CREATE MATERIALIZED VIEW mv_metrics_ingest TO metrics AS
         SELECT 'default' AS tenant_id, metric_id, bucket_ts, label_hash,
                max(granularity_s) AS granularity_s, any(labels) AS labels,
                minState(value) AS num_min, maxState(value) AS num_max,
                sumState(value) AS num_sum, countState() AS num_count,
                avgState(value) AS num_avg,
                quantilesDDState(0.2, 0.5)(value) AS num_quantiles,
                argMinState(value, (event_ts, value)) AS num_first,
                argMaxState(value, (event_ts, value)) AS num_last,
                varPopState(value) AS num_var,
                uniqCombinedStateIf(14)('', 1 = 0) AS str_uniq
         FROM metrics_ingest
         GROUP BY metric_id, bucket_ts, label_hash",
    )
    .await;

    // The server takes the bad view without complaint — that is the hazard.
    let rows = vec![row("m", JAN, us_east(), 1.0)];
    assert!(
        db.client()
            .write("default", &rows, AsyncInsertMode::WaitForFlush)
            .await
            .is_complete_success()
    );

    // We do not.
    let err = writer.verify_sketch_accuracy().await.unwrap_err();
    let SchemaCheckError::Drift(drift) = err else {
        panic!("expected accuracy drift, got {err:?}");
    };
    let rendered = drift.to_string();
    assert!(rendered.contains("0.2"), "{rendered}");
    assert!(rendered.contains("0.01"), "{rendered}");
}

/// A database without the write-path migrations names what is missing.
#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn a_missing_ingest_view_is_reported_as_a_schema_fault() {
    let db = bayou_testkit::clickhouse().await;
    db.query("DROP VIEW mv_metrics_ingest").await;

    assert!(matches!(
        db.client().verify_sketch_accuracy().await,
        Err(SchemaCheckError::ViewMissing { .. })
    ));
}

// ---------------------------------------------------------------------------
// label_hash, across the two implementations.
// ---------------------------------------------------------------------------

/// The `label_hash` stored next to a label map must be the hash of that map.
///
/// ClickHouse never recomputes this value, so nothing in the schema enforces
/// it — and `sipHash128Reference` versus the legacy `sipHash128` is a live
/// footgun whose difference is invisible in the data. This recomputes the hash
/// server-side from the *stored* `Map`, using the canonical length-prefixed
/// encoding, and checks it against what Rust wrote.
#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn the_stored_label_hash_matches_one_recomputed_from_the_stored_map() {
    let db = bayou_testkit::clickhouse().await;

    let label_sets = [
        LabelSet::new(),
        LabelSet::from_pairs([("a", "x")]),
        LabelSet::from_pairs([("a", "x"), ("b", "y")]),
        LabelSet::from_pairs([("platform", "pc"), ("region", "us-east")]),
        LabelSet::from_pairs([("naïve", "café"), ("日本", "語")]),
        LabelSet::from_pairs([("has\ttab", "has\nnewline")]),
    ];

    let rows: Vec<_> = label_sets
        .iter()
        .enumerate()
        .map(|(i, labels)| {
            row(
                &format!("m{i}"),
                JAN + i64::try_from(i).unwrap() * 60,
                labels.clone(),
                1.0,
            )
        })
        .collect();
    assert!(
        db.client()
            .write("default", &rows, AsyncInsertMode::WaitForFlush)
            .await
            .is_complete_success()
    );

    // Recompute from the stored map, per the authoritative encoding in
    // migrations/clickhouse/README.md: u32 LE entry count, then per entry a
    // u32 LE key length, the key, a u32 LE value length, the value — hashed
    // with the REFERENCE 128-bit construction and read little-endian.
    let mismatches = db
        .scalar(
            "SELECT count() FROM (
                 SELECT
                     label_hash,
                     arraySort(mapKeys(labels)) AS ks,
                     reinterpretAsUInt128(sipHash128Reference(
                         reinterpretAsFixedString(toUInt32(length(ks)))
                         || arrayStringConcat(arrayMap(k ->
                              reinterpretAsFixedString(toUInt32(length(k))) || k ||
                              reinterpretAsFixedString(toUInt32(length(labels[k]))) || labels[k],
                            ks), '')
                     )) AS recomputed
                 FROM metrics
             ) WHERE label_hash != recomputed",
        )
        .await;
    assert_eq!(
        mismatches, "0",
        "a stored label_hash disagrees with its map"
    );

    let counted = db.scalar("SELECT count() FROM metrics").await;
    assert_eq!(counted, label_sets.len().to_string());
}

// ---------------------------------------------------------------------------
// Rows that must never reach the server.
// ---------------------------------------------------------------------------

/// A `bucket_ts` outside `DateTime('UTC')` is rejected here, not saturated
/// there — and the rest of the batch still writes.
#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn an_out_of_range_bucket_timestamp_is_rejected_instead_of_being_saturated() {
    let db = bayou_testkit::clickhouse().await;

    let rows = vec![
        row("good", JAN, us_east(), 1.0),
        row("pre_epoch", -1, us_east(), 2.0),
        row("post_2106", i64::from(u32::MAX) + 1, us_east(), 3.0),
    ];

    let outcome = db
        .client()
        .write("default", &rows, AsyncInsertMode::WaitForFlush)
        .await;

    assert_eq!(outcome.rejected.len(), 2);
    assert_eq!(outcome.rejected[0].row_index, 1);
    assert_eq!(outcome.rejected[1].row_index, 2);
    for rejected in &outcome.rejected {
        assert_eq!(rejected.reason.reason(), "bucket_ts_out_of_range");
        assert!(matches!(
            rejected.reason,
            RowRejection::BucketTimestampOutOfRange(_)
        ));
    }

    // Something was stored, so this is partial rather than a clean success.
    assert!(outcome.is_partial());
    assert_eq!(outcome.committed().count(), 1);

    // And the unwritable rows left no trace: no clamped 1970 row, no clamped
    // 2106 row, nothing but the one legitimate bucket.
    let stored = db
        .scalar("SELECT groupArray(toString(bucket_ts)) FROM (SELECT DISTINCT bucket_ts FROM metrics ORDER BY bucket_ts)")
        .await;
    assert_eq!(stored, "['2026-01-15 00:00:00']");
}

#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn return_after_buffer_reports_buffered_before_flush_failure() {
    let db = bayou_testkit::clickhouse().await;
    db.query("DROP TABLE mv_metrics_ingest").await;
    db.query("DROP TABLE metrics_ingest").await;
    db.query(
        "CREATE TABLE metrics_ingest (
             tenant_id String,
             metric_id UUID,
             bucket_ts DateTime('UTC'),
             event_ts DateTime('UTC'),
             granularity_s UInt32,
             label_hash UInt128,
             labels Map(String, String),
             value Float64,
             CONSTRAINT reject_42 CHECK value != 42
         ) ENGINE = MergeTree ORDER BY tuple()",
    )
    .await;

    let outcome = db
        .client()
        .write(
            "default",
            &[row("m", JAN, us_east(), 42.0)],
            AsyncInsertMode::ReturnAfterBuffer,
        )
        .await;
    let group = outcome.groups.first().expect("one group");
    assert!(group.succeeded(), "{outcome:?}");
    assert!(group.buffered());
    assert!(!group.committed());
    assert_eq!(outcome.failed().count(), 0);

    db.query("SYSTEM FLUSH ASYNC INSERT QUEUE").await;
    db.query("SYSTEM FLUSH LOGS").await;
    assert_eq!(db.scalar("SELECT count() FROM metrics_ingest").await, "0");
    assert_ne!(
        db.scalar(
            "SELECT status FROM system.asynchronous_insert_log \
             WHERE database = currentDatabase() ORDER BY event_time_microseconds DESC LIMIT 1",
        )
        .await,
        "Ok"
    );
}

// ---------------------------------------------------------------------------
// Failure surfaces, unretouched.
// ---------------------------------------------------------------------------

/// An unreachable server fails every group and commits nothing — the
/// retryable `5xx` condition, reported as such rather than swallowed.
#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn an_unreachable_server_commits_nothing_and_says_so() {
    // Port 1 is reserved and nothing listens there.
    let config = ClickHouseConfig {
        url: "http://127.0.0.1:1".to_owned(),
        ..ClickHouseConfig::default()
    };
    let writer = MetricWriter::new(config).unwrap();

    let rows = vec![row("m", JAN, us_east(), 1.0), row("m", FEB, us_east(), 2.0)];
    let outcome = writer
        .write("default", &rows, AsyncInsertMode::WaitForFlush)
        .await;

    assert_eq!(outcome.groups.len(), 2);
    assert!(outcome.nothing_submitted());
    assert!(!outcome.is_partial());
    for group in &outcome.groups {
        assert!(
            group.encoded_bytes > 0,
            "failed group lost its encoded size"
        );
        let err = group.outcome.as_ref().unwrap_err();
        assert!(err.is_retryable(), "{err}");
        assert_eq!(err.kind(), "transport");
    }
}

/// Writing into a database with no ingest table is a permanent, non-retryable
/// server error — the engine must not be told to retry a schema fault forever.
#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn writing_without_the_ingest_table_is_a_permanent_error() {
    let db = bayou_testkit::clickhouse().await;
    db.query("DROP TABLE metrics_ingest").await;

    let rows = vec![row("m", JAN, us_east(), 1.0)];
    let outcome = db
        .client()
        .write("default", &rows, AsyncInsertMode::WaitForFlush)
        .await;

    assert!(outcome.nothing_submitted());
    let err = outcome
        .failed()
        .next()
        .unwrap()
        .outcome
        .as_ref()
        .unwrap_err();
    assert_eq!(err.kind(), "server");
    assert!(
        !err.is_retryable(),
        "UNKNOWN_TABLE cannot be fixed by resending: {err}"
    );
}

/// Bad credentials fail loudly and permanently rather than looking transient.
#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn bad_credentials_are_a_permanent_error() {
    let db = bayou_testkit::clickhouse().await;
    let config = ClickHouseConfig {
        password: "definitely-not-the-password".to_owned(),
        ..db.config()
    };
    let writer = MetricWriter::new(config).unwrap();

    let outcome = writer
        .write(
            "default",
            &[row("m", JAN, us_east(), 1.0)],
            AsyncInsertMode::WaitForFlush,
        )
        .await;
    assert!(outcome.nothing_submitted());
    let err = outcome
        .failed()
        .next()
        .unwrap()
        .outcome
        .as_ref()
        .unwrap_err();
    assert!(!err.is_retryable(), "{err}");
}

// ---------------------------------------------------------------------------
// Chunking, end to end.
// ---------------------------------------------------------------------------

/// A partition that exceeds the block limits is split into several groups, and
/// every row still lands exactly once.
#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn a_chunked_partition_writes_every_row_exactly_once() {
    let db = bayou_testkit::clickhouse().await;
    let writer = MetricWriter::new(ClickHouseConfig {
        max_rows_per_group: 100,
        ..db.config()
    })
    .unwrap();

    // 750 distinct series in one partition, so nothing collapses on merge and
    // the stored row count is exactly what was written.
    let rows: Vec<_> = (0..750)
        .map(|i| {
            row(
                "m",
                JAN,
                LabelSet::from_pairs([("series", i.to_string())]),
                f64::from(i),
            )
        })
        .collect();

    let outcome = writer
        .write("default", &rows, AsyncInsertMode::WaitForFlush)
        .await;
    assert_eq!(outcome.groups.len(), 8, "750 rows at 100 per group");
    assert!(outcome.is_complete_success());
    for group in &outcome.groups {
        assert_eq!(group.partition.as_u32(), 202601);
    }

    db.optimize_metrics().await;
    let read = db
        .scalar("SELECT count(), countMerge(num_count), sumMerge(num_sum) FROM metrics")
        .await;
    let fields: Vec<&str> = read.split('\t').collect();
    assert_eq!(fields[0], "750", "one stored row per series");
    assert_eq!(fields[1], "750", "one observation per series");
    assert_eq!(
        fields[2].parse::<f64>().unwrap(),
        (0..750).map(f64::from).sum::<f64>()
    );
}

/// Byte-limited groups report their actual submitted sizes, including the
/// deliberate oversized-single-row exception.
#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn encoded_group_sizes_match_byte_limit_semantics() {
    let db = bayou_testkit::clickhouse().await;
    let rows: Vec<_> = (0..40)
        .map(|i| {
            row(
                "m",
                JAN,
                LabelSet::from_pairs([("series", i.to_string())]),
                f64::from(i),
            )
        })
        .collect();
    let limit = 512;
    let writer = MetricWriter::new(ClickHouseConfig {
        max_rows_per_group: usize::MAX,
        max_bytes_per_group: limit,
        ..db.config()
    })
    .unwrap();
    let outcome = writer
        .write("default", &rows, AsyncInsertMode::WaitForFlush)
        .await;
    assert!(outcome.is_complete_success(), "{outcome:?}");
    assert!(outcome.groups.len() > 1, "fixture must split by bytes");
    assert!(
        outcome
            .groups
            .iter()
            .all(|group| group.encoded_bytes <= limit),
        "ordinary chunks must respect the configured byte limit: {outcome:?}"
    );

    let oversized = MetricWriter::new(ClickHouseConfig {
        max_rows_per_group: usize::MAX,
        max_bytes_per_group: 1,
        ..db.config()
    })
    .unwrap()
    .write(
        "default",
        &[row("m", JAN, us_east(), 99.0)],
        AsyncInsertMode::WaitForFlush,
    )
    .await;
    assert!(oversized.is_complete_success(), "{oversized:?}");
    assert_eq!(oversized.groups.len(), 1);
    assert!(oversized.groups[0].encoded_bytes > 1);
}

/// Two writes of the same series merge into one row, which is the entire
/// reason `label_hash` is on the sort key.
#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn repeated_writes_of_one_series_collapse_into_a_single_row() {
    let db = bayou_testkit::clickhouse().await;
    let writer = db.client();

    for value in [10.0, 20.0, 30.0] {
        let outcome = writer
            .write(
                "default",
                &[row("m", JAN, us_east(), value)],
                AsyncInsertMode::WaitForFlush,
            )
            .await;
        assert!(outcome.is_complete_success());
    }

    db.optimize_metrics().await;

    let read = db
        .scalar("SELECT count(), countMerge(num_count), sumMerge(num_sum), maxMerge(num_max) FROM metrics")
        .await;
    let fields: Vec<&str> = read.split('\t').collect();
    assert_eq!(fields[0], "1", "three writes, one stored row after merge");
    assert_eq!(fields[1], "3", "all three observations survived the merge");
    assert_eq!(fields[2].parse::<f64>().unwrap(), 60.0);
    assert_eq!(fields[3].parse::<f64>().unwrap(), 30.0);
}

/// An empty batch does nothing at all — no request, no error.
#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn an_empty_batch_writes_nothing_and_succeeds() {
    let db = bayou_testkit::clickhouse().await;
    let outcome = db
        .client()
        .write("default", &[], AsyncInsertMode::WaitForFlush)
        .await;
    assert!(outcome.is_complete_success());
    assert!(outcome.groups.is_empty());
    assert_eq!(db.scalar("SELECT count() FROM metrics").await, "0");
}

/// The harness itself must hold to its contract: a fresh database, migrated.
#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn each_test_gets_its_own_migrated_database() {
    let db = bayou_testkit::clickhouse().await;
    assert!(db.name().starts_with("bayou_test_"), "{}", db.name());
    assert!(
        db.http_url().starts_with("http"),
        "the handle exposes the endpoint it is bound to: {}",
        db.http_url()
    );
    assert_ne!(
        db.name(),
        "bayoudb",
        "tests must never target the development database"
    );

    let tables = db
        .scalar(
            "SELECT groupArray(name) FROM (
                 SELECT name FROM system.tables
                 WHERE database = currentDatabase() ORDER BY name)",
        )
        .await;
    // Fresh fixtures use the canonical storage bootstrap, including archive
    // retention and ingest/metric summaries, without historical marker tables.
    assert_eq!(
        tables,
        "['event_archive','event_key_samples','ingest_summary','metric_summary','metrics','metrics_ingest','metrics_ingest_strings','mv_metrics_ingest','mv_metrics_ingest_strings','mv_metrics_ingest_strings_summary','mv_metrics_ingest_summary']"
    );
    assert_eq!(db.scalar("SELECT count() FROM metrics").await, "0");
}
