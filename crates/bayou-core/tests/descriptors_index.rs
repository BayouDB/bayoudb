use std::collections::HashSet;

use bayou_core::{
    CandidateScratch, CompiledDefinition, CompiledDescriptor, DefinitionRegistration,
    DescriptorAssociation, DescriptorId, DescriptorResolver, DescriptorScalar, DescriptorScratch,
    DescriptorSelector, Granularity, KeyBinding, KeyBindingError, MAX_BINDING_COMBINATIONS,
    MetricId, RowSource, RuntimeIndex, RuntimeIndexBuildError, StaticPath, ValueType,
    binding_key_hash, descriptor_sample_key,
};
use rust_decimal::Decimal;
use uuid::Uuid;
use zen_types::variable::Variable;

fn event(json: &str) -> Variable {
    serde_json::from_str(json).unwrap()
}

fn selector(path: &str, expected: DescriptorScalar) -> DescriptorSelector {
    DescriptorSelector::exact(path, expected).unwrap()
}

fn key(path: &str) -> DescriptorSelector {
    DescriptorSelector::key(path).unwrap()
}

fn descriptor(id: u128, selectors: Vec<DescriptorSelector>) -> CompiledDescriptor {
    CompiledDescriptor::compile(DescriptorId::from_u128(id), selectors).unwrap()
}

fn definition(id: u128) -> CompiledDefinition {
    CompiledDefinition::compile(
        Uuid::from_u128(id),
        MetricId::from_u128(id + 10_000),
        1,
        "value",
        None,
        ValueType::Numeric,
        Granularity::BAYOU,
        RowSource::Event,
    )
    .unwrap()
}

fn text(value: &str) -> DescriptorScalar {
    DescriptorScalar::String(value.to_owned())
}

fn number(value: &str) -> DescriptorScalar {
    DescriptorScalar::Number(Decimal::from_str_exact(value).unwrap())
}

/// A binding over dotted-with-`$.` paths, in the order given — which every
/// caller here writes in the owning descriptor's declared key-selector order,
/// because that is what the engine guarantees.
fn binding(entries: Vec<(&str, Vec<DescriptorScalar>)>) -> KeyBinding {
    KeyBinding::new(
        entries
            .into_iter()
            .map(|(path, values)| (StaticPath::parse(path).unwrap(), values))
            .collect(),
    )
    .unwrap()
}

fn bound(descriptor_id: DescriptorId, binding: KeyBinding) -> DescriptorAssociation {
    DescriptorAssociation {
        descriptor_id,
        binding: Some(binding),
    }
}

/// The logical definition IDs one event schedules, reusing `scratch` so the
/// per-event reset is exercised alongside whatever the caller is asserting.
fn candidate_ids(
    index: &RuntimeIndex,
    descriptor_ids: &[DescriptorId],
    json: &str,
    scratch: &mut CandidateScratch,
) -> Vec<Uuid> {
    index
        .candidates(descriptor_ids, &event(json), scratch)
        .map(CompiledDefinition::definition_id)
        .collect()
}

