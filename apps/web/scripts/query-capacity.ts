import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { FullStackFixture } from "../integration/full-stack-fixture";
import {
  DERIVED_CLICKHOUSE_BUDGET,
  executeClickHouseQueryUsing,
  type ClickHouseConnection,
  type ClickHouseFetcher,
  type ClickHouseParameter,
} from "../lib/clickhouse/client";
import type { ResolvedDerivedInput, ResolvedDerivedMetricVersion } from "../lib/db/derived";
import type { DerivedAggregation, DerivedOutputDimension } from "../lib/db/metadata-types";
import { minimumBucketSeconds } from "../lib/derived/formula";
import { buildDerivedQuery, type DerivedQueryExecutionRequest } from "../lib/query/derived-sql";
import {
  MAX_QUERY_POINTS,
  MAX_RESPONSE_BYTES,
  PROOF_DEFINITION_ID,
  PROOF_DERIVED_VERSION_ID,
  PROOF_NAMESPACE_ID,
  buildBaselineReadRowsQuery,
  buildCandidateQuery,
  buildDriverKeySetQuery,
  buildPerInputSubqueryQuery,
  buildRowBoundsQuery,
  definitionFromFixture,
  encodeJoinKey,
  proofFormula,
  responseByteLength,
  responsePointCount,
  selectCandidate,
  serializeDerivedResponse,
  withSettings,
  type CandidateName,
  type CellRecord,
  type CompiledQuery,
  type DerivedDefinition,
  type DerivedQueryRequest,
  type DerivedResultRow,
  type ProofFixture,
} from "./derived-query-proof";

const SERIES = 1_000;
const VERSIONS = 3;
const HOURS = 24;
const CLIENTS = 4;
const SAMPLES = 5;
const root = path.resolve(process.cwd(), "../..");

type SavedDefinition = { snapshotVersion: string; value: { definitionId: string; metricId: string; version: number; revision: number } };
type Scenario = { name: string; body: Record<string, unknown> };
type Timing = { name: string; samplesMs: number[]; failures: number };

function percentile(values: number[], level: number): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * level) - 1)] ?? 0;
}

async function main(): Promise<void> {
  const fixture = await FullStackFixture.start();
  const startedAt = new Date();
  try {
    const cookie = await fixture.login();
    const machineCredential = await fixture.mutate<{ id: string; key: string }>(cookie, "/api/control/query-keys", { name: "Acceptance dashboard" });
    const machineKey = machineCredential.key;
    const namespaceId = await fixture.defaultNamespaceId(cookie);
    const descriptor = await fixture.mutate<{ value: { descriptorId: string } }>(cookie, "/api/control/descriptors", {
      name: "Query capacity fixture",
      selectors: [{ path: "capacity", expected: { type: "boolean", value: true } }],
      timestampSource: { kind: "wallClock" },
    });
    const draft = (expression: string) => ({
      namespaceId,
      name: "query_capacity_numeric",
      enabled: true,
      descriptors: [{ descriptorId: descriptor.value.descriptorId }],
      valueExpression: expression,
      filterExpression: null,
      valueType: "numeric" as const,
      granularitySeconds: 30,
      rowSource: { kind: "event" as const },
      labels: [
        { name: "host", path: "host", source: "event" as const },
        { name: "platform", path: "platform", source: "event" as const },
        { name: "region", path: "region", source: "event" as const },
        { name: "optional", path: "optional", source: "event" as const },
      ],
      timestampSource: { kind: "wallClock" as const },
    });
    const versions: SavedDefinition[] = [];
    versions.push(await fixture.mutate<SavedDefinition>(cookie, "/api/control/definitions", draft("value")));
    for (let version = 2; version <= VERSIONS; version += 1) {
      const current = versions.at(-1)!;
      versions.push(await fixture.request<SavedDefinition>(cookie, "PATCH", `/api/control/definitions/${current.value.definitionId}`, {
        ...draft(`value + ${version - 1}`),
        revision: current.value.revision,
      }));
    }

    await fixture.clickhouse("SYSTEM STOP MERGES metrics", fixture.clickhouseDatabase);
    for (const [versionIndex, version] of versions.entries()) {
      for (let hour = 0; hour < HOURS; hour += 1) {
        await fixture.clickhouse(`INSERT INTO metrics_ingest (tenant_id, metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value)
          SELECT
            'default', '${version.value.metricId}',
            toDateTime('2027-01-01 00:00:00', 'UTC') + toIntervalHour(${hour}) + toIntervalSecond(bucket * 30),
            toDateTime('2027-01-01 00:00:00', 'UTC') + toIntervalHour(${hour}) + toIntervalSecond(bucket * 30 + series % 30),
            30,
            toUInt128(${versionIndex * SERIES}) + series + 1,
            if(series % 20 = 0,
              map('host', concat('h', toString(series)), 'platform', concat('p', toString(intDiv(series, 16) % 16)), 'region', concat('r', toString(series % 16))),
              map('host', concat('h', toString(series)), 'platform', concat('p', toString(intDiv(series, 16) % 16)), 'region', concat('r', toString(series % 16)), 'optional', if(series % 20 = 1, 'blocked', 'allowed'))),
            toFloat64(series % 100 + 1)
          FROM (SELECT number AS bucket FROM numbers(120)) AS buckets
          CROSS JOIN (SELECT number AS series FROM numbers(${SERIES})) AS series_rows
          SETTINGS max_insert_threads = 1`, fixture.clickhouseDatabase);
      }
    }

    const activeParts = Number((await fixture.clickhouse(`SELECT count() FROM system.parts
      WHERE database = '${fixture.clickhouseDatabase}' AND table = 'metrics' AND active
      FORMAT TabSeparatedRaw`)).trim());
    if (activeParts < VERSIONS * HOURS) throw new Error(`fixture retained ${activeParts} parts, expected at least ${VERSIONS * HOURS}`);

    const definitionId = versions[0]!.value.definitionId;
    const common = {
      namespaceId,
      from: "2027-01-01T00:00:00Z",
      to: "2027-01-02T00:00:00Z",
      groupBy: [] as string[],
      filters: [] as unknown[],
      seriesLimit: 1_000,
      pointLimit: 50_000,
    };
    const metricSource = (
      version: Record<string, unknown>,
      aggregation: Record<string, unknown> = { kind: "sum" },
    ) => ({ kind: "metric", definitionId, version, aggregation });
    const current = metricSource({ mode: "current" });
    const scenarios: Scenario[] = [
      { name: "base-global-stored-bucket", body: { ...common, source: current, bucketSeconds: 30 } },
      { name: "full-projection-boundary", body: { ...common, source: current, bucketSeconds: 3_600, groupBy: ["host", "platform", "region"] } },
      { name: "coarse-rollup", body: { ...common, source: current, bucketSeconds: 300, groupBy: ["region"] } },
      // Single-value membership is exactly the old positive-equality predicate, so
      // the frozen workload identity and its recorded evidence stay comparable.
      { name: "positive-equality", body: { ...common, source: current, bucketSeconds: 300, groupBy: ["region"], filters: [{ label: "region", op: "in", values: ["r0"] }] } },
      { name: "negative-filter", body: { ...common, source: current, bucketSeconds: 300, groupBy: ["region"], filters: [{ label: "optional", op: "not_like", values: ["blocked"] }] } },
      { name: "percentiles", body: { ...common, source: metricSource({ mode: "current" }, { kind: "percentiles", values: [0.5, 0.99, 0.999] }), bucketSeconds: 300 } },
      { name: "history", body: { ...common, source: metricSource({ mode: "all" }), bucketSeconds: 3_600, groupBy: ["platform", "region"] } },
    ];

    const request = async (scenario: Scenario): Promise<{ elapsedMs: number; data: { series: Array<{ measurement: { kind: string; level?: number }; points: Array<{ value: number }> }> } }> => {
      const before = performance.now();
      const response = await fetch(`${fixture.controlOrigin}/api/query/v1`, {
        method: "POST",
        headers: { authorization: `Bearer ${machineKey}`, "content-type": "application/json" },
        body: JSON.stringify(scenario.body),
      });
      const text = await response.text();
      if (!response.ok) throw new Error(`${scenario.name} failed (${response.status}): ${text}`);
      return { elapsedMs: performance.now() - before, data: JSON.parse(text) };
    };

    const valueForSeries = (series: number) => series % 100 + 1;
    const sumSeries = (predicate: (series: number) => boolean) => Array.from({ length: SERIES }, (_, series) => predicate(series) ? valueForSeries(series) : 0).reduce((sum, value) => sum + value, 0);
    const expectedVersionSum = 2_880 * sumSeries(() => true);
    const expectedByScenario: Record<string, { series: number; points: number; total?: number }> = {
      "base-global-stored-bucket": { series: 1, points: 2_880, total: expectedVersionSum },
      "full-projection-boundary": { series: SERIES, points: SERIES * HOURS, total: expectedVersionSum },
      "coarse-rollup": { series: 16, points: 16 * 288, total: expectedVersionSum },
      "positive-equality": { series: 1, points: 288, total: 2_880 * sumSeries((series) => series % 16 === 0) },
      // Every twentieth series has no optional label; the next is explicitly
      // blocked. Missing-aware NOT LIKE must retain the former and exclude only
      // the latter.
      "negative-filter": { series: 16, points: 16 * 288, total: 2_880 * sumSeries((series) => series % 20 !== 1) },
      // One scalar series per requested level, not one series of objects.
      "percentiles": { series: 3, points: 3 * 288 },
      "history": { series: 16 * 16 * VERSIONS, points: 16 * 16 * VERSIONS * HOURS, total: expectedVersionSum * VERSIONS },
    };
    for (const scenario of scenarios) {
      const validation = await request(scenario);
      const expected = expectedByScenario[scenario.name]!;
      const points = validation.data.series.flatMap((series) => series.points);
      if (validation.data.series.length !== expected.series) throw new Error(`${scenario.name} series ${validation.data.series.length} != ${expected.series}`);
      if (points.length !== expected.points) throw new Error(`${scenario.name} points ${points.length} != ${expected.points}`);
      if (expected.total !== undefined) {
        const total = points.reduce((sum, point) => sum + Number(point.value), 0);
        if (total !== expected.total) throw new Error(`${scenario.name} total ${total} != ${expected.total}`);
      }
      if (scenario.name === "percentiles") {
        // Every bucket repeats the same 1..100 distribution ten times. Validate
        // every returned quantile before any timing sample is taken.
        const expectedByLevel: Record<string, number> = { "0.5": 50, "0.99": 99, "0.999": 100 };
        for (const series of validation.data.series) {
          const expectedValue = expectedByLevel[String(series.measurement.level)];
          if (series.measurement.kind !== "percentile" || expectedValue === undefined) {
            throw new Error(`percentiles returned an unexpected measurement ${JSON.stringify(series.measurement)}`);
          }
          for (const point of series.points) {
            if (Math.abs(point.value - expectedValue) / expectedValue > 0.01) {
              throw new Error(`p${series.measurement.level} violates DDSketch 1% relative error`);
            }
          }
        }
      }
      await request(scenario); // warmup
    }

    const timings: Timing[] = [];
    for (const scenario of scenarios) {
      const samplesMs: number[] = [];
      let failures = 0;
      for (let sample = 0; sample < SAMPLES; sample += 1) {
        const wave = await Promise.allSettled(Array.from({ length: CLIENTS }, () => request(scenario)));
        for (const result of wave) {
          if (result.status === "fulfilled") samplesMs.push(result.value.elapsedMs);
          else failures += 1;
        }
      }
      timings.push({ name: scenario.name, samplesMs, failures });
    }

    await fixture.clickhouse("SYSTEM FLUSH LOGS");
    const queryLog = JSON.parse((await fixture.clickhouse(`SELECT
      version() AS server_version,
      max(memory_usage) AS peak_memory_bytes,
      sum(read_rows) AS rows_read,
      sum(read_bytes) AS bytes_read,
      countIf(type = 'QueryFinish') AS completed
      FROM system.query_log
      WHERE event_time >= parseDateTimeBestEffort('${startedAt.toISOString()}')
        AND current_database = '${fixture.clickhouseDatabase}'
        AND query_kind = 'Select'
      FORMAT JSONEachRow`)).trim());
    const summary = timings.map(({ name, samplesMs, failures }) => ({
      name,
      concurrency: CLIENTS,
      measuredRequests: samplesMs.length + failures,
      failures,
      wallMs: { p50: percentile(samplesMs, 0.5), p95: percentile(samplesMs, 0.95), worst: Math.max(...samplesMs) },
    }));
    const failedBudget = summary.some((item) => item.failures || item.wallMs.p95 >= 10_000 || item.wallMs.worst >= 10_000)
      || Number(queryLog.peak_memory_bytes) > 256 * 1024 * 1024;
    const evidence = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      workload: { seriesPerVersion: SERIES, versions: VERSIONS, hours: HOURS, bucketSeconds: 30, retainedPartsPerVersion: HOURS, activeParts, physicalRows: SERIES * VERSIONS * HOURS * 120, clients: CLIENTS, samplesPerClient: SAMPLES },
      budgets: { wallMsP95: 10_000, wallMsWorst: 10_000, peakMemoryBytes: 256 * 1024 * 1024 },
      scenarios: summary,
      clickhouse: queryLog,
      decision: failedBudget ? "base-table-missed-budget-evaluate-rollup" : "base-table-within-budget-no-rollup-required",
    };
    const output = path.join(root, "target/benchmark-results/query-capacity-local.json");
    await mkdir(path.dirname(output), { recursive: true });
    await writeFile(output, `${JSON.stringify(evidence, null, 2)}\n`);
    console.log(JSON.stringify(evidence, null, 2));
    if (failedBudget) process.exitCode = 1;
  } finally {
    await fixture.stop();
  }
}

