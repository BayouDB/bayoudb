use std::cmp::Ordering;
use std::env;
use std::time::{Duration, Instant};

use bayou_core::LabelSet;
use bayou_testkit::{ClickHouseSettings, TestDatabase, clickhouse_with};
use uuid::Uuid;

const START: &str = "2024-01-01 00:00:00";
const BUCKETS_PER_DAY: u64 = 2_880;
const PROJECTED_SERIES: u64 = 256;

#[derive(Clone, Copy, Debug)]
enum Variant {
    Map,
    Hash,
}

impl Variant {
    fn name(self) -> &'static str {
        match self {
            Self::Map => "map",
            Self::Hash => "hash",
        }
    }
}

#[derive(Clone, Copy)]
struct Scale {
    name: &'static str,
    hours: u64,
}

impl Scale {
    fn buckets(self) -> u64 {
        self.hours * 120
    }

    fn groups(self) -> u64 {
        self.hours * 12 * PROJECTED_SERIES
    }
}

#[derive(Debug)]
struct Options {
    series: u64,
    samples: usize,
}

#[derive(Debug, Clone)]
struct Measurement {
    wall_ms: f64,
    server_ms: f64,
    read_rows: u64,
    read_bytes: u64,
    memory_bytes: u64,
    user_cpu_us: u64,
    system_cpu_us: u64,
}

impl Measurement {
    fn cpu_us(&self) -> u64 {
        self.user_cpu_us + self.system_cpu_us
    }
}

#[derive(Debug)]
struct Summary {
    median_wall_ms: f64,
    p95_wall_ms: f64,
    median_server_ms: f64,
    median_cpu_ms: f64,
    peak_memory_mib: f64,
    read_rows: u64,
    read_bytes: u64,
}

fn main() {
    if env::var_os("BAYOU_RUN_CLICKHOUSE_BENCH").is_none() {
        eprintln!(
            "query_projection is stack-gated; rerun with BAYOU_RUN_CLICKHOUSE_BENCH=1 after `just up`"
        );
        return;
    }

    let options = parse_options();
    assert!(
        options.series >= PROJECTED_SERIES,
        "--series must be at least 256"
    );
    assert!(options.samples > 0, "--samples must be greater than zero");

    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("build benchmark runtime")
        .block_on(run(options));
}

fn parse_options() -> Options {
    let mut options = Options {
        series: 10_000,
        samples: 7,
    };
    let mut args = env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            // Cargo passes this marker to every harness=false benchmark.
            "--bench" => {}
            "--series" => {
                options.series = args
                    .next()
                    .expect("--series requires a value")
                    .parse()
                    .expect("--series must be an integer");
            }
            "--samples" => {
                options.samples = args
                    .next()
                    .expect("--samples requires a value")
                    .parse()
                    .expect("--samples must be an integer");
            }
            other => panic!("unknown argument: {other}"),
        }
    }
    options
}

