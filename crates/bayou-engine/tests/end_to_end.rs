//! Phase 1's claim, in one file: **POST an event over HTTP, then `SELECT` and
//! assert the aggregate state contains it.**
//!
//! Every test here drives the engine over real TCP — `POST /ingest` to a
//! listening socket, not a handler function called directly — and reads back
//! through the `-Merge` functions, which is the only shape in which an
//! `AggregateFunction` column means anything. Asserting that a row *exists*
//! would not distinguish a working write path from one that stored empty
//! states.
//!
//! # Why this is separate from `ingest.rs`
//!
//! `ingest.rs` asserts the **response contract**: status codes, rejected
//! indices, retry advice, group reports. It reads ClickHouse only enough to
//! confirm the response was not lying.
//!
//! This file asserts the **stored aggregate state**, and does it after
//! `OPTIMIZE TABLE metrics FINAL`. That distinction is the point: `-Merge`
//! aggregates across parts at query time, so an unmerged read passes even if
//! the states could never survive a background merge. Forcing the merge first
//! makes these assertions about what is *durably stored*, which is what a
//! producer is actually promised.
//!
//! Each test creates its own ephemeral database through `bayou-testkit` and
//! drops it. Nothing here touches the development `bayoudb` database, and
//! nothing here assumes an empty table it did not create.

mod support;

use bayou_engine::METRIC_ID;
use bayou_testkit::TestDatabase;

use support::TestEngine;

/// Every numeric aggregate the view builds, read the way the product reads
/// them. `avgMerge` and `quantilesDDMerge` cannot be derived from the others,
/// so a state that failed to build shows up here rather than hiding behind a
/// sum that happens to be right.
///
/// `quantilesDDMerge`'s **first** parameter is the relative accuracy, not a
/// level — `quantilesDDMerge(0.5)(...)` is a one-argument call and the server
/// rejects it with `NUMBER_OF_ARGUMENTS_DOESNT_MATCH`. So this asks for the
/// median at the pinned 0.01 accuracy and takes element `[1]`.
const READ_BACK: &str = "SELECT
         countMerge(num_count),
         sumMerge(num_sum),
         minMerge(num_min),
         maxMerge(num_max),
         avgMerge(num_avg),
         quantilesDDMerge(0.01, 0.5)(num_quantiles)[1]
     FROM metrics";

/// A merged read of `READ_BACK`, as parsed numbers.
struct Aggregates {
    count: u64,
    sum: f64,
    min: f64,
    max: f64,
    avg: f64,
    p50: f64,
}

async fn read_merged(db: &TestDatabase) -> Aggregates {
    // Collapse the parts first, so what follows is an assertion about stored
    // state rather than about query-time grouping over one part.
    db.optimize_metrics().await;

    let row = db.scalar(READ_BACK).await;
    let fields: Vec<&str> = row.split('\t').collect();
    assert_eq!(fields.len(), 6, "unexpected read shape: {row}");
    let number = |i: usize| -> f64 {
        fields[i]
            .parse()
            .unwrap_or_else(|e| panic!("field {i} of `{row}`: {e}"))
    };
    Aggregates {
        count: fields[0].parse().expect("countMerge"),
        sum: number(1),
        min: number(2),
        max: number(3),
        avg: number(4),
        p50: number(5),
    }
}

/// One event in, one series out, every aggregate correct.
#[tokio::test]
#[ignore = "requires the local stack: make up"]
async fn a_single_posted_event_lands_in_the_aggregate_state() {
    let db = bayou_testkit::clickhouse().await;
    let engine = TestEngine::start(db.config()).await;

    let (status, body) = engine
        .ingest(r#"{"eventName":"checkout","value":42.5}"#)
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["accepted"], 1);
    assert_eq!(body["rows"], 1);

    // `async_insert` with `wait_for_async_insert=1` means the 200 already
    // promises durability — no sleep, no retry loop. If one were needed here,
    // the write path would have a bug and this test would be hiding it.
    let read = read_merged(&db).await;
    assert_eq!(read.count, 1, "the observation reached num_count");
    assert!((read.sum - 42.5).abs() < f64::EPSILON, "sum {}", read.sum);
    assert!((read.min - 42.5).abs() < f64::EPSILON, "min {}", read.min);
    assert!((read.max - 42.5).abs() < f64::EPSILON, "max {}", read.max);
    assert!((read.avg - 42.5).abs() < f64::EPSILON, "avg {}", read.avg);
    // The sketch is lossy by construction; 1% relative accuracy is pinned in
    // the view's DDL and guarded by `QuantileAccuracy::PINNED`.
    assert!(
        (read.p50 - 42.5).abs() / 42.5 <= 0.01,
        "p50 {} is outside the pinned DDSketch accuracy",
        read.p50
    );

    // The row is identified the way this phase documents, and it is one series
    // rather than one row per observation.
    let identity = db
        .scalar(
            "SELECT metric_id, max(granularity_s), toUnixTimestamp(bucket_ts) % 30, count()
             FROM metrics GROUP BY metric_id, bucket_ts, label_hash",
        )
        .await;
    assert_eq!(identity, format!("{METRIC_ID}\t30\t0\t1"));
}