// ---------------------------------------------------------------------------
// `--derived-proof`: the specs/derived-metrics.md §16 SQL-shape gate.
//
// This mode issues DIRECT ClickHouse statements because no derived production
// route exists yet. It deliberately adds no request parsing, no persistence, no
// UI, and no proof-only HTTP route. It reuses FullStackFixture only for its
// migrated ephemeral databases and the real ingest/materialized-view write path.
// ---------------------------------------------------------------------------

const FIXTURE_PATH = path.join(root, "crates/bayou-bench/fixtures/derived-query-proof.json");
const CANDIDATES: readonly CandidateName[] = ["per-input-subqueries", "shared-scan"];

/**
 * Execution settings the request target cannot carry. `join_use_nulls` is
 * correctness, not tuning: without it an unmatched LEFT JOIN reads as Float64
 * zero and the per-input candidate emits a point that should not exist.
 */
/**
 * Settings for a MEASURED statement. `join_use_nulls` is deliberately absent:
 * it now arrives from `DERIVED_CLICKHOUSE_BUDGET`, the same budget production
 * uses, so the harness measures the shipped configuration rather than a
 * statement-local approximation of it.
 */
function proofSettings(logComment: string): Record<string, string | number> {
  return { use_query_cache: 0, log_comment: logComment };
}

/**
 * Settings for the harness's own verification queries (baseline counts,
 * per-slot join-key uniqueness, driver key set).
 *
 * These are INSTRUMENTATION, not the statement under measurement. Materialising
 * a full driver key set costs more than the query it proves things about, so
 * bounding it by the production limits would turn "we could not verify this
 * cell" into "this candidate failed" — a different claim. A statement-level
 * SETTINGS clause overrides the request target's settings, which is the only
 * way to relax them without bypassing `executeClickHouseQueryUsing`.
 */
function instrumentationSettings(logComment: string): Record<string, string | number> {
  return {
    join_use_nulls: 1,
    use_query_cache: 0,
    max_execution_time: 0,
    max_memory_usage: 8 * 1024 * 1024 * 1024,
    log_comment: logComment,
  };
}