async fn run(options: Options) {
    let mut settings = ClickHouseSettings::from_env();
    settings.timeout = Duration::from_secs(3_600);
    let db = clickhouse_with(settings).await;
    let metric_id = Uuid::new_v4();
    let fixture_rows = options.series * BUCKETS_PER_DAY;

    println!("query projection benchmark");
    println!("database={} metric_id={metric_id}", db.name());
    println!(
        "fixture: series={} buckets={} rows={} labels=8 projected_series=256",
        options.series, BUCKETS_PER_DAY, fixture_rows
    );

    let setup_started = Instant::now();
    load_fixture(&db, metric_id, options.series).await;
    db.optimize_metrics().await;
    validate_fixture(&db, metric_id, fixture_rows).await;
    println!(
        "fixture_setup_s={:.3}",
        setup_started.elapsed().as_secs_f64()
    );

    for scale in [
        Scale {
            name: "sanity",
            hours: 1,
        },
        Scale {
            name: "medium",
            hours: 6,
        },
        Scale {
            name: "decision",
            hours: 24,
        },
    ] {
        validate_queries(&db, metric_id, options.series, scale).await;
        run_query(&db, metric_id, scale, Variant::Map, "warm_map").await;
        run_query(&db, metric_id, scale, Variant::Hash, "warm_hash").await;

        let mut map = Vec::with_capacity(options.samples);
        let mut hash = Vec::with_capacity(options.samples);
        let mut ratios = Vec::with_capacity(options.samples);
        for iteration in 0..options.samples {
            let order = if iteration % 2 == 0 {
                [Variant::Map, Variant::Hash]
            } else {
                [Variant::Hash, Variant::Map]
            };
            let mut pair_map = None;
            let mut pair_hash = None;
            for variant in order {
                let comment = format!(
                    "bayou_projection_{}_{}_{}",
                    scale.name,
                    iteration,
                    variant.name()
                );
                let measurement = run_query(&db, metric_id, scale, variant, &comment).await;
                match variant {
                    Variant::Map => pair_map = Some(measurement),
                    Variant::Hash => pair_hash = Some(measurement),
                }
            }
            let pair_map = pair_map.expect("map measurement");
            let pair_hash = pair_hash.expect("hash measurement");
            assert_comparable(&pair_map, &pair_hash, scale);
            ratios.push(pair_hash.wall_ms / pair_map.wall_ms);
            map.push(pair_map);
            hash.push(pair_hash);
        }

        let map_summary = summarize(&map);
        let hash_summary = summarize(&hash);
        let median_ratio = percentile(&ratios, 0.5);
        let p95_ratio = percentile(&ratios, 0.95);
        let min_ratio = ratios.iter().copied().fold(f64::INFINITY, f64::min);
        let max_ratio = ratios.iter().copied().fold(f64::NEG_INFINITY, f64::max);
        println!(
            "scale={} hours={} input_rows={} output_groups={}",
            scale.name,
            scale.hours,
            options.series * scale.buckets(),
            scale.groups()
        );
        print_summary("map", &map_summary);
        print_summary("hash", &hash_summary);
        println!(
            "paired_hash_over_map: median={median_ratio:.4} p95={p95_ratio:.4} range={min_ratio:.4}..{max_ratio:.4}"
        );
    }
}

async fn load_fixture(db: &TestDatabase, metric_id: Uuid, series: u64) {
    // A single 28.8M-row block makes the shipped materialized view hold every
    // unique grouping key at once. Chunk setup only; the resulting metrics
    // table and every timed scan are identical.
    const BUCKETS_PER_INSERT: u64 = 30;
    let canonical_label_hash = canonical_hash_sql("labels");
    for first_bucket in (0..BUCKETS_PER_DAY).step_by(BUCKETS_PER_INSERT as usize) {
        let bucket_count = BUCKETS_PER_INSERT.min(BUCKETS_PER_DAY - first_bucket);
        let offset = first_bucket * series;
        let rows = bucket_count * series;
        let sql = format!(
            r#"INSERT INTO metrics_ingest
SELECT
    toUUID('{metric_id}') AS metric_id,
    toDateTime('{START}', 'UTC') + toIntervalSecond(bucket * 30) AS bucket_ts,
    toDateTime('{START}', 'UTC') + toIntervalSecond(bucket * 30 + series_id % 30) AS event_ts,
    toUInt32(30) AS granularity_s,
    {canonical_label_hash} AS label_hash,
    labels,
    1.0 AS value
FROM
(
    SELECT
        intDiv(number, {series}) AS bucket,
        number % {series} AS series_id,
        map(
            'environment', 'production',
            'host', concat('host-', toString(series_id)),
            'platform', concat('platform-', toString(series_id % 8)),
            'region', concat('region-', toString(intDiv(series_id, 8) % 32)),
            'service', concat('service-', toString(series_id % 20)),
            'tier', concat('tier-', toString(series_id % 4)),
            'version', concat('version-', toString(series_id % 10)),
            'zone', concat('zone-', toString(series_id % 16))
        ) AS labels
    FROM numbers({offset}, {rows})
)
SETTINGS max_execution_time = 0, max_memory_usage = 2147483648"#
        );
        db.query(&sql).await;
    }
}

