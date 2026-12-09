use bayou_core::{
    CompiledDefinition, CompiledLabel, ExtractionScope, FilterOutcome, Granularity, MetricId,
    MetricValue, RowSource, TimestampSource, ValueType,
};
use serde::Deserialize;
use std::collections::BTreeMap;
use uuid::Uuid;
use zen_expression::Variable;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fixture {
    name: String,
    source_expression: String,
    value_expression: String,
    filter_expression: Option<String>,
    event_json: String,
    values: Vec<String>,
    failure: Option<String>,
    failed_items: Option<usize>,
    filtered: Option<bool>,
    repeat_items: Option<usize>,
    #[serde(default)]
    labels: Vec<Label>,
    expected_labels: Option<Vec<BTreeMap<String, String>>>,
}
#[derive(Deserialize)]
struct Label {
    name: String,
    path: String,
    source: String,
}

#[test]
fn array_sources_match_shared_node_fixtures_without_serializing_variables() {
    let fixtures: Vec<Fixture> = serde_json::from_str(include_str!(
        "../../../fixtures/extraction/array-source-expressions.json"
    ))
    .unwrap();
    for fixture in fixtures {
        let labels = fixture
            .labels
            .iter()
            .map(|label| {
                CompiledLabel::compile(
                    &label.name,
                    &format!("$.{}", label.path),
                    if label.source == "item" {
                        ExtractionScope::Item
                    } else {
                        ExtractionScope::Event
                    },
                )
                .unwrap()
            })
            .collect();
        let definition = CompiledDefinition::compile_with_extraction(
            Uuid::from_u128(1),
            MetricId::from_u128(2),
            1,
            &fixture.value_expression,
            fixture.filter_expression.as_deref(),
            ValueType::Numeric,
            Granularity::BAYOU,
            labels,
            TimestampSource::WallClock,
            RowSource::Array(fixture.source_expression),
        );
        if fixture.failure.as_deref() == Some("expression_invalid") {
            assert!(definition.is_err(), "{}", fixture.name);
            continue;
        }
        let definition = definition.unwrap();
        let event_json = fixture.repeat_items.map_or(fixture.event_json, |count| {
            format!(
                "{{\"results\":[{}]}}",
                vec!["{\"score\":42.5}"; count].join(",")
            )
        });
        let event: Variable = serde_json::from_str(&event_json).unwrap();
        let mut rows = Vec::new();
        let summary = definition.evaluate_into(&event, 100, &mut rows);
        let values: Vec<String> = rows
            .iter()
            .map(|row| match row.value() {
                MetricValue::Numeric(value) => value.to_string(),
                MetricValue::String(_) => panic!("expected numeric fixture"),
            })
            .collect();
        assert_eq!(values, fixture.values, "{}", fixture.name);
        if let Some(failure) = fixture.failure {
            if failure == "array_source_missing" {
                assert!(summary.source_missed, "{}", fixture.name);
            } else {
                assert_eq!(
                    summary.failure.map(|failure| failure.reason()),
                    Some(failure.as_str()),
                    "{}",
                    fixture.name
                );
            }
        } else {
            assert!(summary.failure.is_none(), "{}", fixture.name);
        }
        if let Some(failed) = fixture.failed_items {
            assert_eq!(summary.item_failures.total(), failed, "{}", fixture.name);
        }
        if fixture.filtered == Some(true) {
            assert_eq!(summary.filter, FilterOutcome::Skipped);
        }
        if let Some(labels) = fixture.expected_labels {
            assert_eq!(
                rows.iter()
                    .map(|row| row
                        .labels()
                        .iter()
                        .map(|(key, value)| (key.to_owned(), value.to_owned()))
                        .collect::<BTreeMap<_, _>>())
                    .collect::<Vec<_>>(),
                labels,
                "{}",
                fixture.name
            );
        }
    }
}

#[hegel::test]
fn evaluator_entry_points_report_the_same_rendered_payload(tc: hegel::TestCase) {
    use hegel::generators as gs;
    use serde_json::json;

    let as_array = tc.draw(gs::booleans());
    let label = tc.draw(gs::text().max_size(20));
    let values = tc.draw(gs::vecs(gs::text().max_size(30)).min_size(1).max_size(10));
    let (expression, row_source, document, values) = if as_array {
        (
            "item.value",
            RowSource::Array("items".into()),
            json!({"label":label,"items":values.iter().map(|value| json!({"value":value})).collect::<Vec<_>>()}),
            values,
        )
    } else {
        (
            "value",
            RowSource::Event,
            json!({"label":label,"value":values[0]}),
            vec![values[0].clone()],
        )
    };
    let compiled = CompiledDefinition::compile_with_extraction(
        Uuid::from_u128(1),
        MetricId::from_u128(2),
        1,
        expression,
        None,
        ValueType::String,
        Granularity::BAYOU,
        vec![CompiledLabel::compile("scope", "$.label", ExtractionScope::Event).unwrap()],
        TimestampSource::WallClock,
        row_source,
    )
    .unwrap();
    let input: Variable = serde_json::from_value(document).unwrap();
    let expected_bytes: usize = values
        .iter()
        .map(|value| "scope".len() + label.len() + value.len())
        .sum();
    let mut rows = Vec::new();
    let mut count_limited = Vec::new();
    let mut both_limited = Vec::new();
    let mut consumed = tc.draw(gs::integers::<usize>().max_value(100));
    let initial = consumed;
    let unbounded = compiled.evaluate_into(&input, 47, &mut rows);
    let count = compiled.evaluate_into_with_limit(&input, 47, &mut count_limited, values.len());
    let both = compiled.evaluate_into_with_limits(
        &input,
        47,
        &mut both_limited,
        values.len(),
        initial + expected_bytes,
        &mut consumed,
    );
    assert_eq!(both.rendered_bytes, expected_bytes);
    assert_eq!(consumed, initial + expected_bytes);
    assert_eq!(both.rows_emitted, values.len());
    for (row, value) in both_limited.iter().zip(values) {
        assert_eq!(row.labels().get("scope"), Some(label.as_str()));
        assert_eq!(row.value(), &MetricValue::String(value));
        assert_eq!((row.event_ts(), row.bucket_ts()), (47, 30));
    }
    assert_eq!(rows, both_limited);
    assert_eq!(count_limited, both_limited);
    assert_eq!(unbounded, both);
    assert_eq!(count, both);
}