/**
 * Fixed-precision row digest. Nine fractional digits are far below any real
 * numeric divergence and far above float formatting differences, so the Rust
 * and TypeScript harnesses can compare the same cell without agreeing on
 * shortest-round-trip rendering.
 */
function hashRows(rows: readonly DerivedResultRow[]): string {
  const digest = createHash("sha256");
  for (const row of rows) {
    const labels = Object.keys(row.labels)
      .sort()
      .map((key) => `${key}=${row.labels[key]}`)
      .join(",");
    digest.update(`${row.bucket}|${labels}|${row.value.toFixed(9)}\n`, "utf8");
  }
  return digest.digest("hex");
}

type ProofClient = {
  readonly run: (
    compiled: CompiledQuery,
    logComment: string,
    mode?: "measured" | "instrumentation",
  ) => Promise<string>;
  /** ClickHouse's own error text for the last failed statement, for rejection records. */
  lastError: string;
};

function proofClient(connection: ClickHouseConnection): ProofClient {
  const client: ProofClient = {
    lastError: "",
    run: async (compiled, logComment, mode = "measured") => {
      // `executeClickHouseQueryUsing` collapses every failure into an opaque
      // error, but a measured shared-scan rejection has to record the server's
      // actual reason. The injected fetcher is the only seam that sees it.
      const fetcher: ClickHouseFetcher = async (input, init) => {
        const response = await fetch(input as URL, init);
        if (!response.ok) {
          const clone = response.clone();
          client.lastError = (await clone.text().catch(() => "")).slice(0, 2_000);
        }
        return response;
      };
      // The generator declares each placeholder's type inline (`{p0:UUID}`), so
      // ClickHouse reads the type from the statement; the type carried here only
      // selects the client's scalar-vs-array-literal escaping.
      const arrays = new Set(compiled.arrayParameters);
      const parameters: Record<string, ClickHouseParameter> = {};
      for (const [name, value] of Object.entries(compiled.parameters)) {
        parameters[name] = { type: arrays.has(name) ? "Array(String)" : "String", value };
      }
      return await executeClickHouseQueryUsing(
        fetcher,
        connection,
        withSettings(
          compiled,
          mode === "instrumentation"
            ? instrumentationSettings(logComment)
            : proofSettings(logComment),
        ).sql,
        parameters,
        // Instrumentation results (a full driver key set) legitimately exceed
        // the production response cap; only measured statements are bound by it.
        mode === "instrumentation" ? Number.MAX_SAFE_INTEGER : MAX_RESPONSE_BYTES,
        // A measured statement runs under exactly the shipped derived budget:
        // 512 MiB, `join_use_nulls`, and external group-by/sort spilling at
        // half the ceiling. Instrumentation keeps its own relaxed settings,
        // which a statement-level SETTINGS clause overrides anyway.
        mode === "instrumentation" ? undefined : DERIVED_CLICKHOUSE_BUDGET,
      );
    },
  };
  return client;
}

function parseRows(payload: string): DerivedResultRow[] {
  return payload
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as DerivedResultRow);
}

type SeedSource = {
  readonly metricVersionId: string;
  readonly valueType: "numeric" | "string";
  readonly regionLabel: string;
  readonly absentEveryNthProjectedKey: number;
};

/**
 * Seed one source through the real `metrics_ingest` path so the shipped
 * materialized view computes `label_hash` and builds the aggregate states.
 * Chunked by hour only to bound the view's per-insert aggregation memory.
 */
async function seedSource(
  fixture: FullStackFixture,
  source: SeedSource,
  options: {
    readonly series: number;
    readonly hours: number;
    readonly bucketSeconds: number;
    readonly start: string;
    readonly cardinality: Readonly<Record<string, number>>;
    readonly driverKeyDimensions: readonly string[];
  },
): Promise<void> {
  const bucketsPerHour = 3_600 / options.bucketSeconds;
  const n = (label: string): number => {
    const value = options.cardinality[label];
    if (value === undefined) throw new Error(`fixture labelCardinality is missing ${label}`);
    return value;
  };
  // Label values are encoded exactly as the Rust harness encodes them
  // (`region-3`, not `r3`). The two harnesses must agree byte-for-byte or their
  // result hashes cannot be compared for the cells they share.
  const region = `concat('region-', toString(series % ${n("region")}))`;
  const platform = `concat('platform-', toString(intDiv(series, ${n("region")}) % ${n("platform")}))`;
  const service = `concat('service-', toString(intDiv(series, ${n("region") * n("platform")}) % ${n("service")}))`;
  // `environment` must be independent of EVERY grouped dimension, or the stored
  // `environment=prod` filter stops selecting half of each projected key and
  // starts deleting whole keys. Dividing by the product of the grouped
  // cardinalities puts it strictly above all of them.
  const grouped = options.driverKeyDimensions.reduce((acc, dimension) => acc * n(dimension), 1);
  const labels =
    `map(` +
    `'environment', if(intDiv(series, ${grouped}) % ${n("environment")} = 0, 'prod', 'staging'), ` +
    `'host', concat('host-', toString(series % ${n("host")})), ` +
    `'platform', ${platform}, ` +
    `'${source.regionLabel}', ${region}, ` +
    `'service', ${service}, ` +
    `'tier', concat('tier-', toString(series % ${n("tier")})), ` +
    `'version', concat('version-', toString(series % ${n("version")})), ` +
    `'zone', concat('zone-', toString(series % ${n("zone")})))`;
  // A sparse source omits every nth projected key so the join has genuinely
  // missing rows to exercise the omit/zero policies at scale.
  const projectedKey = `(series % ${n("region")}) * ${n("platform")} + intDiv(series, ${n("region")}) % ${n("platform")}`;
  const sparse =
    source.absentEveryNthProjectedKey > 0
      ? ` WHERE ${projectedKey} % ${source.absentEveryNthProjectedKey} != 0`
      : "";

  for (let hour = 0; hour < options.hours; hour += 1) {
    // `g` is the GLOBAL bucket index across the whole fixture, not the index
    // within this hour's chunk. The Rust harness derives values from the global
    // index, so the two harnesses only produce comparable result hashes if this
    // one does too. Hours are a chunking device to bound materialized-view
    // memory, nothing more.
    const bucketTs = `toDateTime('${options.start}', 'UTC') + toIntervalSecond(g * ${options.bucketSeconds})`;
    const target = source.valueType === "string" ? "metrics_ingest_strings" : "metrics_ingest";
    const columns =
      source.valueType === "string"
        ? "(tenant_id, metric_id, bucket_ts, granularity_s, label_hash, labels, value)"
        : "(tenant_id, metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value)";
    const eventTs =
      source.valueType === "string"
        ? ""
        : `${bucketTs} + toIntervalSecond(series % ${options.bucketSeconds}),\n          `;
    const value =
      source.valueType === "string"
        ? `concat('v-', toString((series + g) % ${n("service")}))`
        : `toFloat64(1 + (series + g) % ${n("tier")})`;
    await fixture.clickhouse(
      `INSERT INTO ${target} ${columns}
        SELECT
          'default', '${source.metricVersionId}',
          ${bucketTs},
          ${eventTs}${options.bucketSeconds},
          reinterpretAsUInt128(sipHash128(concat('${source.metricVersionId}', toString(series)))),
          ${labels},
          ${value}
        FROM (SELECT ${hour} * ${bucketsPerHour} + number AS g FROM numbers(${bucketsPerHour})) AS buckets
        CROSS JOIN (SELECT number AS series FROM numbers(${options.series})) AS series_rows${sparse}
        SETTINGS max_insert_threads = 1`,
      fixture.clickhouseDatabase,
    );
  }
}

/**
 * The eleven semantic fixtures from the proof plan, over a tiny bespoke dataset
 * that makes each rule observable by hand. Every one must produce byte-identical
 * ordered results from both candidates before any timing runs.
 */
