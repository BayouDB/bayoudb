//! Phase 1's baseline: the in-process ingest path, bytes in to rows ready to
//! write.
//!
//! # What the measured span covers
//!
//! Exactly two calls, which together are the work the engine owns between
//! receiving a body and handing rows to ClickHouse:
//!
//! ```text
//!   Batch::parse(body)                one JSON parse for element boundaries,
//!                                     then the per-element object check.
//!   evaluate_batch(flat_schedule, ..) evaluate one precompiled definition per
//!                                     event, floor the timestamp to a 30s
//!                                     bucket, hash the empty label set, and
//!                                     build the MetricRow.
//! ```
//!
//! # What it deliberately excludes, and why
//!
//! **`MetricWriter::write` and everything past it.** That is an HTTP round trip
//! to ClickHouse with `wait_for_async_insert=1`, so its variance is the
//! database's flush timing and the container's scheduling, not this code's. A
//! number dominated by those cannot gate a regression in the parser — the
//! signal would be swamped long before a 2× slowdown here showed up. It is
//! measured against a live server in `bayou-clickhouse`'s integration tests
//! instead, where it belongs.
//!
//! **The seam is `MetricWriter::write`, and it is not stubbed — it is simply
//! not called.** Nothing here fakes a writer, because nothing here needs one:
//! `evaluate_batch` returns the rows, and the rows are the deliverable of the
//! span being measured. The legacy flat schedule is intentional: descriptor
//! scheduling has its own benchmark and must not contaminate parse coverage.
//!
//! **axum's routing, body collection and JSON response serialization.** The
//! handler's own overhead around these two calls. Measuring it would require
//! standing up a server and a client, which reintroduces exactly the network
//! variance the previous paragraph excludes.
//!
//! **`IngestReport::build`.** Not an oversight, and not stubbed either — it
//! *cannot* be honestly measured from here. Its cost is proportional to the
//! number of write groups, and `bayou_clickhouse::GroupId` has no public
//! constructor, so a `WriteOutcome` carrying groups cannot be built outside
//! that crate. What can be built is the zero-group outcome, and benchmarking
//! that would report the O(1) empty case as though it were the batch case —
//! a misleading number rather than a narrow one. Left unmeasured and stated.
//!
//! # Reading the results
//!
//! Batched producers are the recommended behaviour (docs/architecture/README.md § *Event Model*),
//! so the per-element time at `parse_and_extract/1000` is the number that
//! matters; criterion prints it as throughput because each benchmark declares
//! its element count. The `1` case is included to show what the per-request
//! fixed cost is, not because a single-event request is the target shape.
//!
//! The `stage` group splits the same 1,000-event batch into its two halves.
//! docs/architecture/README.md asserts deserialization dominates per-event cost by a wide margin;
//! that split is what turns the assertion into a measurement.

use bayou_bench::{
    minimal_event_body, missing_value_batch_body, realistic_batch_body, realistic_event,
};
use bayou_core::{CompiledDefinition, Granularity, MetricId, ValueType};
use bayou_engine::{Batch, RuntimeSchedule, evaluate_batch};
use criterion::{BenchmarkId, Criterion, Throughput, black_box, criterion_group, criterion_main};
use std::sync::Arc;
use uuid::Uuid;

/// 2026-07-26T12:00:07Z — deliberately not on a 30s boundary, and fixed so the
/// measurement never includes a clock read the real handler does once per
/// request rather than once per event.
const NOW: i64 = 1_785_067_207;

/// The measured span, in full.
fn rule() -> CompiledDefinition {
    CompiledDefinition::compile(
        Uuid::from_u128(1),
        MetricId::from_u128(2),
        1,
        "value",
        None,
        ValueType::Numeric,
        Granularity::BAYOU,
    )
    .unwrap()
}

fn flat_schedule() -> RuntimeSchedule {
    RuntimeSchedule::Flat(Arc::from([rule()]))
}

fn parse_and_extract(schedule: &RuntimeSchedule, body: &[u8]) -> usize {
    let batch = Batch::parse(body).expect("the fixture parses");
    evaluate_batch(schedule, batch.events(), NOW).rows.len()
}

/// The headline: a realistic batch, swept across sizes up to the engine's cap.
fn parse_and_extract_by_batch_size(c: &mut Criterion) {
    let schedule = flat_schedule();
    let mut group = c.benchmark_group("ingest/parse_and_extract");

    for count in [1_usize, 10, 100, 1_000, 10_000] {
        let body = realistic_batch_body(count);
        // Declared so criterion reports per-element time, which is the only
        // form in which sizes this far apart are comparable.
        group.throughput(Throughput::Elements(count as u64));
        group.bench_with_input(BenchmarkId::from_parameter(count), &body, |b, body| {
            b.iter(|| parse_and_extract(&schedule, black_box(body)));
        });
    }

    group.finish();
}

/// The floor and the miss: what bounds the realistic number on either side.
fn parse_and_extract_by_event_shape(c: &mut Criterion) {
    let schedule = flat_schedule();
    let mut group = c.benchmark_group("ingest/shape");

    // The smallest event that produces a row. Everything between this and the
    // realistic single-event number is payload the rule never reads.
    let minimal = minimal_event_body();
    group.throughput(Throughput::Elements(1));
    group.bench_function("minimal_event", |b| {
        b.iter(|| parse_and_extract(&schedule, black_box(&minimal)));
    });

    // One realistic event, for the same comparison from the other side.
    let realistic_one = serde_json::to_vec(&realistic_event(0)).expect("the fixture serializes");
    group.throughput(Throughput::Elements(1));
    group.bench_function("realistic_event", |b| {
        b.iter(|| parse_and_extract(&schedule, black_box(&realistic_one)));
    });

    // docs/architecture/README.md's steady state: accepted events that match nothing. Full
    // deserialization, no row. If this is not close to the hit case, the cost
    // is in row construction rather than in parsing.
    let all_miss = missing_value_batch_body(1_000);
    group.throughput(Throughput::Elements(1_000));
    group.bench_function("realistic_1000_all_miss", |b| {
        b.iter(|| parse_and_extract(&schedule, black_box(&all_miss)));
    });

    group.finish();
}

/// The two halves of the span, separately — docs/architecture/README.md's deserialization claim,
/// measured rather than asserted.
fn stages_of_one_batch(c: &mut Criterion) {
    let schedule = flat_schedule();
    let body = realistic_batch_body(1_000);
    let parsed = Batch::parse(&body).expect("the fixture parses");

    let mut group = c.benchmark_group("ingest/stage");
    group.throughput(Throughput::Elements(1_000));

    // Deserialization plus the per-element object check.
    group.bench_function("parse", |b| {
        b.iter(|| Batch::parse(black_box(&body)).expect("the fixture parses"));
    });

    // Path walk, number read, bucket floor, label hash, row build — over a
    // batch parsed once, outside the loop.
    group.bench_function("extract", |b| {
        b.iter(|| evaluate_batch(&schedule, black_box(parsed.events()), NOW));
    });

    group.finish();
}

criterion_group!(
    benches,
    parse_and_extract_by_batch_size,
    parse_and_extract_by_event_shape,
    stages_of_one_batch
);
criterion_main!(benches);
