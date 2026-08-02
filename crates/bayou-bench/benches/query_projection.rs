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
    samples_explicit: bool,
    /// Input counts for the derived-metrics shape matrix. Empty means the
    /// original Map-vs-Hash decision run.
    derived_inputs: Vec<usize>,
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

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("build benchmark runtime");
    if options.derived_inputs.is_empty() {
        runtime.block_on(run(options));
    } else {
        runtime.block_on(derived::run(options));
    }
}

fn parse_options() -> Options {
    let mut options = Options {
        series: 10_000,
        samples: 7,
        samples_explicit: false,
        derived_inputs: Vec::new(),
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
                options.samples_explicit = true;
            }
            "--derived-inputs" => {
                options.derived_inputs = args
                    .next()
                    .expect("--derived-inputs requires a value")
                    .split(',')
                    .map(|part| {
                        part.trim()
                            .parse()
                            .expect("--derived-inputs takes a comma-separated integer list")
                    })
                    .collect();
                assert!(
                    !options.derived_inputs.is_empty(),
                    "--derived-inputs must name at least one input count"
                );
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
            // Named, not positional: migration 0012 appended `event_ts` to the
            // END of metrics_ingest, so a positional INSERT ... SELECT in
            // declaration order lands label_hash in `labels` and fails.
            r#"INSERT INTO metrics_ingest (metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value)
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

// ===========================================================================
// Derived-metrics statement-shape proof (specs/derived-metrics.md §16)
// ===========================================================================
//
// PROOF CODE. It measures the two bounded ClickHouse statement shapes for a
// derived metric so §16's gate closes on numbers rather than opinion. The SQL
// is a faithful port of `apps/web/scripts/derived-query-proof.ts`; the workload
// comes entirely from `crates/bayou-bench/fixtures/derived-query-proof.json`,
// which the TypeScript harness loads too — neither harness may keep a private
// copy of those numbers or the shared cells stop being hash-comparable.
//
// Nothing here is a production code path, and the implementation plan that
// follows a passing gate must re-implement the winner in the production query
// builder rather than promote this module.
mod derived {
    use std::collections::{BTreeMap, HashSet};
    use std::path::PathBuf;
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

    use bayou_testkit::{ClickHouseSettings, TestDatabase, clickhouse_with};
    use serde::Deserialize;
    use sha2::{Digest, Sha256};

    use super::{Options, canonical_hash_sql, percentile};

    /// Production execution boundary, mirrored from the TypeScript proof module.
    const TENANT_ID: &str = "default";
    const MAX_QUERY_SERIES: usize = 1_000;
    const PERCENTILE_RELATIVE_ACCURACY: f64 = 0.01;
    const PROOF_DEFINITION_ID: &str = "9a1c0d3e-0000-4000-8000-00000000d001";
    const PROOF_DERIVED_VERSION_ID: &str = "9a1c0d3e-0000-4000-8000-00000000d002";
    const PROOF_DERIVED_VERSION: u32 = 1;

    /// Rows per fixture INSERT. Not a workload number: it bounds the shipped
    /// materialized view's in-flight grouping state, exactly as the Map-vs-Hash
    /// loader's 30-bucket chunk does at 10,000 series.
    const TARGET_ROWS_PER_INSERT: u64 = 300_000;

    /// Every scalar aggregate the shared scan materialises, in the fixed order
    /// both harnesses emit.
    const SHARED_SCAN_AGGREGATE_COLUMNS: &[(&str, &str)] = &[
        ("agg_count", "countMerge(num_count)"),
        ("agg_min", "minMerge(num_min)"),
        ("agg_max", "maxMerge(num_max)"),
        ("agg_sum", "sumMerge(num_sum)"),
        ("agg_avg", "avgMerge(num_avg)"),
        ("agg_first", "argMinMerge(num_first)"),
        ("agg_last", "argMaxMerge(num_last)"),
        ("agg_variance", "varPopMerge(num_var)"),
        ("agg_stddev", "sqrt(varPopMerge(num_var))"),
        ("agg_approx_distinct", "uniqCombinedMerge(14)(str_uniq)"),
    ];

    const CANDIDATES: [&str; 2] = ["per-input-subqueries", "shared-scan"];

    // -----------------------------------------------------------------------
    // Fixture matrix
    // -----------------------------------------------------------------------

    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Fixture {
        click_house_version: String,
        sources: BTreeMap<String, FixtureSource>,
        distributions: BTreeMap<String, Distribution>,
        dimensions: Vec<String>,
        slots: Vec<FixtureSlot>,
        formulas: BTreeMap<String, FixtureFormula>,
        cells: Vec<Cell>,
        measurement: MeasurementConfig,
    }

    #[derive(Debug, Clone, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct FixtureSource {
        metric_version_id: String,
        value_type: String,
        granularity_seconds: u64,
        region_label: String,
    }

    #[derive(Debug, Clone, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Distribution {
        series_per_source: u64,
        buckets_per_source: u64,
        stored_bucket_seconds: u64,
        start_timestamp: String,
        label_cardinality: BTreeMap<String, u64>,
        /// Dimensions this distribution's cells group by. `environment` is
        /// derived above their product so the stored `environment=prod` filter
        /// stays independent of every grouped dimension.
        driver_key_dimensions: Vec<String>,
    }

    #[derive(Debug, Clone, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct FixtureSlot {
        alias: String,
        source: String,
        aggregation: serde_json::Value,
        driver: bool,
        mappings: BTreeMap<String, String>,
        filters: Vec<StoredFilter>,
        missing_policy: String,
        absent_every_nth_projected_key: u64,
    }

    /// Decoded by hand: `serde_json`'s `arbitrary_precision` feature is on in
    /// this workspace, and it is incompatible with `#[serde(untagged)]` —
    /// buffered numbers arrive as a private map that no `f64` field accepts.
    #[derive(Debug, Clone)]
    enum Aggregation {
        Scalar(String),
        Percentile { level: f64 },
    }

    fn aggregation_from_json(value: &serde_json::Value) -> Aggregation {
        if let Some(name) = value.as_str() {
            return Aggregation::Scalar(name.to_owned());
        }
        let kind = value
            .get("kind")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_else(|| panic!("fixture aggregation is neither a name nor a kind: {value}"));
        assert_eq!(kind, "percentile", "unsupported aggregation kind {kind}");
        Aggregation::Percentile {
            level: json_f64(value.get("level"), "percentile level"),
        }
    }

    #[derive(Debug, Clone, Deserialize)]
    struct StoredFilter {
        label: String,
        op: String,
        values: Vec<String>,
    }

    #[derive(Debug, Clone, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct FixtureFormula {
        numerator_slots: Vec<usize>,
        denominator_slots: Vec<usize>,
    }

    #[derive(Debug, Clone, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Cell {
        name: String,
        distribution: String,
        range_hours: u64,
        bucket_seconds: u64,
        group_by: Vec<String>,
        harnesses: Vec<String>,
    }

    #[derive(Debug, Clone, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct MeasurementConfig {
        warmup_per_cell: usize,
        samples_per_cell: usize,
        alternate_candidate_order: bool,
        use_query_cache: bool,
        max_execution_seconds: u64,
        max_memory_bytes: u64,
        /// Spill thresholds for GROUP BY / ORDER BY. Self-hosted ClickHouse has
        /// no automatic ceiling on either, so without these an aggregation that
        /// outgrows `max_memory_bytes` raises MEMORY_LIMIT_EXCEEDED instead of
        /// degrading to disk. ClickHouse Cloud enables both by default.
        max_bytes_before_external_group_by: u64,
        max_bytes_before_external_sort: u64,
        max_response_bytes: usize,
        max_response_points: usize,
    }

    fn load_fixture() -> Fixture {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("fixtures")
            .join("derived-query-proof.json");
        let text = std::fs::read_to_string(&path)
            .unwrap_or_else(|e| panic!("read fixture {}: {e}", path.display()));
        serde_json::from_str(&text)
            .unwrap_or_else(|e| panic!("parse fixture {}: {e}", path.display()))
    }

    // -----------------------------------------------------------------------
    // Definition model
    // -----------------------------------------------------------------------

    #[derive(Debug, Clone)]
    struct DerivedInput {
        metric_version_id: String,
        aggregation: Aggregation,
        filters: Vec<StoredFilter>,
        mappings: BTreeMap<String, String>,
        missing_policy: String,
        granularity_seconds: u64,
    }

    #[derive(Debug, Clone)]
    struct DerivedDefinition {
        dimensions: Vec<String>,
        driver_slot: usize,
        inputs: Vec<DerivedInput>,
        formula: FormulaNode,
    }

    #[derive(Debug, Clone)]
    enum FormulaNode {
        Input(usize),
        Constant(f64),
        Binary(char, Box<FormulaNode>, Box<FormulaNode>),
    }

    #[derive(Debug, Clone)]
    struct Request {
        from: String,
        to: String,
        bucket_seconds: Option<u64>,
        group_by: Vec<String>,
        filters: Vec<StoredFilter>,
        series_limit: usize,
        point_limit: usize,
        exclude_in_progress: bool,
    }

    struct Compiled {
        sql: String,
        parameters: Vec<(String, String)>,
        physical_scans: usize,
    }

    fn sum_nodes(slots: &[usize]) -> FormulaNode {
        let mut iter = slots.iter().copied();
        let first = iter.next().expect("a formula term needs at least one slot");
        iter.fold(FormulaNode::Input(first), |left, slot| {
            FormulaNode::Binary('+', Box::new(left), Box::new(FormulaNode::Input(slot)))
        })
    }

    /// `100 * sum(numerator) / sum(denominator)`, left-associated so both
    /// harnesses render identical SQL.
    fn proof_formula(numerator: &[usize], denominator: &[usize]) -> FormulaNode {
        FormulaNode::Binary(
            '/',
            Box::new(FormulaNode::Binary(
                '*',
                Box::new(FormulaNode::Constant(100.0)),
                Box::new(sum_nodes(numerator)),
            )),
            Box::new(sum_nodes(denominator)),
        )
    }

    fn definition_from_fixture(
        fixture: &Fixture,
        input_count: usize,
        dimensions: &[String],
    ) -> DerivedDefinition {
        assert!(
            fixture.slots.len() >= input_count,
            "fixture declares {} slots, need {input_count}",
            fixture.slots.len()
        );
        let slots = &fixture.slots[..input_count];
        let driver_slot = slots
            .iter()
            .position(|s| s.driver)
            .expect("the slot prefix contains no driver");
        let formula = fixture
            .formulas
            .get(&input_count.to_string())
            .unwrap_or_else(|| panic!("fixture has no formula for {input_count} inputs"));
        let inputs = slots
            .iter()
            .map(|slot| {
                let source = fixture
                    .sources
                    .get(&slot.source)
                    .unwrap_or_else(|| panic!("unknown fixture source {}", slot.source));
                // A slot's mapping entry is dropped when its dimension is not
                // one of the cell's canonical dimensions, so one slot table
                // serves both a two- and a three-dimension cell.
                let mappings = slot
                    .mappings
                    .iter()
                    .filter(|(dimension, _)| dimensions.contains(dimension))
                    .map(|(d, l)| (d.clone(), l.clone()))
                    .collect();
                DerivedInput {
                    metric_version_id: source.metric_version_id.clone(),
                    aggregation: aggregation_from_json(&slot.aggregation),
                    filters: slot.filters.clone(),
                    mappings,
                    missing_policy: slot.missing_policy.clone(),
                    granularity_seconds: source.granularity_seconds,
                }
            })
            .collect();
        let aliases: HashSet<&str> = slots.iter().map(|s| s.alias.as_str()).collect();
        assert_eq!(aliases.len(), input_count, "input aliases must be unique");
        let definition = DerivedDefinition {
            dimensions: fixture
                .dimensions
                .iter()
                .filter(|d| dimensions.contains(d))
                .cloned()
                .collect(),
            driver_slot,
            inputs,
            formula: proof_formula(&formula.numerator_slots, &formula.denominator_slots),
        };
        let driver = &definition.inputs[definition.driver_slot];
        for dimension in &definition.dimensions {
            assert!(
                driver.mappings.contains_key(dimension),
                "the driver must own every canonical dimension; {dimension} is unmapped"
            );
        }
        definition
    }

    // -----------------------------------------------------------------------
    // Time alignment
    // -----------------------------------------------------------------------

    fn gcd(a: u64, b: u64) -> u64 {
        let (mut x, mut y) = (a, b);
        while y != 0 {
            let t = y;
            y = x % y;
            x = t;
        }
        x
    }

    fn lcm(a: u64, b: u64) -> u64 {
        assert!(a > 0 && b > 0, "granularity must be positive");
        a / gcd(a, b) * b
    }

    fn resolve_bucket_seconds(definition: &DerivedDefinition, request: &Request) -> u64 {
        let minimum = definition
            .inputs
            .iter()
            .fold(1, |acc, input| lcm(acc, input.granularity_seconds));
        let Some(requested) = request.bucket_seconds else {
            return minimum;
        };
        assert!(requested > 0, "bucketSeconds must be a positive integer");
        assert!(
            requested >= minimum,
            "bucketSeconds {requested} is finer than the {minimum}s minimum derived granularity"
        );
        assert!(
            requested % minimum == 0,
            "bucketSeconds {requested} is not an exact multiple of the {minimum}s minimum"
        );
        requested
    }

    // -----------------------------------------------------------------------
    // Parameter binding
    // -----------------------------------------------------------------------

    struct Bag {
        values: Vec<(String, String)>,
        next: usize,
    }

    impl Bag {
        fn new() -> Self {
            Self {
                values: Vec::new(),
                next: 0,
            }
        }

        fn bind(&mut self, value: &str) -> String {
            let name = format!("p{}", self.next);
            self.next += 1;
            self.values.push((name.clone(), value.to_owned()));
            name
        }

        fn bind_string_array(&mut self, values: &[String]) -> String {
            let name = format!("p{}", self.next);
            self.next += 1;
            let joined = values
                .iter()
                .map(|v| format!("'{}'", v.replace('\\', "\\\\").replace('\'', "\\'")))
                .collect::<Vec<_>>()
                .join(",");
            self.values.push((name.clone(), format!("[{joined}]")));
            name
        }
    }

    // -----------------------------------------------------------------------
    // Predicates, join keys, formulas
    // -----------------------------------------------------------------------

    fn label_predicate(bag: &mut Bag, source_label: &str, op: &str, values: &[String]) -> String {
        let label_param = bag.bind(source_label);
        let values_param = bag.bind_string_array(values);
        let label = format!("{{{label_param}:String}}");
        let list = format!("{{{values_param}:Array(String)}}");
        match op {
            "in" => format!("(mapContains(labels, {label}) AND has({list}, labels[{label}]))"),
            "not_in" => {
                format!("(NOT mapContains(labels, {label}) OR NOT has({list}, labels[{label}]))")
            }
            "not_like" => format!(
                "(NOT mapContains(labels, {label}) OR NOT arrayExists((p) -> labels[{label}] LIKE p, {list}))"
            ),
            other => panic!("unsupported stored filter operator {other}"),
        }
    }

    /// One input's pre-rollup predicates: its stored filters, plus every
    /// canonical request filter on a dimension it actually owns. A broadcaster
    /// owns no key for that dimension and is deliberately not filtered.
    fn input_predicates(bag: &mut Bag, input: &DerivedInput, request: &Request) -> Vec<String> {
        let mut predicates = Vec::new();
        for filter in &input.filters {
            predicates.push(label_predicate(
                bag,
                &filter.label,
                &filter.op,
                &filter.values,
            ));
        }
        for filter in &request.filters {
            let Some(source_label) = input.mappings.get(&filter.label) else {
                continue;
            };
            let source_label = source_label.clone();
            predicates.push(label_predicate(
                bag,
                &source_label,
                &filter.op,
                &filter.values,
            ));
        }
        predicates
    }

    /// Collision-free canonical join key: each value is length-prefixed, so no
    /// concatenation of a different value sequence produces the same bytes.
    fn encode_join_key(values: &[String]) -> String {
        values
            .iter()
            .map(|v| format!("{}:{v}", v.chars().count()))
            .collect::<Vec<_>>()
            .join("")
    }

    fn join_key_sql_from_labels(source_labels: &[String]) -> String {
        if source_labels.is_empty() {
            return "''".to_owned();
        }
        let parts = source_labels
            .iter()
            .map(|label| format!("toString(length(labels[{label}])), ':', labels[{label}]"))
            .collect::<Vec<_>>()
            .join(", ");
        format!("concat({parts})")
    }

    fn join_key_sql_from_array(array_expression: &str, indexes: &[usize]) -> String {
        if indexes.is_empty() {
            return "''".to_owned();
        }
        let parts = indexes
            .iter()
            .map(|i| {
                let at = i + 1;
                format!("toString(length({array_expression}[{at}])), ':', {array_expression}[{at}]")
            })
            .collect::<Vec<_>>()
            .join(", ");
        format!("concat({parts})")
    }

    fn active_dimensions(definition: &DerivedDefinition, request: &Request) -> Vec<String> {
        definition
            .dimensions
            .iter()
            .filter(|d| request.group_by.contains(d))
            .cloned()
            .collect()
    }

    fn mapped_dimension_indexes(input: &DerivedInput, active: &[String]) -> Vec<usize> {
        active
            .iter()
            .enumerate()
            .filter(|(_, dimension)| input.mappings.contains_key(*dimension))
            .map(|(index, _)| index)
            .collect()
    }

    fn compile_formula(node: &FormulaNode, value_ref: &dyn Fn(usize) -> String) -> String {
        match node {
            FormulaNode::Input(slot) => value_ref(*slot),
            FormulaNode::Constant(value) => format!("CAST({}, 'Float64')", js_number(*value)),
            FormulaNode::Binary(op, left, right) => {
                let left = compile_formula(left, value_ref);
                let right = compile_formula(right, value_ref);
                if *op == '/' {
                    // Safe division by contract: a zero or missing denominator
                    // yields NULL, never Infinity, NaN, or a fabricated zero.
                    format!("(({left}) / nullIf(({right}), 0))")
                } else {
                    format!("(({left}) {op} ({right}))")
                }
            }
        }
    }

    fn aggregate_expression(aggregation: &Aggregation) -> String {
        match aggregation {
            Aggregation::Percentile { level } => {
                assert!(
                    level.is_finite() && *level > 0.0 && *level < 1.0,
                    "a percentile input needs one finite level strictly between 0 and 1"
                );
                format!(
                    "arrayElement(quantilesDDMerge({}, {})(num_quantiles), 1)",
                    js_number(PERCENTILE_RELATIVE_ACCURACY),
                    js_number(*level)
                )
            }
            Aggregation::Scalar(name) => {
                let target = format!("agg_{name}");
                SHARED_SCAN_AGGREGATE_COLUMNS
                    .iter()
                    .find(|(column, _)| *column == target)
                    .unwrap_or_else(|| panic!("unsupported aggregation {name}"))
                    .1
                    .to_owned()
            }
        }
    }

    fn selected_column(
        input: &DerivedInput,
        slot: usize,
        extra: &mut Vec<(String, String)>,
    ) -> String {
        match &input.aggregation {
            // Every branch is coerced to Float64 so the selector's type is
            // fixed rather than inferred; countMerge is UInt64 and would
            // otherwise widen the result to a Variant.
            Aggregation::Scalar(name) => format!("toFloat64(agg_{name})"),
            Aggregation::Percentile { .. } => {
                let name = format!("agg_percentile_{slot}");
                extra.push((name.clone(), aggregate_expression(&input.aggregation)));
                format!("toFloat64({name})")
            }
        }
    }

    /// The shared scan materialises every allowlisted scalar once per group,
    /// then picks the configured one per slot. `slot` is generated by
    /// `arrayFilter` over `range(N)`, so the last input is the exhaustive
    /// `else` branch: there is no unreachable fallback value to invent.
    fn shared_scan_selected(inputs: &[DerivedInput]) -> (Vec<(String, String)>, String) {
        let mut extra: Vec<(String, String)> = Vec::new();
        let mut branches: Vec<String> = Vec::new();
        let last = inputs.len() - 1;
        for (slot, input) in inputs.iter().enumerate().take(last) {
            let column = selected_column(input, slot, &mut extra);
            branches.push(format!("slot = {slot}, {column}"));
        }
        branches.push(selected_column(&inputs[last], last, &mut extra));
        (extra, format!("multiIf({})", branches.join(", ")))
    }

    // -----------------------------------------------------------------------
    // Shared prologue
    // -----------------------------------------------------------------------

    struct Prepared {
        bag: Bag,
        bucket_seconds: u64,
        active: Vec<String>,
        tenant_param: String,
        from_param: String,
        to_param: String,
    }

    fn prepare(definition: &DerivedDefinition, request: &Request) -> Prepared {
        let bucket_seconds = resolve_bucket_seconds(definition, request);
        let mut bag = Bag::new();
        let tenant_param = bag.bind(TENANT_ID);
        // ClickHouse's DateTime64 parameter parser rejects the ISO `T`/`Z` form.
        let from_param = bag.bind(&clickhouse_timestamp(&request.from));
        let to_param = bag.bind(&clickhouse_timestamp(&request.to));
        Prepared {
            bag,
            bucket_seconds,
            active: active_dimensions(definition, request),
            tenant_param,
            from_param,
            to_param,
        }
    }

    fn clickhouse_timestamp(iso: &str) -> String {
        iso.replacen('T', " ", 1)
            .strip_suffix('Z')
            .map_or_else(|| iso.replacen('T', " ", 1), str::to_owned)
    }

    fn time_range_sql(p: &Prepared) -> String {
        format!(
            "bucket_ts >= {{{}:DateTime64(3, 'UTC')}} AND bucket_ts < {{{}:DateTime64(3, 'UTC')}}",
            p.from_param, p.to_param
        )
    }

    /// Every duration bucket shares the Unix epoch as its alignment origin, so
    /// the query range can never shift one input's windows relative to another.
    fn output_bucket_sql(bucket_seconds: u64) -> String {
        format!("toStartOfInterval(bucket_ts, INTERVAL {bucket_seconds} SECOND, 'UTC')")
    }

    fn exclude_in_progress_sql(
        request: &Request,
        bucket_seconds: u64,
        bucket_column: &str,
        to_param: &str,
    ) -> String {
        if !request.exclude_in_progress {
            return String::new();
        }
        format!(
            " AND {bucket_column} + INTERVAL {bucket_seconds} SECOND <= {{{to_param}:DateTime64(3, 'UTC')}}"
        )
    }

    // -----------------------------------------------------------------------
    // Candidate 1 — per-input subqueries
    // -----------------------------------------------------------------------

    fn build_per_input_subquery_query(
        definition: &DerivedDefinition,
        request: &Request,
    ) -> Compiled {
        let mut p = prepare(definition, request);
        let mut ctes: Vec<String> = Vec::new();
        for (slot, input) in definition.inputs.iter().enumerate() {
            let metric_param = p.bag.bind(&input.metric_version_id);
            let indexes = mapped_dimension_indexes(input, &p.active);
            let mut dimension_columns: Vec<String> = Vec::new();
            for &i in &indexes {
                let source_label = input.mappings[&p.active[i]].clone();
                let label_param = p.bag.bind(&source_label);
                dimension_columns.push(format!("labels[{{{label_param}:String}}] AS d_{i}"));
            }
            let predicates = input_predicates(&mut p.bag, input, request);
            let mut group_columns = vec!["output_bucket".to_owned()];
            group_columns.extend(indexes.iter().map(|i| format!("d_{i}")));

            let mut cte = format!(
                "input_{slot} AS (\n  SELECT\n    {} AS output_bucket,\n",
                output_bucket_sql(p.bucket_seconds)
            );
            if !dimension_columns.is_empty() {
                cte.push_str(&format!("    {},\n", dimension_columns.join(",\n    ")));
            }
            cte.push_str(&format!(
                "    {} AS value\n  FROM metrics\n  PREWHERE tenant_id = {{{}:String}} AND metric_id = {{{metric_param}:UUID}}\n  WHERE {}",
                aggregate_expression(&input.aggregation),
                p.tenant_param,
                time_range_sql(&p)
            ));
            if !predicates.is_empty() {
                cte.push_str(&format!("\n    AND {}", predicates.join("\n    AND ")));
            }
            cte.push_str(&format!("\n  GROUP BY {}\n)", group_columns.join(", ")));
            ctes.push(cte);
        }

        let driver = &definition.inputs[definition.driver_slot];
        let driver_indexes = mapped_dimension_indexes(driver, &p.active);
        let mut joins: Vec<String> = Vec::new();
        for (slot, input) in definition.inputs.iter().enumerate() {
            if slot == definition.driver_slot {
                continue;
            }
            let mut conditions = vec![format!("driver.output_bucket = input_{slot}.output_bucket")];
            for i in mapped_dimension_indexes(input, &p.active) {
                conditions.push(format!("driver.d_{i} = input_{slot}.d_{i}"));
            }
            joins.push(format!(
                "LEFT JOIN input_{slot} ON {}",
                conditions.join(" AND ")
            ));
        }

        let driver_slot = definition.driver_slot;
        let inputs = definition.inputs.clone();
        // join_use_nulls = 1 makes an unmatched row NULL rather than a Float64
        // zero, which is the only way "absent" stays distinguishable from a
        // real zero.
        let value_ref = move |slot: usize| -> String {
            if slot == driver_slot {
                return "driver.value".to_owned();
            }
            if inputs[slot].missing_policy == "zero" {
                format!("ifNull(input_{slot}.value, 0)")
            } else {
                format!("input_{slot}.value")
            }
        };

        let labels_column = if driver_indexes.is_empty() {
            "map()".to_owned()
        } else {
            format!(
                "map({})",
                driver_indexes
                    .iter()
                    .map(|i| format!("'{}', driver.d_{i}", p.active[*i]))
                    .collect::<Vec<_>>()
                    .join(", ")
            )
        };

        let mut sql = format!("WITH\n{}\n", ctes.join(",\n"));
        sql.push_str("SELECT\n");
        sql.push_str(
            "  formatDateTime(driver.output_bucket, '%Y-%m-%dT%H:%i:%SZ', 'UTC') AS bucket,\n",
        );
        sql.push_str(&format!("  {labels_column} AS labels,\n"));
        sql.push_str(&format!(
            "  {} AS value\n",
            compile_formula(&definition.formula, &value_ref)
        ));
        sql.push_str(&format!("FROM input_{driver_slot} AS driver\n"));
        if !joins.is_empty() {
            sql.push_str(&format!("{}\n", joins.join("\n")));
        }
        sql.push_str("WHERE isFinite(value)");
        sql.push_str(&exclude_in_progress_sql(
            request,
            p.bucket_seconds,
            "driver.output_bucket",
            &p.to_param,
        ));
        sql.push('\n');
        sql.push_str("ORDER BY bucket ASC, labels ASC\n");
        sql.push_str(&format!("LIMIT {}\n", request.point_limit + 1));
        sql.push_str("FORMAT JSONEachRow");

        Compiled {
            sql,
            parameters: p.bag.values,
            physical_scans: definition.inputs.len(),
        }
    }

    // -----------------------------------------------------------------------
    // Candidate 2 — one shared physical scan
    // -----------------------------------------------------------------------

    fn build_shared_scan_query(definition: &DerivedDefinition, request: &Request) -> Compiled {
        let mut p = prepare(definition, request);

        // Slot membership: one ARRAY JOIN over range(N) keeps exactly one
        // physical scan while still letting each slot own an independent metric
        // id and filter set. A source row qualifying for several slots is
        // expanded once per slot, which is what makes reusing one base metric
        // in two inputs work.
        let mut slot_predicates: Vec<String> = Vec::new();
        let mut metric_params: Vec<String> = Vec::new();
        for (slot, input) in definition.inputs.iter().enumerate() {
            let metric_param = p.bag.bind(&input.metric_version_id);
            metric_params.push(format!("{{{metric_param}:UUID}}"));
            let mut predicates = vec![format!("metric_id = {{{metric_param}:UUID}}")];
            predicates.extend(input_predicates(&mut p.bag, input, request));
            slot_predicates.push(format!("(s = {slot} AND {})", predicates.join(" AND ")));
        }

        let mut key_branches: Vec<String> = Vec::new();
        let mut dims_branches: Vec<String> = Vec::new();
        for (slot, input) in definition.inputs.iter().enumerate() {
            let indexes = mapped_dimension_indexes(input, &p.active);
            let mut label_params: Vec<String> = Vec::new();
            for &i in &indexes {
                let source_label = input.mappings[&p.active[i]].clone();
                label_params.push(format!("{{{}:String}}", p.bag.bind(&source_label)));
            }
            key_branches.push(format!(
                "slot = {slot}, {}",
                join_key_sql_from_labels(&label_params)
            ));
            if slot == definition.driver_slot {
                let mut driver_label_params: Vec<String> = Vec::new();
                for &i in &indexes {
                    let source_label = input.mappings[&p.active[i]].clone();
                    driver_label_params
                        .push(format!("labels[{{{}:String}}]", p.bag.bind(&source_label)));
                }
                let dims = if driver_label_params.is_empty() {
                    "CAST([], 'Array(String)')".to_owned()
                } else {
                    format!("[{}]", driver_label_params.join(", "))
                };
                dims_branches.push(format!("slot = {slot}, {dims}"));
            }
        }

        let (extra_columns, selector) = shared_scan_selected(&definition.inputs);
        let mut aggregate_columns: Vec<(String, String)> = SHARED_SCAN_AGGREGATE_COLUMNS
            .iter()
            .map(|(name, expression)| ((*name).to_owned(), (*expression).to_owned()))
            .collect();
        aggregate_columns.extend(extra_columns);

        let mut unique_metric_params: Vec<String> = Vec::new();
        for param in &metric_params {
            if !unique_metric_params.contains(param) {
                unique_metric_params.push(param.clone());
            }
        }

        let mut scan = String::from("scan AS (\n  SELECT\n    slot,\n");
        scan.push_str(&format!(
            "    {} AS output_bucket,\n",
            output_bucket_sql(p.bucket_seconds)
        ));
        scan.push_str(&format!(
            "    multiIf({}, '') AS join_key,\n",
            key_branches.join(", ")
        ));
        scan.push_str(&format!(
            "    multiIf({}, CAST([], 'Array(String)')) AS dim_values,\n",
            dims_branches.join(", ")
        ));
        scan.push_str(
            &aggregate_columns
                .iter()
                .map(|(name, expression)| format!("    {expression} AS {name}"))
                .collect::<Vec<_>>()
                .join(",\n"),
        );
        scan.push_str("\n  FROM metrics\n");
        scan.push_str(&format!(
            "  ARRAY JOIN arrayFilter(s ->\n      {},\n    range({})) AS slot\n",
            slot_predicates.join("\n      OR "),
            definition.inputs.len()
        ));
        scan.push_str(&format!(
            "  PREWHERE tenant_id = {{{}:String}} AND metric_id IN ({})\n",
            p.tenant_param,
            unique_metric_params.join(", ")
        ));
        scan.push_str(&format!("  WHERE {}\n", time_range_sql(&p)));
        scan.push_str("  GROUP BY slot, output_bucket, join_key, dim_values\n)");

        // One outer bucket grouping consumes the scan exactly once: the driver's
        // (dimensions, value) pairs become the final row set, and every
        // non-driver becomes a Map from its canonical join key to its value.
        // mapContains is what separates "absent" from a genuine numeric zero.
        let mut map_columns: Vec<String> = Vec::new();
        for slot in 0..definition.inputs.len() {
            if slot == definition.driver_slot {
                continue;
            }
            map_columns.push(format!(
                "    CAST((groupArrayIf(join_key, slot = {slot}), groupArrayIf({selector}, slot = {slot})), 'Map(String, Float64)') AS m_{slot}"
            ));
        }

        let mut grouped = String::from("grouped AS (\n  SELECT\n    output_bucket,\n");
        grouped.push_str(&format!(
            "    groupArrayIf(tuple(dim_values, {selector}), slot = {}) AS driver_rows",
            definition.driver_slot
        ));
        if !map_columns.is_empty() {
            grouped.push_str(&format!(",\n{}", map_columns.join(",\n")));
        }
        grouped.push_str("\n  FROM scan\n  GROUP BY output_bucket\n)");

        let driver = &definition.inputs[definition.driver_slot];
        let driver_indexes = mapped_dimension_indexes(driver, &p.active);
        let mut key_expressions: Vec<String> = Vec::new();
        for (slot, input) in definition.inputs.iter().enumerate() {
            if slot == definition.driver_slot {
                continue;
            }
            // Positions of this input's mapped dimensions inside the driver's
            // dimension array.
            let driver_positions: Vec<usize> = mapped_dimension_indexes(input, &p.active)
                .iter()
                .map(|i| {
                    driver_indexes
                        .iter()
                        .position(|d| d == i)
                        .expect("the driver owns every canonical dimension")
                })
                .collect();
            key_expressions.push(format!(
                "  {} AS k_{slot}",
                join_key_sql_from_array("driver_row.1", &driver_positions)
            ));
        }

        let mut value_columns: Vec<String> = Vec::new();
        for (slot, input) in definition.inputs.iter().enumerate() {
            if slot == definition.driver_slot {
                continue;
            }
            value_columns.push(if input.missing_policy == "zero" {
                format!(
                    "  if(mapContains(m_{slot}, k_{slot}), m_{slot}[k_{slot}], 0) AS v_{slot}"
                )
            } else {
                format!(
                    "  if(mapContains(m_{slot}, k_{slot}), toNullable(m_{slot}[k_{slot}]), CAST(NULL, 'Nullable(Float64)')) AS v_{slot}"
                )
            });
        }

        let driver_slot = definition.driver_slot;
        let value_ref = move |slot: usize| -> String {
            if slot == driver_slot {
                "driver_row.2".to_owned()
            } else {
                format!("v_{slot}")
            }
        };

        let labels_column = if driver_indexes.is_empty() {
            "map()".to_owned()
        } else {
            format!(
                "map({})",
                driver_indexes
                    .iter()
                    .enumerate()
                    .map(|(position, i)| {
                        format!("'{}', driver_row.1[{}]", p.active[*i], position + 1)
                    })
                    .collect::<Vec<_>>()
                    .join(", ")
            )
        };

        let mut projection_columns = key_expressions;
        projection_columns.extend(value_columns);

        let mut sql = format!("WITH\n{scan},\n{grouped}\n");
        sql.push_str("SELECT\n");
        sql.push_str("  formatDateTime(output_bucket, '%Y-%m-%dT%H:%i:%SZ', 'UTC') AS bucket,\n");
        sql.push_str(&format!("  {labels_column} AS labels,\n"));
        sql.push_str(&format!(
            "  {} AS value\n",
            compile_formula(&definition.formula, &value_ref)
        ));
        sql.push_str("FROM (\n  SELECT\n  output_bucket,\n  driver_row");
        if !projection_columns.is_empty() {
            sql.push_str(&format!(",\n{}", projection_columns.join(",\n")));
        }
        sql.push_str("\n  FROM grouped\n  ARRAY JOIN driver_rows AS driver_row\n)\n");
        sql.push_str("WHERE isFinite(value)");
        sql.push_str(&exclude_in_progress_sql(
            request,
            p.bucket_seconds,
            "output_bucket",
            &p.to_param,
        ));
        sql.push('\n');
        sql.push_str("ORDER BY bucket ASC, labels ASC\n");
        sql.push_str(&format!("LIMIT {}\n", request.point_limit + 1));
        sql.push_str("FORMAT JSONEachRow");

        Compiled {
            sql,
            parameters: p.bag.values,
            physical_scans: 1,
        }
    }

    fn build_candidate_query(
        candidate: &str,
        definition: &DerivedDefinition,
        request: &Request,
    ) -> Compiled {
        if candidate == "shared-scan" {
            build_shared_scan_query(definition, request)
        } else {
            build_per_input_subquery_query(definition, request)
        }
    }

    // -----------------------------------------------------------------------
    // Evidence SQL
    // -----------------------------------------------------------------------

    fn build_row_bounds_query(definition: &DerivedDefinition, request: &Request) -> Compiled {
        let mut p = prepare(definition, request);
        let mut selects: Vec<String> = Vec::new();
        for (slot, input) in definition.inputs.iter().enumerate() {
            let metric_param = p.bag.bind(&input.metric_version_id);
            let indexes = mapped_dimension_indexes(input, &p.active);
            let mut label_params: Vec<String> = Vec::new();
            for &i in &indexes {
                let source_label = input.mappings[&p.active[i]].clone();
                label_params.push(format!("{{{}:String}}", p.bag.bind(&source_label)));
            }
            let predicates = input_predicates(&mut p.bag, input, request);
            let mut select = format!(
                "SELECT {slot} AS slot, count() AS group_rows, uniqExact(tuple(output_bucket, join_key)) AS distinct_keys FROM (\n  SELECT {} AS output_bucket, {} AS join_key\n  FROM metrics\n  PREWHERE tenant_id = {{{}:String}} AND metric_id = {{{metric_param}:UUID}}\n  WHERE {}",
                output_bucket_sql(p.bucket_seconds),
                join_key_sql_from_labels(&label_params),
                p.tenant_param,
                time_range_sql(&p)
            );
            if !predicates.is_empty() {
                select.push_str(&format!("\n    AND {}", predicates.join("\n    AND ")));
            }
            select.push_str("\n  GROUP BY output_bucket, join_key\n)");
            selects.push(select);
        }
        Compiled {
            sql: format!(
                "{}\nORDER BY slot ASC\nFORMAT JSONEachRow",
                selects.join("\nUNION ALL\n")
            ),
            parameters: p.bag.values,
            physical_scans: definition.inputs.len(),
        }
    }

    fn build_driver_key_set_query(definition: &DerivedDefinition, request: &Request) -> Compiled {
        let mut p = prepare(definition, request);
        let driver = definition.inputs[definition.driver_slot].clone();
        let metric_param = p.bag.bind(&driver.metric_version_id);
        let indexes = mapped_dimension_indexes(&driver, &p.active);
        let mut label_params: Vec<String> = Vec::new();
        for &i in &indexes {
            let source_label = driver.mappings[&p.active[i]].clone();
            label_params.push(format!("{{{}:String}}", p.bag.bind(&source_label)));
        }
        let predicates = input_predicates(&mut p.bag, &driver, request);
        let mut sql = format!(
            "SELECT formatDateTime(output_bucket, '%Y-%m-%dT%H:%i:%SZ', 'UTC') AS bucket, join_key FROM (\n  SELECT {} AS output_bucket, {} AS join_key\n  FROM metrics\n  PREWHERE tenant_id = {{{}:String}} AND metric_id = {{{metric_param}:UUID}}\n  WHERE {}",
            output_bucket_sql(p.bucket_seconds),
            join_key_sql_from_labels(&label_params),
            p.tenant_param,
            time_range_sql(&p)
        );
        if !predicates.is_empty() {
            sql.push_str(&format!("\n    AND {}", predicates.join("\n    AND ")));
        }
        sql.push_str("\n  GROUP BY output_bucket, join_key\n)\nORDER BY bucket ASC, join_key ASC\nFORMAT JSONEachRow");
        Compiled {
            sql,
            parameters: p.bag.values,
            physical_scans: 1,
        }
    }

    fn build_baseline_read_rows_query(
        definition: &DerivedDefinition,
        request: &Request,
    ) -> Compiled {
        let mut p = prepare(definition, request);
        let mut metric_params: Vec<String> = Vec::new();
        for input in &definition.inputs {
            let param = format!("{{{}:UUID}}", p.bag.bind(&input.metric_version_id));
            if !metric_params.contains(&param) {
                metric_params.push(param);
            }
        }
        let sql = format!(
            "SELECT count() AS baseline_rows\nFROM metrics\nPREWHERE tenant_id = {{{}:String}} AND metric_id IN ({})\nWHERE {}\nFORMAT JSONEachRow",
            p.tenant_param,
            metric_params.join(", "),
            time_range_sql(&p)
        );
        Compiled {
            sql,
            parameters: p.bag.values,
            physical_scans: 1,
        }
    }

    // -----------------------------------------------------------------------
    // Result parsing, hashing, response serialization
    // -----------------------------------------------------------------------

    #[derive(Debug, Clone)]
    struct ResultRow {
        bucket: String,
        labels: BTreeMap<String, String>,
        value: f64,
    }

    fn parse_rows(body: &str) -> Vec<ResultRow> {
        body.lines()
            .filter(|line| !line.trim().is_empty())
            .map(|line| {
                let value: serde_json::Value = serde_json::from_str(line)
                    .unwrap_or_else(|e| panic!("candidate row is not JSON ({e}): {line}"));
                let labels = value
                    .get("labels")
                    .and_then(serde_json::Value::as_object)
                    .unwrap_or_else(|| panic!("candidate row has no labels object: {line}"))
                    .iter()
                    .map(|(k, v)| {
                        (
                            k.clone(),
                            v.as_str()
                                .unwrap_or_else(|| panic!("label {k} is not a string"))
                                .to_owned(),
                        )
                    })
                    .collect();
                ResultRow {
                    bucket: value
                        .get("bucket")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or_else(|| panic!("candidate row has no bucket: {line}"))
                        .to_owned(),
                    labels,
                    value: json_f64(value.get("value"), "value"),
                }
            })
            .collect()
    }

    fn json_u64(value: Option<&serde_json::Value>, field: &str) -> u64 {
        let value = value.unwrap_or_else(|| panic!("evidence row has no {field}"));
        if let Some(n) = value.as_u64() {
            return n;
        }
        if let Some(s) = value.as_str() {
            return s
                .parse()
                .unwrap_or_else(|_| panic!("{field} is not an integer: {s}"));
        }
        panic!("{field} is not an integer: {value}");
    }

    fn json_f64(value: Option<&serde_json::Value>, field: &str) -> f64 {
        let value = value.unwrap_or_else(|| panic!("row has no {field}"));
        if let Some(n) = value.as_f64() {
            return n;
        }
        if let Some(s) = value.as_str() {
            return s
                .parse()
                .unwrap_or_else(|_| panic!("{field} is not a number: {s}"));
        }
        panic!("{field} is not a number: {value}");
    }

    /// Cross-harness result hash. The value is rendered at FIXED nine-decimal
    /// precision — `format!("{:.9}")` here, `toFixed(9)` in TypeScript — because
    /// shortest-round-trip rendering risks a silent JS/Rust divergence that
    /// would look like a semantic disagreement.
    fn result_hash(rows: &[ResultRow]) -> String {
        let mut hasher = Sha256::new();
        for row in rows {
            let labels = row
                .labels
                .iter()
                .map(|(k, v)| format!("{k}={v}"))
                .collect::<Vec<_>>()
                .join(",");
            hasher.update(format!("{}|{labels}|{:.9}\n", row.bucket, row.value).as_bytes());
        }
        format!("{:x}", hasher.finalize())
    }

    /// `String(Number)` semantics, for the SQL literals the TypeScript module
    /// renders with template interpolation.
    fn js_number(value: f64) -> String {
        if value == 0.0 {
            return "0".to_owned();
        }
        let magnitude = value.abs();
        // JavaScript switches Number->String to exponent form outside this band.
        if !(1e-6..1e21).contains(&magnitude) {
            let rendered = format!("{value:e}");
            return match rendered.split_once('e') {
                Some((mantissa, exponent)) if !exponent.starts_with('-') => {
                    format!("{mantissa}e+{exponent}")
                }
                _ => rendered,
            };
        }
        format!("{value}")
    }

    fn json_escape(value: &str) -> String {
        let mut out = String::with_capacity(value.len());
        for ch in value.chars() {
            match ch {
                '"' => out.push_str("\\\""),
                '\\' => out.push_str("\\\\"),
                '\n' => out.push_str("\\n"),
                '\r' => out.push_str("\\r"),
                '\t' => out.push_str("\\t"),
                c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
                c => out.push(c),
            }
        }
        out
    }

    struct SerializedResponse {
        bytes: usize,
        points: usize,
        series: usize,
        failures: Vec<String>,
    }

    /// The Approach 1.3 generic envelope, byte-for-byte as
    /// `serializeDerivedResponse` + `JSON.stringify` renders it.
    fn serialize_response(request: &Request, rows: &[ResultRow]) -> SerializedResponse {
        let mut failures: Vec<String> = Vec::new();
        if rows.len() > request.point_limit {
            failures.push("point_limit: result exceeds the requested point limit".to_owned());
        }
        let mut order: Vec<String> = Vec::new();
        let mut by_key: BTreeMap<String, Vec<&ResultRow>> = BTreeMap::new();
        for row in rows {
            let key = encode_join_key(
                &row.labels
                    .iter()
                    .flat_map(|(k, v)| [k.clone(), v.clone()])
                    .collect::<Vec<_>>(),
            );
            if !by_key.contains_key(&key) {
                if order.len() >= request.series_limit {
                    failures
                        .push("series_limit: result exceeds the requested series limit".to_owned());
                }
                order.push(key.clone());
            }
            by_key.entry(key).or_default().push(row);
        }

        let mut series: Vec<(String, String)> = Vec::new();
        let mut points = 0usize;
        for key in &order {
            let series_rows = &by_key[key];
            let labels_json = format!(
                "{{{}}}",
                series_rows[0]
                    .labels
                    .iter()
                    .map(|(k, v)| format!("\"{}\":\"{}\"", json_escape(k), json_escape(v)))
                    .collect::<Vec<_>>()
                    .join(",")
            );
            let points_json = series_rows
                .iter()
                .map(|row| {
                    format!(
                        "{{\"bucket\":\"{}\",\"value\":{}}}",
                        json_escape(&row.bucket),
                        js_number(row.value)
                    )
                })
                .collect::<Vec<_>>()
                .join(",");
            points += series_rows.len();
            series.push((
                labels_json.clone(),
                format!(
                    "{{\"sourceVersionId\":\"{PROOF_DERIVED_VERSION_ID}\",\"version\":{PROOF_DERIVED_VERSION},\"measurement\":{{\"kind\":\"derived\"}},\"labels\":{labels_json},\"points\":[{points_json}]}}"
                ),
            ));
        }
        series.sort_by(|a, b| a.0.cmp(&b.0));

        let envelope = format!(
            "{{\"apiVersion\":\"v1\",\"source\":{{\"kind\":\"derived_metric\",\"definitionId\":\"{PROOF_DEFINITION_ID}\"}},\"from\":\"{}\",\"to\":\"{}\",\"series\":[{}]}}",
            json_escape(&request.from),
            json_escape(&request.to),
            series
                .iter()
                .map(|(_, json)| json.as_str())
                .collect::<Vec<_>>()
                .join(",")
        );
        SerializedResponse {
            bytes: envelope.len(),
            points,
            series: series.len(),
            failures,
        }
    }

    // -----------------------------------------------------------------------
    // ClickHouse client (typed parameters need query-string binding, which the
    // testkit handle does not expose)
    // -----------------------------------------------------------------------

    struct Client {
        http: reqwest::Client,
        url: String,
        user: String,
        password: String,
        database: String,
    }

    impl Client {
        fn new(db: &TestDatabase) -> Self {
            let settings = db.settings();
            Self {
                http: reqwest::Client::builder()
                    .timeout(Duration::from_secs(3_600))
                    .build()
                    .expect("build the derived-proof HTTP client"),
                url: settings.url.clone(),
                user: settings.user.clone(),
                password: settings.password.clone(),
                database: db.name().to_owned(),
            }
        }

        async fn run(
            &self,
            compiled: &Compiled,
            settings: &[(String, String)],
        ) -> Result<String, String> {
            let mut query: Vec<(String, String)> =
                vec![("database".to_owned(), self.database.clone())];
            query.extend(settings.iter().cloned());
            for (name, value) in &compiled.parameters {
                query.push((format!("param_{name}"), value.clone()));
            }
            let response = self
                .http
                .post(&self.url)
                .basic_auth(&self.user, Some(&self.password))
                .query(&query)
                .body(compiled.sql.clone())
                .send()
                .await
                .map_err(|e| format!("transport error: {e}"))?;
            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            if status.is_success() {
                Ok(body)
            } else {
                Err(body.trim().to_owned())
            }
        }
    }

    /// Override the measured memory ceiling with `BAYOU_DERIVED_MAX_MEMORY_BYTES`.
    ///
    /// The production 256-MiB bound is an application setting, not a property of
    /// the host, so "does this cell fit?" and "how much does this cell actually
    /// need?" are different questions. Raising the ceiling answers the second
    /// one, which is what a decision about the bound requires. Any run that uses
    /// the override records the effective value in its evidence.
    fn effective_max_memory_bytes(measurement: &MeasurementConfig) -> u64 {
        std::env::var("BAYOU_DERIVED_MAX_MEMORY_BYTES")
            .ok()
            .and_then(|raw| raw.parse::<u64>().ok())
            .unwrap_or(measurement.max_memory_bytes)
    }

    /// Override the measured time bound with `BAYOU_DERIVED_MAX_EXECUTION_SECONDS`.
    /// Same reasoning as the memory override: "does this fit in 10 s on this
    /// host?" and "how long does this actually take?" are different questions,
    /// and only the second one transfers to other hardware.
    fn effective_max_execution_seconds(measurement: &MeasurementConfig) -> u64 {
        std::env::var("BAYOU_DERIVED_MAX_EXECUTION_SECONDS")
            .ok()
            .and_then(|raw| raw.parse::<u64>().ok())
            .unwrap_or(measurement.max_execution_seconds)
    }

    fn query_settings(measurement: &MeasurementConfig, comment: &str) -> Vec<(String, String)> {
        vec![
            (
                "max_execution_time".to_owned(),
                effective_max_execution_seconds(measurement).to_string(),
            ),
            (
                "max_memory_usage".to_owned(),
                effective_max_memory_bytes(measurement).to_string(),
            ),
            // Without these, self-hosted ClickHouse gives GROUP BY and ORDER BY
            // no memory ceiling of their own: an aggregation that outgrows
            // `max_memory_usage` raises MEMORY_LIMIT_EXCEEDED rather than
            // spilling. Cloud enables both by default, so measuring without
            // them would understate what the shipped product can do.
            (
                "max_bytes_before_external_group_by".to_owned(),
                measurement.max_bytes_before_external_group_by.to_string(),
            ),
            (
                "max_bytes_before_external_sort".to_owned(),
                measurement.max_bytes_before_external_sort.to_string(),
            ),
            (
                "use_query_cache".to_owned(),
                u8::from(measurement.use_query_cache).to_string(),
            ),
            // Load-bearing, not tuning: without it an unmatched LEFT JOIN reads
            // as Float64 zero and the per-input candidate emits a point that
            // should not exist. Set for both candidates so the comparison is
            // apples-to-apples.
            ("join_use_nulls".to_owned(), "1".to_owned()),
            ("log_comment".to_owned(), comment.to_owned()),
        ]
    }

    /// Settings for the harness's own verification queries (baseline counts,
    /// per-slot join-key uniqueness, driver key set).
    ///
    /// These are INSTRUMENTATION, not the statement under measurement, and they
    /// are deliberately not bounded by the production 10-second/256-MiB limits:
    /// materialising a full driver key set is more expensive than the query it
    /// proves things about. Bounding them would turn "we could not verify this
    /// cell" into "this candidate failed", which is a different claim.
    fn instrumentation_settings(comment: &str) -> Vec<(String, String)> {
        vec![
            ("max_execution_time".to_owned(), "0".to_owned()),
            ("max_memory_usage".to_owned(), (8_u64 << 30).to_string()),
            ("use_query_cache".to_owned(), "0".to_owned()),
            ("join_use_nulls".to_owned(), "1".to_owned()),
            ("log_comment".to_owned(), comment.to_owned()),
        ]
    }

    #[derive(Debug, Clone, Default)]
    struct ServerMetrics {
        query_duration_ms: u64,
        read_rows: u64,
        read_bytes: u64,
        memory_bytes: u64,
        cpu_us: u64,
    }

    /// ClickHouse appends the `system.query_log` entry *after* the HTTP
    /// response is written, so a lookup issued the instant the body lands can
    /// race the writer. Poll rather than assume: a missing row after the retry
    /// budget is a real failure, a row that appears on the second attempt is
    /// not.
    async fn server_metrics(db: &TestDatabase, comment: &str) -> ServerMetrics {
        const ATTEMPTS: u32 = 40;
        for attempt in 0..ATTEMPTS {
            db.query("SYSTEM FLUSH LOGS").await;
            let row = db
                .scalar(&format!(
                    "SELECT query_duration_ms, read_rows, read_bytes, memory_usage, ProfileEvents['UserTimeMicroseconds'], ProfileEvents['SystemTimeMicroseconds'] FROM system.query_log WHERE type = 'QueryFinish' AND log_comment = '{comment}' ORDER BY event_time_microseconds DESC LIMIT 1"
                ))
                .await;
            let values: Vec<&str> = row.split('\t').collect();
            if values.len() == 6 {
                return ServerMetrics {
                    query_duration_ms: super::parse(values[0], "query_duration_ms"),
                    read_rows: super::parse(values[1], "read_rows"),
                    read_bytes: super::parse(values[2], "read_bytes"),
                    memory_bytes: super::parse(values[3], "memory_usage"),
                    cpu_us: super::parse::<u64>(values[4], "UserTimeMicroseconds")
                        + super::parse::<u64>(values[5], "SystemTimeMicroseconds"),
                };
            }
            assert!(
                attempt + 1 < ATTEMPTS,
                "missing query_log row for {comment}"
            );
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        unreachable!("the retry loop either returns or asserts")
    }

    // -----------------------------------------------------------------------
    // Fixture data
    // -----------------------------------------------------------------------

    fn cardinality(distribution: &Distribution, label: &str) -> u64 {
        *distribution
            .label_cardinality
            .get(label)
            .unwrap_or_else(|| panic!("fixture labelCardinality is missing {label}"))
    }

    fn labels_map_sql(source: &FixtureSource, distribution: &Distribution) -> String {
        let environment = cardinality(distribution, "environment");
        let host = cardinality(distribution, "host");
        let platform = cardinality(distribution, "platform");
        let region = cardinality(distribution, "region");
        let service = cardinality(distribution, "service");
        let tier = cardinality(distribution, "tier");
        let version = cardinality(distribution, "version");
        let zone = cardinality(distribution, "zone");
        let region_label = &source.region_label;
        // `environment` must be independent of EVERY dimension the cells group
        // by, or the stored `environment=prod` filter stops selecting half of
        // each projected key and starts deleting whole keys. Dividing by the
        // product of the grouped cardinalities puts it strictly above them:
        // region×platform (256) for the benchmark distribution,
        // region×platform×service (1,000) for the client-boundary one.
        let grouped: u64 = distribution
            .driver_key_dimensions
            .iter()
            .map(|dimension| cardinality(distribution, dimension))
            .product();
        format!(
            "map('environment', if(intDiv(series_id, {grouped}) % {environment} = 0, 'prod', 'staging'), \
             'host', concat('host-', toString(series_id % {host})), \
             'platform', concat('platform-', toString(intDiv(series_id, {region}) % {platform})), \
             '{region_label}', concat('region-', toString(series_id % {region})), \
             'service', concat('service-', toString(intDiv(series_id, {region} * {platform}) % {service})), \
             'tier', concat('tier-', toString(series_id % {tier})), \
             'version', concat('version-', toString(series_id % {version})), \
             'zone', concat('zone-', toString(series_id % {zone})))"
        )
    }

    /// `absentEveryNthProjectedKey` is declared per slot but realised per
    /// SOURCE: slots 0 and 4 share `numeric_a`, so the source is built once.
    fn absent_every_nth(fixture: &Fixture, source: &str) -> u64 {
        let mut chosen = 0u64;
        for slot in &fixture.slots {
            if slot.source != source || slot.absent_every_nth_projected_key == 0 {
                continue;
            }
            assert!(
                chosen == 0 || chosen == slot.absent_every_nth_projected_key,
                "source {source} is asked for two different absent-key strides"
            );
            chosen = slot.absent_every_nth_projected_key;
        }
        chosen
    }

    async fn load_source(
        db: &TestDatabase,
        fixture: &Fixture,
        name: &str,
        source: &FixtureSource,
        distribution: &Distribution,
        series: u64,
    ) {
        let buckets = distribution.buckets_per_source;
        let granularity = distribution.stored_bucket_seconds;
        let start = &distribution.start_timestamp;
        let hash = canonical_hash_sql("labels");
        let labels = labels_map_sql(source, distribution);
        let region = cardinality(distribution, "region");
        let platform = cardinality(distribution, "platform");
        let tier = cardinality(distribution, "tier");
        let service = cardinality(distribution, "service");
        let stride = absent_every_nth(fixture, name);
        let filter = if stride == 0 {
            String::new()
        } else {
            format!(
                "\n    WHERE ((((number % {series}) % {region}) * {platform}) + (intDiv(number % {series}, {region}) % {platform})) % {stride} != 0"
            )
        };
        let buckets_per_insert = (TARGET_ROWS_PER_INSERT / series).clamp(1, buckets);
        let metric_id = &source.metric_version_id;

        let mut first_bucket = 0;
        while first_bucket < buckets {
            let bucket_count = buckets_per_insert.min(buckets - first_bucket);
            let offset = first_bucket * series;
            let rows = bucket_count * series;
            let sql = if source.value_type == "string" {
                format!(
                    r#"INSERT INTO metrics_ingest_strings (metric_id, bucket_ts, granularity_s, label_hash, labels, value)
SELECT
    toUUID('{metric_id}') AS metric_id,
    toDateTime('{start}', 'UTC') + toIntervalSecond(bucket * {granularity}) AS bucket_ts,
    toUInt32({granularity}) AS granularity_s,
    {hash} AS label_hash,
    labels,
    concat('v-', toString((series_id + bucket) % {service})) AS value
FROM
(
    SELECT
        intDiv(number, {series}) AS bucket,
        number % {series} AS series_id,
        {labels} AS labels
    FROM numbers({offset}, {rows}){filter}
)
SETTINGS max_execution_time = 0, max_memory_usage = 2147483648"#
                )
            } else {
                format!(
                    r#"INSERT INTO metrics_ingest (metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value)
SELECT
    toUUID('{metric_id}') AS metric_id,
    toDateTime('{start}', 'UTC') + toIntervalSecond(bucket * {granularity}) AS bucket_ts,
    toDateTime('{start}', 'UTC') + toIntervalSecond(bucket * {granularity} + series_id % {granularity}) AS event_ts,
    toUInt32({granularity}) AS granularity_s,
    {hash} AS label_hash,
    labels,
    toFloat64(1 + (series_id + bucket) % {tier}) AS value
FROM
(
    SELECT
        intDiv(number, {series}) AS bucket,
        number % {series} AS series_id,
        {labels} AS labels
    FROM numbers({offset}, {rows}){filter}
)
SETTINGS max_execution_time = 0, max_memory_usage = 2147483648"#
                )
            };
            db.query(&sql).await;
            first_bucket += bucket_count;
        }
    }

    fn request_for(cell: &Cell, distribution: &Distribution, point_limit: usize) -> Request {
        let start = chrono::NaiveDateTime::parse_from_str(
            &distribution.start_timestamp,
            "%Y-%m-%d %H:%M:%S",
        )
        .unwrap_or_else(|e| {
            panic!(
                "fixture startTimestamp {} is not a timestamp: {e}",
                distribution.start_timestamp
            )
        });
        let end = start
            + chrono::TimeDelta::try_hours(
                i64::try_from(cell.range_hours).expect("range hours fit in i64"),
            )
            .expect("cell range is a valid duration");
        Request {
            from: start.format("%Y-%m-%dT%H:%M:%SZ").to_string(),
            to: end.format("%Y-%m-%dT%H:%M:%SZ").to_string(),
            bucket_seconds: Some(cell.bucket_seconds),
            group_by: cell.group_by.clone(),
            filters: Vec::new(),
            series_limit: MAX_QUERY_SERIES,
            point_limit,
            exclude_in_progress: false,
        }
    }

    // -----------------------------------------------------------------------
    // Runner
    // -----------------------------------------------------------------------

    struct CellEvidence {
        baseline_read_rows: u64,
        input_rows: u64,
        driver_rows: u64,
        final_rows: u64,
        response: SerializedResponse,
        result_hash: String,
    }

    #[allow(clippy::too_many_lines)]
    pub(crate) async fn run(options: Options) {
        let fixture = load_fixture();
        let measurement = fixture.measurement.clone();
        let samples = if options.samples_explicit {
            options.samples
        } else {
            measurement.samples_per_cell
        };

        let rust_cells: Vec<Cell> = fixture
            .cells
            .iter()
            .filter(|cell| cell.harnesses.iter().any(|h| h == "rust"))
            .cloned()
            .collect();
        assert!(!rust_cells.is_empty(), "fixture declares no rust cells");
        let distribution_names: Vec<&str> = {
            let mut names: Vec<&str> = rust_cells
                .iter()
                .map(|cell| cell.distribution.as_str())
                .collect();
            names.sort_unstable();
            names.dedup();
            names
        };
        assert_eq!(
            distribution_names.len(),
            1,
            "the rust harness loads exactly one fixture distribution, found {distribution_names:?}"
        );
        let distribution = fixture
            .distributions
            .get(distribution_names[0])
            .unwrap_or_else(|| panic!("unknown distribution {}", distribution_names[0]))
            .clone();

        let mut settings = ClickHouseSettings::from_env();
        settings.timeout = Duration::from_secs(3_600);
        let db = clickhouse_with(settings).await;
        let client = Client::new(&db);

        let server_version = db.scalar("SELECT version()").await;
        assert_eq!(
            server_version, fixture.click_house_version,
            "the derived proof is pinned to ClickHouse {}; refusing to produce evidence against {server_version}",
            fixture.click_house_version
        );

        // The fixture declares the decision-scale series count; --series scales
        // it down for a development run and the effective value is recorded in
        // the evidence so a reduced run can never be mistaken for capacity.
        let series = options.series;
        println!("derived-metrics statement-shape proof");
        println!("database={} server_version={server_version}", db.name());
        println!(
            "distribution={} series_per_source={series} (fixture declares {}) buckets_per_source={} sources={}",
            distribution_names[0],
            distribution.series_per_source,
            distribution.buckets_per_source,
            fixture.sources.len()
        );

        let setup_started = Instant::now();
        for (name, source) in &fixture.sources {
            load_source(&db, &fixture, name, source, &distribution, series).await;
        }
        db.optimize_metrics().await;
        println!(
            "fixture_setup_s={:.3}",
            setup_started.elapsed().as_secs_f64()
        );

        let mut records: Vec<serde_json::Value> = Vec::new();
        for &input_count in &options.derived_inputs {
            for cell in &rust_cells {
                let definition = definition_from_fixture(&fixture, input_count, &cell.group_by);
                let request = request_for(cell, &distribution, measurement.max_response_points);
                let label = format!("inputs={input_count} cell={}", cell.name);

                // --- correctness, before any timing ---------------------------
                let evidence_settings = query_settings(
                    &measurement,
                    &format!(
                        "bayou_derived_evidence_{input_count}_{}_{}",
                        cell.name,
                        db.name()
                    ),
                );
                let instrumentation = instrumentation_settings(&format!(
                    "bayou_derived_instrumentation_{input_count}_{}_{}",
                    cell.name,
                    db.name()
                ));
                let baseline_body = client
                    .run(
                        &build_baseline_read_rows_query(&definition, &request),
                        &instrumentation,
                    )
                    .await
                    .unwrap_or_else(|e| panic!("{label}: baseline query failed: {e}"));
                let baseline_read_rows = json_u64(
                    serde_json::from_str::<serde_json::Value>(baseline_body.trim())
                        .expect("baseline row is JSON")
                        .get("baseline_rows"),
                    "baseline_rows",
                );

                let bounds_body = client
                    .run(
                        &build_row_bounds_query(&definition, &request),
                        &instrumentation,
                    )
                    .await
                    .unwrap_or_else(|e| panic!("{label}: row-bounds query failed: {e}"));
                let mut input_rows = 0u64;
                let mut driver_rows = 0u64;
                for line in bounds_body.lines().filter(|l| !l.trim().is_empty()) {
                    let row: serde_json::Value =
                        serde_json::from_str(line).expect("row-bounds row is JSON");
                    let slot = usize::try_from(json_u64(row.get("slot"), "slot"))
                        .expect("slot fits in usize");
                    let group_rows = json_u64(row.get("group_rows"), "group_rows");
                    let distinct_keys = json_u64(row.get("distinct_keys"), "distinct_keys");
                    input_rows += group_rows;
                    if slot == definition.driver_slot {
                        driver_rows = group_rows;
                    } else {
                        assert_eq!(
                            group_rows, distinct_keys,
                            "{label}: non-driver slot {slot} is not unique at its join key ({group_rows} rows, {distinct_keys} keys) — a join would multiply rows"
                        );
                    }
                }

                let driver_key_body = client
                    .run(
                        &build_driver_key_set_query(&definition, &request),
                        &instrumentation,
                    )
                    .await
                    .unwrap_or_else(|e| panic!("{label}: driver key-set query failed: {e}"));
                let driver_keys: HashSet<(String, String)> = driver_key_body
                    .lines()
                    .filter(|l| !l.trim().is_empty())
                    .map(|line| {
                        let row: serde_json::Value =
                            serde_json::from_str(line).expect("driver key row is JSON");
                        (
                            row["bucket"].as_str().expect("bucket").to_owned(),
                            row["join_key"].as_str().expect("join_key").to_owned(),
                        )
                    })
                    .collect();

                // Either candidate can hit a resource boundary at scale. A
                // failure to EXECUTE is a measured rejection of that candidate,
                // recorded with the server's own reason so the 2/4/8 matrix
                // stays complete and the report can name the exact limit. Only
                // a semantic disagreement between candidates aborts the run.
                let mut rejections: BTreeMap<&str, String> = BTreeMap::new();
                let mut bodies: BTreeMap<&str, String> = BTreeMap::new();
                for candidate in CANDIDATES {
                    let compiled = build_candidate_query(candidate, &definition, &request);
                    let expected_scans = if candidate == "shared-scan" {
                        1
                    } else {
                        definition.inputs.len()
                    };
                    assert_eq!(
                        compiled.physical_scans, expected_scans,
                        "{label}: {candidate} must read metrics {expected_scans} time(s)"
                    );
                    match client.run(&compiled, &evidence_settings).await {
                        Ok(body) => {
                            bodies.insert(candidate, body);
                        }
                        Err(error) => {
                            println!("{label}: {candidate} MEASURED REJECTION: {error}");
                            rejections.insert(candidate, error);
                        }
                    }
                }
                if let (Some(per_input_body), Some(shared_body)) = (
                    bodies.get("per-input-subqueries"),
                    bodies.get("shared-scan"),
                ) {
                    assert_eq!(
                        per_input_body.trim(),
                        shared_body.trim(),
                        "{label}: candidate result sets are not byte-identical"
                    );
                }
                let Some(reference_body) = bodies
                    .get("per-input-subqueries")
                    .or_else(|| bodies.get("shared-scan"))
                    .cloned()
                else {
                    // Neither shape can answer this cell. Record both reasons;
                    // there is nothing left to validate or time.
                    for candidate in CANDIDATES {
                        records.push(serde_json::json!({
                            "harness": "rust",
                            "candidate": candidate,
                            "inputCount": input_count,
                            "cell": cell.name,
                            "wallMsP50": 0.0, "wallMsP95": 0.0, "wallMsWorst": 0.0,
                            "queryDurationMs": 0, "serverCpuMicroseconds": 0,
                            "peakMemoryBytes": 0, "readRows": 0,
                            "baselineReadRows": baseline_read_rows,
                            "readBytes": 0,
                            "inputRows": input_rows,
                            "driverRows": driver_rows,
                            "finalRows": 0, "responseRows": 0,
                            "responseBytes": 0, "responsePoints": 0,
                            "failures": [format!("candidate_infeasible: {}", rejections[candidate])],
                            "resultHash": "",
                            "rejection": rejections[candidate],
                        }));
                    }
                    continue;
                };

                let rows = parse_rows(&reference_body);
                let final_rows = rows.len() as u64;
                assert!(
                    final_rows <= driver_rows,
                    "{label}: {final_rows} final rows exceed {driver_rows} driver rows"
                );
                let active = active_dimensions(&definition, &request);
                for row in &rows {
                    let key = encode_join_key(
                        &active
                            .iter()
                            .map(|dimension| {
                                row.labels
                                    .get(dimension)
                                    .unwrap_or_else(|| {
                                        panic!("{label}: emitted row lacks dimension {dimension}")
                                    })
                                    .clone()
                            })
                            .collect::<Vec<_>>(),
                    );
                    assert!(
                        driver_keys.contains(&(row.bucket.clone(), key.clone())),
                        "{label}: emitted ({}, {key}) is not in the driver key set",
                        row.bucket
                    );
                }

                let response = serialize_response(&request, &rows);
                assert!(
                    response.bytes <= measurement.max_response_bytes,
                    "{label}: response is {} bytes, over the {} byte ceiling",
                    response.bytes,
                    measurement.max_response_bytes
                );
                assert!(
                    response.points <= measurement.max_response_points,
                    "{label}: response is {} points, over the {} point ceiling",
                    response.points,
                    measurement.max_response_points
                );
                let evidence = CellEvidence {
                    baseline_read_rows,
                    input_rows,
                    driver_rows,
                    final_rows,
                    response,
                    result_hash: result_hash(&rows),
                };
                println!(
                    "{label}: correctness OK baseline_rows={} input_rows={} driver_rows={} final_rows={} series={} points={} bytes={} hash={}",
                    evidence.baseline_read_rows,
                    evidence.input_rows,
                    evidence.driver_rows,
                    evidence.final_rows,
                    evidence.response.series,
                    evidence.response.points,
                    evidence.response.bytes,
                    evidence.result_hash
                );

                // --- timing ---------------------------------------------------
                let mut walls: BTreeMap<&str, Vec<f64>> = BTreeMap::new();
                let mut metrics: BTreeMap<&str, Vec<ServerMetrics>> = BTreeMap::new();
                for candidate in CANDIDATES {
                    if rejections.contains_key(candidate) {
                        continue;
                    }
                    let compiled = build_candidate_query(candidate, &definition, &request);
                    let mut warmed = true;
                    for warmup in 0..measurement.warmup_per_cell {
                        let comment = format!(
                            "bayou_derived_warm_{input_count}_{}_{warmup}_{candidate}_{}",
                            cell.name,
                            db.name()
                        );
                        if let Err(error) = client
                            .run(&compiled, &query_settings(&measurement, &comment))
                            .await
                        {
                            println!("{label}: {candidate} MEASURED REJECTION: {error}");
                            rejections.insert(candidate, error);
                            warmed = false;
                            break;
                        }
                    }
                    if !warmed {
                        continue;
                    }
                    walls.insert(candidate, Vec::with_capacity(samples));
                    metrics.insert(candidate, Vec::with_capacity(samples));
                }

                for iteration in 0..samples {
                    let mut order: Vec<&str> = CANDIDATES
                        .into_iter()
                        .filter(|c| !rejections.contains_key(*c))
                        .collect();
                    if measurement.alternate_candidate_order && iteration % 2 == 1 {
                        order.reverse();
                    }
                    for candidate in order {
                        let compiled = build_candidate_query(candidate, &definition, &request);
                        let comment = format!(
                            "bayou_derived_{input_count}_{}_{iteration}_{candidate}_{}",
                            cell.name,
                            db.name()
                        );
                        let started = Instant::now();
                        // A cell that cannot execute under the production
                        // bounds is a measured rejection of that candidate, not
                        // a harness failure; the other candidate continues.
                        if let Err(error) = client
                            .run(&compiled, &query_settings(&measurement, &comment))
                            .await
                        {
                            println!("{label}: {candidate} MEASURED REJECTION: {error}");
                            rejections.insert(candidate, error);
                            walls.remove(candidate);
                            metrics.remove(candidate);
                            continue;
                        }
                        let wall_ms = started.elapsed().as_secs_f64() * 1_000.0;
                        let server = server_metrics(&db, &comment).await;
                        walls
                            .get_mut(candidate)
                            .expect("candidate walls")
                            .push(wall_ms);
                        metrics
                            .get_mut(candidate)
                            .expect("candidate metrics")
                            .push(server);
                    }
                }

                for candidate in CANDIDATES {
                    let mut failures = evidence.response.failures.clone();
                    if let Some(error) = rejections.get(candidate) {
                        failures.push(format!("candidate_infeasible: {error}"));
                        records.push(serde_json::json!({
                            "harness": "rust",
                            "candidate": candidate,
                            "inputCount": input_count,
                            "cell": cell.name,
                            "wallMsP50": 0.0,
                            "wallMsP95": 0.0,
                            "wallMsWorst": 0.0,
                            "queryDurationMs": 0,
                            "serverCpuMicroseconds": 0,
                            "peakMemoryBytes": 0,
                            "readRows": 0,
                            "baselineReadRows": evidence.baseline_read_rows,
                            "readBytes": 0,
                            "inputRows": evidence.input_rows,
                            "driverRows": evidence.driver_rows,
                            "finalRows": 0,
                            "responseRows": 0,
                            "responseBytes": 0,
                            "responsePoints": 0,
                            "failures": failures,
                            "resultHash": "",
                            "rejection": error,
                        }));
                        continue;
                    }
                    let wall = &walls[candidate];
                    let sampled = &metrics[candidate];
                    let durations: Vec<f64> =
                        sampled.iter().map(|m| m.query_duration_ms as f64).collect();
                    let cpu: Vec<f64> = sampled.iter().map(|m| m.cpu_us as f64).collect();
                    let p50 = percentile(wall, 0.5);
                    let p95 = percentile(wall, 0.95);
                    let worst = wall.iter().copied().fold(f64::NEG_INFINITY, f64::max);
                    let peak = sampled.iter().map(|m| m.memory_bytes).max().unwrap_or(0);
                    println!(
                        "{label} candidate={candidate}: wall_p50_ms={p50:.3} wall_p95_ms={p95:.3} wall_worst_ms={worst:.3} server_ms={:.0} cpu_ms={:.3} peak_mib={:.3} read_rows={} baseline_rows={}",
                        percentile(&durations, 0.5),
                        percentile(&cpu, 0.5) / 1_000.0,
                        peak as f64 / 1_048_576.0,
                        sampled[0].read_rows,
                        evidence.baseline_read_rows
                    );
                    records.push(serde_json::json!({
                        "harness": "rust",
                        "candidate": candidate,
                        "inputCount": input_count,
                        "cell": cell.name,
                        "wallMsP50": p50,
                        "wallMsP95": p95,
                        "wallMsWorst": worst,
                        "queryDurationMs": percentile(&durations, 0.5),
                        "serverCpuMicroseconds": percentile(&cpu, 0.5),
                        "peakMemoryBytes": peak,
                        "readRows": sampled[0].read_rows,
                        "baselineReadRows": evidence.baseline_read_rows,
                        "readBytes": sampled[0].read_bytes,
                        "inputRows": evidence.input_rows,
                        "driverRows": evidence.driver_rows,
                        "finalRows": evidence.final_rows,
                        "responseRows": evidence.final_rows,
                        "responseBytes": evidence.response.bytes,
                        "responsePoints": evidence.response.points,
                        "failures": failures,
                        "resultHash": evidence.result_hash,
                    }));
                }
            }
        }

        let generated_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock is after the Unix epoch");
        let generated_at = chrono::DateTime::from_timestamp(
            i64::try_from(generated_at.as_secs()).expect("timestamp fits in i64"),
            generated_at.subsec_nanos(),
        )
        .expect("timestamp is representable")
        .to_rfc3339();

        let document = serde_json::json!({
            "schemaVersion": 1,
            "generatedAt": generated_at,
            "serverVersion": server_version,
            "harness": "rust",
            "seriesPerSource": series,
            "fixtureSeriesPerSource": distribution.series_per_source,
            "samplesPerCell": samples,
            "maxMemoryBytes": effective_max_memory_bytes(&measurement),
            "maxMemoryBytesIsProductionDefault":
                effective_max_memory_bytes(&measurement) == measurement.max_memory_bytes,
            "records": records,
        });
        let path = std::env::var("BAYOU_DERIVED_SHAPES_RESULT").map_or_else(
            |_| {
                PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                    .ancestors()
                    .nth(2)
                    .expect("the crate sits two levels below the workspace root")
                    .join("target/benchmark-results/derived-query-shapes-local.json")
            },
            PathBuf::from,
        );
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .unwrap_or_else(|e| panic!("create {}: {e}", parent.display()));
        }
        std::fs::write(
            &path,
            serde_json::to_string_pretty(&document).expect("serialize derived evidence"),
        )
        .unwrap_or_else(|e| panic!("write {}: {e}", path.display()));
        println!("evidence_path={}", path.display());
    }
}