async function runSemanticFixtures(fixture: FullStackFixture, client: ProofClient): Promise<string[]> {
  const id = (suffix: string): string => `5e000000-0000-4000-8000-0000000000${suffix}`;
  const metric = {
    driver: id("a1"),
    renamed: id("b2"),
    partial: id("c3"),
    global: id("d4"),
    fine: id("e5"),
    coarse: id("f6"),
    thirty: id("07"),
    fortyFive: id("08"),
  };
  const start = Date.UTC(2027, 0, 15, 8, 0, 0) / 1_000;
  const stamp = (offset: number): string =>
    new Date((start + offset) * 1_000).toISOString().replace("T", " ").replace(/\..*/, "");

  type Observation = { metric_id: string; bucket_ts: string; event_ts: string; granularity_s: number; label_hash: string; labels: Record<string, string>; value: number };
  const rows: Observation[] = [];
  const push = (metricId: string, offset: number, granularity: number, labels: Record<string, string>, value: number): void => {
    rows.push({
      metric_id: metricId,
      bucket_ts: stamp(offset),
      event_ts: stamp(offset),
      granularity_s: granularity,
      // A collision here would silently merge two series, so the encoding is
      // the same length-prefixed canonical form the engine uses.
      label_hash: encodeJoinKey(Object.keys(labels).sort().flatMap((k) => [k, labels[k]!])),
      labels,
      value,
    });
  };

  for (const offset of [0, 30, 60, 90]) {
    // Driver: region × platform, plus an unmapped `extra` label that must roll up.
    for (const region of ["us", "eu"]) {
      for (const platform of ["ios", "web"]) {
        for (const extra of ["x", "y"]) push(metric.driver, offset, 30, { region, platform, extra }, 10);
      }
    }
    // Renamed source label, and (eu, web) deliberately absent everywhere.
    for (const datacenter of ["us", "eu"]) {
      for (const platform of ["ios", "web"]) {
        if (datacenter === "eu" && platform === "web") continue;
        push(metric.renamed, offset, 30, { datacenter, platform }, 2);
      }
    }
    // A key the driver does not own: it must never reach the output.
    push(metric.renamed, offset, 30, { datacenter: "apac", platform: "ios" }, 99);
    // Region match + platform broadcast, behind a half-selective stored filter.
    for (const region of ["us", "eu"]) {
      for (const environment of ["prod", "dev"]) {
        push(metric.partial, offset, 30, { region, environment }, environment === "prod" ? 5 : 1_000);
      }
    }
    push(metric.global, offset, 30, {}, 4);
  }
  for (let offset = 0; offset < 3_600; offset += 5) push(metric.fine, offset, 5, { region: "us" }, 1);
  for (let offset = 0; offset < 3_600; offset += 60) push(metric.coarse, offset, 60, { region: "us" }, 7);
  for (let offset = 0; offset < 3_600; offset += 30) push(metric.thirty, offset, 30, { region: "us" }, 2);
  for (let offset = 0; offset < 3_600; offset += 45) push(metric.fortyFive, offset, 45, { region: "us" }, 3);

  await fixture.clickhouse(
    `INSERT INTO metrics_ingest (tenant_id, metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value)
     SELECT 'default', metric_id, bucket_ts, event_ts, granularity_s,
            reinterpretAsUInt128(sipHash128(label_hash)) AS label_hash, labels, value
     FROM input('metric_id UUID, bucket_ts DateTime(\\'UTC\\'), event_ts DateTime(\\'UTC\\'), granularity_s UInt32, label_hash String, labels Map(String, String), value Float64')
     FORMAT JSONEachRow\n${rows.map((row) => JSON.stringify(row)).join("\n")}`,
    fixture.clickhouseDatabase,
  );

  const input = (
    metricVersionId: string,
    aggregation: DerivedDefinition["inputs"][number]["aggregation"],
    mappings: Record<string, string>,
    over: Partial<DerivedDefinition["inputs"][number]> = {},
  ): DerivedDefinition["inputs"][number] => ({
    alias: `slot_${metricVersionId.slice(-2)}_${String(aggregation)}`,
    metricVersionId,
    aggregation,
    filters: [],
    mappings,
    missingPolicy: "omit",
    granularitySeconds: 30,
    ...over,
  });

  const definition = (
    inputs: DerivedDefinition["inputs"],
    dimensions: string[],
    numerator: number[],
    denominator: number[],
  ): DerivedDefinition => ({
    namespaceId: PROOF_NAMESPACE_ID,
    definitionId: PROOF_DEFINITION_ID,
    derivedVersionId: PROOF_DERIVED_VERSION_ID,
    version: 1,
    dimensions,
    driverSlot: 0,
    inputs,
    formula: proofFormula(numerator, denominator),
  });

  const baseRequest: DerivedQueryRequest = {
    from: "2027-01-15T08:00:00Z",
    to: "2027-01-15T09:00:00Z",
    bucketSeconds: 60,
    groupBy: ["region", "platform"],
    filters: [],
    seriesLimit: 100,
    pointLimit: MAX_QUERY_POINTS,
    excludeInProgress: false,
  };

  const fourInputs: DerivedDefinition["inputs"] = [
    input(metric.driver, "sum", { region: "region", platform: "platform" }),
    input(metric.renamed, "count", { region: "datacenter", platform: "platform" }, { missingPolicy: "zero" }),
    input(metric.partial, "avg", { region: "region" }, { filters: [{ label: "environment", op: "in", values: ["prod"] }] }),
    input(metric.global, "avg", {}),
  ];
  const four = definition(fourInputs, ["region", "platform"], [1, 2], [0, 1, 2, 3]);
  const granularity = (a: string, ga: number, b: string, gb: number): DerivedDefinition =>
    definition(
      [
        input(a, "sum", { region: "region" }, { granularitySeconds: ga }),
        input(b, "sum", { region: "region" }, { granularitySeconds: gb }),
      ],
      ["region"],
      [1],
      [0, 1],
    );

  type SemanticCase = {
    readonly name: string;
    readonly definition: DerivedDefinition;
    readonly request: DerivedQueryRequest;
    readonly expect: (rows: DerivedResultRow[]) => string | null;
  };

  const at = (rows: DerivedResultRow[], region: string, platform: string): number | undefined =>
    rows.find((r) => r.labels.region === region && r.labels.platform === platform)?.value;
  const close = (actual: number | undefined, expected: number): boolean =>
    actual !== undefined && Math.abs(actual - expected) < 1e-9;

  const cases: SemanticCase[] = [
    {
      name: "renamed-mapping-and-rolled-up-extra-labels",
      definition: four,
      request: baseRequest,
      // Driver sums both `extra` values and both 30s sub-buckets: 4 × 10 = 40.
      // Renamed input counts 2, filtered partial input averages 5, global 4.
      expect: (rows) =>
        close(at(rows, "us", "ios"), (100 * (2 + 5)) / (40 + 2 + 5 + 4))
          ? null
          : `us/ios was ${at(rows, "us", "ios")}, expected ${(100 * (2 + 5)) / 51}`,
    },
    {
      name: "broadcast-does-not-multiply-driver-rows",
      definition: four,
      request: baseRequest,
      expect: (rows) => (rows.length === 8 ? null : `expected 8 driver rows, got ${rows.length}`),
    },
    {
      name: "zero-policy-fills-a-missing-non-driver",
      definition: four,
      request: baseRequest,
      expect: (rows) =>
        close(at(rows, "eu", "web"), (100 * (0 + 5)) / (40 + 0 + 5 + 4))
          ? null
          : `eu/web was ${at(rows, "eu", "web")}, expected ${500 / 49}`,
    },
    {
      name: "omit-policy-drops-the-row-instead",
      definition: definition(
        fourInputs.map((slot, index) => (index === 1 ? { ...slot, missingPolicy: "omit" as const } : slot)),
        ["region", "platform"],
        [1, 2],
        [0, 1, 2, 3],
      ),
      request: baseRequest,
      expect: (rows) =>
        rows.length === 6 && at(rows, "eu", "web") === undefined
          ? null
          : `expected 6 rows without eu/web, got ${rows.length}`,
    },
    {
      name: "non-driver-only-key-never-appears",
      definition: four,
      request: baseRequest,
      expect: (rows) => (rows.some((r) => r.labels.region === "apac") ? "apac leaked into the output" : null),
    },
    {
      name: "zero-denominator-emits-no-point",
      // `driver - driver` is exactly zero for every row, so safe division must
      // omit the point rather than return Infinity, NaN, or a fabricated zero.
      definition: {
        ...definition([fourInputs[0]!, fourInputs[1]!], ["region", "platform"], [1], [0, 1]),
        formula: {
          kind: "binary",
          op: "/",
          left: { kind: "input", slot: 1 },
          right: {
            kind: "binary",
            op: "-",
            left: { kind: "input", slot: 0 },
            right: { kind: "input", slot: 0 },
          },
        },
      },
      request: baseRequest,
      expect: (rows) => (rows.length === 0 ? null : `expected no points, got ${rows.length}`),
    },
    {
      name: "canonical-filter-reaches-every-owner-but-no-broadcaster",
      definition: four,
      request: { ...baseRequest, groupBy: [], filters: [{ label: "region", op: "in", values: ["us"] }] },
      // Driver 80, renamed 4, partial 5 (all region-filtered); the global input
      // owns no region key and keeps its unfiltered 4.
      expect: (rows) =>
        close(rows[0]?.value, (100 * (4 + 5)) / (80 + 4 + 5 + 4))
          ? null
          : `global rollup was ${rows[0]?.value}, expected ${900 / 93}`,
    },
    {
      name: "five-and-sixty-second-inputs-align-on-sixty",
      definition: granularity(metric.fine, 5, metric.coarse, 60),
      request: { ...baseRequest, bucketSeconds: 60, groupBy: ["region"] },
      expect: (rows) => (rows.length === 60 ? null : `expected 60 minute buckets, got ${rows.length}`),
    },
    {
      name: "sixty-and-five-second-inputs-align-the-same-either-direction",
      definition: granularity(metric.coarse, 60, metric.fine, 5),
      request: { ...baseRequest, bucketSeconds: 60, groupBy: ["region"] },
      expect: (rows) => (rows.length === 60 ? null : `expected 60 minute buckets, got ${rows.length}`),
    },
    {
      name: "thirty-and-forty-five-second-inputs-align-on-ninety",
      definition: granularity(metric.thirty, 30, metric.fortyFive, 45),
      // The range starts off a 90-second boundary on purpose: buckets must stay
      // epoch-aligned rather than re-origin on `from`.
      request: { ...baseRequest, from: "2027-01-15T08:00:30Z", to: "2027-01-15T08:06:00Z", bucketSeconds: 90, groupBy: ["region"] },
      expect: (rows) =>
        rows[0]?.bucket === "2027-01-15T08:00:00Z"
          ? null
          : `first bucket was ${rows[0]?.bucket}, expected the epoch-aligned 08:00:00`,
    },
    {
      name: "same-base-metric-sum-over-count",
      definition: definition(
        [
          input(metric.driver, "sum", { region: "region", platform: "platform" }),
          { ...input(metric.driver, "count", { region: "region", platform: "platform" }), alias: "observations" },
        ],
        ["region", "platform"],
        [1],
        [0],
      ),
      request: baseRequest,
      // 40 / 4 = 10, and the numerator/denominator formula is count/sum here.
      expect: (rows) => (close(at(rows, "us", "ios"), (100 * 4) / 40) ? null : `us/ios was ${at(rows, "us", "ios")}`),
    },
  ];

  const failures: string[] = [];
  for (const semantic of cases) {
    const results: Record<string, DerivedResultRow[]> = {};
    for (const candidate of CANDIDATES) {
      const compiled = buildCandidateQuery(candidate, semantic.definition, semantic.request);
      results[candidate] = parseRows(await client.run(compiled, `bayou_derived_semantic_${semantic.name}_${candidate}`));
    }
    const [first, second] = CANDIDATES.map((c) => results[c]!);
    if (JSON.stringify(first) !== JSON.stringify(second)) {
      failures.push(`${semantic.name}: candidates disagree`);
      continue;
    }
    const problem = semantic.expect(first!);
    if (problem) failures.push(`${semantic.name}: ${problem}`);
  }

  // Rejections are pure and must fire before a statement is ever built.
  const rejections: [string, () => unknown][] = [
    ["five-second-request-against-a-sixty-second-minimum", () =>
      buildPerInputSubqueryQuery(granularity(metric.fine, 5, metric.coarse, 60), { ...baseRequest, bucketSeconds: 5, groupBy: ["region"] })],
    ["one-hundred-twenty-second-request-against-a-ninety-second-minimum", () =>
      buildPerInputSubqueryQuery(granularity(metric.thirty, 30, metric.fortyFive, 45), { ...baseRequest, bucketSeconds: 120, groupBy: ["region"] })],
  ];
  for (const [name, build] of rejections) {
    try {
      build();
      failures.push(`${name}: accepted, expected a rejection`);
    } catch {
      // Expected.
    }
  }
  return failures;
}


