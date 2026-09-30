//! The walking skeleton, end to end: `POST` a JSON event, `SELECT` the
//! aggregate back out of ClickHouse.
//!
//! Every test here needs the stack (`just up`) and therefore carries
//! `#[ignore]`, per `docs/testing.md`. Each creates its own ephemeral database
//! and drops it; none touches the development `bayoudb` database.
//!
//! The partial-failure and status-selection logic is unit-tested without a
//! server or a database in `src/batch.rs` and `src/report.rs` — that is where
//! the heart of this crate is exercised. These tests assert the parts that only
//! a real server and a real ClickHouse can: that the handler is wired to that
//! logic, and that a row written through `/ingest` really does come back out of
//! an aggregate state.

mod support;

use bayou_clickhouse::{AsyncInsertMode, ClickHouseConfig, WriteError};
use bayou_core::{
    CompiledDefinition, CompiledDescriptor, CompiledLabel, DefinitionRegistration,
    DescriptorAssociation, DescriptorId, DescriptorResolver, DescriptorScalar, DescriptorSelector,
    ExtractionScope, Granularity, LabelSet, MetricId, MetricRow, RowSource, RuntimeIndex,
    TimestampEncoding, TimestampFailurePolicy, TimestampSource, ValueType,
};
use bayou_engine::snapshot::RuntimeSnapshot;
use bayou_engine::{IngestReport, IngestionApiKeyHash, MAX_EVENTS_PER_REQUEST, METRIC_ID};
use uuid::Uuid;

use support::Aggregates;

const STACK: &str = "requires the local stack: just up";

