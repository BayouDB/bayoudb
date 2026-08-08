//! Phase 3's indexed in-process ingest path: bytes in to rows ready to write.
//!
//! # What the measured span covers
//!
//! Exactly two calls, which together are the work the engine owns between
//! receiving a body and handing rows to ClickHouse:
//!
//! ```text
//!   Batch::parse(body)                    one JSON parse for element boundaries,
//!                                         then the per-element object check.
//!   evaluate_batch(indexed_schedule, ..) descriptor resolution, indexed
//!                                         candidate lookup, definition
//!                                         extraction, timestamp bucketing,
//!                                         label hashing, and MetricRow build.
//! ```
//!
//! # What it deliberately excludes, and why
//!
//! **`MetricWriter::write` and everything past it.** That is an HTTP round trip
//! to ClickHouse with `wait_for_async_insert=1`, so its variance is the
//! database's flush timing and the container's scheduling, not this code's.
//! It is measured against a live server in `bayou-clickhouse`'s integration
//! tests instead, where it belongs.
//!
//! **axum's routing, body collection and JSON response serialization.** The
//! handler's overhead around these two calls would reintroduce network and
//! server scheduling variance.
//!
//! The array fixture measures one parsed event with 1,024 object items and
//! makes the exact 1,024-row result observable before Criterion samples it.
//! Neither fixture invokes a writer or performs network work.
//!
//! # Reading the results
//!
//! Batched producers are the recommended behaviour (docs/architecture/README.md
//! § *Event Model*), so the per-element time at
//! `parse_schedule_extract/1000` is the number that matters; Criterion prints
//! it as throughput because each benchmark declares its element count.
//! `array_schedule_extract/1024` reports per-emitted-row throughput.
use bayou_bench::{
    array_schedule_body, minimal_event_body, missing_value_batch_body, realistic_batch_body,
    realistic_event,
};
use bayou_core::{
    CompiledDefinition, CompiledDescriptor, CompiledLabel, DefinitionRegistration,
    DescriptorAssociation, DescriptorId, DescriptorResolver, DescriptorScalar, DescriptorSelector,
    ExtractionScope, Granularity, MetricId, RowSource, RuntimeIndex, StaticPath, TimestampSource,
    ValueType,
};
use bayou_engine::{Batch, RuntimeSchedule, evaluate_batch};
use criterion::{BenchmarkId, Criterion, Throughput, black_box, criterion_group, criterion_main};
use uuid::Uuid;

/// 2026-07-26T12:00:07Z — deliberately not on a 30s boundary, and fixed so the
/// measurement never includes a clock read the real handler does once per
/// request rather than once per event.
const NOW: i64 = 1_785_067_207;

/// The scalar definition used by the indexed parse/schedule/extract fixture.
fn rule() -> CompiledDefinition {
    CompiledDefinition::compile(
        Uuid::from_u128(1),
        MetricId::from_u128(2),
        1,
        "value",
        None,
        ValueType::Numeric,
        Granularity::BAYOU,
        RowSource::Event,
    )
    .unwrap()
}

/// The array definition used by the exact 1,024-row fixture.
fn array_rule() -> CompiledDefinition {
    CompiledDefinition::compile_with_extraction(
        Uuid::from_u128(3),
        MetricId::from_u128(4),
        1,
        "item.value",
        None,
        ValueType::Numeric,
        Granularity::BAYOU,
        vec![
            CompiledLabel::compile("appName", "$.appName", ExtractionScope::Event).unwrap(),
            CompiledLabel::compile("region", "$.region", ExtractionScope::Item).unwrap(),
        ],
        TimestampSource::WallClock,
        RowSource::Array(StaticPath::parse("$.data").unwrap()),
    )
    .unwrap()
}