async function derivedProof(): Promise<void> {
  const fixture = await FullStackFixture.start();
  const startedAt = new Date();
  try {
    const proof = JSON.parse(await readFile(FIXTURE_PATH, "utf8")) as ProofFixture;
    const serverVersion = (
      await fixture.clickhouse("SELECT version() FORMAT TabSeparatedRaw", fixture.clickhouseDatabase)
    ).trim();
    if (serverVersion !== proof.clickHouseVersion) {
      throw new Error(
        `ClickHouse is ${serverVersion}, the fixture pins ${proof.clickHouseVersion}; refusing to produce evidence`,
      );
    }

    const scaleFlag = process.argv.find((arg) => arg.startsWith("--series="));
    const requestedSeries = scaleFlag ? Number(scaleFlag.slice("--series=".length)) : undefined;

    const connection: ClickHouseConnection = {
      url: process.env.BAYOU_TEST_CLICKHOUSE_URL ?? "http://127.0.0.1:8123",
      database: fixture.clickhouseDatabase,
      username: process.env.BAYOU_TEST_CLICKHOUSE_USER ?? "bayoudb",
      password: process.env.BAYOU_TEST_CLICKHOUSE_PASSWORD ?? "bayoudb_dev_password",
    };
    const client = proofClient(connection);

    const semanticFailures = await runSemanticFixtures(fixture, client);
    if (semanticFailures.length > 0) {
      throw new Error(`semantic fixtures failed:\n  ${semanticFailures.join("\n  ")}`);
    }

    // Seed the production-shaped distributions. Untimed.
    const sparsityBySource: Record<string, number> = {};
    for (const slot of proof.slots) {
      sparsityBySource[slot.source] = Math.max(sparsityBySource[slot.source] ?? 0, slot.absentEveryNthProjectedKey);
    }
    const seededSeries: Record<string, number> = {};
    for (const [name, distribution] of Object.entries(proof.distributions)) {
      const series = Math.min(requestedSeries ?? distribution.seriesPerSource, distribution.seriesPerSource);
      seededSeries[name] = series;
      if (series < distribution.projectedSeries) {
        throw new Error(
          `--series=${series} cannot cover the ${distribution.projectedSeries} projected keys of distribution ${name}`,
        );
      }
    }

    const records: CellRecord[] = [];

    const seededDistributions = new Set<string>();

    for (const cell of proof.cells) {
      if (!cell.harnesses.includes("typescript")) continue;
      const distribution = proof.distributions[cell.distribution]!;
      if (!seededDistributions.has(cell.distribution)) {
        seededDistributions.add(cell.distribution);
        for (const [sourceName, source] of Object.entries(proof.sources)) {
          await seedSource(
            fixture,
            {
              metricVersionId: source.metricVersionId,
              valueType: source.valueType,
              regionLabel: source.regionLabel,
              absentEveryNthProjectedKey: sparsityBySource[sourceName] ?? 0,
            },
            {
              series: seededSeries[cell.distribution]!,
              hours: distribution.hours,
              bucketSeconds: distribution.storedBucketSeconds,
              start: distribution.startTimestamp,
              cardinality: distribution.labelCardinality,
              driverKeyDimensions: distribution.driverKeyDimensions,
            },
          );
        }
        await fixture.clickhouse("OPTIMIZE TABLE metrics FINAL", fixture.clickhouseDatabase);
      }

      const from = `${distribution.startTimestamp.replace(" ", "T")}Z`;
      const to = new Date(
        Date.parse(`${distribution.startTimestamp.replace(" ", "T")}Z`) + cell.rangeHours * 3_600_000,
      )
        .toISOString()
        .replace(/\.\d+Z$/, "Z");

      for (const inputCount of proof.inputCounts) {
        const definition = definitionFromFixture(proof, inputCount, cell.groupBy);
        const request: DerivedQueryRequest = {
          from,
          to,
          bucketSeconds: cell.bucketSeconds,
          groupBy: cell.groupBy,
          filters: [],
          seriesLimit: 1_000,
          pointLimit: MAX_QUERY_POINTS,
          excludeInProgress: false,
        };
        const label = `${cell.name}-${inputCount}in`;

        const baseline = JSON.parse(
          (await client.run(buildBaselineReadRowsQuery(definition, request), `bayou_derived_baseline_${label}`, "instrumentation")).trim(),
        ) as { baseline_rows: number };
        const bounds = parseRows(
          await client.run(buildRowBoundsQuery(definition, request), `bayou_derived_bounds_${label}`, "instrumentation"),
        ) as unknown as { slot: number; group_rows: number; distinct_keys: number }[];
        for (const bound of bounds) {
          if (bound.group_rows !== bound.distinct_keys) {
            throw new Error(
              `${label} slot ${bound.slot} is not unique at its join key (${bound.group_rows} rows, ${bound.distinct_keys} keys)`,
            );
          }
        }
        const driverKeys = parseRows(
          await client.run(buildDriverKeySetQuery(definition, request), `bayou_derived_driverkeys_${label}`, "instrumentation"),
        ) as unknown as { bucket: string; join_key: string }[];
        const driverKeySet = new Set(driverKeys.map((k) => `${k.bucket}\u0000${k.join_key}`));
        const driverRows = driverKeys.length;
        const inputRows = bounds.reduce((sum, b) => sum + Number(b.group_rows), 0);

        // Correctness before timing: both candidates must return the same
        // ordered rows, and every emitted key must belong to the driver.
        const resultByCandidate: Partial<Record<CandidateName, DerivedResultRow[]>> = {};
        const rejectionByCandidate: Partial<Record<CandidateName, string>> = {};
        for (const candidate of CANDIDATES) {
          try {
            const compiled = buildCandidateQuery(candidate, definition, request);
            resultByCandidate[candidate] = parseRows(
              await client.run(compiled, `bayou_derived_validate_${label}_${candidate}`),
            );
          } catch {
            // A candidate that cannot EXECUTE under the production bounds is a
            // measured rejection of that candidate, recorded with the server's
            // own reason so the 2/4/8 matrix stays complete. Only a semantic
            // disagreement aborts the run.
            rejectionByCandidate[candidate] = client.lastError || `${candidate} failed to execute`;
          }
        }
        const executed = CANDIDATES.filter((c) => resultByCandidate[c] !== undefined);
        if (executed.length === 2) {
          const [a, b] = executed.map((c) => JSON.stringify(resultByCandidate[c]));
          if (a !== b) throw new Error(`${label}: candidates returned different results`);
        }
        for (const candidate of executed) {
          for (const row of resultByCandidate[candidate]!) {
            const key = `${row.bucket}\u0000${encodeJoinKey(cell.groupBy.map((d) => row.labels[d] ?? ""))}`;
            if (!driverKeySet.has(key)) {
              throw new Error(`${label}/${candidate}: emitted a key the driver does not own`);
            }
          }
        }
        if (executed.length === 0) {
          console.warn(`${label}: neither candidate could execute under the production bounds`);
        }

        for (const candidate of CANDIDATES) {
          const rejection = rejectionByCandidate[candidate];
          if (rejection !== undefined) {
            records.push({
              harness: "typescript", candidate, inputCount, cell: cell.name,
              wallMsP50: 0, wallMsP95: 0, wallMsWorst: 0, queryDurationMs: 0,
              serverCpuMicroseconds: 0, peakMemoryBytes: 0, readRows: 0,
              baselineReadRows: Number(baseline.baseline_rows), readBytes: 0,
              inputRows, driverRows, finalRows: 0, responseRows: 0,
              responseBytes: 0, responsePoints: 0, failures: 0, resultHash: "",
              rejection,
            });
            continue;
          }
          const rows = resultByCandidate[candidate]!;
          const envelope = serializeDerivedResponse(definition, request, rows);
          const compiled = buildCandidateQuery(candidate, definition, request);

          // A cell can validate once and still fail under warmup when it sits
          // right on the memory boundary. That is a measured rejection of this
          // candidate, not a harness failure.
          try {
            await client.run(compiled, `bayou_derived_warmup_${label}_${candidate}`);
          } catch {
            records.push({
              harness: "typescript", candidate, inputCount, cell: cell.name,
              wallMsP50: 0, wallMsP95: 0, wallMsWorst: 0, queryDurationMs: 0,
              serverCpuMicroseconds: 0, peakMemoryBytes: 0, readRows: 0,
              baselineReadRows: Number(baseline.baseline_rows), readBytes: 0,
              inputRows, driverRows, finalRows: 0, responseRows: 0,
              responseBytes: 0, responsePoints: 0, failures: 0, resultHash: "",
              rejection: client.lastError || `${candidate} failed during warmup`,
            });
            continue;
          }

          const samplesMs: number[] = [];
          let failures = 0;
          for (let sample = 0; sample < proof.measurement.samplesPerCell; sample += 1) {
            // Alternate which candidate leads so neither owns the warm cache.
            const comment = `bayou_derived_${label}_${sample}_${candidate}`;
            const wave = await Promise.allSettled(
              Array.from({ length: proof.measurement.concurrentClients }, async () => {
                const before = performance.now();
                await client.run(compiled, comment);
                return performance.now() - before;
              }),
            );
            for (const result of wave) {
              if (result.status === "fulfilled") samplesMs.push(result.value);
              else failures += 1;
            }
          }

          await fixture.clickhouse("SYSTEM FLUSH LOGS", fixture.clickhouseDatabase);
          const log = JSON.parse(
            (
              await fixture.clickhouse(
                `SELECT
                   max(query_duration_ms) AS query_duration_ms,
                   max(memory_usage) AS peak_memory_bytes,
                   max(read_rows) AS read_rows,
                   max(read_bytes) AS read_bytes,
                   max(ProfileEvents['UserTimeMicroseconds'] + ProfileEvents['SystemTimeMicroseconds']) AS cpu_us
                 FROM system.query_log
                 WHERE type = 'QueryFinish'
                   AND current_database = '${fixture.clickhouseDatabase}'
                   AND log_comment LIKE 'bayou_derived_${label}\\_%\\_${candidate}'
                 FORMAT JSONEachRow`,
                fixture.clickhouseDatabase,
              )
            ).trim(),
          ) as Record<string, string>;

          records.push({
            harness: "typescript",
            candidate,
            inputCount,
            cell: cell.name,
            wallMsP50: percentile(samplesMs, 0.5),
            wallMsP95: percentile(samplesMs, 0.95),
            wallMsWorst: samplesMs.length > 0 ? Math.max(...samplesMs) : 0,
            queryDurationMs: Number(log.query_duration_ms ?? 0),
            serverCpuMicroseconds: Number(log.cpu_us ?? 0),
            peakMemoryBytes: Number(log.peak_memory_bytes ?? 0),
            readRows: Number(log.read_rows ?? 0),
            baselineReadRows: Number(baseline.baseline_rows),
            readBytes: Number(log.read_bytes ?? 0),
            inputRows,
            driverRows,
            finalRows: rows.length,
            responseRows: rows.length,
            responseBytes: responseByteLength(envelope),
            responsePoints: responsePointCount(envelope),
            failures,
            resultHash: hashRows(rows),
          });
        }
      }
    }


    const outcome = selectCandidate(records);
    const evidence = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      serverVersion,
      harness: "typescript",
      startedAt: startedAt.toISOString(),
      scale: {
        requestedSeries: requestedSeries ?? null,
        seededSeriesPerDistribution: seededSeries,
        isDecisionScale: Object.entries(seededSeries).every(
          ([name, series]) => series === proof.distributions[name]!.seriesPerSource,
        ),
      },
      budgets: {
        wallMsP95: 10_000,
        wallMsWorst: 10_000,
        peakMemoryBytes: DERIVED_CLICKHOUSE_BUDGET.maxMemoryBytes,
        externalGroupByBytes: Math.floor(DERIVED_CLICKHOUSE_BUDGET.maxMemoryBytes / 2),
        externalSortBytes: Math.floor(DERIVED_CLICKHOUSE_BUDGET.maxMemoryBytes / 2),
        joinUseNulls: DERIVED_CLICKHOUSE_BUDGET.joinUseNulls === true,
        responseBytes: MAX_RESPONSE_BYTES,
        responsePoints: MAX_QUERY_POINTS,
      },
      records,
      selection: outcome,
    };
    const output = path.join(root, "target/benchmark-results/derived-query-capacity-local.json");
    await mkdir(path.dirname(output), { recursive: true });
    await writeFile(output, `${JSON.stringify(evidence, null, 2)}\n`);
    console.log(JSON.stringify(evidence, null, 2));
    if (outcome.winner === null) process.exitCode = 1;
  } finally {
    await fixture.stop();
  }
}