#[hegel::test]
fn array_evaluation_charges_only_the_emitted_prefix(tc: hegel::TestCase) {
    use bayou_core::EvaluationFailure;
    use hegel::generators as gs;
    use serde_json::json;

    let kinds = tc.draw(gs::vecs(gs::integers::<u8>().max_value(4)).max_size(30));
    let text = tc.draw(gs::text().max_size(24));
    let limit = tc.draw(gs::integers::<usize>().max_value(kinds.len()));
    let items: Vec<_> = kinds
        .iter()
        .map(|kind| match kind {
            0 => json!({"v":text}),
            1 => json!(null),
            2 => json!({}),
            3 => json!({"v":false}),
            _ => json!({"v":text,"k":null}),
        })
        .collect();
    let compiled = CompiledDefinition::compile_with_extraction(
        Uuid::from_u128(1),
        MetricId::from_u128(2),
        1,
        "item.v",
        None,
        ValueType::String,
        Granularity::BAYOU,
        vec![CompiledLabel::compile("scope", "$.tag", ExtractionScope::Event).unwrap()],
        TimestampSource::WallClock,
        RowSource::Array("items".into()),
    )
    .unwrap();
    let input = serde_json::from_value(json!({"tag":"é","items":items})).unwrap();
    let row_bytes = "scopeé".len() + text.len();
    let short = tc.draw(gs::booleans());
    let byte_limit = limit * row_bytes + if short { row_bytes - 1 } else { row_bytes };
    let mut rows = Vec::new();
    let mut rendered = 0;
    let summary =
        compiled.evaluate_into_with_limits(&input, 0, &mut rows, limit, byte_limit, &mut rendered);
    let mut expected_rows = 0;
    let mut non_object = 0;
    let mut misses = 0;
    let mut bad_value = 0;
    let mut truncated = false;
    for kind in kinds {
        match kind {
            0 | 4 if expected_rows == limit => {
                truncated = true;
                break;
            }
            0 | 4 => expected_rows += 1,
            1 => non_object += 1,
            2 => misses += 1,
            3 => bad_value += 1,
            _ => unreachable!(),
        }
    }
    assert_eq!(summary.rows_emitted, expected_rows);
    assert_eq!(rows.len(), expected_rows);
    assert_eq!(summary.value_misses, misses);
    assert_eq!(
        summary.item_failure_count(EvaluationFailure::ArrayItemNotObject),
        non_object
    );
    assert_eq!(
        summary.item_failure_count(EvaluationFailure::ValueNotString),
        bad_value
    );
    assert_eq!(summary.output_limit_exceeded, truncated && !short);
    assert_eq!(summary.rendered_bytes_limit_exceeded, truncated && short);
    assert_eq!(summary.rendered_bytes, expected_rows * row_bytes);
    assert_eq!(rendered, expected_rows * row_bytes);
    for row in rows {
        assert_eq!(row.value(), &MetricValue::String(text.clone()));
        assert_eq!(row.labels().get("scope"), Some("é"));
    }
}

#[hegel::test]
fn array_item_limit_rejects_the_whole_source_before_evaluating_items(tc: hegel::TestCase) {
    use bayou_core::{EvaluationFailure, MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT};
    use hegel::generators as gs;
    use serde_json::json;

    let offset = tc.draw(gs::integers::<i8>().min_value(-2).max_value(2));
    let count = MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT.saturating_add_signed(isize::from(offset));
    let mut items = vec![Variable::Null; count];
    let value = tc.draw(gs::integers::<i32>());
    items[0] = serde_json::from_value(json!({"value": value})).unwrap();
    let input = Variable::empty_object();
    let _ = input.dot_insert("items", Variable::from_array(items));
    let definition = CompiledDefinition::compile(
        Uuid::from_u128(1),
        MetricId::from_u128(2),
        1,
        "item.value",
        None,
        ValueType::Numeric,
        Granularity::BAYOU,
        RowSource::Array("items".into()),
    )
    .unwrap();
    let mut rows = Vec::new();
    let summary = definition.evaluate_into(&input, 0, &mut rows);
    assert_eq!(summary.array_items, count);
    if count > MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT {
        assert_eq!(
            summary.failure,
            Some(EvaluationFailure::ArrayItemsLimitExceeded)
        );
        assert_eq!(summary.rows_emitted, 0);
        assert_eq!(summary.failed_items(), 0);
        assert!(rows.is_empty());
    } else {
        assert_eq!(summary.failure, None);
        assert_eq!(summary.rows_emitted, 1);
        assert_eq!(
            summary.item_failure_count(EvaluationFailure::ArrayItemNotObject),
            count - 1
        );
        assert_eq!(
            rows.iter().map(|row| row.value()).collect::<Vec<_>>(),
            [&MetricValue::Numeric(f64::from(value))]
        );
    }
}
