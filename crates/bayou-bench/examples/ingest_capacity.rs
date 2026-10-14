//! Sustained HTTP ingest + concurrent ClickHouse reads. See docs/benchmarks/ingest-capacity.md.
use anyhow::{Context, Result, bail, ensure};
use axum::body::Bytes;
use bayou_clickhouse::{ClickHouseConfig, MetricWriter};
use bayou_core::{
    CompiledDefinition, CompiledDescriptor, DefinitionRegistration, DescriptorAssociation,
    DescriptorId, DescriptorResolver, DescriptorScalar, DescriptorSelector, Granularity, MetricId,
    RowSource, RuntimeIndex, TimestampEncoding, TimestampFailurePolicy, TimestampSource, ValueType,
};
use bayou_engine::{EngineState, IngestionApiKeyHash, router, snapshot::RuntimeSnapshot};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    io::{BufRead, Write},
    path::PathBuf,
    process::{Child, Command, Stdio},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

#[path = "ingest_capacity/report.rs"]
mod report;
const KEY: &str = "byu_capacity_benchmark_000000000000000000000";
// Fixed, non-expiring fixture: 120 buckets across one hour, independent of run length.
const FROM: u64 = 1_791_936_000;
const BUCKETS: usize = 120;

#[derive(Clone, Debug, Serialize)]
struct Options {
    metrics: Vec<usize>,
    seconds: u64,
    warmup_seconds: u64,
    repeats: usize,
    concurrency: usize,
    batch_size: usize,
    query_interval_ms: u64,
    calibration_seconds: u64,
    client_threads: usize,
    engine_threads: usize,
    output: PathBuf,
}
impl Options {
    fn parse(args: impl Iterator<Item = String>) -> Result<Option<Self>> {
        let mut o = Self {
            metrics: vec![1, 2, 4, 8, 16],
            seconds: 20,
            warmup_seconds: 5,
            repeats: 3,
            concurrency: 32,
            batch_size: 1000,
            query_interval_ms: 100,
            calibration_seconds: 2,
            client_threads: 2,
            engine_threads: std::thread::available_parallelism()?.get(),
            output: PathBuf::from("target/benchmark-results/ingest-capacity"),
        };
        let mut args = args;
        while let Some(key) = args.next() {
            if key == "--help" {
                println!(
                    "Usage: just benchmark-ingest [--metrics 1,2,4,8,16] [--seconds 20] [--warmup-seconds 5] [--repeats 3] [--concurrency 32] [--batch-size 1000] [--query-interval-ms 100] [--calibration-seconds 2] [--client-threads 2] [--engine-threads N] [--output DIRECTORY]\nRequires running ClickHouse (just up). All databases are isolated and removed. See docs/benchmarks/ingest-capacity.md."
                );
                return Ok(None);
            }
            let value = args
                .next()
                .with_context(|| format!("missing value for {key}"))?;
            match key.as_str() {
                "--metrics" => {
                    o.metrics = value
                        .split(',')
                        .map(str::parse)
                        .collect::<std::result::Result<_, _>>()?
                }
                "--seconds" => o.seconds = value.parse()?,
                "--warmup-seconds" => o.warmup_seconds = value.parse()?,
                "--repeats" => o.repeats = value.parse()?,
                "--concurrency" => o.concurrency = value.parse()?,
                "--batch-size" => o.batch_size = value.parse()?,
                "--query-interval-ms" => o.query_interval_ms = value.parse()?,
                "--calibration-seconds" => o.calibration_seconds = value.parse()?,
                "--client-threads" => o.client_threads = value.parse()?,
                "--engine-threads" => o.engine_threads = value.parse()?,
                "--output" => o.output = value.into(),
                _ => bail!("unknown option {key}"),
            }
        }
        ensure!(
            !o.metrics.is_empty() && o.metrics.iter().all(|n| (1..=256).contains(n)),
            "metrics must be in 1..=256"
        );
        ensure!(
            (1..=3600).contains(&o.seconds)
                && (1..=300).contains(&o.warmup_seconds)
                && (1..=60).contains(&o.calibration_seconds),
            "invalid duration"
        );
        ensure!(
            (1..=100).contains(&o.repeats) && (1..=1024).contains(&o.concurrency),
            "invalid repeats/concurrency"
        );
        ensure!(
            (1..=10_000).contains(&o.batch_size),
            "batch size must be 1..=10000"
        );
        ensure!(
            (1..=60_000).contains(&o.query_interval_ms),
            "query interval must be 1..=60000 ms"
        );
        ensure!(
            (1..=256).contains(&o.client_threads) && (1..=256).contains(&o.engine_threads),
            "thread counts must be 1..=256"
        );
        let unique: std::collections::HashSet<_> = o.metrics.iter().collect();
        ensure!(unique.len() == o.metrics.len(), "duplicate metric count");
        Ok(Some(o))
    }
}

