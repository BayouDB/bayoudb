//! Low-noise CI regression gates for deterministic in-process hot paths.
//!
//! Live ClickHouse and POST->ack latency are intentionally absent. This binary
//! reports medians across repeated inner loops and uses broad ceilings anchored
//! above recorded reference runs, so shared-runner noise does not become a gate.

use std::hint::black_box;
use std::time::Instant;

use bayou_bench::{realistic_batch_body, realistic_event};
use bayou_core::{CompiledDefinition, Granularity, MetricId, ValueType};
use bayou_engine::{Batch, RuntimeSchedule, evaluate_batch};
use serde_json::json;
use uuid::Uuid;
use zen_expression::{Isolate, Variable};

const NOW: i64 = 1_785_067_207;
const PARSE_EXTRACT_MAX_NS_PER_EVENT: u64 = 10_000;
const AOT_MAX_NS_PER_EVALUATION: u64 = 1_000;
const AOT_MIN_SPEEDUP_X100: u64 = 120;

fn median(mut values: Vec<u64>) -> u64 {
    values.sort_unstable();
    values[values.len() / 2]
}

fn main() {
    let definition = CompiledDefinition::compile(
        Uuid::from_u128(1),
        MetricId::from_u128(2),
        1,
        "value",
        None,
        ValueType::Numeric,
        Granularity::BAYOU,
    )
    .unwrap();
    let schedule = RuntimeSchedule::Flat(std::sync::Arc::from([definition]));
    let body = realistic_batch_body(1_000);

    // Warm all code and allocator paths before collecting samples.
    for _ in 0..5 {
        let batch = Batch::parse(&body).unwrap();
        black_box(evaluate_batch(&schedule, batch.events(), NOW));
    }
    let parse_ns = median(
        (0..31)
            .map(|_| {
                let started = Instant::now();
                let batch = Batch::parse(black_box(&body)).unwrap();
                black_box(evaluate_batch(&schedule, batch.events(), NOW));
                started.elapsed().as_nanos() as u64 / 1_000
            })
            .collect(),
    );

    let event: Variable = serde_json::from_value(realistic_event(42)).unwrap();
    let compiled = Isolate::new().compile_standard("value").unwrap();
    let mut interpreted = Isolate::with_environment(event.clone());
    const INNER: u64 = 20_000;
    let aot_ns = median(
        (0..21)
            .map(|_| {
                let started = Instant::now();
                for _ in 0..INNER {
                    black_box(compiled.evaluate(black_box(event.clone())).unwrap());
                }
                started.elapsed().as_nanos() as u64 / INNER
            })
            .collect(),
    );
    let interpreted_ns = median(
        (0..21)
            .map(|_| {
                let started = Instant::now();
                for _ in 0..INNER {
                    black_box(interpreted.run_standard(black_box("value")).unwrap());
                }
                started.elapsed().as_nanos() as u64 / INNER
            })
            .collect(),
    );
    let speedup_x100 = interpreted_ns.saturating_mul(100) / aot_ns.max(1);

    let result = json!({
        "schemaVersion": 1,
        "profile": "release",
        "gates": {
            "parse_extract_ns_per_event": {"observed": parse_ns, "maximum": PARSE_EXTRACT_MAX_NS_PER_EVENT},
            "aot_ns_per_evaluation": {"observed": aot_ns, "maximum": AOT_MAX_NS_PER_EVALUATION},
            "aot_speedup_x100": {"observed": speedup_x100, "minimum": AOT_MIN_SPEEDUP_X100},
        }
    });
    let rendered = serde_json::to_string_pretty(&result).unwrap();
    println!("{rendered}");
    if let Ok(path) = std::env::var("BAYOU_BENCH_RESULT") {
        let path = std::path::Path::new(&path);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).expect("create benchmark artifact directory");
        }
        std::fs::write(path, format!("{rendered}\n")).expect("write benchmark result artifact");
    }

    assert!(
        parse_ns <= PARSE_EXTRACT_MAX_NS_PER_EVENT,
        "parse+extract regression: {parse_ns} ns/event"
    );
    assert!(
        aot_ns <= AOT_MAX_NS_PER_EVALUATION,
        "AOT regression: {aot_ns} ns/evaluation"
    );
    assert!(
        speedup_x100 >= AOT_MIN_SPEEDUP_X100,
        "AOT lost its expected advantage: {speedup_x100}/100x"
    );
}
