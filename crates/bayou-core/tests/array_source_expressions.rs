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