async fn validate_fixture(db: &TestDatabase, metric_id: Uuid, expected_rows: u64) {
    let count = db
        .scalar(&format!(
            "SELECT count() FROM metrics WHERE tenant_id = 'default' AND metric_id = toUUID('{metric_id}')"
        ))
        .await
        .parse::<u64>()
        .expect("fixture row count");
    assert_eq!(count, expected_rows, "fixture row count drifted");

    let projected = LabelSet::from_pairs([("region", "us-east"), ("platform", "pc")]);
    let sql_hash = db
        .scalar(&format!(
            "SELECT {}",
            canonical_hash_sql("map('region', 'us-east', 'platform', 'pc')")
        ))
        .await
        .parse::<u128>()
        .expect("SQL canonical projected hash");
    assert_eq!(
        sql_hash,
        projected.label_hash(),
        "SQL canonical encoding differs from bayou_core::LabelSet"
    );

    let series = expected_rows / BUCKETS_PER_DAY;
    for series_id in [0, 1, series - 1] {
        let expected = fixture_labels(series_id).label_hash();
        let stored = db
            .scalar(&format!(
                "SELECT DISTINCT label_hash FROM metrics WHERE tenant_id = 'default' AND metric_id = toUUID('{metric_id}') AND labels['host'] = 'host-{series_id}'"
            ))
            .await
            .parse::<u128>()
            .expect("fixture label_hash");
        assert_eq!(
            stored, expected,
            "fixture label_hash differs from Rust for series {series_id}"
        );
    }
}

fn fixture_labels(series_id: u64) -> LabelSet {
    LabelSet::from_pairs([
        ("environment", "production".to_owned()),
        ("host", format!("host-{series_id}")),
        ("platform", format!("platform-{}", series_id % 8)),
        ("region", format!("region-{}", (series_id / 8) % 32)),
        ("service", format!("service-{}", series_id % 20)),
        ("tier", format!("tier-{}", series_id % 4)),
        ("version", format!("version-{}", series_id % 10)),
        ("zone", format!("zone-{}", series_id % 16)),
    ])
}

fn canonical_hash_sql(map_expression: &str) -> String {
    let keys = format!("arraySort(mapKeys({map_expression}))");
    format!(
        "reinterpretAsUInt128(sipHash128Reference(\
         reinterpretAsFixedString(toUInt32(length({keys}))) || \
         arrayStringConcat(arrayMap(k -> \
         reinterpretAsFixedString(toUInt32(length(k))) || k || \
         reinterpretAsFixedString(toUInt32(length({map_expression}[k]))) || \
         {map_expression}[k], {keys}), '')))"
    )
}

async fn validate_queries(db: &TestDatabase, metric_id: Uuid, series: u64, scale: Scale) {
    let map = db
        .query(&query_sql(metric_id, scale, Variant::Map, false, None))
        .await;
    let hash = db
        .query(&query_sql(metric_id, scale, Variant::Hash, false, None))
        .await;
    assert_eq!(
        map, hash,
        "map/hash ordered result sets differ at {}",
        scale.name
    );

    let groups = if map.is_empty() {
        0
    } else {
        map.lines().count() as u64
    };
    assert_eq!(groups, scale.groups(), "output group count drifted");

    let input_rows = db
        .scalar(&format!(
            "SELECT count() FROM metrics PREWHERE tenant_id = 'default' AND metric_id = toUUID('{metric_id}') WHERE bucket_ts >= toDateTime('{START}', 'UTC') AND bucket_ts < toDateTime('{START}', 'UTC') + INTERVAL {} HOUR",
            scale.hours
        ))
        .await
        .parse::<u64>()
        .expect("input row count");
    assert_eq!(
        input_rows,
        series * scale.buckets(),
        "input row count drifted"
    );

    let total = map
        .lines()
        .map(|line| {
            line.rsplit_once('\t')
                .expect("validation row has total")
                .1
                .parse::<f64>()
                .expect("validation total is numeric")
        })
        .sum::<f64>();
    assert_eq!(total, input_rows as f64, "merged sum drifted");
}

fn query_sql(
    metric_id: Uuid,
    scale: Scale,
    variant: Variant,
    null_output: bool,
    comment: Option<&str>,
) -> String {
    let (projected_select, group_key, hash_select) = match variant {
        Variant::Map => (
            "projected_labels AS projected",
            "projected_labels",
            String::new(),
        ),
        Variant::Hash => (
            "any(projected_labels) AS projected",
            "projected_hash",
            format!(
                ",\n        {} AS projected_hash",
                canonical_hash_sql("projected_labels")
            ),
        ),
    };
    let format = if null_output {
        "Null"
    } else {
        "TabSeparatedRaw"
    };
    let log_comment = comment.unwrap_or("bayou_projection_validation");
    format!(
        r#"SELECT
    bucket,
    {projected_select},
    sumMerge(num_sum) AS total
FROM
(
    SELECT
        toStartOfInterval(bucket_ts, INTERVAL 5 MINUTE) AS bucket,
        mapFilter((k, v) -> k IN ('platform', 'region'), labels) AS projected_labels{hash_select},
        num_sum
    FROM metrics
    PREWHERE tenant_id = 'default' AND metric_id = toUUID('{metric_id}')
    WHERE bucket_ts >= toDateTime('{START}', 'UTC')
      AND bucket_ts < toDateTime('{START}', 'UTC') + INTERVAL {hours} HOUR
)
GROUP BY bucket, {group_key}
ORDER BY bucket, projected
SETTINGS use_query_cache = 0, max_execution_time = 30, max_memory_usage = 2147483648, log_comment = '{log_comment}'
FORMAT {format}"#,
        hours = scale.hours
    )
}