fn metric(i: usize) -> MetricId {
    MetricId::from_u128(0xcafe0000 + i as u128)
}
fn payload(batch: usize) -> Bytes {
    serde_json::to_vec(
        &(0..batch)
            .map(|i| json!({"kind":"capacity", "value":1, "ts":FROM + (i % BUCKETS) as u64 * 30}))
            .collect::<Vec<_>>(),
    )
    .unwrap()
    .into()
}
fn schedule(n: usize) -> Result<RuntimeSnapshot> {
    let descriptor = CompiledDescriptor::compile(
        DescriptorId::from_u128(1),
        vec![DescriptorSelector::exact(
            "$.kind",
            DescriptorScalar::String("capacity".into()),
        )?],
    )?;
    let mut definitions = Vec::new();
    for i in 0..n {
        definitions.push(DefinitionRegistration {
            definition: CompiledDefinition::compile_with_extraction(
                Uuid::from_u128(i as u128 + 1),
                metric(i),
                1,
                "value",
                None,
                ValueType::Numeric,
                Granularity::BAYOU,
                vec![],
                TimestampSource::field(
                    "$.ts",
                    TimestampEncoding::EpochSeconds,
                    TimestampFailurePolicy::RejectOutput,
                )?,
                RowSource::Event,
            )?,
            associations: vec![DescriptorAssociation::every(descriptor.id())],
        });
    }
    let resolver = DescriptorResolver::compile(std::slice::from_ref(&descriptor))?;
    let index = RuntimeIndex::build([descriptor.id()], definitions)?;
    Ok(RuntimeSnapshot::new_indexed(
        1,
        resolver,
        index,
        vec![IngestionApiKeyHash::hash(KEY)],
    ))
}