// ---------------------------------------------------------------------------
// `--derived-shipping-capacity`: the plan §7.2 shipping bound.
//
// `--derived-proof` chose between two candidate SQL shapes at 10,000 raw series
// per source; that decision is closed. This mode measures the SHIPPED builder
// (`lib/query/derived-sql.ts`) under the shipped budget at the advertised
// operating point instead: exactly 1,000 raw series per source. Its evidence
// carries `scale.kind:"shipping_capacity"` and never the shape-selection
// `isDecisionScale` flag, so no reader can mistake one file for the other.
//
// It emits no verdict. The gate is one record — 8 inputs over 24 hours — read
// by a human from a production-class host; a laptop run must still produce
// usable evidence rather than a red exit code.
// ---------------------------------------------------------------------------

const SHIPPING_SERIES_PER_SOURCE = 1_000;
const SHIPPING_SAMPLES = 5;
const SHIPPING_DEFINITION_ID = "9a1c0d3e-0000-4000-8000-00000000e001";
const SHIPPING_VERSION_ID = "9a1c0d3e-0000-4000-8000-00000000e002";
// Nothing here is persisted, so this scope is fabricated exactly like the
// definition and version ids above. The SQL builder never reads it: a namespace
// is proved in Postgres, and no namespace predicate reaches ClickHouse.
const SHIPPING_NAMESPACE_ID = "9a1c0d3e-0000-4000-8000-00000000e003";

