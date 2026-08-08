//! Phase 3 descriptor scheduling benchmarks.
//!
//! Index construction, path compilation, definition compilation, and JSON to
//! `Variable` deserialization are outside every measured loop. The existing
//! `ingest/stage/parse` benchmark owns deserialization coverage; duplicating it
//! here would hide the scheduling costs this harness is intended to isolate.
//!
//! `resolution` measures event-to-descriptor matching, `lookup` measures direct
//! descriptor-to-definition lookup plus stable-ID dedupe, and `combined`
//! measures both without evaluating Zen definitions. `evaluation_k_sweep`
//! measures definition evaluation separately, so lookup cost is not presented
//! as evaluation cost. The fixed-N lookup sweep demonstrates candidate work as
//! k grows, including the same definitions reached through two descriptors.
//!
//! Every fixture above lays out one match descriptor per ten definitions, which
//! makes descriptor resolution perform the narrowing before lookup.
//! `bound_lookup` measures the layout the product is actually designed around —
//! a single key-selector descriptor carrying every definition, each association
//! bound to one of ten `eventName` values — where the narrowing is a binding hash
//! lookup and the descriptor count stays at one however far N grows.

use bayou_core::{
    CandidateScratch, CompiledDefinition, CompiledDescriptor, DefinitionRegistration,
    DescriptorAssociation, DescriptorId, DescriptorResolver, DescriptorScalar, DescriptorScratch,
    DescriptorSelector, Granularity, KeyBinding, MetricId, RowSource, RuntimeIndex, StaticPath,
    ValueType,
};
use criterion::{BenchmarkId, Criterion, Throughput, black_box, criterion_group, criterion_main};
use uuid::Uuid;
use zen_expression::Variable;

const MATCHING_K: usize = 10;
/// Distinct `eventName` values a bound fixture spreads its definitions over, so
/// the bound candidate set is `N / BINDING_VALUES`.
const BINDING_VALUES: usize = 10;
const FIXED_N: usize = 10_000;
const NOW: i64 = 1_785_067_207;

fn definition(id: usize) -> CompiledDefinition {
    CompiledDefinition::compile(
        Uuid::from_u128(id as u128 + 1),
        MetricId::from_u128(id as u128 + 1_000_000),
        1,
        "value",
        None,
        ValueType::Numeric,
        Granularity::BAYOU,
        RowSource::Event,
    )
    .expect("benchmark definition compiles")
}

fn descriptor(id: usize, path: &str, value: String) -> CompiledDescriptor {
    CompiledDescriptor::compile(
        DescriptorId::from_u128(id as u128 + 1),
        vec![
            DescriptorSelector::exact(path, DescriptorScalar::String(value))
                .expect("benchmark selector compiles"),
        ],
    )
    .expect("benchmark descriptor compiles")
}

struct ScaleFixture {
    resolver: DescriptorResolver,
    index: RuntimeIndex,
    hit: Variable,
    miss: Variable,
    hit_ids: Vec<DescriptorId>,
    miss_ids: [DescriptorId; 1],
}