async fn serve() -> Result<()> {
    let n: usize = std::env::var("BAYOU_CAPACITY_METRICS")?.parse()?;
    let app = if std::env::var_os("BAYOU_CAPACITY_CALIBRATE").is_some() {
        let batch: usize = std::env::var("BAYOU_CAPACITY_BATCH")?.parse()?;
        let response = json!({"accepted":batch,"rejected":[],"rows":batch*n,"groups":[{"group":"g0","partition":"202610","event_indices":(0..batch).collect::<Vec<_>>(),"committed":true,"buffered":false}]}).to_string();
        // Consume the full body, return a production-shaped response, but do no extraction/storage.
        axum::Router::new()
            .route(
                "/ingest",
                axum::routing::post(move |_: Bytes| {
                    let response = response.clone();
                    async move { response }
                }),
            )
            .layer(axum::extract::DefaultBodyLimit::max(16 * 1024 * 1024))
    } else {
        let writer = MetricWriter::new(
            ClickHouseConfig::from_env()?.with_database(std::env::var("BAYOU_CAPACITY_DATABASE")?),
        )?;
        let state = EngineState::new(writer);
        state.install_schedule(schedule(n)?);
        router(state)
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    println!("{}", listener.local_addr()?);
    std::io::stdout().flush()?;
    let (send, receive) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        let _ = std::io::stdin().lock().lines().next();
        let _ = send.send(());
    });
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = receive.await;
        })
        .await?;
    Ok(())
}
struct Server(Child);
impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
impl Server {
    fn start(
        o: &Options,
        n: usize,
        db: Option<&bayou_testkit::TestDatabase>,
    ) -> Result<(Self, String)> {
        let mut command = Command::new(std::env::current_exe()?);
        command
            .arg("--server")
            .env("BAYOU_CAPACITY_METRICS", n.to_string())
            .env("BAYOU_CAPACITY_BATCH", o.batch_size.to_string())
            .env("TOKIO_WORKER_THREADS", o.engine_threads.to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped());
        if let Some(db) = db {
            command
                .env_remove("BAYOU_CAPACITY_CALIBRATE")
                .env("BAYOU_CAPACITY_DATABASE", db.name())
                .env("CLICKHOUSE_URL", db.http_url())
                .env("CLICKHOUSE_USER", &db.settings().user)
                .env("CLICKHOUSE_PASSWORD", &db.settings().password);
        } else {
            command.env("BAYOU_CAPACITY_CALIBRATE", "1");
        }
        let mut server = Self(command.spawn()?);
        let stdout = server.0.stdout.take().unwrap();
        let (send, receive) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut line = String::new();
            let result = std::io::BufReader::new(stdout)
                .read_line(&mut line)
                .map(|_| line);
            let _ = send.send(result);
        });
        let addr: std::net::SocketAddr = receive
            .recv_timeout(Duration::from_secs(30))
            .context("engine startup timeout")??
            .trim()
            .parse()
            .context("engine failed to start")?;
        Ok((server, format!("http://{addr}/ingest?ack=committed")))
    }
}

#[derive(Deserialize)]
struct Ack {
    accepted: usize,
    rejected: Vec<Value>,
    rows: usize,
    groups: Vec<Group>,
    #[serde(default)]
    unwritable_rows: Vec<Value>,
}
#[derive(Deserialize)]
struct Group {
    committed: bool,
    buffered: bool,
}
fn valid_ack(status: reqwest::StatusCode, bytes: &[u8], batch: usize, n: usize) -> bool {
    let Ok(ack) = serde_json::from_slice::<Ack>(bytes) else {
        return false;
    };
    status == reqwest::StatusCode::OK
        && ack.accepted == batch
        && ack.rows == batch * n
        && ack.rejected.is_empty()
        && ack.unwritable_rows.is_empty()
        && !ack.groups.is_empty()
        && ack.groups.iter().all(|g| g.committed && !g.buffered)
}
#[derive(Default, Serialize)]
struct Samples {
    latencies_us: Vec<u64>,
    failures: u64,
    first_error: Option<String>,
}
impl Samples {
    fn failure(&mut self, error: String) {
        self.failures += 1;
        if self.first_error.is_none() {
            self.first_error = Some(error);
        }
    }
    fn append(&mut self, other: Self) {
        self.latencies_us.extend(other.latencies_us);
        self.failures += other.failures;
        if self.first_error.is_none() {
            self.first_error = other.first_error;
        }
    }
}
#[derive(Serialize)]
struct Phase {
    ingest: Samples,
    query: Samples,
    elapsed_seconds: f64,
    drain_seconds: f64,
    query_skipped: u64,
    generator_cpu_seconds: Option<f64>,
    events_per_second: f64,
}

