use bayou_core::{
    CompiledDefinition, CompiledLabel, DefinitionCompileError, Evaluation, EvaluationFailure,
    Granularity, LabelSet, MetricId, TimestampEncoding, TimestampFailurePolicy, TimestampSource,
    ValueType,
};
use uuid::Uuid;
use zen_types::variable::Variable;

fn event(json: &str) -> Variable {
    serde_json::from_str(json).unwrap()
}

fn definition(labels: Vec<CompiledLabel>, timestamp: TimestampSource) -> CompiledDefinition {
    CompiledDefinition::compile_with_extraction(
        Uuid::from_u128(1),
        MetricId::from_u128(2),
        1,
        "value",
        None,
        ValueType::Numeric,
        Granularity::BAYOU,
        labels,
        timestamp,
    )
    .unwrap()
}

fn field(encoding: TimestampEncoding, policy: TimestampFailurePolicy) -> TimestampSource {
    TimestampSource::field("$.timestamp", encoding, policy).unwrap()
}

fn row_timestamp(definition: &CompiledDefinition, json: &str, clock: i64) -> i64 {
    let Evaluation::Row(row) = definition.evaluate(&event(json), clock) else {
        panic!("expected row")
    };
    row.bucket_ts()
}

#[test]
fn labels_render_typed_scalars_canonically_and_feed_the_existing_hash() {
    let labels = vec![
        CompiledLabel::compile("platform", "$.platform").unwrap(),
        CompiledLabel::compile("region", "$.region").unwrap(),
        CompiledLabel::compile("enabled", "$.enabled").unwrap(),
        CompiledLabel::compile("ratio", "$.ratio").unwrap(),
        CompiledLabel::compile("zero", "$.zero").unwrap(),
    ];
    let result = definition(labels, TimestampSource::WallClock).evaluate(
        &event(
            r#"{"value":1,"platform":"pc","region":"us-east","enabled":true,"ratio":42.5000,"zero":-0.00}"#,
        ),
        30,
    );
    let Evaluation::Row(row) = result else {
        panic!("expected row")
    };

    assert_eq!(row.labels().get("enabled"), Some("true"));
    assert_eq!(row.labels().get("ratio"), Some("42.5"));
    assert_eq!(row.labels().get("zero"), Some("0"));
    assert_eq!(row.label_hash(), row.labels().label_hash());

    let existing_golden = LabelSet::from_pairs([("platform", "pc"), ("region", "us-east")]);
    assert_eq!(
        existing_golden.label_hash(),
        304348792106826308943842794479267727378
    );
}

#[test]
fn missing_null_container_and_wrong_type_labels_reject_only_the_definition_output() {
    let label = CompiledLabel::compile("cohort", "$.cohort").unwrap();
    let definition = definition(vec![label], TimestampSource::WallClock);
    for json in [
        r#"{"value":1}"#,
        r#"{"value":1,"cohort":null}"#,
        r#"{"value":1,"cohort":[]}"#,
        r#"{"value":1,"cohort":{}}"#,
    ] {
        assert_eq!(
            definition.evaluate(&event(json), 30),
            Evaluation::Failed(EvaluationFailure::LabelExtraction)
        );
    }
}

#[test]
fn duplicate_label_names_invalidate_definition_compilation() {
    let labels = vec![
        CompiledLabel::compile("region", "$.a").unwrap(),
        CompiledLabel::compile("region", "$.b").unwrap(),
    ];
    assert!(matches!(
        CompiledDefinition::compile_with_extraction(
            Uuid::from_u128(1),
            MetricId::from_u128(2),
            1,
            "value",
            None,
            ValueType::Numeric,
            Granularity::BAYOU,
            labels,
            TimestampSource::WallClock,
        ),
        Err(DefinitionCompileError::DuplicateLabel(name)) if name == "region"
    ));
}