// ---------------------------------------------------------------------------
// Authentication boundary
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn missing_and_wrong_api_keys_are_rejected_before_parsing_or_writing() {
    let db = bayou_testkit::clickhouse().await;
    let engine = support::TestEngine::start(db.config()).await;

    for api_key in [None, Some("byu_wrong")] {
        let (status, body) = engine
            .post_with_authorization("/ingest", br#"not even json"#.to_vec(), api_key)
            .await;
        assert_eq!(status, 401, "{body}");
        assert_eq!(body["error"]["code"], "invalid_api_key");
        assert!(body.get("accepted").is_none(), "body was parsed: {body}");
    }
    assert_eq!(db.scalar("SELECT count() FROM metrics").await, "0");

    let (health_status, health_body) = engine.get_text("/health").await;
    assert_eq!(health_status, 200);
    assert_eq!(health_body, "ok");
}

// ---------------------------------------------------------------------------
// The phase's stated goal
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn a_posted_event_becomes_an_aggregate_row_readable_from_clickhouse() {
    let db = bayou_testkit::clickhouse().await;
    let engine = support::TestEngine::start(db.config()).await;

    let (status, body) = engine
        .ingest(r#"{"eventName":"checkout","value":42.5}"#)
        .await;

    assert_eq!(status, 200, "{body}");
    assert_eq!(body["accepted"], 1);
    assert_eq!(body["rows"], 1);
    assert_eq!(body["rejected"], serde_json::json!([]));
    assert_eq!(body["groups"].as_array().unwrap().len(), 1);
    assert_eq!(body["groups"][0]["committed"], true);
    assert_eq!(body["groups"][0]["event_indices"], serde_json::json!([0]));

    // The acknowledgement means "stored", so there is nothing to wait for.
    // Read as the states lie, across whatever parts the write produced —
    // `end_to_end.rs` is the file that forces a merge first.
    Aggregates::read(&db)
        .await
        .assert_is(1, 42.5, 42.5, 42.5, 42.5)
        .then_p50_between(42.5, 42.5)
        .then_gauges_are(42.5, 42.5)
        .then_variance_is(0.0);
}

#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn ack_buffered_returns_after_clickhouse_buffers() {
    let db = bayou_testkit::clickhouse().await;
    let engine = support::TestEngine::start(db.config()).await;

    let (status, body) = engine
        .post(
            "/ingest?ack=buffered",
            br#"{"eventName":"checkout","value":42.5}"#.to_vec(),
        )
        .await;

    assert_eq!(status, 200, "{body}");
    assert_eq!(body["groups"][0]["committed"], false);
    assert_eq!(body["groups"][0]["buffered"], true);
    assert!(body.get("retry").is_none(), "{body}");

    db.query("SYSTEM FLUSH ASYNC INSERT QUEUE").await;
    Aggregates::read(&db)
        .await
        .assert_is(1, 42.5, 42.5, 42.5, 42.5);
}

#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn many_events_in_one_bucket_aggregate_into_one_series() {
    let db = bayou_testkit::clickhouse().await;
    let engine = support::TestEngine::start(db.config()).await;

    let events: Vec<String> = (1..=100).map(|i| format!(r#"{{"value":{i}}}"#)).collect();
    let (status, body) = engine.ingest(&format!("[{}]", events.join(","))).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["accepted"], 100);
    assert_eq!(body["rows"], 100);

    // AggregatingMergeTree collapses on the sort key, and Phase 1 writes no
    // labels — so one metric, one bucket, one series.
    let series = db
        .scalar(
            "SELECT count() FROM (SELECT 1 FROM metrics GROUP BY metric_id, bucket_ts, label_hash)",
        )
        .await;
    assert_eq!(series, "1", "100 events must be one series, not 100");

    // Sum of 1..=100 is 5050, mean 50.5, true median 50.5.
    Aggregates::read(&db)
        .await
        .assert_is(100, 5050.0, 1.0, 100.0, 50.5)
        // Even count: 50 and 51 are both legitimate DDSketch answers.
        .then_p50_between(50.0, 51.0)
        // Population variance of 1..=100 is (n^2 - 1)/12.
        .then_variance_is(833.25);
}

#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn the_metric_id_and_bucket_written_are_the_ones_this_phase_documents() {
    let db = bayou_testkit::clickhouse().await;
    let engine = support::TestEngine::start(db.config()).await;
    engine.ingest(r#"{"value":1}"#).await;

    // `granularity_s` and `labels` are SimpleAggregateFunction columns, so they
    // read with the plain aggregate rather than a `-Merge`.
    let row = db
        .scalar("SELECT metric_id, toUnixTimestamp(bucket_ts), max(granularity_s), length(any(labels)) FROM metrics GROUP BY metric_id, bucket_ts, label_hash")
        .await;
    let columns: Vec<&str> = row.split('\t').collect();
    assert_eq!(columns[0], METRIC_ID.to_string());
    let bucket: i64 = columns[1].parse().expect("bucket_ts");
    assert_eq!(bucket % 30, 0, "bucket {bucket} is not on a 30s boundary");
    assert_eq!(columns[2], "30", "granularity_s");
    assert_eq!(columns[3], "0", "phase 1 writes no labels");
}

// ---------------------------------------------------------------------------
// Phase 2 definition evaluation and partial conversion, over HTTP
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn definitions_route_typed_values_filters_granularities_and_numeric_rejections() {
    let db = bayou_testkit::clickhouse().await;
    let compile = |id: u128, expression: &str, filter: Option<&str>, kind, seconds| {
        CompiledDefinition::compile(
            Uuid::from_u128(id),
            MetricId::from_u128(id + 100),
            1,
            expression,
            filter,
            kind,
            Granularity::from_seconds(seconds).unwrap(),
            RowSource::Event,
        )
        .unwrap()
    };
    let engine = support::TestEngine::start_with_definitions(
        db.config(),
        vec![
            compile(1, "n", None, ValueType::Numeric, 5),
            compile(2, "n", Some("enabled"), ValueType::Numeric, 60),
            compile(3, "s", None, ValueType::String, 30),
        ],
    )
    .await;

    let (status, body) = engine.ingest(
        r#"[{"n":42.5,"s":"east","enabled":true},{"n":1e400,"s":"bad","enabled":true},{"n":7,"s":"west","enabled":false},9]"#
    ).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["accepted"], 2);
    assert_eq!(body["rows"], 5);
    assert_eq!(
        body["rejected"],
        serde_json::json!([
            {"index":1,"code":"numeric_out_of_range"},
            {"index":3,"code":"event_must_be_object"}
        ])
    );

    let numeric = db.scalar(
        "SELECT metric_id, sumMerge(num_sum), max(granularity_s), toUnixTimestamp(bucket_ts) % max(granularity_s) FROM metrics GROUP BY metric_id, bucket_ts HAVING countMerge(num_count) > 0 ORDER BY metric_id"
    ).await;
    assert!(
        numeric.contains("00000000-0000-0000-0000-000000000065\t49.5\t5\t0"),
        "{numeric}"
    );
    assert!(
        numeric.contains("00000000-0000-0000-0000-000000000066\t42.5\t60\t0"),
        "{numeric}"
    );
    assert_eq!(db.scalar(
        "SELECT uniqCombinedMerge(14)(str_uniq), countMerge(num_count) FROM metrics WHERE metric_id = '00000000-0000-0000-0000-000000000067'"
    ).await, "2\t0");
}

