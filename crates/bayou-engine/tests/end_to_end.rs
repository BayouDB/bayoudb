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
//! # Why this is separate from `ingest.rs`, stated plainly
//!
//! **These two files overlap, and the overlap is real, not apparent.** Three of
//! the four tests here have a close counterpart in `ingest.rs`: both POST the
//! same shapes of body, both assert on the same response fields, and both read
//! the aggregate states back through the same six `-Merge` functions — which is
//! now literally the same code, [`support::Aggregates`].
//!
//! Exactly one thing separates them, and it is the reason both stay:
//!
//! * `ingest.rs` reads the states **as they lie**, across whatever parts the
//!   writes produced.
//! * this file reads them **after `OPTIMIZE TABLE metrics FINAL`**.
//!
//! That is not a stylistic difference. `-Merge` aggregates across parts at
//! query time, so an unmerged read passes even for states that could never
//! survive a real background merge — a `quantilesDD` state built at the wrong
//! accuracy, say, reads correctly until the moment two of them are merged and
//! the coarser mapping wins permanently. Only the forced merge turns these into
//! assertions about what is *durably stored*, which is what a producer is
//! actually promised.
//!
//! So: if you are here to remove duplication, the answer is **not** to delete
//! either file. Deleting this one loses every post-merge assertion in the
//! workspace. Deleting `ingest.rs` loses the response-contract coverage —
//! statuses, retry advice, group reports, the `207` path — which this file does
//! not attempt. The shared read-back lives in `support/mod.rs`; that is where
//! the duplication actually was, and it is gone.
//!
//! Each test creates its own ephemeral database through `bayou-testkit` and
//! drops it. Nothing here touches the development `bayoudb` database, and
//! nothing here assumes an empty table it did not create.

mod support;

use bayou_engine::METRIC_ID;

use support::{Aggregates, TestEngine};

/// One event in, one series out, every aggregate correct.
#[tokio::test]
#[ignore = "requires the local stack: just up"]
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
    // The sketch is lossy by construction; the 1% relative accuracy checked
    // inside `assert_is` is pinned in the view's DDL and guarded by
    // `QuantileAccuracy::PINNED`.
    Aggregates::after_forced_merge(&db)
        .await
        .assert_is(1, 42.5, 42.5, 42.5, 42.5)
        .then_p50_between(42.5, 42.5)
        // One observation: `first` and `last` are both it, and the population
        // variance is 0. `varSamp` would be `nan` here and the Query API
        // service would report upstream corruption.
        .then_gauges_are(42.5, 42.5)
        .then_variance_is(0.0);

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
#[ignore = "requires the local stack: just up"]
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

    Aggregates::after_forced_merge(&db)
        .await
        .assert_is(1000, 500_500.0, 1.0, 1000.0, 500.5)
        .then_p50_between(500.0, 501.0)
        // Population variance of 1..=1000 is (n^2 - 1)/12. `first`/`last` are
        // not asserted: the engine stamps from the wall clock here, so which
        // observation opens the bucket is a property of the clock.
        .then_variance_is(83_333.25);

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
#[ignore = "requires the local stack: just up"]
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
    Aggregates::after_forced_merge(&db)
        .await
        .assert_is(3, 60.0, 10.0, 30.0, 20.0)
        .then_p50_between(20.0, 20.0)
        .then_variance_is(200.0 / 3.0);
}

/// Several requests over the same wire accumulate into one series.
///
/// This is the property that makes the whole design worth having: the states
/// from separately acknowledged writes really do merge, rather than the last
/// one winning or each request occupying its own row forever.
#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn separate_requests_merge_into_one_stored_series() {
    let db = bayou_testkit::clickhouse().await;
    let engine = TestEngine::start(db.config()).await;

    for value in [10, 20, 30] {
        let (status, body) = engine.ingest(&format!(r#"{{"value":{value}}}"#)).await;
        assert_eq!(status, 200, "{body}");
    }

    Aggregates::after_forced_merge(&db)
        .await
        .assert_is(3, 60.0, 10.0, 30.0, 20.0)
        .then_p50_between(20.0, 20.0)
        .then_variance_is(200.0 / 3.0);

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
