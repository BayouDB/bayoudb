//! Descriptor-indexed definition scheduling and per-definition extraction.

use std::collections::{BTreeMap, HashMap};

use bayou_core::{
    CandidateScratch, CompiledDefinition, DescriptorId, DescriptorScratch, Evaluation, MetricRow,
};
use uuid::Uuid;

use crate::batch::Event;
use crate::snapshot::RuntimeSchedule;

/// Retained as a fixture identity for Phase 1 compatibility tests.
pub const METRIC_ID: bayou_core::MetricId =
    bayou_core::MetricId::from_u128(0x7157_0bdb_81a4_4bb5_a12d_0a1e_0200_0001);

#[derive(Debug, Clone, PartialEq)]
pub struct Extracted {
    pub rows: Vec<MetricRow>,
    pub row_events: Vec<usize>,
    /// Created lazily: definitions that were not candidates do not appear.
    pub definitions: Vec<DefinitionStats>,
    /// Descriptor resolution reused by sampling; one entry per accepted event.
    pub resolutions: Vec<EventResolution>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EventResolution {
    pub event_index: usize,
    pub descriptor_ids: Vec<DescriptorId>,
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
    schedule: &RuntimeSchedule,
    events: &[Event],
    wall_clock_unix_seconds: i64,
) -> Extracted {
    let mut extracted = Extracted {
        rows: Vec::with_capacity(events.len()),
        row_events: Vec::with_capacity(events.len()),
        definitions: Vec::new(),
        resolutions: Vec::with_capacity(events.len()),
    };
    let mut stats_by_definition = HashMap::new();

    match schedule {
        RuntimeSchedule::Flat(definitions) => {
            for event in events {
                extracted.resolutions.push(EventResolution {
                    event_index: event.index(),
                    descriptor_ids: Vec::new(),
                });
                for definition in definitions.iter() {
                    evaluate_definition(
                        definition,
                        event,
                        wall_clock_unix_seconds,
                        &mut extracted,
                        &mut stats_by_definition,
                    );
                }
            }
        }
        RuntimeSchedule::Indexed { resolver, index } => {
            let mut descriptor_scratch = DescriptorScratch::new();
            let mut candidate_scratch = CandidateScratch::new();
            for event in events {
                let descriptor_ids = resolver.resolve(event.value(), &mut descriptor_scratch);
                extracted.resolutions.push(EventResolution {
                    event_index: event.index(),
                    descriptor_ids: descriptor_ids.to_vec(),
                });
                for definition in index.candidates(descriptor_ids, &mut candidate_scratch) {
                    evaluate_definition(
                        definition,
                        event,
                        wall_clock_unix_seconds,
                        &mut extracted,
                        &mut stats_by_definition,
                    );
                }
            }
        }
    }

    extracted
}

fn evaluate_definition(
    definition: &CompiledDefinition,
    event: &Event,
    wall_clock_unix_seconds: i64,
    extracted: &mut Extracted,
    stats_by_definition: &mut HashMap<Uuid, usize>,
) {
    let stats_slot = *stats_by_definition
        .entry(definition.definition_id())
        .or_insert_with(|| {
            let slot = extracted.definitions.len();
            extracted
                .definitions
                .push(DefinitionStats::new(definition.definition_id()));
            slot
        });
    let stat = &mut extracted.definitions[stats_slot];
    stat.evaluated += 1;
    match definition.evaluate(event.value(), wall_clock_unix_seconds) {
        Evaluation::Row(row) => {
            if definition.has_filter() {
                stat.filter_passed += 1;
            }
            extracted.rows.push(row);
            extracted.row_events.push(event.index());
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

#[cfg(test)]
mod tests {
    use bayou_core::{
        CompiledDescriptor, DefinitionRegistration, DescriptorId, DescriptorResolver,
        DescriptorScalar, DescriptorSelector, Granularity, MetricId, MetricValue, RuntimeIndex,
        ValueType,
    };

    use super::*;
    use crate::batch::Batch;

    fn definition(id: u128, expression: &str, kind: ValueType, seconds: u32) -> CompiledDefinition {
        CompiledDefinition::compile(
            Uuid::from_u128(id),
            MetricId::from_u128(id + 10_000),
            1,
            expression,
            None,
            kind,
            Granularity::from_seconds(seconds).unwrap(),
        )
        .unwrap()
    }

    #[test]
    fn legacy_flat_definitions_fan_out_and_retain_source_indices() {
        let batch = Batch::parse(br#"[{"n":1,"s":"a"},7,{"n":2,"s":"b"}]"#).unwrap();
        let schedule = RuntimeSchedule::Flat(
            vec![
                definition(1, "n", ValueType::Numeric, 5),
                definition(2, "s", ValueType::String, 60),
            ]
            .into(),
        );
        let extracted = evaluate_batch(&schedule, batch.events(), 67);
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

    #[test]
    fn one_descriptor_event_evaluates_only_its_definitions_end_to_end() {
        let descriptors: Vec<_> = (0..10_u128)
            .map(|id| {
                CompiledDescriptor::compile(
                    DescriptorId::from_u128(id + 1),
                    vec![
                        DescriptorSelector::compile(
                            "$.kind",
                            DescriptorScalar::Number((id as u64).into()),
                        )
                        .unwrap(),
                    ],
                )
                .unwrap()
            })
            .collect();
        let descriptor_ids: Vec<_> = descriptors.iter().map(CompiledDescriptor::id).collect();
        let resolver = DescriptorResolver::compile(&descriptors).unwrap();
        let registrations = (0..1_000_u128)
            .map(|id| DefinitionRegistration {
                definition: definition(id + 1_000, "value", ValueType::Numeric, 30),
                descriptor_ids: vec![DescriptorId::from_u128((id / 100) + 1)],
            })
            .collect();
        let index = RuntimeIndex::build(descriptor_ids, registrations).unwrap();
        let batch = Batch::parse(br#"{"kind":0,"value":7}"#).unwrap();
        let mut descriptor_scratch = DescriptorScratch::new();
        assert_eq!(
            resolver.resolve(batch.events()[0].value(), &mut descriptor_scratch),
            &[DescriptorId::from_u128(1)]
        );
        let schedule = RuntimeSchedule::Indexed { resolver, index };

        let extracted = evaluate_batch(&schedule, batch.events(), 100);

        assert_eq!(extracted.rows.len(), 100);
        assert_eq!(extracted.definitions.len(), 100);
        assert_eq!(
            extracted
                .definitions
                .iter()
                .map(|stats| (stats.definition_id, stats.evaluated))
                .collect::<Vec<_>>(),
            (1_000..1_100)
                .map(|id| (Uuid::from_u128(id), 1))
                .collect::<Vec<_>>()
        );
        assert_eq!(
            extracted
                .rows
                .iter()
                .map(MetricRow::metric_id)
                .collect::<Vec<_>>(),
            (11_000..11_100)
                .map(MetricId::from_u128)
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn one_thousand_definitions_evaluate_only_the_matched_candidates_and_dedupe() {
        let descriptors: Vec<_> = (0..10_u128)
            .map(|id| {
                CompiledDescriptor::compile(
                    DescriptorId::from_u128(id + 1),
                    vec![
                        DescriptorSelector::compile(
                            "$.kind",
                            DescriptorScalar::Number((id as u64).into()),
                        )
                        .unwrap(),
                    ],
                )
                .unwrap()
            })
            .chain(std::iter::once(
                CompiledDescriptor::compile(
                    DescriptorId::from_u128(100),
                    vec![
                        DescriptorSelector::compile("$.shared", DescriptorScalar::Boolean(true))
                            .unwrap(),
                    ],
                )
                .unwrap(),
            ))
            .collect();
        let descriptor_ids: Vec<_> = descriptors.iter().map(CompiledDescriptor::id).collect();
        let resolver = DescriptorResolver::compile(&descriptors).unwrap();
        let registrations = (0..1_000_u128)
            .map(|id| {
                let primary = DescriptorId::from_u128((id / 100) + 1);
                let mut associations = vec![primary];
                // This candidate is reached through both matched descriptors.
                if id == 0 {
                    associations.push(DescriptorId::from_u128(100));
                }
                DefinitionRegistration {
                    definition: definition(id + 1_000, "value", ValueType::Numeric, 30),
                    descriptor_ids: associations,
                }
            })
            .collect();
        let index = RuntimeIndex::build(descriptor_ids, registrations).unwrap();
        let batch = Batch::parse(br#"{"kind":0,"shared":true,"value":7}"#).unwrap();
        let mut descriptor_scratch = DescriptorScratch::new();
        assert_eq!(
            resolver.resolve(batch.events()[0].value(), &mut descriptor_scratch),
            &[DescriptorId::from_u128(1), DescriptorId::from_u128(100)]
        );
        let schedule = RuntimeSchedule::Indexed { resolver, index };

        let extracted = evaluate_batch(&schedule, batch.events(), 100);

        assert_eq!(extracted.definitions.len(), 100);
        assert_eq!(
            extracted
                .definitions
                .iter()
                .map(|stats| stats.evaluated)
                .sum::<usize>(),
            100
        );
        assert_eq!(
            extracted
                .rows
                .iter()
                .map(MetricRow::metric_id)
                .collect::<Vec<_>>(),
            (11_000..11_100)
                .map(MetricId::from_u128)
                .collect::<Vec<_>>()
        );
        assert_eq!(
            extracted
                .definitions
                .iter()
                .map(|stats| stats.definition_id)
                .collect::<Vec<_>>(),
            (1_000..1_100).map(Uuid::from_u128).collect::<Vec<_>>()
        );
        assert!(
            extracted
                .definitions
                .iter()
                .all(|stats| stats.evaluated == 1),
            "cross-descriptor candidate evaluated more than once"
        );
    }
}