#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn indexed_labels_hash_and_definition_local_timestamp_rejection_round_trip() {
    let db = bayou_testkit::clickhouse().await;
    let descriptor_id = DescriptorId::from_u128(500);
    let descriptor = CompiledDescriptor::compile(
        descriptor_id,
        vec![
            DescriptorSelector::exact("$.kind", DescriptorScalar::String("checkout".to_owned()))
                .unwrap(),
        ],
    )
    .unwrap();
    let compile = |id: u128, policy| {
        CompiledDefinition::compile_with_extraction(
            Uuid::from_u128(id),
            MetricId::from_u128(id + 100),
            1,
            "value",
            None,
            ValueType::Numeric,
            Granularity::BAYOU,
            vec![CompiledLabel::compile("region", "$.region", ExtractionScope::Event).unwrap()],
            TimestampSource::field("$.timestamp", TimestampEncoding::Iso8601, policy).unwrap(),
            RowSource::Event,
        )
        .unwrap()
    };
    let registrations = vec![
        DefinitionRegistration {
            definition: compile(1, TimestampFailurePolicy::RejectOutput),
            associations: vec![DescriptorAssociation::every(descriptor_id)],
        },
        DefinitionRegistration {
            definition: compile(2, TimestampFailurePolicy::WallClockFallback),
            associations: vec![DescriptorAssociation::every(descriptor_id)],
        },
    ];
    let resolver = DescriptorResolver::compile(std::slice::from_ref(&descriptor)).unwrap();
    let index = RuntimeIndex::build([descriptor_id], registrations).unwrap();
    let engine = support::TestEngine::start_with_runtime_snapshot(
        db.config(),
        RuntimeSnapshot::new_indexed(
            1,
            resolver,
            index,
            vec![IngestionApiKeyHash::hash(support::TEST_API_KEY)],
        ),
    )
    .await;

    let (status, body) = engine
        .ingest(r#"{"kind":"checkout","value":42.5,"region":"us","timestamp":"bad"}"#)
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["accepted"], 1);
    assert_eq!(
        body["rows"], 1,
        "reject-output must suppress only its definition"
    );

    let expected_labels = LabelSet::from_pairs([("region", "us")]);
    let stored = db
        .scalar("SELECT metric_id, labels['region'], toString(label_hash) FROM metrics")
        .await;
    assert_eq!(
        stored,
        format!(
            "{}\tus\t{}",
            MetricId::from_u128(102),
            expected_labels.label_hash()
        )
    );
}

/// The unrounded observation timestamp survives the write path, and
/// `bucket_ts` stays rounded.
///
/// Proven observationally, because `event_ts` is only readable through the
/// states it orders. Three observations land in one 60s bucket with the
/// LARGEST value at the EARLIEST second and the middle value last:
///
/// | second | value |
/// | --- | --- |
/// | +10 | 30 |
/// | +20 | 10 |
/// | +50 | 20 |
///
/// Carried unrounded, `first` is 30 and `last` is 20. Had the engine written
/// the rounded `bucket_ts` into `event_ts`, all three would tie on the
/// timestamp half of the ordering key and the value half would decide:
/// `first` 10, `last` 30. The two readings share no digit, so this cannot
/// pass by accident.
#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn the_unrounded_event_timestamp_orders_first_and_last_within_a_rounded_bucket() {
    const BUCKET: i64 = 1_768_435_200; // 2026-01-15T00:00:00Z, a multiple of 60

    let db = bayou_testkit::clickhouse().await;
    let definition = CompiledDefinition::compile_with_extraction(
        Uuid::from_u128(1),
        MetricId::from_u128(700),
        1,
        "value",
        None,
        ValueType::Numeric,
        Granularity::from_seconds(60).unwrap(),
        Vec::new(),
        TimestampSource::field(
            "$.at",
            TimestampEncoding::EpochSeconds,
            TimestampFailurePolicy::RejectOutput,
        )
        .unwrap(),
        RowSource::Event,
    )
    .unwrap();
    let engine = support::TestEngine::start_with_definitions(db.config(), vec![definition]).await;

    let (status, body) = engine
        .ingest(&format!(
            r#"[{{"value":30,"at":{}}},{{"value":10,"at":{}}},{{"value":20,"at":{}}}]"#,
            BUCKET + 10,
            BUCKET + 20,
            BUCKET + 50
        ))
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["rows"], 3);

    let read = db
        .scalar(
            "SELECT toUnixTimestamp(bucket_ts), countMerge(num_count),
                    argMinMerge(num_first), argMaxMerge(num_last)
             FROM metrics GROUP BY bucket_ts",
        )
        .await;
    assert_eq!(
        read,
        format!("{BUCKET}\t3\t30\t20"),
        "bucket_ts must be rounded and event_ts must not be"
    );
}