#[test]
fn resolution_supports_zero_one_and_many_matches() {
    let descriptors = vec![
        descriptor(
            1,
            vec![selector("$.kind", DescriptorScalar::String("login".into()))],
        ),
        descriptor(
            2,
            vec![selector("$.source", DescriptorScalar::String("web".into()))],
        ),
    ];
    let resolver = DescriptorResolver::compile(&descriptors).unwrap();
    let mut scratch = DescriptorScratch::new();

    assert!(
        resolver
            .resolve(&event(r#"{"kind":"other"}"#), &mut scratch)
            .is_empty()
    );
    assert_eq!(
        resolver.resolve(&event(r#"{"kind":"login"}"#), &mut scratch),
        &[DescriptorId::from_u128(1)]
    );
    assert_eq!(
        resolver.resolve(&event(r#"{"kind":"login","source":"web"}"#), &mut scratch),
        &[DescriptorId::from_u128(1), DescriptorId::from_u128(2)]
    );
}

#[test]
fn every_selector_is_required_and_scalar_types_are_never_coerced() {
    let descriptor = descriptor(
        1,
        vec![
            selector("$.kind", DescriptorScalar::String("login".into())),
            selector("$.nested.code", DescriptorScalar::Number(Decimal::ONE)),
            selector("$.enabled", DescriptorScalar::Boolean(true)),
            selector("$.marker", DescriptorScalar::Null),
        ],
    );
    let resolver = DescriptorResolver::compile(&[descriptor]).unwrap();
    let mut scratch = DescriptorScratch::new();

    let matching = event(r#"{"kind":"login","nested":{"code":1},"enabled":true,"marker":null}"#);
    assert_eq!(resolver.resolve(&matching, &mut scratch).len(), 1);

    for non_match in [
        r#"{"kind":"login","nested":{"code":"1"},"enabled":true,"marker":null}"#,
        r#"{"kind":"login","nested":{"code":1},"enabled":1,"marker":null}"#,
        r#"{"kind":"login","nested":{"code":1},"enabled":true}"#,
        r#"{"kind":"login","nested":1,"enabled":true,"marker":null}"#,
    ] {
        assert!(resolver.resolve(&event(non_match), &mut scratch).is_empty());
    }
}

#[test]
fn fan_out_dedupes_by_logical_definition_and_returns_snapshot_order() {
    let a = DescriptorId::from_u128(1);
    let b = DescriptorId::from_u128(2);
    let index = RuntimeIndex::build(
        [a, b],
        vec![
            DefinitionRegistration {
                definition: definition(1),
                associations: vec![DescriptorAssociation::every(b)],
            },
            DefinitionRegistration {
                definition: definition(2),
                associations: vec![
                    DescriptorAssociation::every(a),
                    DescriptorAssociation::every(b),
                ],
            },
            DefinitionRegistration {
                definition: definition(3),
                associations: vec![DescriptorAssociation::every(a)],
            },
        ],
    )
    .unwrap();
    let mut scratch = CandidateScratch::new();

    assert_eq!(
        candidate_ids(&index, &[b, a], "{}", &mut scratch),
        vec![Uuid::from_u128(1), Uuid::from_u128(2), Uuid::from_u128(3)]
    );
}

#[test]
fn one_descriptor_among_one_thousand_definitions_only_returns_its_candidates() {
    const DESCRIPTORS: u128 = 10;
    const DEFINITIONS: u128 = 1_000;
    let descriptor_ids = (1..=DESCRIPTORS)
        .map(DescriptorId::from_u128)
        .collect::<Vec<_>>();
    let registrations = (1..=DEFINITIONS)
        .map(|id| DefinitionRegistration {
            definition: definition(id),
            associations: vec![DescriptorAssociation::every(
                descriptor_ids[((id - 1) % DESCRIPTORS) as usize],
            )],
        })
        .collect();
    let index = RuntimeIndex::build(descriptor_ids.clone(), registrations).unwrap();
    let mut scratch = CandidateScratch::new();

    let evaluated = candidate_ids(&index, &[descriptor_ids[3]], "{}", &mut scratch);

    assert_eq!(index.definition_count(), 1_000);
    assert_eq!(evaluated.len(), 100);
    assert!(evaluated.iter().all(|id| (id.as_u128() - 4) % 10 == 0));
}

#[test]
fn one_key_selector_descriptor_narrows_one_thousand_bound_definitions_to_the_arriving_value() {
    // The selectivity claim, in the shape the product is actually designed for:
    // **one** descriptor, keyed rather than matched, carrying every definition.
    // Ten match descriptors (one per event value) would prove nothing here —
    // resolution would do the narrowing and the bindings would be decoration.
    // With a single key-selector descriptor, resolution narrows nothing at all,
    // so any selectivity observed below is the binding index's alone.
    const DEFINITIONS: u128 = 1_000;
    const VALUES: u128 = 10;
    let names: Vec<String> = (0..VALUES).map(|nth| format!("event-{nth}")).collect();
    let subject = descriptor(1, vec![key("$.eventName")]);
    let id = subject.id();

    let resolver = DescriptorResolver::compile(std::slice::from_ref(&subject)).unwrap();
    let mut descriptor_scratch = DescriptorScratch::new();
    let registrations = (1..=DEFINITIONS)
        .map(|definition_id| DefinitionRegistration {
            definition: definition(definition_id),
            associations: vec![bound(
                id,
                binding(vec![(
                    "$.eventName",
                    vec![text(&names[((definition_id - 1) % VALUES) as usize])],
                )]),
            )],
        })
        .collect();
    let index = RuntimeIndex::build([id], registrations).unwrap();
    let mut scratch = CandidateScratch::new();

    let arriving = r#"{"eventName":"event-3"}"#;
    assert_eq!(
        resolver.resolve(&event(arriving), &mut descriptor_scratch),
        &[id],
        "a key selector resolves for every scalar value, so resolution cannot narrow",
    );
    // Nothing is scheduled unconditionally, and one event costs exactly one
    // sample-key hash however many definitions hang off the index.
    assert_eq!(index.descriptor_fan_out(id), (0, 1));

    let evaluated = candidate_ids(&index, &[id], arriving, &mut scratch);

    assert_eq!(index.definition_count(), 1_000);
    // Definition n is bound to `event-((n - 1) % 10)`, so `event-3` is exactly
    // definitions 4, 14, 24, … 994 — in snapshot definition order.
    assert_eq!(
        evaluated,
        (0..100)
            .map(|nth| Uuid::from_u128(4 + nth * 10))
            .collect::<Vec<_>>(),
    );
    // Every other value is equally selective, and a value nothing is bound to
    // schedules nothing rather than everything.
    for nth in 0..VALUES {
        assert_eq!(
            candidate_ids(
                &index,
                &[id],
                &format!(r#"{{"eventName":"event-{nth}"}}"#),
                &mut scratch,
            )
            .len(),
            100,
        );
    }
    assert!(
        candidate_ids(&index, &[id], r#"{"eventName":"unbound"}"#, &mut scratch).is_empty(),
        "an unbound value on the index must schedule nothing, not everything",
    );
}

#[test]
fn an_unbound_association_is_a_candidate_for_every_value_on_the_index() {
    let subject = descriptor(1, vec![key("$.eventName")]);
    let id = subject.id();
    let index = RuntimeIndex::build(
        [id],
        vec![
            DefinitionRegistration {
                definition: definition(1),
                associations: vec![bound(
                    id,
                    binding(vec![("$.eventName", vec![text("login")])]),
                )],
            },
            DefinitionRegistration {
                definition: definition(2),
                associations: vec![DescriptorAssociation::every(id)],
            },
            DefinitionRegistration {
                definition: definition(3),
                associations: vec![bound(
                    id,
                    binding(vec![("$.eventName", vec![text("logout")])]),
                )],
            },
            // Both at once: the unbound association already admits every event,
            // and the binding must not make the definition arrive twice.
            DefinitionRegistration {
                definition: definition(4),
                associations: vec![
                    DescriptorAssociation::every(id),
                    bound(id, binding(vec![("$.eventName", vec![text("login")])])),
                ],
            },
        ],
    )
    .unwrap();
    let mut scratch = CandidateScratch::new();

    assert_eq!(index.descriptor_fan_out(id), (2, 1));
    assert_eq!(
        candidate_ids(&index, &[id], r#"{"eventName":"login"}"#, &mut scratch),
        vec![Uuid::from_u128(1), Uuid::from_u128(2), Uuid::from_u128(4)],
    );
    assert_eq!(
        candidate_ids(&index, &[id], r#"{"eventName":"logout"}"#, &mut scratch),
        vec![Uuid::from_u128(2), Uuid::from_u128(3), Uuid::from_u128(4)],
    );
    // A value nothing is bound to still reaches the unbound definitions, and
    // only those.
    assert_eq!(
        candidate_ids(&index, &[id], r#"{"eventName":"checkout"}"#, &mut scratch),
        vec![Uuid::from_u128(2), Uuid::from_u128(4)],
    );
}

#[test]
fn a_binding_on_a_subset_of_the_key_paths_leaves_the_rest_wildcards() {
    let subject = descriptor(1, vec![key("$.eventName"), key("$.appName")]);
    let id = subject.id();
    let resolver = DescriptorResolver::compile(std::slice::from_ref(&subject)).unwrap();
    let mut descriptor_scratch = DescriptorScratch::new();
    let index = RuntimeIndex::build(
        [id],
        vec![DefinitionRegistration {
            definition: definition(1),
            associations: vec![bound(
                id,
                binding(vec![("$.eventName", vec![text("login")])]),
            )],
        }],
    )
    .unwrap();
    let mut scratch = CandidateScratch::new();

    for json in [
        r#"{"eventName":"login","appName":"web"}"#,
        r#"{"eventName":"login","appName":"ios"}"#,
        r#"{"eventName":"login","appName":7}"#,
        r#"{"eventName":"login","appName":null}"#,
    ] {
        assert_eq!(
            resolver.resolve(&event(json), &mut descriptor_scratch),
            &[id],
        );
        assert_eq!(
            candidate_ids(&index, &[id], json, &mut scratch),
            vec![Uuid::from_u128(1)],
            "{json}: appName is unbound and must stay a wildcard",
        );
    }
    assert!(
        candidate_ids(
            &index,
            &[id],
            r#"{"eventName":"logout","appName":"web"}"#,
            &mut scratch,
        )
        .is_empty(),
        "the bound path still discriminates",
    );
}

#[test]
fn two_bound_path_subsets_on_one_descriptor_are_both_consulted() {
    let subject = descriptor(1, vec![key("$.eventName"), key("$.appName")]);
    let id = subject.id();
    let index = RuntimeIndex::build(
        [id],
        vec![
            DefinitionRegistration {
                definition: definition(1),
                associations: vec![bound(
                    id,
                    binding(vec![("$.eventName", vec![text("login")])]),
                )],
            },
            DefinitionRegistration {
                definition: definition(2),
                associations: vec![bound(id, binding(vec![("$.appName", vec![text("web")])]))],
            },
            DefinitionRegistration {
                definition: definition(3),
                associations: vec![bound(
                    id,
                    binding(vec![
                        ("$.eventName", vec![text("login")]),
                        ("$.appName", vec![text("web")]),
                    ]),
                )],
            },
        ],
    )
    .unwrap();
    let mut scratch = CandidateScratch::new();

    // Three distinct bound path subsets, so three groups and three hashes per
    // event — a cost in the number of *subsets*, not of definitions.
    assert_eq!(index.descriptor_fan_out(id), (0, 3));
    assert_eq!(
        candidate_ids(
            &index,
            &[id],
            r#"{"eventName":"login","appName":"web"}"#,
            &mut scratch,
        ),
        vec![Uuid::from_u128(1), Uuid::from_u128(2), Uuid::from_u128(3)],
    );
    assert_eq!(
        candidate_ids(
            &index,
            &[id],
            r#"{"eventName":"login","appName":"ios"}"#,
            &mut scratch,
        ),
        vec![Uuid::from_u128(1)],
    );
    assert_eq!(
        candidate_ids(
            &index,
            &[id],
            r#"{"eventName":"logout","appName":"web"}"#,
            &mut scratch,
        ),
        vec![Uuid::from_u128(2)],
    );
}

#[test]
fn a_definition_bound_through_two_descriptors_still_yields_once() {
    let first = DescriptorId::from_u128(1);
    let second = DescriptorId::from_u128(2);
    let index = RuntimeIndex::build(
        [first, second],
        vec![DefinitionRegistration {
            definition: definition(1),
            associations: vec![
                bound(first, binding(vec![("$.eventName", vec![text("login")])])),
                bound(second, binding(vec![("$.eventName", vec![text("login")])])),
            ],
        }],
    )
    .unwrap();
    let mut scratch = CandidateScratch::new();

    // Two descriptors, two groups, two hits on the same slot — one evaluation.
    // Candidate fan-out deduplicates by logical definition, never by the
    // version UUID written as `metric_id`.
    assert_eq!(
        candidate_ids(
            &index,
            &[first, second],
            r#"{"eventName":"login"}"#,
            &mut scratch,
        ),
        vec![Uuid::from_u128(1)],
    );
    // And a binding accepting several values on one path is still one
    // evaluation, not one per accepted value.
    let many = RuntimeIndex::build(
        [first],
        vec![DefinitionRegistration {
            definition: definition(1),
            associations: vec![bound(
                first,
                binding(vec![(
                    "$.eventName",
                    vec![text("login"), text("logout"), text("checkout")],
                )]),
            )],
        }],
    )
    .unwrap();
    for json in [
        r#"{"eventName":"login"}"#,
        r#"{"eventName":"logout"}"#,
        r#"{"eventName":"checkout"}"#,
    ] {
        assert_eq!(
            candidate_ids(&many, &[first], json, &mut scratch),
            vec![Uuid::from_u128(1)],
        );
    }
}

#[test]
fn a_binding_never_coerces_a_string_to_a_number_or_back() {
    let subject = descriptor(1, vec![key("$.id")]);
    let id = subject.id();
    let resolver = DescriptorResolver::compile(std::slice::from_ref(&subject)).unwrap();
    let mut descriptor_scratch = DescriptorScratch::new();
    let index = RuntimeIndex::build(
        [id],
        vec![
            DefinitionRegistration {
                definition: definition(1),
                associations: vec![bound(id, binding(vec![("$.id", vec![text("1")])]))],
            },
            DefinitionRegistration {
                definition: definition(2),
                associations: vec![bound(id, binding(vec![("$.id", vec![number("1")])]))],
            },
        ],
    )
    .unwrap();
    let mut scratch = CandidateScratch::new();

    // Both events resolve the descriptor — a key selector takes any scalar — so
    // every bit of the discrimination below belongs to the binding.
    for json in [r#"{"id":"1"}"#, r#"{"id":1}"#, r#"{"id":true}"#] {
        assert_eq!(
            resolver.resolve(&event(json), &mut descriptor_scratch),
            &[id]
        );
    }
    assert_eq!(
        candidate_ids(&index, &[id], r#"{"id":"1"}"#, &mut scratch),
        vec![Uuid::from_u128(1)],
    );
    assert_eq!(
        candidate_ids(&index, &[id], r#"{"id":1}"#, &mut scratch),
        vec![Uuid::from_u128(2)],
    );
    assert!(
        candidate_ids(&index, &[id], r#"{"id":true}"#, &mut scratch).is_empty(),
        "`true` is neither the string \"1\" nor the number 1",
    );
}

#[test]
fn bindings_match_every_scalar_type_including_numbers_javascript_cannot_hold() {
    let subject = descriptor(1, vec![key("$.v")]);
    let id = subject.id();
    let key_paths: Vec<StaticPath> = subject.key_paths().cloned().collect();
    let cases: Vec<(&str, DescriptorScalar)> = vec![
        (r#"{"v":"login"}"#, text("login")),
        // Beyond 2^53. A JavaScript `number` cannot round-trip this, which is
        // why the wire format carries numbers as canonical decimal strings; a
        // rounded binding value would hash to something no event produces.
        (r#"{"v":9007199254740993}"#, number("9007199254740993")),
        // A fraction, written with a trailing zero on the event side: both sides
        // normalise, so `42.50` and `42.5` are one identity.
        (r#"{"v":42.50}"#, number("42.5")),
        (r#"{"v":true}"#, DescriptorScalar::Boolean(true)),
        (r#"{"v":null}"#, DescriptorScalar::Null),
    ];
    let registrations = cases
        .iter()
        .enumerate()
        .map(|(nth, (_, declared))| DefinitionRegistration {
            definition: definition(nth as u128 + 1),
            associations: vec![bound(id, binding(vec![("$.v", vec![declared.clone()])]))],
        })
        .collect();
    let index = RuntimeIndex::build([id], registrations).unwrap();
    let mut scratch = CandidateScratch::new();

    for (nth, (json, declared)) in cases.iter().enumerate() {
        // The whole mechanism in one assertion: the hash the index stored from a
        // declared value is the hash the arriving event computes. If these two
        // encodings ever drift, bound definitions silently stop being scheduled.
        assert_eq!(
            binding_key_hash(&key_paths, std::slice::from_ref(declared)),
            descriptor_sample_key(&key_paths, &event(json))
                .unwrap()
                .hash,
            "{json} must hash to the binding on {declared:?}",
        );
        assert_eq!(
            candidate_ids(&index, &[id], json, &mut scratch),
            vec![Uuid::from_u128(nth as u128 + 1)],
            "{json} must schedule exactly the definition bound to it",
        );
    }
}

#[test]
fn key_hashes_expand_the_cross_product_with_the_last_path_varying_fastest() {
    let subject = binding(vec![
        ("$.eventName", vec![text("login"), text("logout")]),
        ("$.appName", vec![text("web"), text("ios")]),
    ]);
    let paths = subject.paths().to_vec();
    let expected: Vec<u128> = [
        ["login", "web"],
        ["login", "ios"],
        ["logout", "web"],
        ["logout", "ios"],
    ]
    .into_iter()
    .map(|[first, second]| binding_key_hash(&paths, &[text(first), text(second)]))
    .collect();

    assert_eq!(
        paths.iter().map(StaticPath::as_str).collect::<Vec<_>>(),
        vec!["$.eventName", "$.appName"],
        "`new` must not reorder: declared order is part of the hash",
    );
    assert_eq!(subject.key_hashes().unwrap(), expected);
}

#[test]
fn key_binding_declarations_are_validated() {
    let event_name = StaticPath::parse("$.eventName").unwrap();

    assert_eq!(
        KeyBinding::new(Vec::new()).unwrap_err(),
        KeyBindingError::Empty,
    );
    assert_eq!(
        KeyBinding::new(vec![(event_name.clone(), Vec::new())]).unwrap_err(),
        KeyBindingError::EmptyValues("$.eventName".to_owned()),
    );
    assert_eq!(
        KeyBinding::new(vec![
            (event_name.clone(), vec![text("login")]),
            (event_name.clone(), vec![text("logout")]),
        ])
        .unwrap_err(),
        KeyBindingError::DuplicatePath("$.eventName".to_owned()),
    );
    assert_eq!(
        KeyBinding::new(vec![(
            event_name.clone(),
            vec![text("login"), text("login")],
        )])
        .unwrap_err(),
        KeyBindingError::DuplicateValue("$.eventName".to_owned()),
    );
    // `"1"` and `1` are two different bindings, not a repeat: scalar types are
    // tagged and never coerced.
    assert!(KeyBinding::new(vec![(event_name.clone(), vec![text("1"), number("1")],)]).is_ok());
}

#[test]
fn the_binding_cross_product_is_capped_at_the_documented_boundary() {
    let event_name = StaticPath::parse("$.eventName").unwrap();
    let app_name = StaticPath::parse("$.appName").unwrap();
    let values = |count: usize| (0..count).map(|nth| text(&format!("v{nth}"))).collect();

    // Exactly at the cap, as a real cross product rather than one long list.
    let at_cap = KeyBinding::new(vec![
        (event_name.clone(), values(32)),
        (app_name.clone(), values(32)),
    ])
    .unwrap();
    let hashes = at_cap.key_hashes().unwrap();
    assert_eq!(hashes.len(), MAX_BINDING_COMBINATIONS);
    assert_eq!(
        hashes.iter().collect::<HashSet<_>>().len(),
        MAX_BINDING_COMBINATIONS,
        "every accepted combination needs its own index entry",
    );

    // One over, on a single path, so the count is unambiguous.
    let over_cap = KeyBinding::new(vec![(
        event_name.clone(),
        values(MAX_BINDING_COMBINATIONS + 1),
    )])
    .unwrap();
    assert_eq!(
        over_cap.key_hashes().unwrap_err(),
        KeyBindingError::TooManyCombinations {
            combinations: MAX_BINDING_COMBINATIONS + 1,
        },
    );

    // And `build` reports it against the offending (definition, descriptor)
    // rather than expanding it and running the replica out of memory.
    let id = DescriptorId::from_u128(1);
    assert_eq!(
        RuntimeIndex::build(
            [id],
            vec![DefinitionRegistration {
                definition: definition(1),
                associations: vec![bound(id, over_cap)],
            }],
        )
        .unwrap_err(),
        RuntimeIndexBuildError::Binding {
            definition_id: Uuid::from_u128(1),
            descriptor_id: Uuid::from_u128(1),
            source: KeyBindingError::TooManyCombinations {
                combinations: MAX_BINDING_COMBINATIONS + 1,
            },
        },
    );
}

#[test]
fn malformed_or_empty_descriptor_declarations_are_rejected() {
    assert!(DescriptorSelector::exact("kind", DescriptorScalar::String("login".into())).is_err());
    assert!(DescriptorSelector::key("kind").is_err());
    assert!(CompiledDescriptor::compile(DescriptorId::from_u128(1), Vec::new()).is_err());

    let duplicate = descriptor(
        1,
        vec![selector("$.kind", DescriptorScalar::String("login".into()))],
    );
    assert!(DescriptorResolver::compile(&[duplicate.clone(), duplicate]).is_err());
}

#[test]
fn a_key_selector_resolves_whatever_scalar_the_path_holds() {
    let descriptors = vec![descriptor(1, vec![key("$.eventName"), key("$.appName")])];
    let resolver = DescriptorResolver::compile(&descriptors).unwrap();
    let mut scratch = DescriptorScratch::new();

    for matching in [
        r#"{"eventName":"checkout","appName":"web"}"#,
        r#"{"eventName":"refund","appName":"web"}"#,
        r#"{"eventName":7,"appName":false}"#,
        r#"{"eventName":null,"appName":"web"}"#,
    ] {
        assert_eq!(
            resolver.resolve(&event(matching), &mut scratch),
            &[DescriptorId::from_u128(1)],
            "{matching} should resolve by key selectors alone",
        );
    }
}

#[test]
fn a_key_selector_requires_a_scalar_to_actually_be_there() {
    let descriptors = vec![descriptor(1, vec![key("$.eventName")])];
    let resolver = DescriptorResolver::compile(&descriptors).unwrap();
    let mut scratch = DescriptorScratch::new();

    for non_match in [
        r#"{"other":"checkout"}"#,
        r#"{"eventName":{"nested":"checkout"}}"#,
        r#"{"eventName":[]}"#,
        r#"{"eventName":["checkout"]}"#,
        "{}",
    ] {
        assert!(
            resolver.resolve(&event(non_match), &mut scratch).is_empty(),
            "{non_match} must not resolve: the key path holds no scalar",
        );
    }
}

#[test]
fn a_descriptor_may_mix_key_and_match_selectors() {
    let descriptors = vec![descriptor(
        1,
        vec![
            selector("$.kind", DescriptorScalar::String("checkout".into())),
            key("$.appName"),
            key("$.nested.tier"),
        ],
    )];
    let resolver = DescriptorResolver::compile(&descriptors).unwrap();
    let mut scratch = DescriptorScratch::new();

    for matching in [
        r#"{"kind":"checkout","appName":"web","nested":{"tier":"gold"}}"#,
        r#"{"kind":"checkout","appName":"ios","nested":{"tier":2}}"#,
    ] {
        assert_eq!(resolver.resolve(&event(matching), &mut scratch).len(), 1);
    }

    for non_match in [
        // The match selector still has to match exactly.
        r#"{"kind":"refund","appName":"web","nested":{"tier":"gold"}}"#,
        // Every key selector still has to find a scalar.
        r#"{"kind":"checkout","appName":"web","nested":{}}"#,
        r#"{"kind":"checkout","nested":{"tier":"gold"}}"#,
    ] {
        assert!(resolver.resolve(&event(non_match), &mut scratch).is_empty());
    }
}

#[test]
fn one_path_may_be_keyed_by_one_descriptor_and_matched_by_another() {
    // The counting invariant's sharpest case: both descriptors share the trie
    // node, and the exact-value posting list and the any-scalar posting list
    // must each credit their own descriptor exactly once.
    let keyed = DescriptorId::from_u128(1);
    let matched = DescriptorId::from_u128(2);
    let descriptors = vec![
        descriptor(1, vec![key("$.kind")]),
        descriptor(
            2,
            vec![selector("$.kind", DescriptorScalar::String("login".into()))],
        ),
    ];
    let resolver = DescriptorResolver::compile(&descriptors).unwrap();
    let mut scratch = DescriptorScratch::new();

    assert_eq!(
        resolver.resolve(&event(r#"{"kind":"login"}"#), &mut scratch),
        &[keyed, matched],
    );
    assert_eq!(
        resolver.resolve(&event(r#"{"kind":"logout"}"#), &mut scratch),
        &[keyed],
    );
    assert!(
        resolver
            .resolve(&event(r#"{"kind":{"nested":"login"}}"#), &mut scratch)
            .is_empty()
    );
}

#[test]
fn one_descriptor_may_both_key_and_match_the_same_path() {
    // Two selectors, two credits owed from one trie node. Neither list may be
    // merged into the other or this resolves when it must not.
    let descriptors = vec![descriptor(
        1,
        vec![
            key("$.kind"),
            selector("$.kind", DescriptorScalar::String("login".into())),
        ],
    )];
    let resolver = DescriptorResolver::compile(&descriptors).unwrap();
    let mut scratch = DescriptorScratch::new();

    assert_eq!(
        resolver.resolve(&event(r#"{"kind":"login"}"#), &mut scratch),
        &[DescriptorId::from_u128(1)],
    );
    assert!(
        resolver
            .resolve(&event(r#"{"kind":"logout"}"#), &mut scratch)
            .is_empty()
    );
}

#[test]
fn key_paths_are_the_key_selectors_in_declared_order() {
    let mixed = descriptor(
        1,
        vec![
            key("$.zeta"),
            selector("$.kind", DescriptorScalar::String("login".into())),
            key("$.alpha"),
        ],
    );
    assert_eq!(
        mixed
            .key_paths()
            .map(StaticPath::as_str)
            .collect::<Vec<_>>(),
        vec!["$.zeta", "$.alpha"],
    );

    let all_match = descriptor(
        2,
        vec![selector("$.kind", DescriptorScalar::String("login".into()))],
    );
    assert_eq!(all_match.key_paths().count(), 0);
}

#[test]
fn a_resolved_descriptors_key_paths_always_produce_a_sample_key() {
    // The contract `descriptor_sample_key`'s `Option` leans on: if the
    // descriptor resolved, every key path held a scalar.
    let subject = descriptor(1, vec![key("$.eventName"), key("$.appName")]);
    let resolver = DescriptorResolver::compile(std::slice::from_ref(&subject)).unwrap();
    let mut scratch = DescriptorScratch::new();
    let key_paths: Vec<StaticPath> = subject.key_paths().cloned().collect();

    let checkout = event(r#"{"eventName":"checkout","appName":"web"}"#);
    let refund = event(r#"{"eventName":"refund","appName":"web"}"#);
    assert_eq!(resolver.resolve(&checkout, &mut scratch).len(), 1);
    assert_eq!(resolver.resolve(&refund, &mut scratch).len(), 1);

    let checkout_key = descriptor_sample_key(&key_paths, &checkout).unwrap();
    let refund_key = descriptor_sample_key(&key_paths, &refund).unwrap();
    assert_ne!(checkout_key.hash, refund_key.hash);
    assert_eq!(checkout_key.values["eventName"], "\"checkout\"");
    assert_eq!(checkout_key.values["appName"], "\"web\"");
}

#[test]
fn index_rejects_dangling_associations_and_duplicate_identities() {
    let known = DescriptorId::from_u128(1);
    let unknown = DescriptorId::from_u128(2);
    assert!(
        RuntimeIndex::build(
            [known],
            vec![DefinitionRegistration {
                definition: definition(1),
                associations: vec![DescriptorAssociation::every(unknown)],
            }]
        )
        .is_err()
    );
    // A binding does not make an unknown descriptor known.
    assert!(
        RuntimeIndex::build(
            [known],
            vec![DefinitionRegistration {
                definition: definition(1),
                associations: vec![bound(
                    unknown,
                    binding(vec![("$.eventName", vec![text("login")])]),
                )],
            }]
        )
        .is_err()
    );
    assert!(RuntimeIndex::build([known, known], Vec::new()).is_err());
    assert!(
        RuntimeIndex::build(
            [known],
            vec![
                DefinitionRegistration {
                    definition: definition(1),
                    associations: vec![DescriptorAssociation::every(known)],
                },
                DefinitionRegistration {
                    definition: definition(1),
                    associations: vec![DescriptorAssociation::every(known)],
                },
            ]
        )
        .is_err()
    );
}

#[hegel::test]
fn descriptor_resolver_matches_typed_conjunctions_after_scratch_reuse(tc: hegel::TestCase) {
    use hegel::generators as gs;
    use serde_json::json;

    let kinds = tc.draw(gs::vecs(gs::integers::<u8>().max_value(6)).max_size(12));
    let scalar_selectors = [
        text("1"),
        number("1.00"),
        DescriptorScalar::Boolean(true),
        DescriptorScalar::Null,
    ];
    let descriptors: Vec<_> = kinds
        .iter()
        .enumerate()
        .map(|(i, &kind)| {
            let mut selectors = vec![key("$.payload.x")];
            if kind < 4 {
                selectors.push(selector(
                    "$.payload.x",
                    scalar_selectors[usize::from(kind)].clone(),
                ));
            } else if kind == 4 {
                selectors.push(selector("$.ok", DescriptorScalar::Boolean(true)));
            } else if kind == 5 {
                selectors.push(key("$.payload.y"));
            }
            descriptor((kinds.len() - i) as u128, selectors)
        })
        .collect();
    let resolver = DescriptorResolver::compile(&descriptors).unwrap();
    let mut scratch = DescriptorScratch::new();
    for _ in 0..4 {
        let x = tc.draw(gs::integers::<u8>().max_value(6));
        let ok = tc.draw(gs::booleans());
        let y = tc.draw(gs::booleans());
        let mut payload = serde_json::Map::new();
        if x < 6 {
            payload.insert(
                "x".to_owned(),
                [
                    json!("1"),
                    json!(1),
                    json!(true),
                    json!(null),
                    json!({}),
                    json!([]),
                ][usize::from(x)]
                .clone(),
            );
        }
        if y {
            payload.insert("y".to_owned(), json!(false));
        }
        let input = event(&json!({"payload":payload, "ok":ok}).to_string());
        let expected: Vec<_> = kinds
            .iter()
            .enumerate()
            .rev()
            .filter(|&(_, &kind)| {
                x < 4
                    && match kind {
                        0..=3 => kind == x,
                        4 => ok,
                        5 => y,
                        _ => true,
                    }
            })
            .map(|(i, _)| descriptors[i].id())
            .collect();
        assert_eq!(resolver.resolve(&input, &mut scratch), expected);
    }
}

#[hegel::test]
fn runtime_index_matches_an_ordered_scan_of_association_unions(tc: hegel::TestCase) {
    use hegel::generators as gs;
    use serde_json::json;

    let association_kinds = gs::vecs(gs::integers::<u8>().max_value(5)).max_size(7);
    let declarations = tc.draw(gs::vecs(association_kinds).max_size(20));
    let ids = [DescriptorId::from_u128(1), DescriptorId::from_u128(2)];
    let x = StaticPath::parse("$.x").unwrap();
    let y = StaticPath::parse("$.y").unwrap();
    let binding = |entries| Some(KeyBinding::new(entries).unwrap());
    let registrations = declarations
        .iter()
        .enumerate()
        .map(|(i, associations)| DefinitionRegistration {
            definition: definition(i as u128 + 1),
            associations: associations
                .iter()
                .map(|&kind| DescriptorAssociation {
                    descriptor_id: ids[usize::from(kind / 3)],
                    binding: match kind {
                        0 | 3 => None,
                        1 => binding(vec![(x.clone(), vec![text("on")])]),
                        2 => binding(vec![
                            (x.clone(), vec![text("on"), text("off")]),
                            (y.clone(), vec![DescriptorScalar::Boolean(true)]),
                        ]),
                        4 => binding(vec![(y.clone(), vec![DescriptorScalar::Null])]),
                        _ => binding(vec![
                            (y.clone(), vec![DescriptorScalar::Boolean(true)]),
                            (x.clone(), vec![text("off")]),
                        ]),
                    },
                })
                .collect(),
        })
        .collect();
    let runtime = RuntimeIndex::build(ids, registrations).unwrap();
    assert_eq!(runtime.definition_count(), declarations.len());
    for (slot, _) in declarations.iter().enumerate() {
        let n = slot as u128 + 1;
        assert!(
            runtime
                .contains_definition_version(Uuid::from_u128(n), MetricId::from_u128(n + 10_000))
        );
        assert!(
            !runtime
                .contains_definition_version(Uuid::from_u128(n), MetricId::from_u128(n + 10_001))
        );
    }
    let mut scratch = CandidateScratch::new();
    for _ in 0..4 {
        let matched = tc.draw(gs::vecs(gs::integers::<usize>().max_value(2)).max_size(5));
        let x = tc.draw(gs::sampled_from(&["on", "off", "other"]));
        let y = tc.draw(gs::integers::<u8>().max_value(3));
        let source = if y == 3 {
            json!({"x":x})
        } else {
            json!({"x":x,"y":([json!(null),json!(true),json!([])][usize::from(y)])})
        };
        let observed = event(&source.to_string());
        let expected: Vec<_> = declarations
            .iter()
            .enumerate()
            .filter(|(_, kinds)| {
                kinds.iter().any(|&kind| {
                    matched.contains(&usize::from(kind / 3))
                        && match kind {
                            0 | 3 => true,
                            1 => x == "on",
                            2 => x != "other" && y == 1,
                            4 => y == 0,
                            _ => x == "off" && y == 1,
                        }
                })
            })
            .map(|(i, _)| Uuid::from_u128(i as u128 + 1))
            .collect();
        let descriptor_ids: Vec<_> = matched
            .iter()
            .map(|&i| ids.get(i).copied().unwrap_or(DescriptorId::from_u128(3)))
            .collect();
        let candidates = runtime.candidates(&descriptor_ids, &observed, &mut scratch);
        assert_eq!(candidates.len(), expected.len());
        assert_eq!(
            candidates
                .map(CompiledDefinition::definition_id)
                .collect::<Vec<_>>(),
            expected
        );
    }
}

#[hegel::test]
fn key_binding_expands_the_product_in_declared_order_or_rejects_at_the_cap(tc: hegel::TestCase) {
    use hegel::generators as gs;

    let a = tc.draw(gs::integers::<usize>().min_value(1).max_value(40));
    let b = tc.draw(gs::integers::<usize>().min_value(1).max_value(40));
    let paths = [
        StaticPath::parse("$.z").unwrap(),
        StaticPath::parse("$.a").unwrap(),
    ];
    let values_a: Vec<_> = (0..a).map(|i| text(&i.to_string())).collect();
    let values_b: Vec<_> = (0..b)
        .map(|i| DescriptorScalar::Number(Decimal::from(i)))
        .collect();
    let binding = KeyBinding::new(vec![
        (paths[0].clone(), values_a.clone()),
        (paths[1].clone(), values_b.clone()),
    ])
    .unwrap();
    assert_eq!(binding.paths(), paths);
    if a * b > MAX_BINDING_COMBINATIONS {
        assert_eq!(
            binding.key_hashes(),
            Err(KeyBindingError::TooManyCombinations {
                combinations: a * b
            })
        );
    } else {
        let mut expected = Vec::new();
        for outer in values_a {
            for inner in &values_b {
                expected.push(binding_key_hash(&paths, &[outer.clone(), inner.clone()]));
            }
        }
        assert_eq!(binding.key_hashes().unwrap(), expected);
    }
}

#[hegel::test]
fn sample_key_hash_and_metadata_match_the_typed_tuple(tc: hegel::TestCase) {
    use bayou_core::shape_sample_key;
    use hegel::generators as gs;
    use serde_json::{Map, Value, json};
    use siphasher::sip128::SipHasher24;
    use std::collections::BTreeMap;

    let kinds = tc.draw(gs::vecs(gs::integers::<u8>().max_value(3)).max_size(12));
    let mut paths = Vec::new();
    let mut declarations = Vec::new();
    let mut fields = Map::new();
    let mut triples = Vec::new();
    let mut names = BTreeMap::new();
    for (i, kind) in kinds.into_iter().enumerate().rev() {
        let name = format!("é{i}\0");
        let path = StaticPath::parse(&format!("$.{name}")).unwrap();
        let s = tc.draw(gs::text().max_size(24));
        let n = tc.draw(gs::integers::<i32>());
        let b = tc.draw(gs::booleans());
        let (tag, name_of_type, raw, declaration) = match kind {
            0 => (b's', "string", json!(s), text(&s)),
            1 => (
                b'n',
                "number",
                json!(n),
                DescriptorScalar::Number(Decimal::new(i64::from(n) * 100, 2)),
            ),
            2 => (b'b', "boolean", json!(b), DescriptorScalar::Boolean(b)),
            _ => (b'z', "null", Value::Null, DescriptorScalar::Null),
        };
        triples.push((name.clone(), tag, raw.to_string()));
        names.insert(name.clone(), json!(name_of_type).to_string());
        fields.insert(name, raw);
        paths.push(path);
        declarations.push(declaration);
    }
    let digest = |triples: &[(String, u8, String)]| {
        let field = |bytes: &[u8]| [(bytes.len() as u32).to_le_bytes().as_slice(), bytes].concat();
        let mut bytes = (triples.len() as u32).to_le_bytes().to_vec();
        for (path, tag, value) in triples {
            bytes.extend(field(path.as_bytes()));
            bytes.push(*tag);
            bytes.extend(field(value.as_bytes()));
        }
        u128::from_le_bytes(SipHasher24::new_with_key(&[0; 16]).hash(&bytes).as_bytes())
    };
    let document = event(&Value::Object(fields).to_string());
    let observed = descriptor_sample_key(&paths, &document).unwrap();
    assert_eq!(observed.hash, digest(&triples));
    assert_eq!(observed.hash, binding_key_hash(&paths, &declarations));
    assert_eq!(
        observed.values,
        triples
            .iter()
            .map(|(name, _, value)| (name.clone(), value.clone()))
            .collect()
    );
    let shaped = shape_sample_key(&document);
    assert_eq!(
        shaped.hash,
        digest(
            &names
                .iter()
                .map(|(name, value)| (name.clone(), b't', value.clone()))
                .collect::<Vec<_>>()
        )
    );
    assert_eq!(shaped.values, names);
    paths.push(StaticPath::parse("$.missing").unwrap());
    assert!(descriptor_sample_key(&paths, &document).is_none());
}
