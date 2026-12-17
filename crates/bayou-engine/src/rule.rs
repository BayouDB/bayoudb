//! Descriptor-indexed definition scheduling and per-definition extraction.

use std::collections::{BTreeMap, HashMap};

use bayou_core::{
    CandidateScratch, CompiledDefinition, DescriptorId, DescriptorScratch, EvaluationFailure,
    FilterOutcome, MetricRow, RowSource,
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
    pub descriptor_ids: smallvec::SmallVec<[DescriptorId; 1]>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DefinitionStats {
    pub metric_id: bayou_core::MetricId,
    pub definition_id: Uuid,
    pub evaluated: usize,
    pub filter_passed: usize,
    pub filter_skipped: usize,
    pub filter_failed: usize,
    pub source_missed: usize,
    pub value_misses: usize,
    pub array_items: usize,
    pub array_items_missed: usize,
    pub array_items_failed: usize,
    pub rows_emitted: usize,
    pub empty_arrays: usize,
    pub extraction_failures: BTreeMap<&'static str, usize>,
}

impl DefinitionStats {
    fn new(definition_id: Uuid, metric_id: bayou_core::MetricId) -> Self {
        Self {
            metric_id,
            definition_id,
            evaluated: 0,
            filter_passed: 0,
            filter_skipped: 0,
            filter_failed: 0,
            source_missed: 0,
            value_misses: 0,
            array_items: 0,
            array_items_missed: 0,
            array_items_failed: 0,
            rows_emitted: 0,
            empty_arrays: 0,
            extraction_failures: BTreeMap::new(),
        }
    }
}

pub const MAX_EXTRACTED_ROWS_PER_REQUEST: usize = 100_000;
pub const EXTRACTED_ROWS_LIMIT_CODE: &str = "extracted_rows_limit_exceeded";
pub const MAX_RENDERED_ROW_BYTES: usize = 256 * 1024 * 1024;
pub const EXTRACTED_ROW_BYTES_LIMIT_CODE: &str = "extracted_rows_bytes_limit_exceeded";

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum BatchEvaluationError {
    #[error("the request would produce more than {limit} metric rows")]
    ExtractedRowsLimitExceeded { limit: usize },
    #[error("the request would retain more than {limit} bytes of rendered metric rows")]
    ExtractedRowBytesLimitExceeded { limit: usize },
}

impl BatchEvaluationError {
    #[must_use]
    pub const fn code(self) -> &'static str {
        match self {
            Self::ExtractedRowsLimitExceeded { .. } => EXTRACTED_ROWS_LIMIT_CODE,
            Self::ExtractedRowBytesLimitExceeded { .. } => EXTRACTED_ROW_BYTES_LIMIT_CODE,
        }
    }

    #[must_use]
    pub const fn message(self) -> &'static str {
        match self {
            Self::ExtractedRowsLimitExceeded { .. } => {
                "This request would produce more than 100,000 metric rows."
            }
            Self::ExtractedRowBytesLimitExceeded { .. } => {
                "This request would retain more than 256 MiB of rendered metric rows."
            }
        }
    }
}

pub fn evaluate_batch(
    schedule: &RuntimeSchedule,
    events: &[Event],
    wall_clock_unix_seconds: i64,
) -> Result<Extracted, BatchEvaluationError> {
    evaluate_with_clock(schedule, events, |_| wall_clock_unix_seconds)
}

pub fn evaluate_with_clock(
    schedule: &RuntimeSchedule,
    events: &[Event],
    clock: impl Fn(&Event) -> i64,
) -> Result<Extracted, BatchEvaluationError> {
    evaluate_partition(schedule, events, clock, 1)
}

pub(crate) fn evaluate_partition(
    schedule: &RuntimeSchedule,
    events: &[Event],
    clock: impl Fn(&Event) -> i64,
    partitions: usize,
) -> Result<Extracted, BatchEvaluationError> {
    let mut extracted = Extracted {
        rows: Vec::with_capacity(events.len()),
        row_events: Vec::with_capacity(events.len()),
        definitions: Vec::new(),
        resolutions: Vec::with_capacity(events.len()),
    };
    let mut stats_by_definition = HashMap::new();
    let mut rendered_bytes = 0usize;

    let RuntimeSchedule::Indexed { resolver, index } = schedule;
    let mut descriptor_scratch = DescriptorScratch::new();
    let mut candidate_scratch = CandidateScratch::new();
    for event in events {
        let descriptor_ids = resolver.resolve(event.value(), &mut descriptor_scratch);
        extracted.resolutions.push(EventResolution {
            event_index: event.index(),
            descriptor_ids: smallvec::SmallVec::from_slice(descriptor_ids),
        });
        for definition in index.candidates(descriptor_ids, event.value(), &mut candidate_scratch) {
            evaluate_definition(
                definition,
                event,
                clock(event),
                &mut extracted,
                &mut stats_by_definition,
                &mut rendered_bytes,
                partitions,
            )?;
        }
    }

    Ok(extracted)
}