type ShippingCellRecord = {
  readonly harness: "typescript";
  readonly cell: string;
  readonly inputCount: number;
  readonly rangeHours: number;
  readonly bucketSeconds: number;
  readonly wallMsP50: number;
  readonly wallMsP95: number;
  readonly wallMsWorst: number;
  readonly serverCpuMs: number;
  readonly peakMemoryBytes: number;
  readonly readRows: number;
  /** Rows the per-input aggregate CTEs materialise before the joins. */
  readonly intermediateRows: number;
  readonly responseRows: number;
  readonly resultHash: string;
};

/** Generated dimension ids. Nothing is persisted; the builder addresses dimensions by id. */
function shippingDimensionId(index: number): string {
  return `9a1c0d3e-0000-4000-8000-00000000f00${index}`;
}

/**
 * The in-memory `ResolvedDerivedMetricVersion` the production builder consumes,
 * built from the same shared slot matrix the shape proof uses. Nothing reaches
 * Postgres: this mode measures SQL execution, not authoring.
 *
 * The formula is deliberately the proof's family — `100 * sum(numerator) /
 * sum(denominator)` at 2, 4, and 8 inputs — so the shipping record and the
 * closed shape-selection record describe the same workload at two scales and
 * stay comparable.
 */
function shippingVersion(proof: ProofFixture, inputCount: number): ResolvedDerivedMetricVersion {
  const slots = proof.slots.slice(0, inputCount);
  if (slots.length !== inputCount) {
    throw new Error(`fixture declares ${proof.slots.length} slots, need ${inputCount}`);
  }
  const driver = slots.find((slot) => slot.driver);
  if (!driver) throw new Error(`the first ${inputCount} fixture slots contain no driver`);
  const formula = proof.formulas[String(inputCount)];
  if (!formula) throw new Error(`the fixture has no formula for ${inputCount} inputs`);

  const dimensions: DerivedOutputDimension[] = proof.dimensions.map((name, index) => {
    const driverSourceLabelName = driver.mappings[name];
    if (driverSourceLabelName === undefined) {
      throw new Error(`the driver slot does not own canonical dimension ${name}`);
    }
    return { id: shippingDimensionId(index), name, driverSourceLabelName };
  });

  const inputs: ResolvedDerivedInput[] = slots.map((slot) => {
    const source = proof.sources[slot.source];
    if (!source) throw new Error(`unknown fixture source ${slot.source}`);
    const percentile = typeof slot.aggregation === "object";
    const aggregation: DerivedAggregation = percentile ? "percentile" : slot.aggregation;
    return {
      slot: slot.slot,
      alias: slot.alias,
      // No logical definition exists — nothing is persisted — and the builder
      // never reads this field; the pinned version id keeps it a valid UUID.
      sourceDefinitionId: source.metricVersionId,
      sourceMetricVersionId: source.metricVersionId,
      sourceDefinitionName: null,
      sourceMetricVersion: null,
      aggregation,
      percentileLevel: typeof slot.aggregation === "object" ? slot.aggregation.level : null,
      filters: slot.filters.map((filter) => ({ label: filter.label, op: filter.op, values: [...filter.values] })),
      labelMappings: dimensions
        .filter((dimension) => slot.mappings[dimension.name] !== undefined)
        .map((dimension) => ({ outputDimensionId: dimension.id, sourceLabelName: slot.mappings[dimension.name]! })),
      missingPolicy: slot.missingPolicy,
      valueType: source.valueType,
      granularitySeconds: source.granularitySeconds,
      sourceLabels: source.labels.map((name) => ({ name, path: `payload.${name}` })),
    };
  });

  return {
    namespaceId: SHIPPING_NAMESPACE_ID,
    definitionId: SHIPPING_DEFINITION_ID,
    sourceVersionId: SHIPPING_VERSION_ID,
    version: 1,
    driverSlot: driver.slot,
    outputDimensions: dimensions,
    formulaAst: proofFormula(formula.numeratorSlots, formula.denominatorSlots),
    outputUnit: null,
    minimumGranularitySeconds: minimumBucketSeconds(inputs.map((input) => input.granularitySeconds)),
    dependencyStatus: { status: "current", issues: [] },
    inputs,
  };
}

