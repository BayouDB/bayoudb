//! AOT-compiled metric definitions evaluated directly against Zen `Variable`s.

use std::collections::HashSet;
use std::sync::Arc;

use rust_decimal::prelude::ToPrimitive as _;
use uuid::Uuid;
use zen_expression::expression::Standard;
use zen_expression::{Expression, Isolate, Variable};

use crate::extraction_config::{ExtractionScope, extract_labels, extract_labels_for_scope};
use crate::{
    CompiledLabel, Granularity, LabelSet, MetricId, MetricRow, MetricValue, TimestampSource,
    bucket_start,
};

pub const MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT: usize = 1_024;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum RowSource {
    Event,
    Array(String),
}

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
    row_source: RowSource,
    array_source_expression: Option<Arc<Expression<Standard>>>,
    array_source_uses_event_alias: bool,
    labels: Box<[CompiledLabel]>,
    timestamp_source: TimestampSource,
}

impl CompiledDefinition {
    /// Compile a scalar event-scoped definition.
    ///
    /// The row source is explicit even for this convenience constructor so
    /// callers cannot accidentally rely on an implicit extraction mode.
    #[allow(clippy::too_many_arguments)]
    pub fn compile(
        definition_id: Uuid,
        metric_id: MetricId,
        version: u32,
        value_expression: &str,
        filter_expression: Option<&str>,
        value_type: ValueType,
        granularity: Granularity,
        row_source: RowSource,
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
            row_source,
        )
    }

    /// Compile a complete definition, including its row source, labels, and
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
        row_source: RowSource,
    ) -> Result<Self, DefinitionCompileError> {
        if matches!(&row_source, RowSource::Array(source) if source.trim().is_empty() || source.encode_utf16().count() > 4096)
        {
            return Err(DefinitionCompileError::ArrayRowSourceInvalidLength);
        }
        let mut label_names = HashSet::with_capacity(labels.len());
        for label in &labels {
            if !label_names.insert(label.name()) {
                return Err(DefinitionCompileError::DuplicateLabel(
                    label.name().to_owned(),
                ));
            }
            if matches!(&row_source, RowSource::Event) && label.scope() == ExtractionScope::Item {
                return Err(DefinitionCompileError::ItemLabelRequiresArray(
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

        let array_source_expression = match &row_source {
            RowSource::Event => None,
            RowSource::Array(source) => {
                Some(Arc::new(Isolate::new().compile_standard(source).map_err(
                    |error| DefinitionCompileError::ArraySource(error.to_string()),
                )?))
            }
        };

        Ok(Self {
            definition_id,
            metric_id,
            version,
            value_expression,
            filter_expression,
            value_type,
            granularity,
            array_source_uses_event_alias: matches!(&row_source, RowSource::Array(source) if source.contains("$event")),
            row_source,
            array_source_expression,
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
    pub const fn row_source(&self) -> &RowSource {
        &self.row_source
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

    #[must_use]
    pub fn evaluate_into(
        &self,
        event: &Variable,
        wall_clock_unix_seconds: i64,
        rows: &mut Vec<MetricRow>,
    ) -> EvaluationSummary {
        self.evaluate_into_with_limit(event, wall_clock_unix_seconds, rows, usize::MAX)
    }

    /// Evaluate into `rows` without appending a row once `row_limit` is reached.
    #[must_use]
    pub fn evaluate_into_with_limit(
        &self,
        event: &Variable,
        wall_clock_unix_seconds: i64,
        rows: &mut Vec<MetricRow>,
        row_limit: usize,
    ) -> EvaluationSummary {
        let mut rendered_bytes = usize::MAX;
        self.evaluate_into_with_limits(
            event,
            wall_clock_unix_seconds,
            rows,
            row_limit,
            usize::MAX,
            &mut rendered_bytes,
        )
    }

    /// Evaluate into `rows` while enforcing both row-count and rendered-payload
    /// limits. The byte counter is advanced only when a complete row is
    /// appended, so a rejected evaluation never leaves a partial row budget.
    #[must_use]
    pub fn evaluate_into_with_limits(
        &self,
        event: &Variable,
        wall_clock_unix_seconds: i64,
        rows: &mut Vec<MetricRow>,
        row_limit: usize,
        rendered_bytes_limit: usize,
        rendered_bytes: &mut usize,
    ) -> EvaluationSummary {
        let initial_rows = rows.len();
        let initial_rendered_bytes = *rendered_bytes;
        let mut summary = match &self.row_source {
            RowSource::Event => self.evaluate_scalar_into(
                event,
                wall_clock_unix_seconds,
                rows,
                row_limit,
                rendered_bytes_limit,
                rendered_bytes,
            ),
            RowSource::Array(_) => self.evaluate_array_into(
                self.array_source_expression
                    .as_ref()
                    .expect("array source was compiled"),
                event,
                wall_clock_unix_seconds,
                rows,
                row_limit,
                rendered_bytes_limit,
                rendered_bytes,
            ),
        };
        summary.rows_emitted = rows.len() - initial_rows;
        summary.rendered_bytes = rendered_bytes.saturating_sub(initial_rendered_bytes);
        summary
    }

    fn evaluate_scalar_into(
        &self,
        event: &Variable,
        wall_clock_unix_seconds: i64,
        rows: &mut Vec<MetricRow>,
        row_limit: usize,
        rendered_bytes_limit: usize,
        rendered_bytes: &mut usize,
    ) -> EvaluationSummary {
        let mut summary = EvaluationSummary::default();
        if let Some(filter) = &self.filter_expression {
            let filtered = match filter.evaluate(event.clone()) {
                Ok(value) => value,
                Err(_) => {
                    let failure = EvaluationFailure::FilterEvaluation;
                    summary.filter = FilterOutcome::Failed(failure);
                    summary.failure = Some(failure);
                    return summary;
                }
            };
            match filtered.as_bool() {
                Some(true) => {}
                Some(false) => {
                    summary.filter = FilterOutcome::Skipped;
                    return summary;
                }
                None => {
                    let failure = EvaluationFailure::FilterNotBoolean;
                    summary.filter = FilterOutcome::Failed(failure);
                    summary.failure = Some(failure);
                    return summary;
                }
            }
        }

        let value = match self.value_expression.evaluate(event.clone()) {
            Ok(value) => value,
            Err(_) => {
                summary.failure = Some(EvaluationFailure::ValueEvaluation);
                return summary;
            }
        };
        if matches!(value, Variable::Null) {
            summary.value_misses = 1;
            return summary;
        }
        let value_bytes = match self.metric_value_bytes(&value) {
            Ok(bytes) => bytes,
            Err(failure) => {
                summary.failure = Some(failure);
                return summary;
            }
        };

        let Some(labels) = extract_labels(&self.labels, event, None) else {
            summary.failure = Some(EvaluationFailure::LabelExtraction);
            return summary;
        };
        let row_bytes = labels.rendered_bytes().saturating_add(value_bytes);
        let Some(timestamp) = self
            .timestamp_source
            .resolve(event, wall_clock_unix_seconds)
        else {
            summary.failure = Some(EvaluationFailure::TimestampExtraction);
            return summary;
        };
        if (*rendered_bytes).saturating_add(row_bytes) > rendered_bytes_limit {
            summary.rendered_bytes_limit_exceeded = true;
            return summary;
        }
        if rows.len() >= row_limit {
            summary.output_limit_exceeded = true;
            return summary;
        }
        let value = self
            .metric_value(value)
            .expect("metric value was validated before rendering");

        rows.push(self.metric_row(timestamp, labels, value));
        *rendered_bytes = (*rendered_bytes).saturating_add(row_bytes);
        summary
    }
    #[allow(clippy::too_many_arguments)]
    fn evaluate_array_into(
        &self,
        source_expression: &Expression<Standard>,
        event: &Variable,
        wall_clock_unix_seconds: i64,
        rows: &mut Vec<MetricRow>,
        row_limit: usize,
        rendered_bytes_limit: usize,
        rendered_bytes: &mut usize,
    ) -> EvaluationSummary {
        let mut summary = EvaluationSummary::default();
        if let Some(filter) = &self.filter_expression {
            let filtered = match filter.evaluate(event.clone()) {
                Ok(value) => value,
                Err(_) => {
                    let failure = EvaluationFailure::FilterEvaluation;
                    summary.filter = FilterOutcome::Failed(failure);
                    summary.failure = Some(failure);
                    return summary;
                }
            };
            match filtered.as_bool() {
                Some(true) => {}
                Some(false) => {
                    summary.filter = FilterOutcome::Skipped;
                    return summary;
                }
                None => {
                    let failure = EvaluationFailure::FilterNotBoolean;
                    summary.filter = FilterOutcome::Failed(failure);
                    summary.failure = Some(failure);
                    return summary;
                }
            }
        }

        let source_context = if self.array_source_uses_event_alias {
            // Copy only root bindings; never mutate the original event or serialize typed values.
            let context = event.depth_clone(1);
            let _ = context.dot_insert("$event", event.shallow_clone());
            context
        } else {
            event.shallow_clone()
        };
        let source = match source_expression.evaluate(source_context) {
            Ok(source) => source,
            Err(_) => {
                summary.failure = Some(EvaluationFailure::ArraySourceEvaluation);
                return summary;
            }
        };
        let array = match &source {
            Variable::Array(array) => array,
            Variable::Null => {
                summary.source_missed = true;
                return summary;
            }
            _ => {
                summary.failure = Some(EvaluationFailure::ArraySourceNotArray);
                return summary;
            }
        };

        let array = array.borrow();
        summary.array_items = array.len();
        if array.len() > MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT {
            summary.failure = Some(EvaluationFailure::ArrayItemsLimitExceeded);
            return summary;
        }
        if array.is_empty() {
            summary.empty_array = true;
            return summary;
        }

        let Some(event_labels) =
            extract_labels_for_scope(&self.labels, ExtractionScope::Event, event, None)
        else {
            summary.failure = Some(EvaluationFailure::LabelExtraction);
            return summary;
        };
        let event_label_bytes = event_labels.rendered_bytes();
        let Some(timestamp) = self
            .timestamp_source
            .resolve(event, wall_clock_unix_seconds)
        else {
            summary.failure = Some(EvaluationFailure::TimestampExtraction);
            return summary;
        };

        let context = Variable::empty_object();
        let _ = context.dot_insert("event", event.shallow_clone());
        let _ = context.dot_insert("item", Variable::Null);

        // The item binding changes through the shared context object. Keep the
        // VM stack and scope local to this synchronous fan-out, then drop them
        // before returning to the request handler (including after errors).
        let scope = zen_expression::scope::Scope::new(context.shallow_clone());
        let mut vm = zen_expression::vm::VM::new();

        for item in array.iter() {
            if !item.is_object() {
                summary
                    .item_failures
                    .increment(EvaluationFailure::ArrayItemNotObject);
                continue;
            }
            let _ = context.dot_insert("item", item.shallow_clone());

            let value = match self.value_expression.evaluate_with_scope(&scope, &mut vm) {
                Ok(value) => value,
                Err(_) => {
                    summary
                        .item_failures
                        .increment(EvaluationFailure::ValueEvaluation);
                    continue;
                }
            };
            if matches!(value, Variable::Null) {
                summary.value_misses += 1;
                continue;
            }
            let value_bytes = match self.metric_value_bytes(&value) {
                Ok(bytes) => bytes,
                Err(failure) => {
                    summary.item_failures.increment(failure);
                    continue;
                }
            };

            let Some(item_labels) =
                extract_labels_for_scope(&self.labels, ExtractionScope::Item, event, Some(item))
            else {
                summary
                    .item_failures
                    .increment(EvaluationFailure::LabelExtraction);
                continue;
            };
            let row_bytes = event_label_bytes
                .saturating_add(item_labels.rendered_bytes())
                .saturating_add(value_bytes);
            if (*rendered_bytes).saturating_add(row_bytes) > rendered_bytes_limit {
                summary.rendered_bytes_limit_exceeded = true;
                return summary;
            }
            let value = self
                .metric_value(value)
                .expect("metric value was validated before rendering");
            let mut labels = event_labels.clone();
            for (name, value) in item_labels.iter() {
                let _ = labels.insert(name.to_owned(), value.to_owned());
            }
            if rows.len() >= row_limit {
                summary.output_limit_exceeded = true;
                return summary;
            }
            rows.push(self.metric_row(timestamp, labels, value));
            *rendered_bytes = (*rendered_bytes).saturating_add(row_bytes);
        }
        summary
    }
    fn metric_value_bytes(&self, value: &Variable) -> Result<usize, EvaluationFailure> {
        match (self.value_type, value) {
            (ValueType::Numeric, Variable::Number(number))
                if number.to_f64().is_some_and(f64::is_finite) =>
            {
                Ok(0)
            }
            (ValueType::Numeric, Variable::Number(_)) => {
                Err(EvaluationFailure::NumericNotRepresentable)
            }
            (ValueType::String, Variable::String(string)) => Ok(string.len()),
            (ValueType::Numeric, _) => Err(EvaluationFailure::ValueNotNumeric),
            (ValueType::String, _) => Err(EvaluationFailure::ValueNotString),
        }
    }

    fn metric_value(&self, value: Variable) -> Result<MetricValue, EvaluationFailure> {
        match (self.value_type, value) {
            (ValueType::Numeric, Variable::Number(number)) => match number.to_f64() {
                Some(number) if number.is_finite() => Ok(MetricValue::Numeric(number)),
                _ => Err(EvaluationFailure::NumericNotRepresentable),
            },
            (ValueType::String, Variable::String(string)) => {
                Ok(MetricValue::String(string.as_str().to_owned()))
            }
            (ValueType::Numeric, _) => Err(EvaluationFailure::ValueNotNumeric),
            (ValueType::String, _) => Err(EvaluationFailure::ValueNotString),
        }
    }

    fn metric_row(&self, timestamp: u32, labels: LabelSet, value: MetricValue) -> MetricRow {
        MetricRow::new_typed(
            self.metric_id,
            bucket_start(i64::from(timestamp), self.granularity),
            i64::from(timestamp),
            self.granularity,
            labels,
            value,
        )
    }
}

#[derive(Debug, thiserror::Error)]
pub enum DefinitionCompileError {
    #[error("value expression does not compile: {0}")]
    Value(String),
    #[error("filter expression does not compile: {0}")]
    Filter(String),
    #[error("array source expression does not compile: {0}")]
    ArraySource(String),
    #[error("array source must be a non-empty expression of at most 4096 characters")]
    ArrayRowSourceInvalidLength,
    #[error("duplicate label output name `{0}`")]
    DuplicateLabel(String),
    #[error("item-scoped label `{0}` requires an array row source")]
    ItemLabelRequiresArray(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FilterOutcome {
    Passed,
    Skipped,
    Failed(EvaluationFailure),
}

impl FilterOutcome {
    #[must_use]
    pub const fn failure(self) -> Option<EvaluationFailure> {
        match self {
            Self::Failed(failure) => Some(failure),
            Self::Passed | Self::Skipped => None,
        }
    }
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
    ArraySourceMissing,
    ArraySourceNotArray,
    ArrayItemsLimitExceeded,
    ArrayItemNotObject,
    ArraySourceEvaluation,
}

impl EvaluationFailure {
    pub const COUNT: usize = 13;

    pub const ALL: [Self; Self::COUNT] = [
        Self::FilterEvaluation,
        Self::FilterNotBoolean,
        Self::ValueEvaluation,
        Self::ValueNotNumeric,
        Self::ValueNotString,
        Self::NumericNotRepresentable,
        Self::LabelExtraction,
        Self::TimestampExtraction,
        Self::ArraySourceMissing,
        Self::ArraySourceNotArray,
        Self::ArrayItemsLimitExceeded,
        Self::ArrayItemNotObject,
        Self::ArraySourceEvaluation,
    ];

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
            Self::ArraySourceMissing => "array_source_missing",
            Self::ArraySourceNotArray => "array_source_not_array",
            Self::ArrayItemsLimitExceeded => "array_items_limit_exceeded",
            Self::ArrayItemNotObject => "array_item_not_object",
            Self::ArraySourceEvaluation => "array_source_evaluation_error",
        }
    }

    #[must_use]
    pub const fn is_filter(self) -> bool {
        matches!(self, Self::FilterEvaluation | Self::FilterNotBoolean)
    }

    #[must_use]
    pub const fn is_item_local(self) -> bool {
        matches!(
            self,
            Self::ValueEvaluation
                | Self::ValueNotNumeric
                | Self::ValueNotString
                | Self::NumericNotRepresentable
                | Self::LabelExtraction
                | Self::ArrayItemNotObject
        )
    }

    const fn index(self) -> usize {
        match self {
            Self::FilterEvaluation => 0,
            Self::FilterNotBoolean => 1,
            Self::ValueEvaluation => 2,
            Self::ValueNotNumeric => 3,
            Self::ValueNotString => 4,
            Self::NumericNotRepresentable => 5,
            Self::LabelExtraction => 6,
            Self::TimestampExtraction => 7,
            Self::ArraySourceMissing => 8,
            Self::ArraySourceNotArray => 9,
            Self::ArrayItemsLimitExceeded => 10,
            Self::ArrayItemNotObject => 11,
            Self::ArraySourceEvaluation => 12,
        }
    }
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EvaluationFailureCounts {
    counts: [usize; EvaluationFailure::COUNT],
}

impl Default for EvaluationFailureCounts {
    fn default() -> Self {
        Self {
            counts: [0; EvaluationFailure::COUNT],
        }
    }
}

impl EvaluationFailureCounts {
    #[must_use]
    pub fn get(&self, failure: EvaluationFailure) -> usize {
        self.counts[failure.index()]
    }

    #[must_use]
    pub const fn as_array(&self) -> &[usize; EvaluationFailure::COUNT] {
        &self.counts
    }
    #[must_use]
    pub fn total(&self) -> usize {
        self.counts.iter().sum()
    }

    fn increment(&mut self, failure: EvaluationFailure) {
        self.counts[failure.index()] += 1;
    }
}

impl std::ops::Index<EvaluationFailure> for EvaluationFailureCounts {
    type Output = usize;

    fn index(&self, failure: EvaluationFailure) -> &Self::Output {
        &self.counts[failure.index()]
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EvaluationSummary {
    pub filter: FilterOutcome,
    pub array_items: usize,
    pub rows_emitted: usize,
    pub output_limit_exceeded: bool,
    pub rendered_bytes: usize,
    pub rendered_bytes_limit_exceeded: bool,
    pub empty_array: bool,
    pub source_missed: bool,
    pub value_misses: usize,
    pub failure: Option<EvaluationFailure>,
    pub item_failures: EvaluationFailureCounts,
}

impl Default for EvaluationSummary {
    fn default() -> Self {
        Self {
            filter: FilterOutcome::Passed,
            array_items: 0,
            rows_emitted: 0,
            output_limit_exceeded: false,
            rendered_bytes: 0,
            rendered_bytes_limit_exceeded: false,
            empty_array: false,
            source_missed: false,
            value_misses: 0,
            failure: None,
            item_failures: EvaluationFailureCounts::default(),
        }
    }
}

impl EvaluationSummary {
    #[must_use]
    pub fn item_failure_count(&self, failure: EvaluationFailure) -> usize {
        self.item_failures.get(failure)
    }

    #[must_use]
    pub fn failed_items(&self) -> usize {
        self.item_failures.total()
    }

    #[must_use]
    pub fn failure_counts(&self) -> &EvaluationFailureCounts {
        &self.item_failures
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ExtractionScope, TimestampEncoding, TimestampFailurePolicy};

    fn variable(json: &str) -> Variable {
        serde_json::from_str(json).unwrap()
    }

    fn scalar_definition(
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
            RowSource::Event,
        )
        .unwrap()
    }

    fn array_definition(
        value: &str,
        filter: Option<&str>,
        kind: ValueType,
        labels: Vec<CompiledLabel>,
        timestamp_source: TimestampSource,
    ) -> CompiledDefinition {
        CompiledDefinition::compile_with_extraction(
            Uuid::from_u128(1),
            MetricId::from_u128(2),
            1,
            value,
            filter,
            kind,
            Granularity::BAYOU,
            labels,
            timestamp_source,
            RowSource::Array("data".into()),
        )
        .unwrap()
    }

    fn evaluate(
        definition: &CompiledDefinition,
        json: &str,
        clock: i64,
    ) -> (EvaluationSummary, Vec<MetricRow>) {
        let mut rows = Vec::new();
        let summary = definition.evaluate_into(&variable(json), clock, &mut rows);
        (summary, rows)
    }

    #[test]
    fn shared_array_definition_keeps_vm_state_local_to_each_evaluation() {
        let definition = Arc::new(array_definition(
            "sum(map(item.parts, #.n + event.offset))",
            None,
            ValueType::Numeric,
            Vec::new(),
            TimestampSource::WallClock,
        ));
        let threads: Vec<_> = (0..8).map(|worker| {
            let definition = Arc::clone(&definition);
            std::thread::spawn(move || {
                let event = variable(&format!(
                    r#"{{"offset":{worker},"data":[{{"parts":[{{"n":"bad"}}]}},{{"parts":[{{"n":42.5}}]}}]}}"#
                ));
                for _ in 0..1_000 {
                    let mut rows = Vec::new();
                    let summary = definition.evaluate_into(&event, 60, &mut rows);
                    assert_eq!(summary.item_failure_count(EvaluationFailure::ValueEvaluation), 1);
                    assert_eq!(rows.len(), 1);
                    assert_eq!(rows[0].value(), &MetricValue::Numeric(42.5 + f64::from(worker)));
                }
            })
        }).collect();
        for thread in threads {
            thread.join().unwrap();
        }
    }

    #[test]
    fn scalar_values_filters_and_timestamps_are_unchanged() {
        let numeric = scalar_definition("value", None, ValueType::Numeric, 30);
        let mut rows = Vec::new();
        let summary = numeric.evaluate_into(&variable(r#"{"value":42.5}"#), 37, &mut rows);
        assert_eq!(summary.rows_emitted, 1);
        assert_eq!(rows[0].value(), &MetricValue::Numeric(42.5));

        let passing = scalar_definition("value", Some("enabled"), ValueType::Numeric, 30);
        let mut rows = Vec::new();
        assert_eq!(
            passing
                .evaluate_into(&variable(r#"{"enabled":false,"value":1}"#), 0, &mut rows)
                .filter,
            FilterOutcome::Skipped
        );
        assert!(rows.is_empty());

        let string = scalar_definition("value", None, ValueType::String, 30);
        let mut rows = Vec::new();
        let _ = string.evaluate_into(&variable(r#"{"value":"east"}"#), 0, &mut rows);
        assert_eq!(rows[0].value(), &MetricValue::String("east".to_owned()));
    }

    #[test]
    fn array_values_and_scoped_labels_emit_source_ordered_rows() {
        let definition = array_definition(
            "item.value",
            None,
            ValueType::Numeric,
            vec![
                CompiledLabel::compile("appName", "$.appName", ExtractionScope::Event).unwrap(),
                CompiledLabel::compile("region", "$.region", ExtractionScope::Item).unwrap(),
            ],
            TimestampSource::WallClock,
        );
        let (summary, rows) = evaluate(
            &definition,
            r#"{"appName":"foo","data":[{"region":"A","value":5},{"region":"B","value":12}]}"#,
            60,
        );
        assert_eq!(summary.array_items, 2);
        assert_eq!(summary.rows_emitted, 2);
        assert_eq!(rows[0].value(), &MetricValue::Numeric(5.0));
        assert_eq!(rows[0].labels().get("appName"), Some("foo"));
        assert_eq!(rows[0].labels().get("region"), Some("A"));
        assert_eq!(rows[1].value(), &MetricValue::Numeric(12.0));
        assert_eq!(rows[1].labels().get("region"), Some("B"));
        assert_eq!(rows[0].label_hash(), rows[0].labels().label_hash());
    }

    #[test]
    fn array_filter_and_timestamp_are_shared_by_every_item() {
        let definition = array_definition(
            "item.value * event.multiplier",
            Some("enabled"),
            ValueType::Numeric,
            Vec::new(),
            TimestampSource::field(
                "$.timestamp",
                TimestampEncoding::EpochSeconds,
                TimestampFailurePolicy::RejectOutput,
            )
            .unwrap(),
        );
        let (summary, rows) = evaluate(
            &definition,
            r#"{"enabled":true,"multiplier":2,"timestamp":42.9,"data":[{"value":5},{"value":12}]}"#,
            0,
        );
        assert_eq!(summary.filter, FilterOutcome::Passed);
        assert_eq!(summary.rows_emitted, 2);
        assert_eq!(rows[0].value(), &MetricValue::Numeric(10.0));
        assert_eq!(rows[1].value(), &MetricValue::Numeric(24.0));
        assert_eq!(rows[0].event_ts(), 42);
        assert_eq!(rows[1].event_ts(), 42);
        assert_eq!(rows[0].bucket_ts(), rows[1].bucket_ts());

        let (summary, rows) = evaluate(
            &definition,
            r#"{"enabled":false,"timestamp":"not-used","data":[{"value":5}]}"#,
            0,
        );
        assert_eq!(summary.filter, FilterOutcome::Skipped);
        assert_eq!(summary.array_items, 0);
        assert!(rows.is_empty());
        let bad_timestamp = array_definition(
            "item.value",
            None,
            ValueType::Numeric,
            Vec::new(),
            TimestampSource::field(
                "$.timestamp",
                TimestampEncoding::Iso8601,
                TimestampFailurePolicy::RejectOutput,
            )
            .unwrap(),
        );
        let (summary, rows) = evaluate(
            &bad_timestamp,
            r#"{"timestamp":"bad","data":[{"value":5},{"value":12}]}"#,
            0,
        );
        assert_eq!(
            summary.failure,
            Some(EvaluationFailure::TimestampExtraction)
        );
        assert_eq!(summary.array_items, 2);
        assert!(rows.is_empty());
    }

    #[test]
    fn array_source_missing_null_non_array_and_empty_are_distinct() {
        let definition = array_definition(
            "item.value",
            None,
            ValueType::Numeric,
            Vec::new(),
            TimestampSource::WallClock,
        );
        let (missing, rows) = evaluate(&definition, r#"{"value":1}"#, 0);
        assert!(missing.source_missed);
        assert!(rows.is_empty());

        let (null, rows) = evaluate(&definition, r#"{"data":null}"#, 0);
        assert!(null.source_missed);
        assert!(rows.is_empty());
        assert_eq!(
            EvaluationFailure::ArraySourceMissing.reason(),
            "array_source_missing"
        );

        let (not_array, rows) = evaluate(&definition, r#"{"data":{}}"#, 0);
        assert_eq!(
            not_array.failure,
            Some(EvaluationFailure::ArraySourceNotArray)
        );
        assert_eq!(
            not_array.failure.map(EvaluationFailure::reason),
            Some("array_source_not_array")
        );
        assert!(rows.is_empty());

        let (empty, rows) = evaluate(&definition, r#"{"data":[]}"#, 0);
        assert!(empty.empty_array);
        assert_eq!(empty.array_items, 0);
        assert!(empty.failure.is_none());
        assert!(rows.is_empty());
        let event_label_definition = array_definition(
            "item.value",
            None,
            ValueType::Numeric,
            vec![CompiledLabel::compile("appName", "$.appName", ExtractionScope::Event).unwrap()],
            TimestampSource::WallClock,
        );
        let (summary, rows) = evaluate(
            &event_label_definition,
            r#"{"data":[{"value":5},{"value":12}]}"#,
            0,
        );
        assert_eq!(summary.failure, Some(EvaluationFailure::LabelExtraction));
        assert_eq!(summary.array_items, 2);
        assert!(rows.is_empty());
    }

    #[test]
    fn array_limit_is_checked_before_shared_extraction() {
        let mut items = Vec::with_capacity(MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT + 1);
        for value in 0..=MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT {
            items.push(format!(r#"{{"value":{value}}}"#));
        }
        let event = format!(r#"{{"data":[{}]}}"#, items.join(","));
        let definition = array_definition(
            "item.value",
            None,
            ValueType::Numeric,
            vec![CompiledLabel::compile("missing", "$.missing", ExtractionScope::Event).unwrap()],
            TimestampSource::WallClock,
        );
        let (summary, rows) = evaluate(&definition, &event, 0);
        assert_eq!(
            summary.array_items,
            MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT + 1
        );
        assert_eq!(
            summary.failure,
            Some(EvaluationFailure::ArrayItemsLimitExceeded)
        );
        assert!(rows.is_empty());
    }

    #[test]
    fn per_item_failures_skip_only_bad_items_and_keep_valid_siblings() {
        let definition = array_definition(
            "item.value",
            None,
            ValueType::Numeric,
            vec![CompiledLabel::compile("region", "$.region", ExtractionScope::Item).unwrap()],
            TimestampSource::WallClock,
        );
        let (summary, rows) = evaluate(
            &definition,
            r#"{"data":[{"value":1,"region":"A"},7,{"value":"bad","region":"C"},{"value":null,"region":"D"},{"value":4},{"value":3,"region":"E"}]}"#,
            0,
        );
        assert_eq!(summary.array_items, 6);
        assert_eq!(summary.rows_emitted, 2);
        assert_eq!(summary.value_misses, 1);
        assert_eq!(
            summary.item_failure_count(EvaluationFailure::ArrayItemNotObject),
            1
        );
        assert_eq!(
            summary.item_failure_count(EvaluationFailure::ValueNotNumeric),
            1
        );
        assert_eq!(
            summary.item_failure_count(EvaluationFailure::LabelExtraction),
            1
        );
        assert_eq!(rows[0].labels().get("region"), Some("A"));
        assert_eq!(rows[1].labels().get("region"), Some("E"));
    }

    #[test]
    fn row_limit_counts_only_emitted_scalar_rows() {
        let definition = scalar_definition("value", None, ValueType::Numeric, 30);
        let mut rows = Vec::new();
        let mut rendered_bytes = 0;
        let first = definition.evaluate_into_with_limits(
            &variable(r#"{"value":1}"#),
            0,
            &mut rows,
            1,
            usize::MAX,
            &mut rendered_bytes,
        );
        assert_eq!(first.rows_emitted, 1);
        assert_eq!(rows.len(), 1);

        let second = definition.evaluate_into_with_limits(
            &variable(r#"{}"#),
            0,
            &mut rows,
            1,
            usize::MAX,
            &mut rendered_bytes,
        );
        assert_eq!(second.value_misses, 1);
        assert!(!second.output_limit_exceeded);
        assert_eq!(rows.len(), 1);
    }

    #[test]
    fn row_limit_counts_only_emitted_array_rows() {
        let definition = array_definition(
            "item.value",
            None,
            ValueType::Numeric,
            Vec::new(),
            TimestampSource::WallClock,
        );
        let mut rows = Vec::new();
        let mut rendered_bytes = 0;
        let first = definition.evaluate_into_with_limits(
            &variable(r#"{"data":[{"value":1}]}"#),
            0,
            &mut rows,
            1,
            usize::MAX,
            &mut rendered_bytes,
        );
        assert_eq!(first.rows_emitted, 1);
        assert_eq!(rows.len(), 1);

        let second = definition.evaluate_into_with_limits(
            &variable(r#"{"data":[7]}"#),
            0,
            &mut rows,
            1,
            usize::MAX,
            &mut rendered_bytes,
        );
        assert_eq!(
            second.item_failure_count(EvaluationFailure::ArrayItemNotObject),
            1
        );
        assert!(!second.output_limit_exceeded);
        assert_eq!(rows.len(), 1);

        let third = definition.evaluate_into_with_limits(
            &variable(r#"{"data":[{"value":2}]}"#),
            0,
            &mut rows,
            1,
            usize::MAX,
            &mut rendered_bytes,
        );
        assert!(third.output_limit_exceeded);
        assert_eq!(rows.len(), 1);
    }

    #[test]
    fn reusable_context_does_not_leak_item_values_between_siblings() {
        let definition = array_definition(
            "item.value + event.offset",
            None,
            ValueType::Numeric,
            vec![CompiledLabel::compile("region", "$.region", ExtractionScope::Item).unwrap()],
            TimestampSource::WallClock,
        );
        let (summary, rows) = evaluate(
            &definition,
            r#"{"offset":10,"data":[{"value":1,"region":"A"},{"value":2,"region":"B"}]}"#,
            0,
        );
        assert_eq!(summary.rows_emitted, 2);
        assert_eq!(rows[0].value(), &MetricValue::Numeric(11.0));
        assert_eq!(rows[1].value(), &MetricValue::Numeric(12.0));
        assert_eq!(rows[0].labels().get("region"), Some("A"));
        assert_eq!(rows[1].labels().get("region"), Some("B"));
    }
    #[test]
    fn rendered_row_bytes_are_checked_before_retaining_a_row() {
        let definition = array_definition(
            "event.pad",
            None,
            ValueType::String,
            Vec::new(),
            TimestampSource::WallClock,
        );
        let event = variable(r#"{"pad":"wide","data":[{"value":1},{"value":2}]}"#);
        let mut rows = Vec::new();
        let mut rendered_bytes = 0;
        let summary =
            definition.evaluate_into_with_limits(&event, 0, &mut rows, 10, 7, &mut rendered_bytes);
        assert_eq!(rows.len(), 1);
        assert_eq!(summary.rows_emitted, 1);
        assert_eq!(summary.rendered_bytes, 4);
        assert_eq!(rendered_bytes, 4);
        assert!(summary.rendered_bytes_limit_exceeded);
    }

    #[test]
    fn array_row_source_must_contain_an_expression() {
        let result = CompiledDefinition::compile(
            Uuid::from_u128(1),
            MetricId::from_u128(2),
            1,
            "item.value",
            None,
            ValueType::Numeric,
            Granularity::BAYOU,
            RowSource::Array("".into()),
        );
        assert!(matches!(
            result,
            Err(DefinitionCompileError::ArrayRowSourceInvalidLength)
        ));
    }

    #[test]
    fn item_labels_are_rejected_for_event_row_sources() {
        let result = CompiledDefinition::compile_with_extraction(
            Uuid::from_u128(1),
            MetricId::from_u128(2),
            1,
            "value",
            None,
            ValueType::Numeric,
            Granularity::BAYOU,
            vec![CompiledLabel::compile("region", "$.region", ExtractionScope::Item).unwrap()],
            TimestampSource::WallClock,
            RowSource::Event,
        );
        assert!(matches!(
            result,
            Err(DefinitionCompileError::ItemLabelRequiresArray(name)) if name == "region"
        ));
    }
}