fn evaluate_definition(
    definition: &CompiledDefinition,
    event: &Event,
    wall_clock_unix_seconds: i64,
    extracted: &mut Extracted,
    stats_by_definition: &mut HashMap<Uuid, usize>,
    rendered_bytes: &mut usize,
    partitions: usize,
) -> Result<(), BatchEvaluationError> {
    let stats_slot = *stats_by_definition
        .entry(definition.definition_id())
        .or_insert_with(|| {
            let slot = extracted.definitions.len();
            extracted.definitions.push(DefinitionStats::new(
                definition.definition_id(),
                definition.metric_id(),
            ));
            slot
        });
    let stat = &mut extracted.definitions[stats_slot];
    stat.evaluated += 1;
    let rows_before = extracted.rows.len();
    let summary = definition.evaluate_into_with_limits(
        event.value(),
        wall_clock_unix_seconds,
        &mut extracted.rows,
        MAX_EXTRACTED_ROWS_PER_REQUEST / partitions,
        MAX_RENDERED_ROW_BYTES / partitions,
        rendered_bytes,
    );
    if summary.output_limit_exceeded {
        return Err(BatchEvaluationError::ExtractedRowsLimitExceeded {
            limit: MAX_EXTRACTED_ROWS_PER_REQUEST,
        });
    }
    if summary.rendered_bytes_limit_exceeded {
        return Err(BatchEvaluationError::ExtractedRowBytesLimitExceeded {
            limit: MAX_RENDERED_ROW_BYTES,
        });
    }
    extracted.row_events.extend(std::iter::repeat_n(
        event.index(),
        extracted.rows.len() - rows_before,
    ));

    stat.array_items += summary.array_items;
    stat.rows_emitted += summary.rows_emitted;
    stat.value_misses += summary.value_misses;
    stat.empty_arrays += usize::from(summary.empty_array);
    if matches!(definition.row_source(), RowSource::Array(_)) {
        stat.array_items_missed += summary.value_misses;
    }
    if summary.source_missed {
        stat.source_missed += 1;
        *stat
            .extraction_failures
            .entry("array_source_missing")
            .or_default() += 1;
    }

    match summary.filter {
        FilterOutcome::Passed => {
            if definition.has_filter() {
                stat.filter_passed += 1;
            }
        }
        FilterOutcome::Skipped => stat.filter_skipped += 1,
        FilterOutcome::Failed(_failure) => stat.filter_failed += 1,
    }

    if let Some(failure) = summary.failure
        && !failure.is_filter()
        && failure != EvaluationFailure::ArraySourceMissing
    {
        *stat
            .extraction_failures
            .entry(failure.reason())
            .or_default() += 1;
    }
    for failure in EvaluationFailure::ALL {
        let count = summary.item_failure_count(failure);
        if count > 0 {
            *stat
                .extraction_failures
                .entry(failure.reason())
                .or_default() += count;
        }
    }

    let shared_failure = summary.failure.is_some_and(|failure| {
        matches!(
            failure,
            EvaluationFailure::LabelExtraction
                | EvaluationFailure::TimestampExtraction
                | EvaluationFailure::ArrayItemsLimitExceeded
        )
    });
    stat.array_items_failed += if shared_failure {
        summary.array_items
    } else {
        summary.failed_items()
    };
    Ok(())
}

