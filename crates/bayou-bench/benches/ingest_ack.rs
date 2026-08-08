//! Production-shaped POST -> acknowledged ClickHouse operational measurement.
//! Opt in with `BAYOU_RUN_INGEST_ACK_BENCH=1`; this is never a CI gate.

use std::time::{Duration, Instant};

use bayou_clickhouse::MetricWriter;
use bayou_core::{
    CompiledDefinition, CompiledDescriptor, DefinitionRegistration, DescriptorAssociation,
    DescriptorId, DescriptorResolver, DescriptorScalar, DescriptorSelector, Granularity, MetricId,
    RowSource, RuntimeIndex, ValueType,
};
use bayou_engine::snapshot::RuntimeSnapshot;
use bayou_engine::{EngineState, IngestionApiKeyHash, router};
use serde_json::json;
use uuid::Uuid;

const KEY: &str = "byu_operational_benchmark_key_000000000000000";
const METRIC: MetricId = MetricId::from_u128(0xfeed);

fn percentile(sorted: &[u64], q: f64) -> u64 {
    sorted[((sorted.len() - 1) as f64 * q).ceil() as usize]
}

#[tokio::main]
async fn main() {
    if std::env::var_os("BAYOU_RUN_INGEST_ACK_BENCH").is_none() {
        eprintln!("ingest_ack skipped (set BAYOU_RUN_INGEST_ACK_BENCH=1; requires just up)");
        return;
    }
    let batch_size = std::env::var("BAYOU_ACK_BATCH_SIZE")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(100_usize);
    let concurrency = std::env::var("BAYOU_ACK_CONCURRENCY")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(4_usize);
    let samples = std::env::var("BAYOU_ACK_SAMPLES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(25_usize);
    let db = bayou_testkit::clickhouse().await;
    let writer = MetricWriter::new(db.config()).expect("build the ClickHouse writer");
    let definition = CompiledDefinition::compile(
        Uuid::from_u128(1),
        METRIC,
        1,
        "value",
        None,
        ValueType::Numeric,
        Granularity::BAYOU,
        RowSource::Event,
    )
    .unwrap();
    let descriptor = CompiledDescriptor::compile(
        DescriptorId::from_u128(1),
        vec![
            DescriptorSelector::exact(
                "$.kind",
                DescriptorScalar::String("ack-benchmark".to_owned()),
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
    let snapshot =
        RuntimeSnapshot::new_indexed(1, resolver, index, vec![IngestionApiKeyHash::hash(KEY)]);
    let state = EngineState::new(writer);
    state.snapshot_state().swap(snapshot);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let task = tokio::spawn(async move { axum::serve(listener, router(state)).await.unwrap() });
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .unwrap();
    let body = serde_json::to_vec(
        &(0..batch_size)
            .map(|i| json!({"value": i + 1, "kind": "ack-benchmark"}))
            .collect::<Vec<_>>(),
    )
    .unwrap();
    let url = format!("http://{addr}/ingest");

    // Warm server, client connection pool, allocator, and ClickHouse async-insert queue.
    for _ in 0..5 {
        let response = client
            .post(&url)
            .bearer_auth(KEY)
            .header("content-type", "application/json")
            .body(body.clone())
            .send()
            .await
            .unwrap();
        assert!(
            response.status().is_success(),
            "warmup returned {}",
            response.status()
        );
    }

    let run_started = Instant::now();
    let mut latencies = Vec::with_capacity(samples * concurrency);
    let mut failures = 0_u64;
    // `samples` waves, each with exactly `concurrency` in-flight requests. Do
    // not spawn the whole matrix at once: that would silently benchmark
    // `samples * concurrency` concurrency while reporting the smaller value.
    for _ in 0..samples {
        let mut set = tokio::task::JoinSet::new();
        for _ in 0..concurrency {
            let client = client.clone();
            let url = url.clone();
            let body = body.clone();
            set.spawn(async move {
                let started = Instant::now();
                let result = client
                    .post(url)
                    .bearer_auth(KEY)
                    .header("content-type", "application/json")
                    .body(body)
                    .send()
                    .await;
                (started.elapsed().as_micros() as u64, result)
            });
        }
        while let Some(result) = set.join_next().await {
            let (latency, response) = result.unwrap();
            match response {
                Ok(response) if response.status().is_success() => latencies.push(latency),
                _ => failures += 1,
            }
        }
    }
    let run_elapsed = run_started.elapsed();
    assert_eq!(failures, 0, "operational run had failed responses");
    latencies.sort_unstable();

    // One separately reported queryability probe. Its boundary is request start
    // through completion of the first confirming SELECT; ack itself already
    // promises queryability, so this extra query is diagnostic, not a gate.
    let probe_started = Instant::now();
    let response = client
        .post(&url)
        .bearer_auth(KEY)
        .header("content-type", "application/json")
        .body(body.clone())
        .send()
        .await
        .unwrap();
    assert!(response.status().is_success());
    let ack_us = probe_started.elapsed().as_micros() as u64;
    let count: u64 = db
        .scalar(&format!(
            "SELECT countMerge(num_count) FROM metrics WHERE metric_id = '{}'",
            METRIC
        ))
        .await
        .parse()
        .unwrap();
    let queryable_us = probe_started.elapsed().as_micros() as u64;
    let expected_min = ((5 + samples * concurrency + 1) * batch_size) as u64;
    assert!(
        count >= expected_min,
        "acknowledged rows were not immediately queryable: {count} < {expected_min}"
    );

    let events = (samples * concurrency * batch_size) as f64;
    let result = json!({
        "schemaVersion": 1,
        "environment": {"os": std::env::consts::OS, "arch": std::env::consts::ARCH, "rust": env!("CARGO_PKG_RUST_VERSION")},
        "workload": {"eventBytesApprox": body.len() / batch_size, "batchSize": batch_size, "concurrency": concurrency, "requests": samples * concurrency, "definitionsPerEvent": 1},
        "postToAckUs": {"p50": percentile(&latencies, 0.50), "p95": percentile(&latencies, 0.95), "p99": percentile(&latencies, 0.99)},
        "throughputEventsPerSecond": events / run_elapsed.as_secs_f64(),
        "failures": failures,
        "probe": {"postToAckUs": ack_us, "requestStartToConfirmingSelectUs": queryable_us, "queryableCount": count}
    });
    println!("{}", serde_json::to_string_pretty(&result).unwrap());
    if let Ok(path) = std::env::var("BAYOU_ACK_RESULT") {
        std::fs::write(path, serde_json::to_vec_pretty(&result).unwrap()).unwrap();
    }
    task.abort();
}
