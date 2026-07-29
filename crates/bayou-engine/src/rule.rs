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
                // The event is handed to the index, not just the matched
                // descriptor IDs: a bound association is resolved by hashing
                // the event's values at its bound key paths, which is the whole
                // reason one key-selector descriptor can carry a deployment's
                // definitions without every one of them becoming a candidate.
                for definition in
                    index.candidates(descriptor_ids, event.value(), &mut candidate_scratch)
                {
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
        CompiledDescriptor, DefinitionRegistration, DescriptorAssociation, DescriptorId,
        DescriptorResolver, DescriptorScalar, DescriptorSelector, Granularity, KeyBinding,
        MetricId, MetricValue, RuntimeIndex, StaticPath, ValueType,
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

    /// Ten distinct `eventName` values, so a thousand definitions can be bound
    /// a hundred to a value.
    const EVENT_NAMES: [&str; 10] = [
        "login", "logout", "checkout", "refund", "signup", "search", "view", "click", "purchase",
        "cancel",
    ];

    fn key_binding(path: &str, values: &[&str]) -> KeyBinding {
        KeyBinding::new(vec![(
            StaticPath::parse(path).unwrap(),
            values
                .iter()
                .map(|value| DescriptorScalar::String((*value).to_owned()))
                .collect(),
        )])
        .unwrap()
    }

    /// The shape this product is actually designed around: **one** descriptor
    /// that declares an index (`index by eventName`) rather than pinning a
    /// value, carrying every definition in the deployment.
    fn one_key_descriptor_schedule(registrations: Vec<DefinitionRegistration>) -> RuntimeSchedule {
        let descriptor = CompiledDescriptor::compile(
            DescriptorId::from_u128(1),
            vec![DescriptorSelector::key("$.eventName").unwrap()],
        )
        .unwrap();
        let resolver = DescriptorResolver::compile(std::slice::from_ref(&descriptor)).unwrap();
        let index = RuntimeIndex::build([descriptor.id()], registrations).unwrap();
        RuntimeSchedule::Indexed { resolver, index }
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

    /// Ten **match** descriptors, one per `kind` value, each owning a hundred
    /// definitions. This proves the descriptor-to-definition map routes an
    /// event to its own block and nothing more: every descriptor here pins its
    /// field, so the narrowing is done by descriptor resolution and the index
    /// map alone. It passed before index bindings existed and would pass again
    /// if they were deleted, which is why it is not the selectivity proof —
    /// see `one_key_descriptor_evaluates_only_the_definitions_bound_to_the_arriving_value`.
    #[test]
    fn ten_match_descriptors_route_an_event_to_its_own_definition_block() {
        let descriptors: Vec<_> = (0..10_u128)
            .map(|id| {
                CompiledDescriptor::compile(
                    DescriptorId::from_u128(id + 1),
                    vec![
                        DescriptorSelector::exact(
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
                associations: vec![DescriptorAssociation::every(DescriptorId::from_u128(
                    (id / 100) + 1,
                ))],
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
                        DescriptorSelector::exact(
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
                        DescriptorSelector::exact("$.shared", DescriptorScalar::Boolean(true))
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
                let mut associations = vec![DescriptorAssociation::every(DescriptorId::from_u128(
                    (id / 100) + 1,
                ))];
                // This candidate is reached through both matched descriptors.
                if id == 0 {
                    associations.push(DescriptorAssociation::every(DescriptorId::from_u128(100)));
                }
                DefinitionRegistration {
                    definition: definition(id + 1_000, "value", ValueType::Numeric, 30),
                    associations,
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

    /// The Phase 9 acceptance fixture. One key-selector descriptor, a thousand
    /// definitions on it, bound evenly over ten `eventName` values — the layout
    /// where a bare association would make all thousand candidates for every
    /// event and hand the discriminating work to a thousand filter expressions.
    #[test]
    fn one_key_descriptor_evaluates_only_the_definitions_bound_to_the_arriving_value() {
        let registrations = (0..1_000_u128)
            .map(|id| DefinitionRegistration {
                definition: definition(id + 1_000, "value", ValueType::Numeric, 30),
                associations: vec![DescriptorAssociation {
                    descriptor_id: DescriptorId::from_u128(1),
                    // Interleaved rather than blocked, so a candidate set that
                    // happened to be a contiguous run of definition slots could
                    // not pass this by accident.
                    binding: Some(key_binding(
                        "$.eventName",
                        &[EVENT_NAMES[(id % 10) as usize]],
                    )),
                }],
            })
            .collect();
        let schedule = one_key_descriptor_schedule(registrations);
        let batch = Batch::parse(br#"{"eventName":"login","value":7}"#).unwrap();

        let extracted = evaluate_batch(&schedule, batch.events(), 100);

        assert_eq!(extracted.rows.len(), 100);
        assert_eq!(extracted.definitions.len(), 100);
        assert!(
            extracted
                .definitions
                .iter()
                .all(|stats| stats.evaluated == 1),
            "a bound definition is scheduled once per matching event"
        );
        assert_eq!(
            extracted
                .definitions
                .iter()
                .map(|stats| stats.definition_id)
                .collect::<Vec<_>>(),
            (0..1_000_u128)
                .filter(|id| id % 10 == 0)
                .map(|id| Uuid::from_u128(id + 1_000))
                .collect::<Vec<_>>(),
            "exactly the definitions bound to \"login\", in snapshot order"
        );
        assert_eq!(
            extracted
                .rows
                .iter()
                .map(MetricRow::metric_id)
                .collect::<Vec<_>>(),
            (0..1_000_u128)
                .filter(|id| id % 10 == 0)
                .map(|id| MetricId::from_u128(id + 11_000))
                .collect::<Vec<_>>()
        );

        // The sharp end of the claim. `index by eventName` resolves for *any*
        // scalar at that path, so the descriptor still matches an event whose
        // value nothing is bound to — and an unbound association would make all
        // one thousand definitions candidates for it. Zero definitions here,
        // with the descriptor confirmed resolved, is the narrowing.
        let unbound_value =
            Batch::parse(br#"{"eventName":"nothing-binds-this","value":7}"#).unwrap();
        let extracted = evaluate_batch(&schedule, unbound_value.events(), 100);
        assert_eq!(
            extracted.resolutions[0].descriptor_ids,
            vec![DescriptorId::from_u128(1)],
            "the key selector must still resolve; only the binding narrows"
        );
        assert!(extracted.definitions.is_empty());
        assert!(extracted.rows.is_empty());
    }

    #[test]
    fn an_unbound_association_on_a_key_descriptor_is_evaluated_for_every_value() {
        let schedule = one_key_descriptor_schedule(vec![
            DefinitionRegistration {
                definition: definition(1, "value", ValueType::Numeric, 30),
                associations: vec![DescriptorAssociation::every(DescriptorId::from_u128(1))],
            },
            DefinitionRegistration {
                definition: definition(2, "value", ValueType::Numeric, 30),
                associations: vec![DescriptorAssociation {
                    descriptor_id: DescriptorId::from_u128(1),
                    binding: Some(key_binding("$.eventName", &["login", "logout"])),
                }],
            },
        ]);

        for (event, expected) in [
            (
                &br#"{"eventName":"login","value":7}"#[..],
                vec![Uuid::from_u128(1), Uuid::from_u128(2)],
            ),
            (
                &br#"{"eventName":"logout","value":7}"#[..],
                vec![Uuid::from_u128(1), Uuid::from_u128(2)],
            ),
            (
                &br#"{"eventName":"refund","value":7}"#[..],
                vec![Uuid::from_u128(1)],
            ),
        ] {
            let batch = Batch::parse(event).unwrap();
            let extracted = evaluate_batch(&schedule, batch.events(), 100);
            assert_eq!(
                extracted
                    .definitions
                    .iter()
                    .map(|stats| stats.definition_id)
                    .collect::<Vec<_>>(),
                expected,
                "{}",
                String::from_utf8_lossy(event)
            );
        }
    }

    #[test]
    fn a_definition_bound_on_two_matched_descriptors_is_still_evaluated_once() {
        let descriptors = vec![
            CompiledDescriptor::compile(
                DescriptorId::from_u128(1),
                vec![DescriptorSelector::key("$.eventName").unwrap()],
            )
            .unwrap(),
            CompiledDescriptor::compile(
                DescriptorId::from_u128(2),
                vec![DescriptorSelector::key("$.appName").unwrap()],
            )
            .unwrap(),
        ];
        let descriptor_ids: Vec<_> = descriptors.iter().map(CompiledDescriptor::id).collect();
        let resolver = DescriptorResolver::compile(&descriptors).unwrap();
        let registrations = vec![
            DefinitionRegistration {
                definition: definition(1, "value", ValueType::Numeric, 30),
                associations: vec![
                    DescriptorAssociation {
                        descriptor_id: DescriptorId::from_u128(1),
                        binding: Some(key_binding("$.eventName", &["login"])),
                    },
                    DescriptorAssociation {
                        descriptor_id: DescriptorId::from_u128(2),
                        binding: Some(key_binding("$.appName", &["web"])),
                    },
                ],
            },
            // Reached through the second matched descriptor, but bound to an
            // `appName` this event does not carry.
            DefinitionRegistration {
                definition: definition(2, "value", ValueType::Numeric, 30),
                associations: vec![DescriptorAssociation {
                    descriptor_id: DescriptorId::from_u128(2),
                    binding: Some(key_binding("$.appName", &["mobile"])),
                }],
            },
        ];
        let index = RuntimeIndex::build(descriptor_ids, registrations).unwrap();
        let batch = Batch::parse(br#"{"eventName":"login","appName":"web","value":7}"#).unwrap();
        let mut descriptor_scratch = DescriptorScratch::new();
        assert_eq!(
            resolver.resolve(batch.events()[0].value(), &mut descriptor_scratch),
            &[DescriptorId::from_u128(1), DescriptorId::from_u128(2)]
        );
        let schedule = RuntimeSchedule::Indexed { resolver, index };

        let extracted = evaluate_batch(&schedule, batch.events(), 100);

        assert_eq!(
            extracted
                .definitions
                .iter()
                .map(|stats| (stats.definition_id, stats.evaluated))
                .collect::<Vec<_>>(),
            vec![(Uuid::from_u128(1), 1)],
            "a candidate reached through two bound associations dedupes by definition slot"
        );
        assert_eq!(extracted.rows.len(), 1);
    }
}