// ---------------------------------------------------------------------------
// Partial failure, over HTTP
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn a_bare_object_and_an_array_are_both_accepted_over_http() {
    let db = bayou_testkit::clickhouse().await;
    let engine = support::TestEngine::start(db.config()).await;

    let (bare_status, bare) = engine.ingest(r#"{"value":1}"#).await;
    assert_eq!(bare_status, 200);
    assert_eq!(bare["accepted"], 1);

    let (array_status, array) = engine.ingest(r#"[{"value":2},{"value":3}]"#).await;
    assert_eq!(array_status, 200);
    assert_eq!(array["accepted"], 2);

    assert_eq!(
        db.scalar("SELECT sumMerge(num_sum) FROM metrics").await,
        "6"
    );
}

#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn an_unparseable_body_is_rejected_whole_with_a_400_and_writes_nothing() {
    let db = bayou_testkit::clickhouse().await;
    let engine = support::TestEngine::start(db.config()).await;

    let (status, body) = engine.ingest(r#"[{"value":1},{"value":"#).await;
    assert_eq!(status, 400);
    assert_eq!(body["error"]["code"], "body_not_json");
    assert_eq!(body["accepted"], 0);
    // No per-element report: element boundaries do not exist.
    assert!(body.get("rejected").is_none(), "{body}");

    assert_eq!(db.scalar("SELECT count() FROM metrics").await, "0");
}

#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn a_top_level_scalar_is_rejected_whole_with_a_400() {
    let db = bayou_testkit::clickhouse().await;
    let engine = support::TestEngine::start(db.config()).await;

    for body in ["42", r#""a string""#, "true", "null"] {
        let (status, json) = engine.ingest(body).await;
        assert_eq!(status, 400, "body {body} -> {json}");
        assert_eq!(json["error"]["code"], "body_must_be_object_or_array");
    }
    assert_eq!(db.scalar("SELECT count() FROM metrics").await, "0");
}

#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn a_mix_of_valid_and_invalid_elements_reports_the_original_indices_and_writes_the_rest() {
    let db = bayou_testkit::clickhouse().await;
    let engine = support::TestEngine::start(db.config()).await;

    let (status, body) = engine
        .ingest(r#"[{"value":10},7,{"value":20},"x",{"value":30}]"#)
        .await;

    assert_eq!(status, 200, "{body}");
    assert_eq!(body["accepted"], 3);
    assert_eq!(body["rows"], 3);
    assert_eq!(
        body["rejected"],
        serde_json::json!([
            { "index": 1, "code": "event_must_be_object" },
            { "index": 3, "code": "event_must_be_object" }
        ])
    );
    // The committed group names the events that produced its rows, by their
    // original array index — not by a position in the filtered list.
    assert_eq!(
        body["groups"][0]["event_indices"],
        serde_json::json!([0, 2, 4])
    );

    assert_eq!(
        db.scalar("SELECT sumMerge(num_sum) FROM metrics").await,
        "60"
    );
}

#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn an_over_cap_batch_is_rejected_rather_than_truncated_and_writes_nothing() {
    let db = bayou_testkit::clickhouse().await;
    let engine = support::TestEngine::start(db.config()).await;

    let over = MAX_EVENTS_PER_REQUEST + 1;
    let body = format!("[{}]", vec![r#"{"value":1}"#; over].join(","));
    let (status, json) = engine.ingest(&body).await;

    assert_eq!(status, 413, "{json}");
    assert_eq!(json["error"]["code"], "batch_too_large");
    // Truncation would look like success to a producer that does not read the
    // body, and 10,000 of its events would be silently gone.
    assert_eq!(db.scalar("SELECT count() FROM metrics").await, "0");
}

#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn events_that_match_no_value_are_accepted_and_produce_no_rows() {
    let db = bayou_testkit::clickhouse().await;
    let engine = support::TestEngine::start(db.config()).await;

    let (status, body) = engine
        .ingest(r#"[{"other":1},{"value":"7"},{"value":null}]"#)
        .await;

    assert_eq!(status, 200, "{body}");
    assert_eq!(body["accepted"], 3, "a miss is not a rejection");
    assert_eq!(body["rows"], 0);
    assert_eq!(body["rejected"], serde_json::json!([]));
    assert_eq!(body["groups"], serde_json::json!([]));
    assert_eq!(db.scalar("SELECT count() FROM metrics").await, "0");
}

#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn a_body_over_the_size_limit_is_refused_with_its_own_reason_code() {
    let db = bayou_testkit::clickhouse().await;
    let engine = support::TestEngine::start(db.config()).await;

    let mut body = Vec::with_capacity(bayou_engine::MAX_BODY_BYTES + 1024);
    body.extend_from_slice(b"[{\"pad\":\"");
    body.resize(bayou_engine::MAX_BODY_BYTES + 512, b'x');
    body.extend_from_slice(b"\",\"value\":1}]");

    let (status, json) = engine.post("/ingest", body).await;
    assert_eq!(status, 413);
    // Over a real socket, and in the same shape every other whole-request
    // rejection uses: the size limit is not a special case a producer has to
    // parse differently. `body_too_large` rather than `batch_too_large`, which
    // is the other `413` and a different limit — see `app::body_rejection`.
    assert_eq!(json["error"]["code"], bayou_engine::BODY_TOO_LARGE);
    assert_eq!(json["accepted"], 0);
    assert!(json.get("rejected").is_none(), "{json}");
    assert_eq!(db.scalar("SELECT count() FROM metrics").await, "0");
}

#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn the_health_endpoint_answers_without_consulting_clickhouse() {
    // Pointed at a port with nothing on it: liveness must still be green.
    let engine = support::TestEngine::start(ClickHouseConfig {
        url: "http://127.0.0.1:1".to_owned(),
        ..ClickHouseConfig::default()
    })
    .await;

    let (status, body) = engine.get_text("/health").await;
    assert_eq!(status, 200);
    assert_eq!(body, "ok");
}

