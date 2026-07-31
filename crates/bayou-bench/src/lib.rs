//! Benchmark harness for BayouDB's hot paths.
//!
//! This crate holds the **fixtures**; the measurements live in `benches/`.
//!
//! The split is deliberate. A benchmark whose input silently stops exercising
//! the path it claims to measure does not fail — it gets *faster*, and the
//! improvement looks real. Phase 1's rule extracts `$.value`, so a fixture that
//! drifted off that key would report a fine number for an engine doing nothing.
//! The fixtures therefore live in a library with tests that assert what they
//! actually produce when run through the engine: how many events parse, how
//! many rows come out, and how many miss.

use serde_json::{Value, json};

/// The smallest event that still produces a row: the floor of per-event cost.
///
/// Everything above this number on a realistic event is payload the engine has
/// to deserialize but Phase 1's rule never reads — which is the normal case,
/// and the reason the realistic fixture exists alongside this one.
#[must_use]
pub fn minimal_event_body() -> Vec<u8> {
    br#"{"value":1}"#.to_vec()
}

/// One event of roughly the shape a real producer sends.
///
/// ~420 bytes, nested one level, mostly fields the rule never reads. `index`
/// varies the identifiers and the value so that a batch is not one event
/// repeated — repetition would let the allocator and the branch predictor
/// flatter the measurement.
#[must_use]
pub fn realistic_event(index: usize) -> Value {
    json!({
        "eventName": "checkout.completed",
        "service": "payments-api",
        "environment": "production",
        "region": "us-east-1",
        "host": format!("ip-10-0-14-{}", index % 256),
        "trace_id": format!("4bf92f3577b34da6a3ce929d0e0e{index:04x}"),
        "span_id": format!("00f067aa0ba9{index:04x}"),
        "user_id": format!("u-{index:08}"),
        "session_id": format!("s-{:012x}", index * 7),
        "value": 40.0 + (index % 97) as f64 / 4.0,
        "attributes": {
            "cart_items": index % 11,
            "currency": "USD",
            "experiment": "checkout-v2",
            "payment_method": "card",
            "retry": false
        },
        "timestamp": "2026-07-26T12:00:07.123Z"
    })
}

/// The same event with `value` renamed, so the rule finds nothing.
///
/// docs/architecture/README.md's steady state: most events match most definitions not at all. A
/// miss costs a full deserialization and produces no row, so this is the other
/// half of the per-event picture rather than an edge case.
#[must_use]
pub fn realistic_event_without_value(index: usize) -> Value {
    let mut event = realistic_event(index);
    let value = event["value"].take();
    let object = event.as_object_mut().expect("the fixture is an object");
    object.remove("value");
    object.insert("latency_ms".to_owned(), value);
    event
}

/// A request body carrying `count` realistic events, every one of which
/// produces a row.
#[must_use]
pub fn realistic_batch_body(count: usize) -> Vec<u8> {
    body_of((0..count).map(realistic_event))
}

/// A request body carrying `count` realistic events, none of which produce a
/// row. Every element is still a valid, accepted event.
#[must_use]
pub fn missing_value_batch_body(count: usize) -> Vec<u8> {
    body_of((0..count).map(realistic_event_without_value))
}

fn body_of(events: impl Iterator<Item = Value>) -> Vec<u8> {
    let array = Value::Array(events.collect());
    serde_json::to_vec(&array).expect("the fixtures serialize")
}

#[cfg(test)]
mod tests {
    use bayou_core::{CompiledDefinition, Granularity, MetricId, MetricValue, ValueType};
    use std::sync::Arc;

    use bayou_engine::{Batch, RuntimeSchedule, evaluate_batch};
    use uuid::Uuid;

    use super::*;

    /// 2026-07-26T12:00:07Z. Fixed, so nothing here depends on a clock.
    const NOW: i64 = 1_785_067_207;