impl ScaleFixture {
    fn new(definition_count: usize) -> Self {
        assert!(definition_count >= MATCHING_K);
        let descriptor_count = definition_count.div_ceil(MATCHING_K);
        let descriptors = (0..descriptor_count)
            .map(|id| descriptor(id, "$.kind", format!("descriptor-{id}")))
            .collect::<Vec<_>>();
        let descriptor_ids = descriptors
            .iter()
            .map(CompiledDescriptor::id)
            .collect::<Vec<_>>();
        let registrations = (0..definition_count)
            .map(|id| DefinitionRegistration {
                definition: definition(id),
                associations: vec![DescriptorAssociation::every(
                    descriptor_ids[id / MATCHING_K],
                )],
            })
            .collect();
        let resolver = DescriptorResolver::compile(&descriptors).expect("resolver builds");
        let index = RuntimeIndex::build(descriptor_ids, registrations).expect("index builds");
        let hit: Variable =
            serde_json::from_str(r#"{"kind":"descriptor-0","value":7}"#).expect("hit event parses");
        let miss: Variable =
            serde_json::from_str(r#"{"kind":"absent","value":7}"#).expect("miss event parses");

        let mut descriptor_scratch = DescriptorScratch::new();
        let hit_ids = resolver.resolve(&hit, &mut descriptor_scratch).to_vec();
        assert_eq!(hit_ids, vec![DescriptorId::from_u128(1)]);
        assert!(resolver.resolve(&miss, &mut descriptor_scratch).is_empty());
        let mut candidate_scratch = CandidateScratch::new();
        assert_eq!(
            index
                .candidates(&hit_ids, &hit, &mut candidate_scratch)
                .count(),
            MATCHING_K
        );
        let miss_ids = [DescriptorId::from_u128(u128::MAX)];
        assert_eq!(
            index
                .candidates(&miss_ids, &miss, &mut candidate_scratch)
                .count(),
            0
        );

        Self {
            resolver,
            index,
            hit,
            miss,
            hit_ids,
            miss_ids,
        }
    }
}

fn descriptor_resolution(c: &mut Criterion) {
    let fixtures = [10, 1_000, 10_000].map(|count| (count, ScaleFixture::new(count)));
    let mut group = c.benchmark_group("descriptors/resolution");
    group.throughput(Throughput::Elements(1));

    for (count, fixture) in &fixtures {
        group.bench_with_input(BenchmarkId::new("hit", count), fixture, |b, fixture| {
            let mut scratch = DescriptorScratch::new();
            b.iter(|| {
                black_box(
                    fixture
                        .resolver
                        .resolve(black_box(&fixture.hit), &mut scratch)
                        .len(),
                )
            });
        });
        group.bench_with_input(BenchmarkId::new("miss", count), fixture, |b, fixture| {
            let mut scratch = DescriptorScratch::new();
            b.iter(|| {
                black_box(
                    fixture
                        .resolver
                        .resolve(black_box(&fixture.miss), &mut scratch)
                        .len(),
                )
            });
        });
    }
    group.finish();
}

fn descriptor_lookup(c: &mut Criterion) {
    let fixtures = [10, 1_000, 10_000].map(|count| (count, ScaleFixture::new(count)));
    let mut group = c.benchmark_group("descriptors/lookup");

    for (count, fixture) in &fixtures {
        group.throughput(Throughput::Elements(MATCHING_K as u64));
        group.bench_with_input(BenchmarkId::new("hit", count), fixture, |b, fixture| {
            let mut scratch = CandidateScratch::new();
            b.iter(|| {
                black_box(
                    fixture
                        .index
                        .candidates(black_box(&fixture.hit_ids), &fixture.hit, &mut scratch)
                        .count(),
                )
            });
        });
        group.throughput(Throughput::Elements(1));
        group.bench_with_input(BenchmarkId::new("miss", count), fixture, |b, fixture| {
            let mut scratch = CandidateScratch::new();
            b.iter(|| {
                black_box(
                    fixture
                        .index
                        .candidates(black_box(&fixture.miss_ids), &fixture.miss, &mut scratch)
                        .count(),
                )
            });
        });
    }
    group.finish();
}

fn resolution_plus_lookup(c: &mut Criterion) {
    let fixtures = [10, 1_000, 10_000].map(|count| (count, ScaleFixture::new(count)));
    let mut group = c.benchmark_group("descriptors/combined");

    for (count, fixture) in &fixtures {
        group.throughput(Throughput::Elements(MATCHING_K as u64));
        group.bench_with_input(BenchmarkId::new("hit", count), fixture, |b, fixture| {
            let mut descriptor_scratch = DescriptorScratch::new();
            let mut candidate_scratch = CandidateScratch::new();
            b.iter(|| {
                let ids = fixture
                    .resolver
                    .resolve(black_box(&fixture.hit), &mut descriptor_scratch);
                black_box(
                    fixture
                        .index
                        .candidates(ids, &fixture.hit, &mut candidate_scratch)
                        .count(),
                )
            });
        });
        group.throughput(Throughput::Elements(1));
        group.bench_with_input(BenchmarkId::new("miss", count), fixture, |b, fixture| {
            let mut descriptor_scratch = DescriptorScratch::new();
            let mut candidate_scratch = CandidateScratch::new();
            b.iter(|| {
                let ids = fixture
                    .resolver
                    .resolve(black_box(&fixture.miss), &mut descriptor_scratch);
                black_box(
                    fixture
                        .index
                        .candidates(ids, &fixture.miss, &mut candidate_scratch)
                        .count(),
                )
            });
        });
    }
    group.finish();
}

fn dedupe_fixture(k: usize) -> (RuntimeIndex, [DescriptorId; 2], Variable) {
    assert!(k <= FIXED_N);
    let first = DescriptorId::from_u128(1);
    let second = DescriptorId::from_u128(2);
    let other = DescriptorId::from_u128(3);
    let registrations = (0..FIXED_N)
        .map(|id| DefinitionRegistration {
            definition: definition(id),
            associations: if id < k {
                vec![
                    DescriptorAssociation::every(first),
                    DescriptorAssociation::every(second),
                ]
            } else {
                vec![DescriptorAssociation::every(other)]
            },
        })
        .collect();
    let index = RuntimeIndex::build([first, second, other], registrations).expect("index builds");
    let matched = [first, second];
    // Unbound associations never read the event. It is here only because the
    // index resolves *bound* associations by hashing the event at their bound
    // key paths, and this fixture must pay the same call shape as a bound one.
    let event: Variable = serde_json::from_str(r#"{"value":7}"#).expect("event parses");
    let mut scratch = CandidateScratch::new();
    assert_eq!(index.candidates(&matched, &event, &mut scratch).count(), k);
    (index, matched, event)
}

fn lookup_k_sweep_with_multi_descriptor_dedupe(c: &mut Criterion) {
    let mut group = c.benchmark_group("descriptors/lookup_k_sweep_n_10000_deduped");
    for k in [1, 10, 100, 1_000] {
        let (index, matched, event) = dedupe_fixture(k);
        group.throughput(Throughput::Elements(k as u64));
        group.bench_with_input(BenchmarkId::from_parameter(k), &k, |b, _| {
            let mut scratch = CandidateScratch::new();
            b.iter(|| {
                black_box(
                    index
                        .candidates(black_box(&matched), &event, &mut scratch)
                        .count(),
                )
            });
        });
    }
    group.finish();
}

/// One key-selector descriptor carrying every definition, each association
/// bound to one of [`BINDING_VALUES`] `eventName` values.
///
/// This is the shape a real deployment has — few descriptors, often exactly
/// one — and it is the shape no other fixture in this file measures. Without a
/// binding, `k` here would be `N`: every definition on the `eventName` index is
/// a candidate for every event carrying a scalar `eventName`, and the filter
/// expressions would be doing the discriminating. With one, `k` is
/// `N / BINDING_VALUES` and the descriptor count stays at one as N grows.
struct BoundFixture {
    resolver: DescriptorResolver,
    index: RuntimeIndex,
    event: Variable,
    matched: [DescriptorId; 1],
    k: usize,
}

impl BoundFixture {
    fn new(definition_count: usize) -> Self {
        assert_eq!(definition_count % BINDING_VALUES, 0);
        let descriptor = CompiledDescriptor::compile(
            DescriptorId::from_u128(1),
            vec![DescriptorSelector::key("$.eventName").expect("benchmark selector compiles")],
        )
        .expect("benchmark descriptor compiles");
        let path = StaticPath::parse("$.eventName").expect("benchmark path parses");
        let registrations = (0..definition_count)
            .map(|id| DefinitionRegistration {
                definition: definition(id),
                associations: vec![DescriptorAssociation {
                    descriptor_id: descriptor.id(),
                    binding: Some(
                        KeyBinding::new(vec![(
                            path.clone(),
                            vec![DescriptorScalar::String(format!(
                                "event-{}",
                                id % BINDING_VALUES
                            ))],
                        )])
                        .expect("benchmark binding builds"),
                    ),
                }],
            })
            .collect();
        let resolver = DescriptorResolver::compile(std::slice::from_ref(&descriptor))
            .expect("resolver builds");
        let index = RuntimeIndex::build([descriptor.id()], registrations).expect("index builds");
        let event: Variable =
            serde_json::from_str(r#"{"eventName":"event-0","value":7}"#).expect("event parses");

        let matched = [descriptor.id()];
        let mut descriptor_scratch = DescriptorScratch::new();
        assert_eq!(resolver.resolve(&event, &mut descriptor_scratch), &matched);
        let k = definition_count / BINDING_VALUES;
        let mut candidate_scratch = CandidateScratch::new();
        assert_eq!(
            index
                .candidates(&matched, &event, &mut candidate_scratch)
                .count(),
            k,
            "a bound association must narrow to the definitions bound to the arriving value"
        );

        Self {
            resolver,
            index,
            event,
            matched,
            k,
        }
    }
}

fn bound_lookup(c: &mut Criterion) {
    let fixtures = [10, 1_000, 10_000].map(|count| (count, BoundFixture::new(count)));
    let mut group = c.benchmark_group("descriptors/bound_lookup");

    for (count, fixture) in &fixtures {
        // Throughput is the bound candidate count, not N: the point of the
        // fixture is that those differ by BINDING_VALUES.
        group.throughput(Throughput::Elements(fixture.k as u64));
        group.bench_with_input(BenchmarkId::new("lookup", count), fixture, |b, fixture| {
            let mut scratch = CandidateScratch::new();
            b.iter(|| {
                black_box(
                    fixture
                        .index
                        .candidates(
                            black_box(&fixture.matched),
                            black_box(&fixture.event),
                            &mut scratch,
                        )
                        .count(),
                )
            });
        });
        group.bench_with_input(
            BenchmarkId::new("combined", count),
            fixture,
            |b, fixture| {
                let mut descriptor_scratch = DescriptorScratch::new();
                let mut candidate_scratch = CandidateScratch::new();
                b.iter(|| {
                    let ids = fixture
                        .resolver
                        .resolve(black_box(&fixture.event), &mut descriptor_scratch);
                    black_box(
                        fixture
                            .index
                            .candidates(ids, &fixture.event, &mut candidate_scratch)
                            .count(),
                    )
                });
            },
        );
    }
    group.finish();
}

fn evaluation_k_sweep(c: &mut Criterion) {
    let definitions = (0..1_000).map(definition).collect::<Vec<_>>();
    let event: Variable = serde_json::from_str(r#"{"value":7}"#).expect("event parses");
    let mut rows = Vec::with_capacity(definitions.len());
    assert!(definitions.iter().all(|definition| {
        rows.clear();
        definition
            .evaluate_into(&event, NOW, &mut rows)
            .rows_emitted
            == 1
    }));

    let mut group = c.benchmark_group("descriptors/evaluation_k_sweep");
    for k in [1, 10, 100, 1_000] {
        group.throughput(Throughput::Elements(k as u64));
        group.bench_with_input(BenchmarkId::from_parameter(k), &k, |b, &k| {
            b.iter(|| {
                rows.clear();
                for definition in &definitions[..k] {
                    black_box(definition.evaluate_into(black_box(&event), NOW, &mut rows));
                }
                black_box(rows.len());
            });
        });
    }
    group.finish();
}

criterion_group!(
    benches,
    descriptor_resolution,
    descriptor_lookup,
    resolution_plus_lookup,
    lookup_k_sweep_with_multi_descriptor_dedupe,
    bound_lookup,
    evaluation_k_sweep,
);
criterion_main!(benches);
