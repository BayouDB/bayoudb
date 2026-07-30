//! AOT-compiled metric definitions evaluated directly against Zen `Variable`s.

use std::collections::HashSet;
use std::sync::Arc;

use rust_decimal::prelude::ToPrimitive as _;
use uuid::Uuid;
use zen_expression::expression::Standard;
use zen_expression::{Expression, Isolate, Variable};

use crate::extraction_config::extract_labels;
use crate::{
    CompiledLabel, Granularity, MetricId, MetricRow, MetricValue, TimestampSource, bucket_start,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ValueType {
    Numeric,
    String,
}

#[derive(Debug)]
pub struct CompiledDefinition {
    definition_id: Uuid,
    metric_id: MetricId,
    version: u32,
    value_expression: Arc<Expression<Standard>>,
    filter_expression: Option<Arc<Expression<Standard>>>,
    value_type: ValueType,
    granularity: Granularity,
    labels: Box<[CompiledLabel]>,
    timestamp_source: TimestampSource,
}

impl CompiledDefinition {
    /// Compile all expressions once, while building a control-plane snapshot.
    pub fn compile(
        definition_id: Uuid,
        metric_id: MetricId,
        version: u32,
        value_expression: &str,
        filter_expression: Option<&str>,
        value_type: ValueType,
        granularity: Granularity,
    ) -> Result<Self, DefinitionCompileError> {
        Self::compile_with_extraction(
            definition_id,
            metric_id,
            version,
            value_expression,
            filter_expression,
            value_type,
            granularity,
            Vec::new(),
            TimestampSource::WallClock,
        )
    }

    /// Compile a complete Phase 3 definition, including static labels and its
    /// timestamp source.
    #[allow(clippy::too_many_arguments)]
    pub fn compile_with_extraction(
        definition_id: Uuid,
        metric_id: MetricId,
        version: u32,
        value_expression: &str,
        filter_expression: Option<&str>,
        value_type: ValueType,
        granularity: Granularity,
        labels: Vec<CompiledLabel>,
        timestamp_source: TimestampSource,
    ) -> Result<Self, DefinitionCompileError> {
        let mut label_names = HashSet::with_capacity(labels.len());
        for label in &labels {
            if !label_names.insert(label.name()) {
                return Err(DefinitionCompileError::DuplicateLabel(
                    label.name().to_owned(),
                ));
            }
        }

        let mut isolate = Isolate::new();
        let value_expression = isolate
            .compile_standard(value_expression)
            .map(Arc::new)
            .map_err(|error| DefinitionCompileError::Value(error.to_string()))?;
        let filter_expression = filter_expression
            .map(|source| {
                let mut isolate = Isolate::new();
                isolate
                    .compile_standard(source)
                    .map(Arc::new)
                    .map_err(|error| DefinitionCompileError::Filter(error.to_string()))
            })
            .transpose()?;

        Ok(Self {
            definition_id,
            metric_id,
            version,
            value_expression,
            filter_expression,
            value_type,
            granularity,
            labels: labels.into_boxed_slice(),
            timestamp_source,
        })
    }

    #[must_use]
    pub const fn definition_id(&self) -> Uuid {
        self.definition_id
    }

    #[must_use]
    pub const fn metric_id(&self) -> MetricId {
        self.metric_id
    }

    #[must_use]
    pub const fn version(&self) -> u32 {
        self.version
    }

    #[must_use]
    pub const fn value_type(&self) -> ValueType {
        self.value_type
    }

    #[must_use]
    pub const fn granularity(&self) -> Granularity {
        self.granularity
    }

    #[must_use]
    pub const fn has_filter(&self) -> bool {
        self.filter_expression.is_some()
    }

    #[must_use]
    pub fn labels(&self) -> &[CompiledLabel] {
        &self.labels
    }

    #[must_use]
    pub const fn timestamp_source(&self) -> &TimestampSource {
        &self.timestamp_source
    }

    /// Evaluate filter, value, labels, then timestamp without serializing any
    /// Zen value. The caller reads wall clock once and shares it across every
    /// definition and fallback for the request.
    #[must_use]
    pub fn evaluate(&self, event: &Variable, wall_clock_unix_seconds: i64) -> Evaluation {
        if let Some(filter) = &self.filter_expression {
            let filtered = match filter.evaluate(event.clone()) {
                Ok(value) => value,
                Err(_) => return Evaluation::Failed(EvaluationFailure::FilterEvaluation),
            };
            match filtered.as_bool() {
                Some(true) => {}
                Some(false) => return Evaluation::Filtered,
                None => return Evaluation::Failed(EvaluationFailure::FilterNotBoolean),
            }
        }

        let value = match self.value_expression.evaluate(event.clone()) {
            Ok(value) => value,
            Err(_) => return Evaluation::Failed(EvaluationFailure::ValueEvaluation),
        };
        if matches!(value, Variable::Null) {
            return Evaluation::Missed;
        }

        let value = match (self.value_type, value) {
            (ValueType::Numeric, Variable::Number(number)) => match number.to_f64() {
                Some(number) if number.is_finite() => MetricValue::Numeric(number),
                _ => return Evaluation::Failed(EvaluationFailure::NumericNotRepresentable),
            },
            (ValueType::String, Variable::String(string)) => {
                MetricValue::String(string.as_ref().to_owned())
            }
            (ValueType::Numeric, _) => {
                return Evaluation::Failed(EvaluationFailure::ValueNotNumeric);
            }
            (ValueType::String, _) => {
                return Evaluation::Failed(EvaluationFailure::ValueNotString);
            }
        };

        let Some(labels) = extract_labels(&self.labels, event) else {
            return Evaluation::Failed(EvaluationFailure::LabelExtraction);
        };
        let Some(timestamp) = self
            .timestamp_source
            .resolve(event, wall_clock_unix_seconds)
        else {
            return Evaluation::Failed(EvaluationFailure::TimestampExtraction);
        };

        Evaluation::Row(MetricRow::new_typed(
            self.metric_id,
            bucket_start(i64::from(timestamp), self.granularity),
            i64::from(timestamp),
            self.granularity,
            labels,
            value,
        ))
    }
}

#[derive(Debug, thiserror::Error)]
pub enum DefinitionCompileError {
    #[error("value expression does not compile: {0}")]
    Value(String),
    #[error("filter expression does not compile: {0}")]
    Filter(String),
    #[error("duplicate label output name `{0}`")]
    DuplicateLabel(String),
}

#[derive(Debug, Clone, PartialEq)]
pub enum Evaluation {
    Row(MetricRow),
    Filtered,
    Missed,
    Failed(EvaluationFailure),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EvaluationFailure {
    FilterEvaluation,
    FilterNotBoolean,
    ValueEvaluation,
    ValueNotNumeric,
    ValueNotString,
    NumericNotRepresentable,
    LabelExtraction,
    TimestampExtraction,
}

impl EvaluationFailure {
    #[must_use]
    pub const fn reason(self) -> &'static str {
        match self {
            Self::FilterEvaluation => "filter_evaluation_error",
            Self::FilterNotBoolean => "filter_not_boolean",
            Self::ValueEvaluation => "value_evaluation_error",
            Self::ValueNotNumeric => "value_not_numeric",
            Self::ValueNotString => "value_not_string",
            Self::NumericNotRepresentable => "numeric_not_representable",
            Self::LabelExtraction => "label_extraction_failed",
            Self::TimestampExtraction => "timestamp_extraction_failed",
        }
    }

    #[must_use]
    pub const fn is_filter(self) -> bool {
        matches!(self, Self::FilterEvaluation | Self::FilterNotBoolean)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn variable(json: &str) -> Variable {
        serde_json::from_str(json).unwrap()
    }

    fn definition(
        value: &str,
        filter: Option<&str>,
        kind: ValueType,
        seconds: u32,
    ) -> CompiledDefinition {
        CompiledDefinition::compile(
            Uuid::from_u128(1),
            MetricId::from_u128(2),
            1,
            value,
            filter,
            kind,
            Granularity::from_seconds(seconds).unwrap(),
        )
        .unwrap()
    }

    #[test]
    fn compilation_rejects_invalid_value_and_filter_expressions() {
        assert!(matches!(
            definition_result("value +", None),
            Err(DefinitionCompileError::Value(_))
        ));
        assert!(matches!(
            definition_result("value", Some("(")),
            Err(DefinitionCompileError::Filter(_))
        ));
    }

    fn definition_result(
        value: &str,
        filter: Option<&str>,
    ) -> Result<CompiledDefinition, DefinitionCompileError> {
        CompiledDefinition::compile(
            Uuid::from_u128(1),
            MetricId::from_u128(2),
            1,
            value,
            filter,
            ValueType::Numeric,
            Granularity::BAYOU,
        )
    }

    #[test]
    fn fractional_numbers_are_read_directly_without_a_serde_round_trip() {
        let result = definition("value", None, ValueType::Numeric, 30)
            .evaluate(&variable(r#"{"value":42.5}"#), 37);
        let Evaluation::Row(row) = result else {
            panic!("expected row")
        };
        assert_eq!(row.value(), &MetricValue::Numeric(42.5));
    }

    #[test]
    fn numeric_and_string_definitions_route_exact_types_without_coercion() {
        let numeric = definition("value", None, ValueType::Numeric, 30);
        assert!(matches!(
            numeric.evaluate(&variable(r#"{"value":"42"}"#), 0),
            Evaluation::Failed(EvaluationFailure::ValueNotNumeric)
        ));
        let string = definition("value", None, ValueType::String, 30);
        let Evaluation::Row(row) = string.evaluate(&variable(r#"{"value":"east"}"#), 0) else {
            panic!()
        };
        assert_eq!(row.value(), &MetricValue::String("east".to_owned()));
    }

    #[test]
    fn filters_pass_skip_and_report_non_boolean_results() {
        let passing = definition("value", Some("enabled"), ValueType::Numeric, 30);
        assert!(matches!(
            passing.evaluate(&variable(r#"{"enabled":true,"value":1}"#), 0),
            Evaluation::Row(_)
        ));
        assert_eq!(
            passing.evaluate(&variable(r#"{"enabled":false,"value":1}"#), 0),
            Evaluation::Filtered
        );
        assert_eq!(
            passing.evaluate(&variable(r#"{"enabled":null,"value":1}"#), 0),
            Evaluation::Failed(EvaluationFailure::FilterNotBoolean)
        );
    }

    #[test]
    fn missing_paths_are_misses_and_wrong_types_are_failures() {
        let def = definition("payload.value", None, ValueType::Numeric, 30);
        assert_eq!(def.evaluate(&variable("{}"), 0), Evaluation::Missed);
        assert_eq!(
            def.evaluate(&variable(r#"{"payload":{"value":true}}"#), 0),
            Evaluation::Failed(EvaluationFailure::ValueNotNumeric)
        );
    }

    #[test]
    fn each_definition_rounds_the_same_clock_to_its_own_granularity() {
        let event = variable(r#"{"value":1}"#);
        for (seconds, expected) in [(5, 35), (30, 30), (60, 0), (15, 30)] {
            let Evaluation::Row(row) =
                definition("value", None, ValueType::Numeric, seconds).evaluate(&event, 37)
            else {
                panic!()
            };
            assert_eq!(row.bucket_ts(), expected);
            assert_eq!(row.granularity().seconds(), seconds);
        }
    }

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct CrossRuntimeFixture {
        value_expression: String,
        filter_expression: Option<String>,
        value_type: String,
        event: serde_json::Value,
        outcome: String,
        value: Option<String>,
    }

    #[test]
    fn shared_typescript_fixtures_match_rust_zen_semantics() {
        let fixtures: Vec<CrossRuntimeFixture> = serde_json::from_str(include_str!(
            "../../../fixtures/extraction/zen-cross-runtime.json"
        ))
        .unwrap();
        for fixture in fixtures {
            let value_type = match fixture.value_type.as_str() {
                "numeric" => ValueType::Numeric,
                "string" => ValueType::String,
                other => panic!("unknown fixture value type {other}"),
            };
            let compiled = definition(
                &fixture.value_expression,
                fixture.filter_expression.as_deref(),
                value_type,
                30,
            );
            let event = serde_json::from_value(fixture.event).unwrap();
            match (fixture.outcome.as_str(), compiled.evaluate(&event, 60)) {
                ("filtered", Evaluation::Filtered) => {}
                ("numeric", Evaluation::Row(row)) => {
                    let MetricValue::Numeric(value) = row.value() else {
                        panic!()
                    };
                    assert_eq!(value.to_string(), fixture.value.unwrap());
                }
                ("string", Evaluation::Row(row)) => {
                    let MetricValue::String(value) = row.value() else {
                        panic!()
                    };
                    assert_eq!(value, &fixture.value.unwrap());
                }
                (expected, actual) => panic!("expected {expected}, got {actual:?}"),
            }
        }
    }
}
