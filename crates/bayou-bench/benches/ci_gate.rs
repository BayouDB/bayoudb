//! Low-noise CI regression gates for deterministic in-process hot paths.
//!
//! Live ClickHouse and POST->ack latency are intentionally absent. This binary
//! reports medians across repeated inner loops and uses broad ceilings anchored
//! above recorded reference runs, so shared-runner noise does not become a gate.

use std::hint::black_box;
use std::time::Instant;

use bayou_bench::{array_schedule_body, realistic_batch_body, realistic_event};
use bayou_core::{
    CompiledDefinition, CompiledDescriptor, CompiledLabel, DefinitionRegistration,
    DescriptorAssociation, DescriptorId, DescriptorResolver, DescriptorScalar, DescriptorSelector,
    ExtractionScope, Granularity, MetricId, RowSource, RuntimeIndex, TimestampSource, ValueType,
};
use bayou_engine::{Batch, RuntimeSchedule, evaluate_batch};
use serde_json::json;
use uuid::Uuid;
use zen_expression::{Isolate, Variable};

const NOW: i64 = 1_785_067_207;
const PARSE_SCHEDULE_EXTRACT_MAX_NS_PER_EVENT: u64 = 10_000;
const ARRAY_SCHEDULE_EXTRACT_MAX_NS_PER_ROW: u64 = 5_000;
const AOT_MAX_NS_PER_EVALUATION: u64 = 1_000;
const AOT_MIN_SPEEDUP_X100: u64 = 120;

fn median(mut values: Vec<u64>) -> u64 {
    values.sort_unstable();
    values[values.len() / 2]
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

fn scalar_definition() -> CompiledDefinition {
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

fn array_definition() -> CompiledDefinition {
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
        RowSource::Array("data".into()),
    )
    .unwrap()
}

fn main() {
    let schedule = indexed_schedule(scalar_definition(), "checkout.completed");
    let body = realistic_batch_body(1_000);

    // Warm all code and allocator paths before collecting samples.
    for _ in 0..5 {
        let extracted = bayou_engine::process_body(&schedule, &body, NOW)
            .unwrap()
            .extracted
            .unwrap();
        assert_eq!(extracted.rows.len(), 1_000);
    }
    let parse_schedule_extract_ns = median(
        (0..31)
            .map(|_| {
                let started = Instant::now();
                let extracted = bayou_engine::process_body(&schedule, black_box(&body), NOW)
                    .unwrap()
                    .extracted
                    .unwrap();
                black_box(extracted.rows.len());
                started.elapsed().as_nanos() as u64 / 1_000
            })
            .collect(),
    );

    const ARRAY_ITEMS: usize = 1_024;
    let array_schedule = indexed_schedule(array_definition(), "checkout.array");
    let array_body = array_schedule_body(ARRAY_ITEMS);
    for _ in 0..5 {
        let batch = Batch::parse(&array_body).unwrap();
        let extracted = evaluate_batch(&array_schedule, batch.events(), NOW).unwrap();
        assert_eq!(extracted.rows.len(), ARRAY_ITEMS);
        black_box(extracted.rows.len());
    }
    let array_schedule_extract_ns_per_row = median(
        (0..31)
            .map(|_| {
                let started = Instant::now();
                let batch = Batch::parse(black_box(&array_body)).unwrap();
                let extracted = evaluate_batch(&array_schedule, batch.events(), NOW).unwrap();
                black_box(extracted.rows.len());
                started.elapsed().as_nanos() as u64 / ARRAY_ITEMS as u64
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
        "schemaVersion": 2,
        "profile": "release",
        "gates": {
            "parse_schedule_extract_ns_per_event": {
                "observed": parse_schedule_extract_ns,
                "maximum": PARSE_SCHEDULE_EXTRACT_MAX_NS_PER_EVENT
            },
            "array_schedule_extract_ns_per_row": {
                "observed": array_schedule_extract_ns_per_row,
                "maximum": ARRAY_SCHEDULE_EXTRACT_MAX_NS_PER_ROW
            },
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
        parse_schedule_extract_ns <= PARSE_SCHEDULE_EXTRACT_MAX_NS_PER_EVENT,
        "indexed parse/schedule/extract regression: {parse_schedule_extract_ns} ns/event"
    );
    assert!(
        array_schedule_extract_ns_per_row <= ARRAY_SCHEDULE_EXTRACT_MAX_NS_PER_ROW,
        "indexed array schedule/extract regression: {array_schedule_extract_ns_per_row} ns/row"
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