#[cfg(test)]
mod tests {
    use bayou_core::{
        CompiledDescriptor, DefinitionRegistration, DescriptorAssociation, DescriptorId,
        DescriptorResolver, DescriptorScalar, DescriptorSelector, Granularity, KeyBinding,
        MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT, MetricId, MetricValue, RowSource, RuntimeIndex,
        StaticPath, TimestampSource, ValueType,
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
            RowSource::Event,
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
    fn indexed_definitions_fan_out_and_retain_source_indices() {
        let descriptor = CompiledDescriptor::compile(
            DescriptorId::from_u128(9),
            vec![DescriptorSelector::key("$.n").unwrap()],
        )
        .unwrap();
        let resolver = DescriptorResolver::compile(std::slice::from_ref(&descriptor)).unwrap();
        let index = RuntimeIndex::build(
            [descriptor.id()],
            vec![
                DefinitionRegistration {
                    definition: definition(1, "n", ValueType::Numeric, 5),
                    associations: vec![DescriptorAssociation::every(descriptor.id())],
                },
                DefinitionRegistration {
                    definition: definition(2, "s", ValueType::String, 60),
                    associations: vec![DescriptorAssociation::every(descriptor.id())],
                },
            ],
        )
        .unwrap();
        let schedule = RuntimeSchedule::Indexed { resolver, index };
        let batch = Batch::parse(br#"[{"n":1,"s":"a"},7,{"n":2,"s":"b"}]"#).unwrap();
        let extracted = evaluate_batch(&schedule, batch.events(), 67).unwrap();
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

        let extracted = evaluate_batch(&schedule, batch.events(), 100).unwrap();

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

        let extracted = evaluate_batch(&schedule, batch.events(), 100).unwrap();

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

        let extracted = evaluate_batch(&schedule, batch.events(), 100).unwrap();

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
        let extracted = evaluate_batch(&schedule, unbound_value.events(), 100).unwrap();
        assert_eq!(
            extracted.resolutions[0].descriptor_ids.as_slice(),
            &[DescriptorId::from_u128(1)],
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
            let extracted = evaluate_batch(&schedule, batch.events(), 100).unwrap();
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

        let extracted = evaluate_batch(&schedule, batch.events(), 100).unwrap();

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
    fn array_schedule() -> RuntimeSchedule {
        let descriptor = CompiledDescriptor::compile(
            DescriptorId::from_u128(77),
            vec![DescriptorSelector::key("$.kind").unwrap()],
        )
        .unwrap();
        let definition = CompiledDefinition::compile_with_extraction(
            Uuid::from_u128(77),
            MetricId::from_u128(7_777),
            1,
            "item.value",
            None,
            ValueType::Numeric,
            Granularity::BAYOU,
            Vec::new(),
            TimestampSource::WallClock,
            RowSource::Array("data".into()),
        )
        .unwrap();
        let resolver = DescriptorResolver::compile(std::slice::from_ref(&descriptor)).unwrap();
        let index = RuntimeIndex::build(
            [descriptor.id()],
            vec![DefinitionRegistration {
                definition,
                associations: vec![DescriptorAssociation::every(descriptor.id())],
            }],
        )
        .unwrap();
        RuntimeSchedule::Indexed { resolver, index }
    }

    #[test]
    fn array_rows_keep_source_event_attribution_and_definition_stats() {
        let schedule = array_schedule();
        let batch = Batch::parse(
            br#"{"kind":"measure","appName":"foo","data":[{"value":5},{"value":12}]}"#,
        )
        .unwrap();
        let extracted = evaluate_batch(&schedule, batch.events(), 100).unwrap();
        assert_eq!(extracted.rows.len(), 2);
        assert_eq!(extracted.row_events, vec![0, 0]);
        let stats = &extracted.definitions[0];
        assert_eq!(stats.evaluated, 1);
        assert_eq!(stats.array_items, 2);
        assert_eq!(stats.rows_emitted, 2);
        assert_eq!(stats.value_misses, 0);
        assert_eq!(stats.source_missed, 0);
        assert!(stats.extraction_failures.is_empty());
    }

    #[test]
    fn parallel_chunks_preserve_order_rejections_and_array_stats() {
        let schedule = array_schedule();
        let cases = [
            r#"{"kind":"a","data":[{"value":1.25},{"value":2}]}"#,
            "false",
            r#"{"kind":"b","data":[]}"#,
            r#"{"kind":"c"}"#,
            r#"{"n":1e-100}"#,
            r#"{"kind":"d","data":[{}]}"#,
            "{}",
        ];
        let body = format!(
            "[{}]",
            cases
                .into_iter()
                .cycle()
                .take(1031)
                .collect::<Vec<_>>()
                .join(",")
        );
        let batch = Batch::parse(body.as_bytes()).unwrap();
        let expected = evaluate_batch(&schedule, batch.events(), 100).unwrap();
        rayon::ThreadPoolBuilder::new()
            .num_threads(4)
            .build()
            .unwrap()
            .install(|| {
                let actual =
                    crate::process::process_with_load(&schedule, body.as_bytes(), 100, None, 0)
                        .unwrap();
                assert_eq!(actual.extracted.unwrap(), expected);
                let serial = Batch::parse(body.as_bytes()).unwrap();
                assert_eq!(actual.rejected, serial.rejected());
                assert_eq!(actual.accepted, serial.accepted());
            });
    }

    #[test]
    fn extracted_row_limit_rejects_the_complete_evaluation() {
        let schedule = array_schedule();
        let body_for_rows = |rows: usize| {
            let mut events = Vec::new();
            let full_events = rows / MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT;
            let remainder = rows % MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT;
            for count in std::iter::repeat_n(MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT, full_events)
                .chain((remainder > 0).then_some(remainder))
            {
                let items = (0..count)
                    .map(|value| format!(r#"{{"value":{value}}}"#))
                    .collect::<Vec<_>>()
                    .join(",");
                events.push(format!(r#"{{"kind":"measure","data":[{items}]}}"#));
            }
            // Concentrate all rows in the first partition to force a full-budget retry.
            events.resize(512, "{}".to_owned());
            format!("[{}]", events.join(","))
        };
        for count in [
            MAX_EXTRACTED_ROWS_PER_REQUEST,
            MAX_EXTRACTED_ROWS_PER_REQUEST + 1,
        ] {
            let body = body_for_rows(count);
            let result =
                crate::process::process_with_load(&schedule, body.as_bytes(), 100, None, 0)
                    .unwrap();
            assert_eq!(
                result.extracted.map(|rows| {
                    assert_eq!(rows.rows.len(), rows.row_events.len());
                    rows.rows.len()
                }),
                if count == MAX_EXTRACTED_ROWS_PER_REQUEST {
                    Ok(count)
                } else {
                    Err(BatchEvaluationError::ExtractedRowsLimitExceeded {
                        limit: MAX_EXTRACTED_ROWS_PER_REQUEST,
                    })
                }
            );
        }
    }

    #[hegel::test]
    fn evaluation_rollups_preserve_event_attribution_and_count_outcomes(tc: hegel::TestCase) {
        use hegel::generators as gs;
        use serde_json::json;

        let outcomes = tc.draw(gs::vecs(gs::integers::<usize>().max_value(6)).max_size(24));
        let values: Vec<_> = outcomes
            .iter()
            .enumerate()
            .map(|(i, &kind)| match kind {
                0 => json!(null),
                1 => json!({"pass": true, "v":i}),
                2 => json!({"eventName":"x", "pass":false, "v":i}),
                3 => json!({"eventName":"x", "pass":true, "v":null}),
                4 => json!({"eventName":"x", "pass":true, "v":"not numeric"}),
                5 => json!({"eventName":"x", "pass":true, "v":i}),
                _ => json!({"eventName":"x", "pass": "not boolean", "v":i}),
            })
            .collect();
        let compiled = CompiledDefinition::compile(
            Uuid::from_u128(1),
            MetricId::from_u128(2),
            1,
            "v",
            Some("pass"),
            ValueType::Numeric,
            Granularity::BAYOU,
            RowSource::Event,
        )
        .unwrap();
        let schedule = one_key_descriptor_schedule(vec![DefinitionRegistration {
            definition: compiled,
            associations: vec![DescriptorAssociation::every(DescriptorId::from_u128(1))],
        }]);
        let body = json!(values).to_string();
        let batch = Batch::parse(body.as_bytes()).unwrap();
        let extracted =
            evaluate_with_clock(&schedule, batch.events(), |event| 30 + event.index() as i64)
                .unwrap();
        let expected_rows: Vec<_> = outcomes
            .iter()
            .enumerate()
            .filter(|&(_, &kind)| kind == 5)
            .map(|(i, _)| i)
            .collect();
        assert_eq!(extracted.row_events, expected_rows);
        for (row, i) in extracted.rows.iter().zip(expected_rows) {
            assert_eq!(row.value(), &MetricValue::Numeric(i as f64));
            assert_eq!((row.event_ts(), row.bucket_ts()), (30 + i as i64, 30));
        }
        let count = |kind| {
            outcomes
                .iter()
                .filter(|&&observed| observed == kind)
                .count() as u64
        };
        let evaluated = (2..=6).map(count).sum::<u64>();
        let traffic = crate::summary::traffic(
            "test-tenant",
            119_999,
            batch.accepted(),
            batch.rejected().len(),
        );
        assert_eq!(
            (traffic.received, traffic.accepted, traffic.rejected),
            (
                outcomes.len() as u64,
                outcomes.len() as u64 - count(0),
                count(0)
            )
        );
        let rollups = crate::summary::extraction("test-tenant", 119_999, &extracted);
        assert_eq!(
            rollups.len(),
            usize::from(count(1) != 0) + usize::from(evaluated != 0)
        );
        for row in rollups {
            assert_eq!((row.tenant_id.as_str(), row.minute), ("test-tenant", 60));
            if row.metric_id == Uuid::nil().to_string() {
                assert_eq!(row.unmatched, count(1));
                assert_eq!(row.evaluated, 0);
            } else {
                assert_eq!(row.metric_id, MetricId::from_u128(2).to_string());
                assert_eq!(row.unmatched, 0);
                assert_eq!(row.evaluated, evaluated);
                assert_eq!(row.filter_skipped, count(2));
                assert_eq!(row.filter_failed, count(6));
                assert_eq!(row.value_missed, count(3));
                assert_eq!(row.extraction_failed, count(4));
                assert_eq!(row.emitted, count(5));
            }
        }
    }
}