// ---------------------------------------------------------------------------
// Delivery failures, forced for real
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn an_unreachable_clickhouse_is_reported_to_the_producer_as_a_retryable_503() {
    // No disk buffering, no silent drop, no retry-forever loop: the producer
    // still holds the events and is the only party that can resend them.
    let engine = support::TestEngine::start(ClickHouseConfig {
        // Port 1: refused immediately rather than hanging.
        url: "http://127.0.0.1:1".to_owned(),
        request_timeout: std::time::Duration::from_secs(5),
        ..ClickHouseConfig::default()
    })
    .await;

    let (status, body) = engine.ingest(r#"[{"value":1},{"value":2}]"#).await;

    assert_eq!(status, 503, "{body}");
    assert_eq!(
        body["accepted"], 2,
        "the events were valid; the write failed"
    );
    assert_eq!(body["groups"][0]["committed"], false);
    assert_eq!(body["groups"][0]["retryable"], true);
    assert_eq!(body["groups"][0]["error_kind"], "transport");
    assert!(
        body["groups"][0].get("error").is_none(),
        "detail leaked: {body}"
    );
    assert!(
        !body.to_string().contains("127.0.0.1:1"),
        "endpoint leaked: {body}"
    );
    // The actionable half: retry exactly these events, and know what it costs.
    assert_eq!(body["retry"]["event_indices"], serde_json::json!([0, 1]));
    assert!(
        body["retry"]["note"]
            .as_str()
            .unwrap()
            .contains("idempotent")
    );
}

#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn a_permanently_failing_write_is_a_500_with_no_retry_advice() {
    // A real server-side refusal: the ingest table is gone, so ClickHouse
    // answers UNKNOWN_TABLE, which the write path classifies as permanent.
    // Advising a retry here would burn the producer's events on something that
    // can only fail again.
    let db = bayou_testkit::clickhouse().await;
    db.drop_ingest_table().await;
    let engine = support::TestEngine::start(db.config()).await;

    let (status, body) = engine.ingest(r#"{"value":1}"#).await;

    assert_eq!(status, 500, "{body}");
    assert_eq!(body["groups"][0]["committed"], false);
    assert_eq!(body["groups"][0]["retryable"], false);
    assert_eq!(body["groups"][0]["error_kind"], "server");
    assert!(
        body["groups"][0].get("error").is_none(),
        "detail leaked: {body}"
    );
    assert!(body.get("retry").is_none(), "{body}");
}

/// The `207` path, on a **real** `WriteOutcome` with a genuinely injected
/// group failure.
///
/// How the failure was forced, since it is not obvious: a real two-partition
/// write is performed against a real ClickHouse, which yields real `GroupId`s,
/// real `Partition`s and real row-index lists. One group's `outcome` field —
/// which `bayou-clickhouse` makes public precisely so the engine can read it —
/// is then replaced with a `WriteError`. That is the only route available: a
/// `207` needs one group to commit and another to fail *in the same request*,
/// and nothing a client can send makes ClickHouse refuse exactly one of two
/// otherwise identical groups. `bayou-clickhouse`'s own documentation says as
/// much — which groups share a server-side flush block is a timing property,
/// not a controllable one.
///
/// What this covers that the unit tests cannot: `GroupReport::from_group`
/// against real `GroupId` and `Partition` values, and the row-index-to-event-
/// index translation against row indices the writer itself produced. The status
/// selection is exhaustively unit-tested in `src/report.rs` with no database.
#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn a_committed_group_beside_a_failed_one_is_a_207_naming_only_the_failed_events() {
    let db = bayou_testkit::clickhouse().await;
    let writer = db.client();

    // Two partitions, so the writer really does produce two groups.
    const JAN_2026: i64 = 1_767_225_600;
    const FEB_2026: i64 = 1_769_904_000;
    let rows = vec![
        row(JAN_2026, 1.0),
        row(FEB_2026, 2.0),
        row(JAN_2026 + 60, 3.0),
    ];
    let mut outcome = writer
        .write("default", &rows, AsyncInsertMode::WaitForFlush)
        .await;

    assert_eq!(outcome.groups.len(), 2, "expected one group per partition");
    assert!(
        outcome
            .groups
            .iter()
            .all(bayou_clickhouse::GroupResult::committed),
        "the real write must succeed before a failure is injected into it"
    );

    // Rows 0 and 2 are the January group, row 1 is February. Events 5, 9, 11
    // produced them, so the failed group must name event 9 and nothing else.
    let row_events = [5_usize, 9, 11];
    let february = outcome
        .groups
        .iter()
        .position(|g| g.row_indices == vec![1])
        .expect("a February group holding row 1");
    outcome.groups[february].outcome = Err(WriteError::Transport {
        url: db.http_url().to_owned(),
        message: "injected: connection reset".to_owned(),
    });

    let report = IngestReport::build(3, Vec::new(), &row_events, &outcome);

    assert_eq!(report.http_status(), 207);
    assert_eq!(report.delivery(), bayou_engine::Delivery::Partial);

    let committed: Vec<_> = report.groups.iter().filter(|g| g.committed).collect();
    let failed: Vec<_> = report.groups.iter().filter(|g| !g.committed).collect();
    assert_eq!(committed.len(), 1);
    assert_eq!(failed.len(), 1);

    assert_eq!(committed[0].event_indices, vec![5, 11]);
    assert_eq!(failed[0].event_indices, vec![9]);
    assert_eq!(failed[0].retryable, Some(true));
    assert_eq!(failed[0].error_kind, Some("transport"));
    assert_eq!(committed[0].partition, "202601");
    assert_eq!(failed[0].partition, "202602");

    // Retry only the failed group's events. Retrying the committed ones would
    // duplicate rows ClickHouse already holds.
    let advice = report
        .retry
        .as_ref()
        .expect("retryable failure earns advice");
    assert_eq!(advice.event_indices, vec![9]);
    assert!(!advice.event_indices.contains(&5));
    assert!(!advice.event_indices.contains(&11));

    // The committed group really is stored, so the 207 is not a story.
    assert_eq!(
        db.scalar("SELECT countMerge(num_count) FROM metrics WHERE toYYYYMM(bucket_ts) = 202601")
            .await,
        "2"
    );
}

fn row(bucket_ts: i64, value: f64) -> MetricRow {
    MetricRow::new(
        METRIC_ID,
        bucket_ts,
        bucket_ts,
        Granularity::BAYOU,
        LabelSet::new(),
        value,
    )
}

// ---------------------------------------------------------------------------
// The development database is not touched
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires the local stack: just up"]
async fn every_test_here_runs_against_its_own_ephemeral_database() {
    let db = bayou_testkit::clickhouse().await;
    assert!(db.name().starts_with("bayou_test_"), "{}", db.name());
    assert_ne!(db.name(), "bayoudb");
    // The stack default `STACK` message is the one docs/testing.md asks for.
    assert!(STACK.contains("just up"));
}
