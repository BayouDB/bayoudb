//! The end-to-end Phase 1 shape: parsed JSON event in, writable row out.

use bayou_core::{
    ExtractionFailure, Granularity, JsonKind, JsonPath, LabelSet, MetricId, MetricRow,
    QUANTILE_RELATIVE_ACCURACY, extract_row,
};
use serde_json::json;

const METRIC_ID: MetricId = MetricId::from_u128(1);

#[test]
fn a_row_carries_the_bucketed_timestamp_and_a_hash_of_its_labels() {
    let event = json!({"some": {"field": 42.5}, "platform": "ios"});
    let path = JsonPath::parse("$.some.field").unwrap();
    let labels = LabelSet::from_pairs([("platform", "ios"), ("region", "us-east")]);

    let row = extract_row(
        METRIC_ID,
        &event,
        &path,
        labels.clone(),
        1_700_000_029,
        Granularity::BAYOU,
    )
    .expect("extraction succeeds");

    assert_eq!(row.metric_id(), METRIC_ID);
    assert_eq!(row.bucket_ts(), 1_700_000_010);
    // The unrounded observation timestamp survives, which is what
    // `num_first`/`num_last` order by inside the bucket.
    assert_eq!(row.event_ts(), 1_700_000_029);
    assert_eq!(row.granularity(), Granularity::BAYOU);
    assert_eq!(row.value(), &bayou_core::MetricValue::Numeric(42.5));
    assert_eq!(row.labels(), &labels);
    assert_eq!(row.label_hash(), labels.label_hash());
}

#[test]
fn two_events_in_the_same_bucket_with_the_same_labels_produce_the_same_sort_key() {
    // This is the property AggregatingMergeTree relies on to collapse rows.
    // Label order differs between the two producers, as it will in practice.
    let path = JsonPath::parse("$.v").unwrap();
    let a = extract_row(
        METRIC_ID,
        &json!({"v": 1}),
        &path,
        LabelSet::from_pairs([("x", "1"), ("y", "2")]),
        1_700_000_011,
        Granularity::BAYOU,
    )
    .unwrap();
    let b = extract_row(
        METRIC_ID,
        &json!({"v": 9}),
        &path,
        LabelSet::from_pairs([("y", "2"), ("x", "1")]),
        1_700_000_039,
        Granularity::BAYOU,
    )
    .unwrap();

    assert_eq!(
        (a.metric_id(), a.bucket_ts(), a.label_hash()),
        (b.metric_id(), b.bucket_ts(), b.label_hash()),
    );
}

#[test]
fn a_different_label_set_produces_a_different_sort_key() {
    let path = JsonPath::parse("$.v").unwrap();
    let make = |labels| {
        extract_row(
            METRIC_ID,
            &json!({"v": 1}),
            &path,
            labels,
            0,
            Granularity::BAYOU,
        )
        .unwrap()
    };
    let a = make(LabelSet::from_pairs([("x", "1"), ("y", "2")]));
    let b = make(LabelSet::from_pairs([("x", "1"), ("y", "3")]));
    assert_ne!(a.label_hash(), b.label_hash());
}

#[test]
fn a_row_with_no_labels_is_valid_and_hashes_the_empty_set() {
    let path = JsonPath::parse("$.v").unwrap();
    let row = extract_row(
        METRIC_ID,
        &json!({"v": 1}),
        &path,
        LabelSet::new(),
        7,
        Granularity::BAYOU,
    )
    .unwrap();
    assert!(row.labels().is_empty());
    assert_eq!(row.label_hash(), LabelSet::new().label_hash());
    assert_eq!(row.bucket_ts(), 0);
}

