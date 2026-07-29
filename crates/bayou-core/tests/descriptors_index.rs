use bayou_core::{
    CandidateScratch, CompiledDefinition, CompiledDescriptor, DefinitionRegistration, DescriptorId,
    DescriptorResolver, DescriptorScalar, DescriptorScratch, DescriptorSelector, Granularity,
    MetricId, RuntimeIndex, StaticPath, ValueType, descriptor_sample_key,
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
    )
    .unwrap()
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
                descriptor_ids: vec![b],
            },
            DefinitionRegistration {
                definition: definition(2),
                descriptor_ids: vec![a, b],
            },
            DefinitionRegistration {
                definition: definition(3),
                descriptor_ids: vec![a],
            },
        ],
    )
    .unwrap();
    let mut scratch = CandidateScratch::new();
    let ids = index
        .candidates(&[b, a], &mut scratch)
        .map(CompiledDefinition::definition_id)
        .collect::<Vec<_>>();

    assert_eq!(
        ids,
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
            descriptor_ids: vec![descriptor_ids[((id - 1) % DESCRIPTORS) as usize]],
        })
        .collect();
    let index = RuntimeIndex::build(descriptor_ids.clone(), registrations).unwrap();
    let mut scratch = CandidateScratch::new();

    let evaluated = index
        .candidates(&[descriptor_ids[3]], &mut scratch)
        .map(CompiledDefinition::definition_id)
        .collect::<Vec<_>>();

    assert_eq!(index.definition_count(), 1_000);
    assert_eq!(evaluated.len(), 100);
    assert!(evaluated.iter().all(|id| (id.as_u128() - 4) % 10 == 0));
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
                descriptor_ids: vec![unknown],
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
                    descriptor_ids: vec![known],
                },
                DefinitionRegistration {
                    definition: definition(1),
                    descriptor_ids: vec![known],
                },
            ]
        )
        .is_err()
    );
}