// Linux CPU accounting is optional; absence is recorded as null, never as zero.
fn cpu_seconds() -> Option<f64> {
    let stat = std::fs::read_to_string("/proc/self/stat").ok()?;
    let fields: Vec<_> = stat.rsplit_once(')')?.1.split_whitespace().collect();
    let ticks = fields.get(11)?.parse::<u64>().ok()? + fields.get(12)?.parse::<u64>().ok()?;
    static HZ: std::sync::OnceLock<Option<f64>> = std::sync::OnceLock::new();
    let hz = HZ.get_or_init(|| {
        let out = Command::new("getconf").arg("CLK_TCK").output().ok()?;
        String::from_utf8(out.stdout).ok()?.trim().parse().ok()
    });
    Some(ticks as f64 / (*hz)?)
}
fn series_sql() -> String {
    format!(
        "SELECT toUnixTimestamp(bucket_ts) AS bucket, sumMerge(num_sum) AS value FROM metrics WHERE tenant_id = 'default' AND metric_id = '{}' AND bucket_ts >= toDateTime({FROM}) AND bucket_ts < toDateTime({}) GROUP BY bucket_ts ORDER BY bucket_ts LIMIT 121 SETTINGS use_query_cache=0, max_execution_time=10, max_memory_usage=268435456 FORMAT JSONEachRow",
        metric(0),
        FROM + 3600
    )
}
#[derive(Clone)]
struct Query {
    client: reqwest::Client,
    url: String,
    database: String,
    user: String,
    password: String,
    sql: String,
}
impl Query {
    fn new(client: reqwest::Client, db: &bayou_testkit::TestDatabase) -> Self {
        Self {
            client,
            url: db.http_url().into(),
            database: db.name().into(),
            user: db.settings().user.clone(),
            password: db.settings().password.clone(),
            sql: series_sql(),
        }
    }
    async fn run(&self) -> Result<()> {
        let response = self
            .client
            .post(&self.url)
            .basic_auth(&self.user, Some(&self.password))
            .query(&[("database", &self.database)])
            .body(self.sql.clone())
            .send()
            .await?;
        ensure!(
            response.status().is_success(),
            "query HTTP {}",
            response.status()
        );
        let body = response.text().await?;
        let mut last = None;
        let mut count = 0;
        for line in body.lines() {
            let row: Value = serde_json::from_str(line)?;
            let bucket = row["bucket"].as_u64().context("invalid bucket")?;
            ensure!(
                (FROM..FROM + 3600).contains(&bucket) && last.is_none_or(|v| bucket > v),
                "invalid time series ordering/range"
            );
            ensure!(
                row["value"]
                    .as_f64()
                    .is_some_and(|v| v.is_finite() && v > 0.0),
                "invalid time series value"
            );
            last = Some(bucket);
            count += 1;
        }
        ensure!(
            count > 0 && count <= BUCKETS,
            "empty or oversized time series"
        );
        Ok(())
    }
}
async fn phase(
    o: &Options,
    n: usize,
    url: &str,
    body: &Bytes,
    client: &reqwest::Client,
    seconds: u64,
    query: Option<Query>,
) -> Result<Phase> {
    let cpu_start = cpu_seconds();
    let start = Instant::now();
    let deadline = start + Duration::from_secs(seconds);
    let query_period = Duration::from_millis(o.query_interval_ms);
    let query_task = tokio::spawn(async move {
        let mut samples = Samples::default();
        let mut skipped = 0;
        if let Some(query) = query {
            let mut next = start;
            while next < deadline {
                tokio::time::sleep_until(next.into()).await;
                if Instant::now() >= deadline {
                    break;
                }
                let now = Instant::now();
                match query.run().await {
                    Ok(()) => samples.latencies_us.push(now.elapsed().as_micros() as u64),
                    Err(e) => samples.failure(e.to_string()),
                }
                next += query_period;
                while next < Instant::now() && next < deadline {
                    next += query_period;
                    skipped += 1;
                }
            }
        }
        (samples, skipped)
    });
    let mut workers = tokio::task::JoinSet::new();
    for _ in 0..o.concurrency {
        let client = client.clone();
        let url = url.to_owned();
        let body = body.clone();
        let batch = o.batch_size;
        workers.spawn(async move {
            let mut samples = Samples::default();
            while Instant::now() < deadline {
                let now = Instant::now();
                let result = async {
                    let response = client
                        .post(&url)
                        .bearer_auth(KEY)
                        .header("content-type", "application/json")
                        .body(body.clone())
                        .send()
                        .await?;
                    let status = response.status();
                    let bytes = response.bytes().await?;
                    ensure!(
                        valid_ack(status, &bytes, batch, n),
                        "invalid or partial acknowledgement (HTTP {status})"
                    );
                    Ok::<_, anyhow::Error>(())
                }
                .await;
                match result {
                    Ok(()) => samples.latencies_us.push(now.elapsed().as_micros() as u64),
                    Err(e) => {
                        samples.failure(e.to_string());
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                }
            }
            (samples, start.elapsed().as_secs_f64())
        });
    }
    let mut ingest = Samples::default();
    let mut elapsed = 0.0_f64;
    while let Some(result) = workers.join_next().await {
        let (samples, worker_elapsed) = result?;
        ingest.append(samples);
        elapsed = elapsed.max(worker_elapsed);
    }
    let (query, query_skipped) = query_task.await?;
    let events_per_second = ingest.latencies_us.len() as f64 * o.batch_size as f64 / elapsed;
    Ok(Phase {
        ingest,
        query,
        elapsed_seconds: elapsed,
        drain_seconds: (elapsed - seconds as f64).max(0.0),
        query_skipped,
        generator_cpu_seconds: cpu_seconds().zip(cpu_start).map(|(a, b)| a - b),
        events_per_second,
    })
}

async fn verify(
    db: &bayou_testkit::TestDatabase,
    n: usize,
    requests: usize,
    batch: usize,
) -> Result<()> {
    // Exact per-metric AND per-bucket sums/counts detect dropped, duplicated, or misrouted rows.
    let result = db.query("SELECT toString(metric_id) AS metric, toUnixTimestamp(bucket_ts) AS bucket, countMerge(num_count) AS count, sumMerge(num_sum) AS sum FROM metrics WHERE tenant_id='default' GROUP BY metric_id, bucket_ts FORMAT JSONEachRow").await;
    verify_rows(&result, n, requests, batch)
}

fn verify_rows(result: &str, n: usize, requests: usize, batch: usize) -> Result<()> {
    let mut observed = std::collections::HashMap::new();
    for line in result.lines() {
        let row: Value = serde_json::from_str(line)?;
        let count = row["count"]
            .as_u64()
            .or_else(|| row["count"].as_str()?.parse().ok())
            .context("invalid count")?;
        ensure!(
            row["sum"].as_f64() == Some(count as f64),
            "stored sum differs from count"
        );
        ensure!(
            observed
                .insert(
                    (
                        row["metric"].as_str().context("metric")?.to_owned(),
                        row["bucket"].as_u64().context("bucket")?
                    ),
                    count
                )
                .is_none(),
            "duplicate bucket"
        );
    }
    for i in 0..n {
        for b in 0..batch.min(BUCKETS) {
            let per_request = batch / BUCKETS + usize::from(b < batch % BUCKETS);
            ensure!(
                observed.remove(&(metric(i).to_string(), FROM + b as u64 * 30))
                    == Some((requests * per_request) as u64),
                "stored count mismatch for metric {i}, bucket {b}"
            );
        }
    }
    ensure!(observed.is_empty(), "unexpected stored rows");
    Ok(())
}

async fn run(o: Options) -> Result<()> {
    std::fs::create_dir_all(&o.output)?;
    let body = payload(o.batch_size);
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .pool_max_idle_per_host(o.concurrency)
        .build()?;
    eprintln!("Calibrating HTTP load generator (no storage)…");
    let calibration = {
        let (_server, url) = Server::start(&o, 1, None)?;
        phase(&o, 1, &url, &body, &client, o.calibration_seconds, None).await?
    };
    ensure!(calibration.ingest.failures == 0, "calibration failed");
    let mut output = json!({
        "schema_version": 1,
        "status": "running",
        "options": o,
        "environment": {
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "logical_cpus": std::thread::available_parallelism()?.get(),
            "cpu_model": system_field("/proc/cpuinfo", "model name"),
            "memory_total": system_field("/proc/meminfo", "MemTotal"),
            "kernel": command_text("uname", &["-sr"]),
            "git_commit": command_text("git", &["rev-parse", "HEAD"]),
            "git_dirty": !command_text("git", &["status", "--porcelain"]).is_empty(),
            "rustc": command_text("rustc", &["--version"]),
            "started_unix_seconds": SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs()
        },
        "workload": {
            "batch_bytes": body.len(),
            "definitions_per_event": "all configured metrics match every event",
            "series_per_metric": 1,
            "buckets": o.batch_size.min(BUCKETS),
            "from_epoch_seconds": FROM,
            "to_epoch_seconds": FROM+3600,
            "value": 1,
            "query_boundary": "ClickHouse HTTP; excludes web Query API/auth/Postgres",
            "ingest_boundary": "authenticated production router -> Zen -> production writer -> committed ClickHouse ack; preinstalled snapshot, no sampling/archive",
            "query_sql": series_sql(),
            "write_concurrency": ClickHouseConfig::from_env()?.write_concurrency
        },
        "calibration": calibration,
        "runs": []
    });
    report::write(&o.output, &output)?;
    let mut all_valid = true;
    for repeat in 0..o.repeats {
        // Reverse alternating repeats to expose order/thermal drift.
        let mut metrics = o.metrics.clone();
        if repeat % 2 == 1 {
            metrics.reverse();
        }
        for n in metrics {
            eprintln!(
                "Repeat {}/{}, {} metrics/event: warming {}s, measuring {}s…",
                repeat + 1,
                o.repeats,
                n,
                o.warmup_seconds,
                o.seconds
            );
            let db = bayou_testkit::clickhouse().await;
            if output["environment"].get("clickhouse").is_none() {
                output["environment"]["clickhouse"] = json!(db.scalar("SELECT version()").await);
            }
            let (_server, url) = Server::start(&o, n, Some(&db))?;
            let warmup = phase(&o, n, &url, &body, &client, o.warmup_seconds, None).await?;
            let query = Query::new(client.clone(), &db);
            let query_preflight = query.run().await;
            let measured = phase(&o, n, &url, &body, &client, o.seconds, Some(query)).await?;
            let verification = verify(
                &db,
                n,
                warmup.ingest.latencies_us.len() + measured.ingest.latencies_us.len(),
                o.batch_size,
            )
            .await;
            let valid = warmup.ingest.failures == 0
                && measured.ingest.failures == 0
                && measured.query.failures == 0
                && !measured.query.latencies_us.is_empty()
                && query_preflight.is_ok()
                && verification.is_ok();
            all_valid &= valid;
            eprintln!(
                "  {:.0} committed events/s · {:.0} rows/s · query p95 {:.2} ms · {}",
                measured.events_per_second,
                measured.events_per_second * n as f64,
                report::percentile(&measured.query.latencies_us, 0.95).unwrap_or(0) as f64 / 1000.0,
                if valid { "verified" } else { "INVALID" }
            );
            output["runs"].as_array_mut().unwrap().push(json!({
                "metrics": n,
                "repeat": repeat+1,
                "valid": valid,
                "warmup_requests": warmup.ingest.latencies_us.len(),
                "warmup_failures": warmup.ingest.failures,
                "warmup_error": warmup.ingest.first_error,
                "verification_error": verification.err().map(|e|e.to_string()),
                "query_preflight_error": query_preflight.err().map(|e|e.to_string()),
                "measurement": measured
            }));
            report::write(&o.output, &output)?;
        }
    }
    output["status"] = json!(if all_valid { "passed" } else { "failed" });
    report::write(&o.output, &output)?;
    println!("Report: {}", o.output.join("index.html").display());
    ensure!(
        all_valid,
        "benchmark had failures; inspect results.json and index.html"
    );
    Ok(())
}
fn system_field(path: &str, field: &str) -> Option<String> {
    std::fs::read_to_string(path)
        .ok()?
        .lines()
        .find_map(|line| {
            let (key, value) = line.split_once(':')?;
            (key.trim() == field).then(|| value.trim().to_owned())
        })
}

fn command_text(command: &str, args: &[&str]) -> String {
    Command::new(command)
        .args(args)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
        .unwrap_or_default()
}
fn main() -> Result<()> {
    if std::env::args().nth(1).as_deref() == Some("--server") {
        return tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()?
            .block_on(serve());
    }
    let Some(options) = Options::parse(std::env::args().skip(1))? else {
        return Ok(());
    };
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(options.client_threads)
        .enable_all()
        .build()?
        .block_on(run(options))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn verification_detects_loss_duplicates_and_misrouting() {
        // ClickHouse profiles may quote UInt64 JSON values or emit numbers.
        for count in [json!(6), json!("6")] {
            let rows =
                json!({"metric": metric(0).to_string(), "bucket":FROM, "count":count, "sum":6})
                    .to_string();
            assert!(verify_rows(&rows, 1, 6, 1).is_ok());
            assert!(verify_rows(&rows, 1, 5, 1).is_err());
            assert!(verify_rows(&rows, 1, 7, 1).is_err());
            assert!(verify_rows(&rows, 2, 6, 1).is_err());
            assert!(verify_rows(&format!("{rows}\n{rows}"), 1, 6, 1).is_err());
        }
        let wrong =
            json!({"metric":metric(0).to_string(),"bucket":FROM+30,"count":6,"sum":6}).to_string();
        assert!(verify_rows(&wrong, 1, 6, 1).is_err());
        // Uneven batches exercise the remainder, rather than assuming uniform buckets.
        let rows = (0..120).map(|b| json!({"metric":metric(0).to_string(),"bucket":FROM+b*30,"count":if b==0 {4} else {2},"sum":if b==0 {4} else {2}}).to_string()).collect::<Vec<_>>().join("\n");
        assert!(verify_rows(&rows, 1, 2, 121).is_ok());
        assert!(verify_rows(&rows, 1, 2, 120).is_err());
    }
    #[test]
    fn invalid_options_fail_before_starting_services() {
        for args in [
            vec!["--batch-size", "0"],
            vec!["--metrics", "1,1"],
            vec!["--seconds", "0"],
            vec!["--batch-size", "10001"],
            vec!["--wat", "1"],
        ] {
            assert!(Options::parse(args.into_iter().map(str::to_owned)).is_err());
        }
    }
    #[test]
    fn ack_requires_complete_committed_delivery() {
        let ack = json!({"accepted":2,"rejected":[],"rows":4,"groups":[{"committed":true,"buffered":false}]});
        let bytes = serde_json::to_vec(&ack).unwrap();
        assert!(valid_ack(reqwest::StatusCode::OK, &bytes, 2, 2));
        assert!(!valid_ack(reqwest::StatusCode::MULTI_STATUS, &bytes, 2, 2));
        for bad in [
            json!({"committed":false,"buffered":true}),
            json!({"committed":false,"buffered":false}),
        ] {
            let mut ack = ack.clone();
            ack["groups"][0] = bad;
            assert!(!valid_ack(
                reqwest::StatusCode::OK,
                &serde_json::to_vec(&ack).unwrap(),
                2,
                2
            ));
        }
        assert!(!valid_ack(reqwest::StatusCode::OK, &bytes, 2, 1));
    }
    #[test]
    fn fixture_spans_buckets_and_uses_exact_values() {
        let events: Vec<Value> = serde_json::from_slice(&payload(1000)).unwrap();
        assert_eq!(events.len(), 1000);
        assert_eq!(events[0]["ts"], FROM);
        assert_eq!(events[119]["ts"], FROM + 3570);
        assert_eq!(events[120]["ts"], FROM);
        assert!(events.iter().all(|e| e["value"] == 1));
    }
}