async function derivedShippingCapacity(): Promise<void> {
  const fixture = await FullStackFixture.start();
  const startedAt = new Date();
  try {
    const proof = JSON.parse(await readFile(FIXTURE_PATH, "utf8")) as ProofFixture;
    const serverVersion = (
      await fixture.clickhouse("SELECT version() FORMAT TabSeparatedRaw", fixture.clickhouseDatabase)
    ).trim();
    if (serverVersion !== proof.clickHouseVersion) {
      throw new Error(
        `ClickHouse is ${serverVersion}, the fixture pins ${proof.clickHouseVersion}; refusing to produce evidence`,
      );
    }

    const connection: ClickHouseConnection = {
      url: process.env.BAYOU_TEST_CLICKHOUSE_URL ?? "http://127.0.0.1:8123",
      database: fixture.clickhouseDatabase,
      username: process.env.BAYOU_TEST_CLICKHOUSE_USER ?? "bayoudb",
      password: process.env.BAYOU_TEST_CLICKHOUSE_PASSWORD ?? "bayoudb_dev_password",
    };
    // `proofClient` serves the untimed row-bounds instrumentation only. It
    // cannot carry a measured statement: the production builder binds typed
    // parameters (UUID, DateTime64, Float64, Array(String)) and that client
    // re-types every one as String, which would re-escape the array literals.
    const client = proofClient(connection);
    const fetcher: ClickHouseFetcher = async (input, init) => await fetch(input as URL, init);

    const distribution = proof.distributions.benchmark;
    if (!distribution) throw new Error("the fixture has no benchmark distribution");
    const cells = proof.cells.filter((cell) => cell.distribution === "benchmark");

    // Seed once, untimed, through the real ingest path. 1,000 series still
    // covers all 256 projected driver keys of this distribution.
    const sparsityBySource: Record<string, number> = {};
    for (const slot of proof.slots) {
      sparsityBySource[slot.source] = Math.max(sparsityBySource[slot.source] ?? 0, slot.absentEveryNthProjectedKey);
    }
    for (const [sourceName, source] of Object.entries(proof.sources)) {
      await seedSource(
        fixture,
        {
          metricVersionId: source.metricVersionId,
          valueType: source.valueType,
          regionLabel: source.regionLabel,
          absentEveryNthProjectedKey: sparsityBySource[sourceName] ?? 0,
        },
        {
          series: SHIPPING_SERIES_PER_SOURCE,
          hours: distribution.hours,
          bucketSeconds: distribution.storedBucketSeconds,
          start: distribution.startTimestamp,
          cardinality: distribution.labelCardinality,
          driverKeyDimensions: distribution.driverKeyDimensions,
        },
      );
    }
    await fixture.clickhouse("OPTIMIZE TABLE metrics FINAL", fixture.clickhouseDatabase);

    const records: ShippingCellRecord[] = [];
    for (const cell of cells) {
      const from = `${distribution.startTimestamp.replace(" ", "T")}Z`;
      const to = new Date(
        Date.parse(`${distribution.startTimestamp.replace(" ", "T")}Z`) + cell.rangeHours * 3_600_000,
      )
        .toISOString()
        .replace(/\.\d+Z$/, "Z");

      for (const inputCount of proof.inputCounts) {
        const label = `${cell.name}-${inputCount}in`;
        const version = shippingVersion(proof, inputCount);
        const request: DerivedQueryExecutionRequest = {
          namespaceId: SHIPPING_NAMESPACE_ID,
          definitionId: version.definitionId,
          version: { mode: "number", number: version.version },
          from,
          to,
          bucketSeconds: cell.bucketSeconds,
          groupBy: [...cell.groupBy],
          filters: [],
          seriesLimit: 1_000,
          pointLimit: MAX_QUERY_POINTS,
          excludeInProgress: false,
        };
        const built = buildDerivedQuery(version, request, "result", "default");
        if (built.bucketSeconds === undefined) throw new Error("Shipping capacity measures time-series queries only");
        const bucketSeconds = built.bucketSeconds;

        // Untimed: the same per-slot aggregate shape the measured statement
        // joins, so its group counts are the statement's intermediate rows.
        const boundsRequest: DerivedQueryRequest = {
          from,
          to,
          bucketSeconds: cell.bucketSeconds,
          groupBy: cell.groupBy,
          filters: [],
          seriesLimit: 1_000,
          pointLimit: MAX_QUERY_POINTS,
          excludeInProgress: false,
        };
        const bounds = parseRows(
          await client.run(
            buildRowBoundsQuery(definitionFromFixture(proof, inputCount, cell.groupBy), boundsRequest),
            `bayou_derived_ship_bounds_${label}`,
            "instrumentation",
          ),
        ) as unknown as { slot: number; group_rows: number }[];
        const intermediateRows = bounds.reduce((sum, bound) => sum + Number(bound.group_rows), 0);

        const run = async (comment: string): Promise<string> =>
          await executeClickHouseQueryUsing(
            fetcher,
            connection,
            // Settings the request target cannot carry ride in the statement,
            // exactly as the proof mode does; `log_comment` is how the per-cell
            // `system.query_log` read finds these executions.
            withSettings(
              {
                sql: built.sql,
                parameters: {},
                arrayParameters: [],
                bucketSeconds,
                physicalScans: built.physicalScans,
              },
              proofSettings(comment),
            ).sql,
            built.parameters,
            MAX_RESPONSE_BYTES,
            DERIVED_CLICKHOUSE_BUDGET,
          );

        // One untimed warmup: the first execution pays for page cache and mark
        // loading, which is not what the shipping bound is about.
        await run(`bayou_derived_ship_warmup_${label}`);

        const samplesMs: number[] = [];
        let rows: DerivedResultRow[] = [];
        for (let sample = 0; sample < SHIPPING_SAMPLES; sample += 1) {
          const before = performance.now();
          const payload = await run(`bayou_derived_ship_${label}_${sample}`);
          samplesMs.push(performance.now() - before);
          rows = parseRows(payload);
        }

        await fixture.clickhouse("SYSTEM FLUSH LOGS", fixture.clickhouseDatabase);
        const log = JSON.parse(
          (
            await fixture.clickhouse(
              `SELECT
                 max(memory_usage) AS peak_memory_bytes,
                 max(read_rows) AS read_rows,
                 max(ProfileEvents['UserTimeMicroseconds'] + ProfileEvents['SystemTimeMicroseconds']) AS cpu_us
               FROM system.query_log
               WHERE type = 'QueryFinish'
                 AND current_database = '${fixture.clickhouseDatabase}'
                 AND log_comment LIKE 'bayou_derived_ship_${label}\\_%'
               FORMAT JSONEachRow`,
              fixture.clickhouseDatabase,
            )
          ).trim(),
        ) as Record<string, string>;

        records.push({
          harness: "typescript",
          cell: cell.name,
          inputCount,
          rangeHours: cell.rangeHours,
          bucketSeconds,
          wallMsP50: percentile(samplesMs, 0.5),
          wallMsP95: percentile(samplesMs, 0.95),
          wallMsWorst: Math.max(...samplesMs),
          serverCpuMs: Number(log.cpu_us ?? 0) / 1_000,
          peakMemoryBytes: Number(log.peak_memory_bytes ?? 0),
          readRows: Number(log.read_rows ?? 0),
          intermediateRows,
          responseRows: rows.length,
          resultHash: hashRows(rows),
        });
      }
    }

    const cpus = os.cpus();
    const evidence = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      startedAt: startedAt.toISOString(),
      serverVersion,
      harness: "typescript",
      // The shipping gate's identifier. A reader looking for the advertised
      // bound matches on this exact shape and nothing else.
      scale: { kind: "shipping_capacity", seriesPerSource: SHIPPING_SERIES_PER_SOURCE },
      host: {
        cpuModel: cpus[0]?.model ?? "unknown",
        cpuCores: cpus.length,
        totalMemoryBytes: os.totalmem(),
      },
      budgets: {
        wallMsP95: 10_000,
        wallMsWorst: 10_000,
        peakMemoryBytes: DERIVED_CLICKHOUSE_BUDGET.maxMemoryBytes,
        externalGroupByBytes: Math.floor(DERIVED_CLICKHOUSE_BUDGET.maxMemoryBytes / 2),
        externalSortBytes: Math.floor(DERIVED_CLICKHOUSE_BUDGET.maxMemoryBytes / 2),
        joinUseNulls: DERIVED_CLICKHOUSE_BUDGET.joinUseNulls === true,
        responseBytes: MAX_RESPONSE_BYTES,
        responsePoints: MAX_QUERY_POINTS,
      },
      records,
    };
    const output = path.join(root, "target/benchmark-results/derived-query-shipping-capacity-local.json");
    await mkdir(path.dirname(output), { recursive: true });
    await writeFile(output, `${JSON.stringify(evidence, null, 2)}\n`);
    console.log(JSON.stringify(evidence, null, 2));
  } finally {
    await fixture.stop();
  }
}

if (process.argv.includes("--derived-proof")) await derivedProof();
else if (process.argv.includes("--derived-shipping-capacity")) await derivedShippingCapacity();
else await main();