#[test]
fn epoch_seconds_and_millis_are_explicit_and_floor_fractional_seconds() {
    let seconds = definition(
        Vec::new(),
        field(
            TimestampEncoding::EpochSeconds,
            TimestampFailurePolicy::RejectOutput,
        ),
    );
    let millis = definition(
        Vec::new(),
        field(
            TimestampEncoding::EpochMillis,
            TimestampFailurePolicy::RejectOutput,
        ),
    );
    assert_eq!(
        row_timestamp(&seconds, r#"{"value":1,"timestamp":42.9}"#, 0),
        30
    );
    assert_eq!(
        row_timestamp(&millis, r#"{"value":1,"timestamp":42999}"#, 0),
        30
    );
}

#[test]
fn iso8601_accepts_required_timezones_offsets_and_fractions() {
    let definition = definition(
        Vec::new(),
        field(
            TimestampEncoding::Iso8601,
            TimestampFailurePolicy::RejectOutput,
        ),
    );
    for timestamp in [
        "1970-01-01T00:00:42Z",
        "1970-01-01T01:00:42+01:00",
        "1970-01-01T00:00:42.999-00:00",
    ] {
        let json = format!(r#"{{"value":1,"timestamp":"{timestamp}"}}"#);
        assert_eq!(row_timestamp(&definition, &json, 0), 30);
    }
}

#[test]
fn malformed_missing_wrong_type_and_out_of_range_timestamps_obey_policy() {
    let reject = definition(
        Vec::new(),
        field(
            TimestampEncoding::Iso8601,
            TimestampFailurePolicy::RejectOutput,
        ),
    );
    for json in [
        r#"{"value":1}"#,
        r#"{"value":1,"timestamp":42}"#,
        r#"{"value":1,"timestamp":"not-a-date"}"#,
        r#"{"value":1,"timestamp":"1969-12-31T23:59:59Z"}"#,
        r#"{"value":1,"timestamp":"2106-02-07T06:28:16Z"}"#,
        r#"{"value":1,"timestamp":"2025-01-01T00:00:00"}"#,
    ] {
        assert_eq!(
            reject.evaluate(&event(json), 60),
            Evaluation::Failed(EvaluationFailure::TimestampExtraction)
        );
    }

    let fallback = definition(
        Vec::new(),
        field(
            TimestampEncoding::Iso8601,
            TimestampFailurePolicy::WallClockFallback,
        ),
    );
    assert_eq!(row_timestamp(&fallback, r#"{"value":1}"#, 77), 60);
}

#[test]
fn numeric_timestamp_bounds_include_u32_max_and_reject_negative_or_overflow() {
    let reject = definition(
        Vec::new(),
        field(
            TimestampEncoding::EpochSeconds,
            TimestampFailurePolicy::RejectOutput,
        ),
    );
    assert_eq!(
        row_timestamp(&reject, r#"{"value":1,"timestamp":4294967295}"#, 0),
        4_294_967_280
    );
    for timestamp in ["-0.001", "-1", "4294967296"] {
        let json = format!(r#"{{"value":1,"timestamp":{timestamp}}}"#);
        assert_eq!(
            reject.evaluate(&event(&json), 0),
            Evaluation::Failed(EvaluationFailure::TimestampExtraction)
        );
    }
}

#[test]
fn filter_and_value_run_before_label_and_timestamp_extraction() {
    let definition = CompiledDefinition::compile_with_extraction(
        Uuid::from_u128(1),
        MetricId::from_u128(2),
        1,
        "value",
        Some("enabled"),
        ValueType::Numeric,
        Granularity::BAYOU,
        vec![CompiledLabel::compile("missing", "$.missing").unwrap()],
        field(
            TimestampEncoding::Iso8601,
            TimestampFailurePolicy::RejectOutput,
        ),
    )
    .unwrap();
    assert_eq!(
        definition.evaluate(&event(r#"{"enabled":false,"value":1}"#), 0),
        Evaluation::Filtered
    );
}
