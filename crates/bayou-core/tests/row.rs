//! The end-to-end Phase 1 shape: parsed JSON event in, writable row out.

use bayou_core::{
    ExtractionFailure, Granularity, JsonKind, JsonPath, LabelSet, MetricRow,
    QUANTILE_RELATIVE_ACCURACY, extract_row,
};
use serde_json::json;

#[test]
fn a_row_carries_the_bucketed_timestamp_and_a_hash_of_its_labels() {
    let event = json!({"some": {"field": 42.5}, "platform": "ios"});
    let path = JsonPath::parse("$.some.field").unwrap();
    let labels = LabelSet::from_pairs([("platform", "ios"), ("region", "us-east")]);

    let row = extract_row(
        "metric-1",
        &event,
        &path,
        labels.clone(),
        1_700_000_029,
        Granularity::BAYOU,
    )
    .expect("extraction succeeds");

    assert_eq!(row.metric_id, "metric-1");
    assert_eq!(row.bucket_ts, 1_700_000_010);
    assert_eq!(row.granularity, Granularity::BAYOU);
    assert_eq!(row.value, 42.5);
    assert_eq!(row.labels, labels);
    assert_eq!(row.label_hash, labels.label_hash());
}

#[test]
fn two_events_in_the_same_bucket_with_the_same_labels_produce_the_same_sort_key() {
    // This is the property AggregatingMergeTree relies on to collapse rows.
    // Label order differs between the two producers, as it will in practice.
    let path = JsonPath::parse("$.v").unwrap();
    let a = extract_row(
        "m",
        &json!({"v": 1}),
        &path,
        LabelSet::from_pairs([("x", "1"), ("y", "2")]),
        1_700_000_011,
        Granularity::BAYOU,
    )
    .unwrap();
    let b = extract_row(
        "m",
        &json!({"v": 9}),
        &path,
        LabelSet::from_pairs([("y", "2"), ("x", "1")]),
        1_700_000_039,
        Granularity::BAYOU,
    )
    .unwrap();

    assert_eq!(
        (a.metric_id.as_str(), a.bucket_ts, a.label_hash),
        (b.metric_id.as_str(), b.bucket_ts, b.label_hash),
    );
}

#[test]
fn a_different_label_set_produces_a_different_sort_key() {
    let path = JsonPath::parse("$.v").unwrap();
    let make =
        |labels| extract_row("m", &json!({"v": 1}), &path, labels, 0, Granularity::BAYOU).unwrap();
    let a = make(LabelSet::from_pairs([("x", "1"), ("y", "2")]));
    let b = make(LabelSet::from_pairs([("x", "1"), ("y", "3")]));
    assert_ne!(a.label_hash, b.label_hash);
}

#[test]
fn a_row_with_no_labels_is_valid_and_hashes_the_empty_set() {
    let path = JsonPath::parse("$.v").unwrap();
    let row = extract_row(
        "m",
        &json!({"v": 1}),
        &path,
        LabelSet::new(),
        7,
        Granularity::BAYOU,
    )
    .unwrap();
    assert!(row.labels.is_empty());
    assert_eq!(row.label_hash, LabelSet::new().label_hash());
    assert_eq!(row.bucket_ts, 0);
}

#[test]
fn an_extraction_miss_names_the_path_and_the_reason() {
    let path = JsonPath::parse("$.some.field").unwrap();

    let absent = extract_row(
        "m",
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
        "m",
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
    let labels = LabelSet::from_pairs([("a", "1")]);
    let row = MetricRow::new("m", 30, Granularity::BAYOU, labels.clone(), 1.0);
    assert_eq!(row.label_hash, labels.label_hash());
}

#[test]
fn the_quantile_sketch_relative_accuracy_is_pinned_at_one_percent() {
    // ClickHouse does NOT validate this server-side: a state built at a
    // different relative accuracy is silently accepted, and on merge the
    // coarser state's bucket mapping governs the result permanently.
    // One constant, one place.
    assert_eq!(QUANTILE_RELATIVE_ACCURACY, 0.01);
}
