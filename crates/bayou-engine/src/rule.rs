//! Definition fan-out for Phase 2 (every loaded definition runs per event).

use std::collections::BTreeMap;

use bayou_core::{CompiledDefinition, Evaluation, MetricRow};
use uuid::Uuid;

use crate::batch::Event;

/// Retained as a fixture identity for Phase 1 compatibility tests.
pub const METRIC_ID: bayou_core::MetricId =
    bayou_core::MetricId::from_u128(0x7157_0bdb_81a4_4bb5_a12d_0a1e_0200_0001);

#[derive(Debug, Clone, PartialEq)]
pub struct Extracted {
    pub rows: Vec<MetricRow>,
    pub row_events: Vec<usize>,
    pub definitions: Vec<DefinitionStats>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DefinitionStats {
    pub definition_id: Uuid,
    pub evaluated: usize,
    pub filter_passed: usize,
    pub filter_skipped: usize,
    pub filter_failed: usize,
    pub extraction_missed: usize,
    pub extraction_failures: BTreeMap<&'static str, usize>,
}

impl DefinitionStats {
    fn new(definition_id: Uuid) -> Self {
        Self {
            definition_id,
            evaluated: 0,
            filter_passed: 0,
            filter_skipped: 0,
            filter_failed: 0,
            extraction_missed: 0,
            extraction_failures: BTreeMap::new(),
        }
    }
}

#[must_use]
pub fn evaluate_batch(
    definitions: &[CompiledDefinition],
    events: &[Event],
    event_unix_seconds: i64,
) -> Extracted {
    let mut rows = Vec::with_capacity(events.len());
    let mut row_events = Vec::with_capacity(events.len());
    let mut stats: Vec<_> = definitions
        .iter()
        .map(|definition| DefinitionStats::new(definition.definition_id()))
        .collect();

    for event in events {
        for (definition, stat) in definitions.iter().zip(&mut stats) {
            stat.evaluated += 1;
            match definition.evaluate(event.value(), event_unix_seconds) {
                Evaluation::Row(row) => {
                    if definition.has_filter() {
                        stat.filter_passed += 1;
                    }
                    rows.push(row);
                    row_events.push(event.index());
                }
                Evaluation::Filtered => stat.filter_skipped += 1,
                Evaluation::Missed => {
                    if definition.has_filter() {
                        stat.filter_passed += 1;
                    }
                    stat.extraction_missed += 1;
                }
                Evaluation::Failed(failure) if failure.is_filter() => stat.filter_failed += 1,
                Evaluation::Failed(failure) => {
                    if definition.has_filter() {
                        stat.filter_passed += 1;
                    }
                    *stat
                        .extraction_failures
                        .entry(failure.reason())
                        .or_default() += 1;
                }
            }
        }
    }

    Extracted {
        rows,
        row_events,
        definitions: stats,
    }
}

#[cfg(test)]
mod tests {
    use bayou_core::{Granularity, MetricId, MetricValue, ValueType};

    use super::*;
    use crate::batch::Batch;

    fn definition(id: u128, expression: &str, kind: ValueType, seconds: u32) -> CompiledDefinition {
        CompiledDefinition::compile(
            Uuid::from_u128(id),
            MetricId::from_u128(id + 100),
            1,
            expression,
            None,
            kind,
            Granularity::from_seconds(seconds).unwrap(),
        )
        .unwrap()
    }

    #[test]
    fn multiple_definitions_fan_out_and_retain_source_indices() {
        let batch = Batch::parse(br#"[{"n":1,"s":"a"},7,{"n":2,"s":"b"}]"#).unwrap();
        let definitions = [
            definition(1, "n", ValueType::Numeric, 5),
            definition(2, "s", ValueType::String, 60),
        ];
        let extracted = evaluate_batch(&definitions, batch.events(), 67);
        assert_eq!(extracted.row_events, vec![0, 0, 2, 2]);
        assert_eq!(extracted.rows[0].value(), &MetricValue::Numeric(1.0));
        assert_eq!(
            extracted.rows[1].value(),
            &MetricValue::String("a".to_owned())
        );
        assert_eq!(extracted.rows[0].bucket_ts(), 65);
        assert_eq!(extracted.rows[1].bucket_ts(), 60);
        assert!(
            extracted
                .definitions
                .iter()
                .all(|stats| stats.evaluated == 2)
        );
    }
}