async fn run_query(
    db: &TestDatabase,
    metric_id: Uuid,
    scale: Scale,
    variant: Variant,
    comment: &str,
) -> Measurement {
    let started = Instant::now();
    db.query(&query_sql(metric_id, scale, variant, true, Some(comment)))
        .await;
    let wall_ms = started.elapsed().as_secs_f64() * 1_000.0;
    db.query("SYSTEM FLUSH LOGS").await;
    let row = db
        .scalar(&format!(
            "SELECT query_duration_ms, read_rows, read_bytes, memory_usage, ProfileEvents['UserTimeMicroseconds'], ProfileEvents['SystemTimeMicroseconds'] FROM system.query_log WHERE type = 'QueryFinish' AND log_comment = '{comment}' ORDER BY event_time_microseconds DESC LIMIT 1"
        ))
        .await;
    let values: Vec<&str> = row.split('\t').collect();
    assert_eq!(
        values.len(),
        6,
        "missing query_log row for {comment}: {row}"
    );
    Measurement {
        wall_ms,
        server_ms: parse(values[0], "query_duration_ms"),
        read_rows: parse(values[1], "read_rows"),
        read_bytes: parse(values[2], "read_bytes"),
        memory_bytes: parse(values[3], "memory_usage"),
        user_cpu_us: parse(values[4], "UserTimeMicroseconds"),
        system_cpu_us: parse(values[5], "SystemTimeMicroseconds"),
    }
}

fn parse<T: std::str::FromStr>(value: &str, field: &str) -> T {
    value
        .parse()
        .unwrap_or_else(|_| panic!("invalid {field}: {value}"))
}

fn assert_comparable(map: &Measurement, hash: &Measurement, scale: Scale) {
    assert_eq!(
        map.read_rows, hash.read_rows,
        "read_rows differ at {}",
        scale.name
    );
    assert_eq!(
        map.read_bytes, hash.read_bytes,
        "read_bytes differ at {}",
        scale.name
    );
}

fn summarize(measurements: &[Measurement]) -> Summary {
    let wall: Vec<f64> = measurements.iter().map(|m| m.wall_ms).collect();
    let server: Vec<f64> = measurements.iter().map(|m| m.server_ms).collect();
    let cpu: Vec<f64> = measurements
        .iter()
        .map(|m| m.cpu_us() as f64 / 1_000.0)
        .collect();
    Summary {
        median_wall_ms: percentile(&wall, 0.5),
        p95_wall_ms: percentile(&wall, 0.95),
        median_server_ms: percentile(&server, 0.5),
        median_cpu_ms: percentile(&cpu, 0.5),
        peak_memory_mib: measurements
            .iter()
            .map(|m| m.memory_bytes)
            .max()
            .unwrap_or(0) as f64
            / 1_048_576.0,
        read_rows: measurements[0].read_rows,
        read_bytes: measurements[0].read_bytes,
    }
}

fn percentile(values: &[f64], quantile: f64) -> f64 {
    let mut sorted = values.to_vec();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(Ordering::Equal));
    let index = ((sorted.len() as f64 * quantile).ceil() as usize).saturating_sub(1);
    sorted[index.min(sorted.len() - 1)]
}

fn print_summary(name: &str, summary: &Summary) {
    println!(
        "{name}: wall_median_ms={:.3} wall_p95_ms={:.3} server_median_ms={:.3} cpu_median_ms={:.3} peak_memory_mib={:.3} read_rows={} read_bytes={}",
        summary.median_wall_ms,
        summary.p95_wall_ms,
        summary.median_server_ms,
        summary.median_cpu_ms,
        summary.peak_memory_mib,
        summary.read_rows,
        summary.read_bytes
    );
}
