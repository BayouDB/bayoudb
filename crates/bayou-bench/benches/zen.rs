//! Isolated Zen expression cost: snapshot-time AOT compilation versus compiling
//! the same expression on every evaluation.
//!
//! Parsing, typed extraction, row construction, and ClickHouse writes are all
//! excluded. Both cases evaluate the identical source against clones of the
//! same pre-built `Variable`; the only intended difference is whether Zen's
//! lexer/parser/compiler ran before or inside Criterion's measured iteration.
//!
//! The interpreted case deliberately reuses one `Isolate`. That gives it Zen's
//! arena/VM reuse while still making `run_standard` compile on every call, and
//! avoids exaggerating the gap with unrelated isolate allocation.

use bayou_bench::realistic_event;
use criterion::{Criterion, Throughput, black_box, criterion_group, criterion_main};
use zen_expression::{Isolate, Variable};

const SOURCE: &str = "value";

fn zen_evaluation(c: &mut Criterion) {
    // Fixture construction and JSON-to-Variable conversion are intentionally
    // outside both loops: this benchmark is about Zen evaluation, not parsing.
    let event: Variable = serde_json::from_value(realistic_event(42))
        .expect("the realistic fixture converts to a Zen Variable");

    // This is the production shape: compile while loading a snapshot, then
    // share and evaluate the resulting expression on the ingest hot path.
    let compiled = Isolate::new()
        .compile_standard(SOURCE)
        .expect("the benchmark expression compiles");

    // `run_standard` is Zen's non-AOT path. Keeping the environment installed
    // means each iteration pays source compilation plus evaluation, but not
    // fixture setup or an artificial Isolate allocation.
    let mut interpreted = Isolate::with_environment(event.clone());

    // Guard the comparison before timing it: both paths must compute the same
    // value from the same expression and input.
    let aot_result = compiled.evaluate(event.clone()).expect("AOT evaluation");
    let interpreted_result = interpreted
        .run_standard(SOURCE)
        .expect("interpreted evaluation");
    assert_eq!(aot_result, interpreted_result);

    let mut group = c.benchmark_group("zen/evaluation");
    group.throughput(Throughput::Elements(1));

    group.bench_function("aot_compiled", |b| {
        b.iter(|| {
            compiled
                .evaluate(black_box(event.clone()))
                .expect("AOT evaluation")
        });
    });

    group.bench_function("interpreted", |b| {
        b.iter(|| {
            interpreted
                .run_standard(black_box(SOURCE))
                .expect("interpreted evaluation")
        });
    });

    group.finish();
}

criterion_group!(benches, zen_evaluation);
criterion_main!(benches);