    /// Run a fixture through exactly the span the benchmark measures.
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

    fn schedule() -> RuntimeSchedule {
        RuntimeSchedule::Flat(Arc::from([rule()]))
    }

    fn ingest(body: &[u8]) -> (usize, usize, usize) {
        let batch = Batch::parse(body).expect("the fixture parses");
        let extracted = evaluate_batch(&schedule(), batch.events(), NOW);
        (
            batch.accepted(),
            batch.rejected().len(),
            extracted.rows.len(),
        )
    }

    #[test]
    fn the_minimal_fixture_produces_exactly_one_row() {
        assert_eq!(ingest(&minimal_event_body()), (1, 0, 1));
    }

    #[test]
    fn every_event_in_the_realistic_batch_is_accepted_and_produces_a_row() {
        // The assertion that makes the benchmark honest. If the fixture drifts
        // off `$.value`, the measured work collapses to parsing alone and the
        // benchmark reports a large, entirely fictional improvement.
        for count in [1, 10, 1_000] {
            assert_eq!(
                ingest(&realistic_batch_body(count)),
                (count, 0, count),
                "batch of {count}"
            );
        }
    }

    #[test]
    fn the_missing_value_batch_is_accepted_in_full_and_produces_no_rows() {
        // A miss is not a rejection — the whole point of the fixture. If these
        // came back rejected, the benchmark would be measuring the error path.
        assert_eq!(ingest(&missing_value_batch_body(1_000)), (1_000, 0, 0));
    }

    #[test]
    fn the_realistic_event_is_the_size_the_report_quotes() {
        // Per-event cost is dominated by deserialization, so body size is part
        // of the result. A fixture that quietly grew or shrank would move the
        // baseline with nothing in the history explaining why.
        let one = serde_json::to_vec(&realistic_event(0)).unwrap();
        assert!(
            (380..=460).contains(&one.len()),
            "the realistic event is {} bytes; the report quotes ~420",
            one.len()
        );
    }

    #[test]
    fn a_realistic_batch_is_not_one_event_repeated() {
        let events: Vec<Value> = (0..100).map(realistic_event).collect();
        let distinct: std::collections::BTreeSet<String> =
            events.iter().map(ToString::to_string).collect();
        assert_eq!(distinct.len(), 100);
    }

    #[test]
    fn the_extracted_values_are_the_ones_the_fixture_wrote() {
        // Guards against the rule finding some other number and the benchmark
        // measuring an accident.
        let batch = Batch::parse(&realistic_batch_body(4)).unwrap();
        let extracted = evaluate_batch(&schedule(), batch.events(), NOW);
        let values: Vec<f64> = extracted
            .rows
            .iter()
            .map(|row| match row.value() {
                MetricValue::Numeric(value) => *value,
                MetricValue::String(_) => panic!("numeric fixture produced a string"),
            })
            .collect();
        assert_eq!(values, vec![40.0, 40.25, 40.5, 40.75]);
    }

    #[test]
    fn the_largest_batch_measured_is_one_the_engine_accepts() {
        // The benchmark's top size is 10,000 — the engine's per-request cap.
        // One more would be a whole-request rejection, and the measurement
        // would be of the refusal rather than of the work.
        assert_eq!(
            ingest(&realistic_batch_body(bayou_engine::MAX_EVENTS_PER_REQUEST)),
            (10_000, 0, 10_000)
        );
    }

    #[test]
    fn the_largest_batch_body_stays_under_the_engines_body_limit() {
        // A fixture the real server would reject with a 413 is not a fixture
        // for the ingest path.
        let body = realistic_batch_body(bayou_engine::MAX_EVENTS_PER_REQUEST);
        assert!(
            body.len() < bayou_engine::MAX_BODY_BYTES,
            "the 10,000-event fixture is {} bytes against a {} byte limit",
            body.len(),
            bayou_engine::MAX_BODY_BYTES
        );
    }
}