/// A batch of 1000 events collapses into one series carrying all 1000
/// observations, with an exactly known answer for every aggregate.
#[tokio::test]
#[ignore = "requires the local stack: make up"]
async fn a_posted_batch_merges_into_one_series_holding_every_observation() {
    let db = bayou_testkit::clickhouse().await;
    let engine = TestEngine::start(db.config()).await;

    // 1..=1000 in one request: sum 500500, avg 500.5, true p50 500.5.
    let events: Vec<String> = (1..=1000).map(|i| format!(r#"{{"value":{i}}}"#)).collect();
    let (status, body) = engine.ingest(&format!("[{}]", events.join(","))).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["accepted"], 1000);
    assert_eq!(body["rows"], 1000);
    assert_eq!(body["rejected"], serde_json::json!([]));

    let read = read_merged(&db).await;
    assert_eq!(read.count, 1000, "every observation survived the merge");
    assert!(
        (read.sum - 500_500.0).abs() < f64::EPSILON,
        "sum {}",
        read.sum
    );
    assert!((read.min - 1.0).abs() < f64::EPSILON, "min {}", read.min);
    assert!((read.max - 1000.0).abs() < f64::EPSILON, "max {}", read.max);
    assert!((read.avg - 500.5).abs() < f64::EPSILON, "avg {}", read.avg);
    assert!(
        (read.p50 - 500.5).abs() / 500.5 <= 0.01,
        "p50 {} is outside the pinned DDSketch accuracy",
        read.p50
    );

    // Phase 1 writes no labels and one metric id, and the events fall in one
    // 30s bucket — so AggregatingMergeTree must collapse them onto one row.
    // 1000 stored rows would mean the sort key is not doing its job.
    assert_eq!(
        db.scalar("SELECT count() FROM metrics").await,
        "1",
        "1000 events must be one stored series after the merge"
    );
}

/// A batch with invalid elements: the valid ones land in the aggregate state,
/// and the invalid ones come back named by their **original** index.
///
/// The index is the whole contract. A producer resending by position needs the
/// position in the array it sent, not a position in the filtered list the
/// engine happened to build — off-by-one here means it resends the wrong event
/// and drops a real one.
#[tokio::test]
#[ignore = "requires the local stack: make up"]
async fn a_batch_with_invalid_elements_stores_the_valid_ones_and_names_the_rest_by_index() {
    let db = bayou_testkit::clickhouse().await;
    let engine = TestEngine::start(db.config()).await;

    // Indices 1, 3 and 5 are not JSON objects. The valid values sum to 60 and
    // the invalid elements sit *between* them, so a filtered-list index would
    // report 1 and 2 instead of 1, 3 and 5.
    let (status, body) = engine
        .ingest(r#"[{"value":10},7,{"value":20},"x",{"value":30},null]"#)
        .await;

    assert_eq!(status, 200, "{body}");
    assert_eq!(body["accepted"], 3);
    assert_eq!(body["rows"], 3);
    assert_eq!(
        body["rejected"],
        serde_json::json!([
            { "index": 1, "code": "event_must_be_object" },
            { "index": 3, "code": "event_must_be_object" },
            { "index": 5, "code": "event_must_be_object" },
        ])
    );
    assert_eq!(
        body["groups"][0]["event_indices"],
        serde_json::json!([0, 2, 4]),
        "the committed group must name the events that produced its rows"
    );

    // And the three valid events really are stored — a partial batch is not an
    // excuse to drop the half that was fine.
    let read = read_merged(&db).await;
    assert_eq!(read.count, 3, "one aggregate observation per valid event");
    assert!((read.sum - 60.0).abs() < f64::EPSILON, "sum {}", read.sum);
    assert!((read.min - 10.0).abs() < f64::EPSILON, "min {}", read.min);
    assert!((read.max - 30.0).abs() < f64::EPSILON, "max {}", read.max);
    assert!((read.avg - 20.0).abs() < f64::EPSILON, "avg {}", read.avg);
}

/// Several requests over the same wire accumulate into one series.
///
/// This is the property that makes the whole design worth having: the states
/// from separately acknowledged writes really do merge, rather than the last
/// one winning or each request occupying its own row forever.
#[tokio::test]
#[ignore = "requires the local stack: make up"]
async fn separate_requests_merge_into_one_stored_series() {
    let db = bayou_testkit::clickhouse().await;
    let engine = TestEngine::start(db.config()).await;

    for value in [10, 20, 30] {
        let (status, body) = engine.ingest(&format!(r#"{{"value":{value}}}"#)).await;
        assert_eq!(status, 200, "{body}");
    }

    let read = read_merged(&db).await;
    assert_eq!(read.count, 3, "three requests, three observations");
    assert!((read.sum - 60.0).abs() < f64::EPSILON, "sum {}", read.sum);
    assert!((read.max - 30.0).abs() < f64::EPSILON, "max {}", read.max);

    // One stored row per bucket, however many requests hit it — that is the
    // collapse. Deliberately *not* `count() = 1`: the engine timestamps from
    // the wall clock, so three requests can legitimately straddle a 30s
    // boundary and produce two buckets. Asserting one row would be asserting a
    // clock, and `docs/testing.md` is explicit that a flake means the test is
    // wrong rather than that the suite needs serialising.
    let shape = db
        .scalar("SELECT count(), uniqExact(bucket_ts), uniqExact(label_hash) FROM metrics")
        .await;
    let fields: Vec<&str> = shape.split('\t').collect();
    assert_eq!(
        fields[0], fields[1],
        "one stored row per bucket, not one per write: {shape}"
    );
    assert_eq!(fields[2], "1", "one series, not one per request: {shape}");
}