#[test]
fn an_extraction_miss_names_the_path_and_the_reason() {
    let path = JsonPath::parse("$.some.field").unwrap();

    let absent = extract_row(
        METRIC_ID,
        &json!({"other": 1}),
        &path,
        LabelSet::new(),
        0,
        Granularity::BAYOU,
    )
    .unwrap_err();
    assert_eq!(
        absent,
        ExtractionFailure::PathAbsent {
            path: "$.some.field".to_owned(),
        },
    );

    let wrong_type = extract_row(
        METRIC_ID,
        &json!({"some": {"field": "nope"}}),
        &path,
        LabelSet::new(),
        0,
        Granularity::BAYOU,
    )
    .unwrap_err();
    assert_eq!(
        wrong_type,
        ExtractionFailure::NotNumeric {
            path: "$.some.field".to_owned(),
            kind: JsonKind::String,
        },
    );
    assert!(wrong_type.to_string().contains("$.some.field"));
    assert!(wrong_type.to_string().contains("string"));
}

#[test]
fn constructing_a_row_directly_derives_the_hash_from_the_labels() {
    // The constructor is the ONLY way to obtain a MetricRow — the fields are
    // private, so no downstream crate can write `MetricRow { label_hash: 0, .. }`
    // or reassign `row.label_hash` afterwards. A row whose hash disagrees with
    // its labels is the silent-series-merge corruption this design guards
    // against, so the guard must be the type system rather than a comment.
    //
    // This test asserts the constructor's half of that: it computes the hash
    // itself rather than trusting an argument. The other half — that no
    // caller-supplied hash is accepted — is enforced at compile time by
    // `new`'s signature and by the fields being private.
    for labels in [
        LabelSet::new(),
        LabelSet::from_pairs([("a", "1")]),
        LabelSet::from_pairs([("platform", "pc"), ("region", "us-east")]),
        LabelSet::from_pairs([("a", "x\nb\0y")]),
    ] {
        let row = MetricRow::new(METRIC_ID, 30, 41, Granularity::BAYOU, labels.clone(), 1.0);
        assert_eq!(row.label_hash(), labels.label_hash());
        assert_eq!(row.labels(), &labels);
    }
}

#[test]
fn extract_row_also_derives_the_hash_from_the_labels() {
    let path = JsonPath::parse("$.v").unwrap();
    let labels = LabelSet::from_pairs([("platform", "pc"), ("region", "us-east")]);
    let row = extract_row(
        METRIC_ID,
        &json!({"v": 1}),
        &path,
        labels.clone(),
        0,
        Granularity::BAYOU,
    )
    .unwrap();
    assert_eq!(row.label_hash(), labels.label_hash());
    // README golden vector row 5, reached through the full pipeline.
    assert_eq!(row.label_hash(), 304348792106826308943842794479267727378);
}

#[test]
fn into_parts_hands_over_owned_fields_consistent_with_the_accessors() {
    let labels = LabelSet::from_pairs([("a", "1")]);
    let row = MetricRow::new(METRIC_ID, 30, 41, Granularity::BAYOU, labels.clone(), 2.5);
    let expected_hash = row.label_hash();

    let parts = row.into_parts();
    assert_eq!(parts.metric_id, METRIC_ID);
    assert_eq!(parts.bucket_ts, 30);
    assert_eq!(parts.event_ts, 41);
    assert_eq!(parts.granularity, Granularity::BAYOU);
    assert_eq!(parts.labels, labels);
    assert_eq!(parts.label_hash, expected_hash);
    assert_eq!(parts.label_hash, labels.label_hash());
    assert_eq!(parts.value, bayou_core::MetricValue::Numeric(2.5));

    // Rebuilding goes back through the constructor, which recomputes the hash
    // rather than trusting the one carried in the parts.
    let rebuilt = MetricRow::new_typed(
        parts.metric_id,
        parts.bucket_ts,
        parts.event_ts,
        parts.granularity,
        parts.labels,
        parts.value,
    );
    assert_eq!(rebuilt.label_hash(), expected_hash);
}

#[test]
fn the_quantile_sketch_relative_accuracy_is_pinned_at_one_percent() {
    // ClickHouse does NOT validate this server-side: a state built at a
    // different relative accuracy is silently accepted, and on merge the
    // coarser state's bucket mapping governs the result permanently.
    // One constant, one place.
    assert_eq!(QUANTILE_RELATIVE_ACCURACY, 0.01);
}