fn indexed_schedule(definition: CompiledDefinition, event_name: &str) -> RuntimeSchedule {
    let descriptor = CompiledDescriptor::compile(
        DescriptorId::from_u128(1),
        vec![
            DescriptorSelector::exact(
                "$.eventName",
                DescriptorScalar::String(event_name.to_owned()),
            )
            .unwrap(),
        ],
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

fn schedule() -> RuntimeSchedule {
    indexed_schedule(rule(), "checkout.completed")
}

fn array_schedule() -> RuntimeSchedule {
    indexed_schedule(array_rule(), "checkout.array")
}

fn parse_schedule_extract(schedule: &RuntimeSchedule, body: &[u8]) -> usize {
    let batch = Batch::parse(body).expect("the fixture parses");
    let extracted = evaluate_batch(schedule, batch.events(), NOW).expect("the fixture evaluates");
    extracted.rows.len()
}

fn array_schedule_extract(schedule: &RuntimeSchedule, body: &[u8]) -> usize {
    parse_schedule_extract(schedule, body)
}

/// The headline: a realistic batch, swept across sizes up to the engine's cap.
fn parse_schedule_extract_by_batch_size(c: &mut Criterion) {
    let schedule = schedule();
    let mut group = c.benchmark_group("ingest/parse_schedule_extract");

    for count in [1_usize, 10, 100, 1_000, 10_000] {
        let body = realistic_batch_body(count);
        // Declared so criterion reports per-event time, which is the only
        // form in which sizes this far apart are comparable.
        group.throughput(Throughput::Elements(count as u64));
        group.bench_with_input(BenchmarkId::from_parameter(count), &body, |b, body| {
            b.iter(|| black_box(parse_schedule_extract(&schedule, black_box(body))));
        });
    }

    group.finish();
}

/// The floor and the miss: what bounds the realistic number on either side.
fn parse_schedule_extract_by_event_shape(c: &mut Criterion) {
    let schedule = schedule();
    let mut group = c.benchmark_group("ingest/shape");

    // The smallest event that produces a row. Everything between this and the
    // realistic single-event number is payload the rule never reads.
    let minimal = minimal_event_body();
    group.throughput(Throughput::Elements(1));
    group.bench_function("minimal_event", |b| {
        b.iter(|| black_box(parse_schedule_extract(&schedule, black_box(&minimal))));
    });

    // One realistic event, for the same comparison from the other side.
    let realistic_one = serde_json::to_vec(&realistic_event(0)).expect("the fixture serializes");
    group.throughput(Throughput::Elements(1));
    group.bench_function("realistic_event", |b| {
        b.iter(|| black_box(parse_schedule_extract(&schedule, black_box(&realistic_one))));
    });

    // docs/architecture/README.md's steady state: accepted events that match
    // nothing. Full deserialization, no row.
    let all_miss = missing_value_batch_body(1_000);
    group.throughput(Throughput::Elements(1_000));
    group.bench_function("realistic_1000_all_miss", |b| {
        b.iter(|| black_box(parse_schedule_extract(&schedule, black_box(&all_miss))));
    });

    group.finish();
}

/// One parsed event, one indexed candidate, and exactly 1,024 emitted rows.
fn array_schedule_extract_1024(c: &mut Criterion) {
    const ITEMS: usize = 1_024;
    let schedule = array_schedule();
    let body = array_schedule_body(ITEMS);
    let parsed = Batch::parse(&body).expect("the array fixture parses");
    assert_eq!(
        parsed.events().len(),
        1,
        "array fixture must contain one event"
    );
    assert_eq!(
        array_schedule_extract(&schedule, &body),
        ITEMS,
        "array fixture must emit exactly one row per object item"
    );

    let mut group = c.benchmark_group("ingest/array_schedule_extract");
    group.throughput(Throughput::Elements(ITEMS as u64));
    group.bench_function("1024", |b| {
        b.iter(|| black_box(array_schedule_extract(&schedule, black_box(&body))));
    });
    group.finish();
}

/// The two halves of the span, separately, measured rather than asserted.
fn stages_of_one_batch(c: &mut Criterion) {
    let schedule = schedule();
    let body = realistic_batch_body(1_000);
    let parsed = Batch::parse(&body).expect("the fixture parses");

    let mut group = c.benchmark_group("ingest/stage");
    group.throughput(Throughput::Elements(1_000));

    // Deserialization plus the per-element object check.
    group.bench_function("parse", |b| {
        b.iter(|| Batch::parse(black_box(&body)).expect("the fixture parses"));
    });

    // Descriptor resolution, indexed lookup, extraction, bucket floor, label
    // hash, and row build over a batch parsed once, outside the loop.
    group.bench_function("schedule_extract", |b| {
        b.iter(|| {
            let extracted = evaluate_batch(&schedule, black_box(parsed.events()), NOW)
                .expect("the fixture evaluates");
            black_box(extracted.rows.len());
        });
    });

    group.finish();
}

criterion_group!(
    benches,
    parse_schedule_extract_by_batch_size,
    parse_schedule_extract_by_event_shape,
    array_schedule_extract_1024,
    stages_of_one_batch
);
criterion_main!(benches);
