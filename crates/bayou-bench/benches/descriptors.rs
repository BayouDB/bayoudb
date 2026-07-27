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

use bayou_core::{
    CandidateScratch, CompiledDefinition, CompiledDescriptor, DefinitionRegistration, DescriptorId,
    DescriptorResolver, DescriptorScalar, DescriptorScratch, DescriptorSelector, Evaluation,
    Granularity, MetricId, RuntimeIndex, ValueType,
};
use criterion::{BenchmarkId, Criterion, Throughput, black_box, criterion_group, criterion_main};
use uuid::Uuid;
use zen_expression::Variable;

const MATCHING_K: usize = 10;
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
    )
    .expect("benchmark definition compiles")
}

fn descriptor(id: usize, path: &str, value: String) -> CompiledDescriptor {
    CompiledDescriptor::compile(
        DescriptorId::from_u128(id as u128 + 1),
        vec![
            DescriptorSelector::compile(path, DescriptorScalar::String(value))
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
                descriptor_ids: vec![descriptor_ids[id / MATCHING_K]],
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
            index.candidates(&hit_ids, &mut candidate_scratch).count(),
            MATCHING_K
        );
        let miss_ids = [DescriptorId::from_u128(u128::MAX)];
        assert_eq!(
            index.candidates(&miss_ids, &mut candidate_scratch).count(),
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
                        .candidates(black_box(&fixture.hit_ids), &mut scratch)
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
                        .candidates(black_box(&fixture.miss_ids), &mut scratch)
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
                        .candidates(ids, &mut candidate_scratch)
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
                        .candidates(ids, &mut candidate_scratch)
                        .count(),
                )
            });
        });
    }
    group.finish();
}

fn dedupe_fixture(k: usize) -> (RuntimeIndex, [DescriptorId; 2]) {
    assert!(k <= FIXED_N);
    let first = DescriptorId::from_u128(1);
    let second = DescriptorId::from_u128(2);
    let other = DescriptorId::from_u128(3);
    let registrations = (0..FIXED_N)
        .map(|id| DefinitionRegistration {
            definition: definition(id),
            descriptor_ids: if id < k {
                vec![first, second]
            } else {
                vec![other]
            },
        })
        .collect();
    let index = RuntimeIndex::build([first, second, other], registrations).expect("index builds");
    let matched = [first, second];
    let mut scratch = CandidateScratch::new();
    assert_eq!(index.candidates(&matched, &mut scratch).count(), k);
    (index, matched)
}

fn lookup_k_sweep_with_multi_descriptor_dedupe(c: &mut Criterion) {
    let mut group = c.benchmark_group("descriptors/lookup_k_sweep_n_10000_deduped");
    for k in [1, 10, 100, 1_000] {
        let (index, matched) = dedupe_fixture(k);
        group.throughput(Throughput::Elements(k as u64));
        group.bench_with_input(BenchmarkId::from_parameter(k), &k, |b, _| {
            let mut scratch = CandidateScratch::new();
            b.iter(|| black_box(index.candidates(black_box(&matched), &mut scratch).count()));
        });
    }
    group.finish();
}

fn evaluation_k_sweep(c: &mut Criterion) {
    let definitions = (0..1_000).map(definition).collect::<Vec<_>>();
    let event: Variable = serde_json::from_str(r#"{"value":7}"#).expect("event parses");
    assert!(
        definitions
            .iter()
            .all(|definition| matches!(definition.evaluate(&event, NOW), Evaluation::Row(_)))
    );

    let mut group = c.benchmark_group("descriptors/evaluation_k_sweep");
    for k in [1, 10, 100, 1_000] {
        group.throughput(Throughput::Elements(k as u64));
        group.bench_with_input(BenchmarkId::from_parameter(k), &k, |b, &k| {
            b.iter(|| {
                for definition in &definitions[..k] {
                    black_box(definition.evaluate(black_box(&event), NOW));
                }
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
    evaluation_k_sweep,
);
criterion_main!(benches);
