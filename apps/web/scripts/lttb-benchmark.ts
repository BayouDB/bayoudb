import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { chromium } from "@playwright/test";
import { executeQueryUsing } from "../lib/query/service";
import { buildMetricVersionsQuery, type BuiltMetricQuery } from "../lib/query/sql";
import type { MetricQueryRequest } from "../lib/query/contract";
import type { QueryResponse, ResolvedMetricVersion } from "../lib/query/types";
import { buildLttbPrototype } from "./lttb-prototype";

// Run from apps/web with Node (the production runtime):
// node --conditions react-server --import tsx scripts/lttb-benchmark.ts
const root = fileURLToPath(new URL("../../../", import.meta.url));
const output = process.env.LTTB_OUTPUT ?? `${root}/target/benchmark-results/lttb`;
const smoke = process.env.LTTB_SMOKE === "1";
const production = process.env.LTTB_IMPLEMENTATION === "production";
const hours = smoke ? 3 : 168;
const samples = Number(process.env.LTTB_SAMPLES ?? 5);
assert(Number.isInteger(samples) && samples >= 3 && samples <= 20);
const database = `bayou_test_lttb_${randomUUID().replaceAll("-", "")}`;
const tenant = "lttb-benchmark";
const start = "2026-09-01T00:00:00Z";
const end = new Date(Date.parse(start) + hours * 3600_000).toISOString();
const buckets = hours * 3600 / 5;
const namespaceId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
const budget = { max_memory_usage: 256 * 1024 * 1024, max_bytes_before_external_group_by: 128 * 1024 * 1024,
  max_bytes_before_external_sort: 128 * 1024 * 1024, max_execution_time: 10, max_rows_to_read: 5_000_000,
  max_result_rows: 1_300_000, max_result_bytes: 384 * 1024 * 1024, result_overflow_mode: "throw",
  use_query_cache: 0, log_queries: 1, log_queries_probability: 1 };
let memoryLimit = budget.max_memory_usage;
const failedQueries: string[] = [];

async function sql(query: string, parameters: BuiltMetricQuery["parameters"] = {}, queryId = randomUUID(), db = database,
  settings: Record<string, string | number> = {}): Promise<string> {
  const url = new URL(process.env.BAYOU_TEST_CLICKHOUSE_URL ?? "http://127.0.0.1:8123");
  if (db) url.searchParams.set("database", db);
  url.searchParams.set("query_id", queryId);
  for (const [key, value] of Object.entries({ ...budget, max_memory_usage: memoryLimit,
    max_bytes_before_external_group_by: memoryLimit / 2, max_bytes_before_external_sort: memoryLimit / 2, ...settings })) url.searchParams.set(key, String(value));
  const form = new FormData();
  form.set("query", query);
  for (const [key, parameter] of Object.entries(parameters)) {
    form.set(`param_${key}`, parameter.type.startsWith("Array(") ? parameter.value : parameter.value.replaceAll("\\", "\\\\"));
  }
  const response = await fetch(url, { method: "POST", body: form, signal: AbortSignal.timeout(30_000),
    headers: { authorization: `Basic ${Buffer.from(`${process.env.BAYOU_TEST_CLICKHOUSE_USER ?? "bayoudb"}:${process.env.BAYOU_TEST_CLICKHOUSE_PASSWORD ?? "bayoudb_dev_password"}`).toString("base64")}` } });
  let text: string;
  try {
    text = await response.text();
    if (!response.ok || /\nCode: \d+\. DB::Exception:/.test(text)) throw new Error(text.slice(0, 1500));
  } catch (error) {
    failedQueries.push(queryId);
    throw new Error(`Query ${queryId}: ${String(error)}`);
  }
  return text;
}
const rows = <T>(text: string): T[] => text.trim() ? text.trim().split("\n").map(line => JSON.parse(line) as T) : [];
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
function metric(index: number): ResolvedMetricVersion {
  return { definitionId: ids[index]!, sourceVersionId: ids[index]!, version: 1, valueType: "numeric", granularitySeconds: 5,
    labels: [{ name: "series", path: "series" }] };
}
function request(index: number, percentile: boolean): MetricQueryRequest {
  return { namespaceId, source: { kind: "metric", definitionId: ids[index]!, version: { mode: "current" },
    aggregation: percentile ? { kind: "percentiles", values: [0.99] } : { kind: "sum" } }, from: start, to: end,
    bucketSeconds: 5, groupBy: ["series"], filters: [], seriesLimit: 10,
    // Benchmark-only bypass: public API continues to reject >50,000 points.
    pointLimit: buckets * 10, excludeInProgress: false };
}
async function normalize(text: string, req: MetricQueryRequest, index: number): Promise<QueryResponse> {
  return executeQueryUsing(req, { resolve: async () => [metric(index)], execute: async () => text,
    executeDerived: async () => { throw new Error("Not exercised"); } }, tenant);
}
type Measurement = { queryId: string; wallMs: number; fetchMs: number; normalizeMs: number; serializeMs: number;
  upstreamBytes: number; responseBytes: number; points: number; server?: Record<string, number> };

async function measure(built: BuiltMetricQuery, req: MetricQueryRequest, index: number) {
  global.gc?.();
  const queryId = randomUUID();
  const begin = performance.now();
  const text = await sql(built.sql, built.parameters, queryId);
  const fetched = performance.now();
  const result = await normalize(text, req, index);
  const normalized = performance.now();
  const json = JSON.stringify(result);
  const serialized = performance.now();
  const measurement: Measurement = { queryId, wallMs: serialized - begin, fetchMs: fetched - begin,
    normalizeMs: normalized - fetched, serializeMs: serialized - normalized,
    upstreamBytes: Buffer.byteLength(text), responseBytes: Buffer.byteLength(json),
    points: result.series.reduce((n, series) => n + series.points.length, 0) };
  return { measurement, result, json };
}

async function main() {
  await mkdir(output, { recursive: true });
  const version = (await sql("SELECT version() FORMAT TabSeparatedRaw", {}, randomUUID(), "")).trim();
  // Discovery is scoped to this run's isolated database; no application rows are read.
  await sql("SELECT name FROM system.databases ORDER BY name LIMIT 1000 FORMAT JSONEachRow", {}, randomUUID(), "");
  await sql(`CREATE DATABASE ${database}`, {}, randomUUID(), "");
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const schema = JSON.parse(await readFile(`${root}/apps/web/lib/storage/schema.json`, "utf8")) as { objects: { name: string; sql: string }[] };
    for (const name of ["metrics", "metrics_ingest", "mv_metrics_ingest"]) {
      await sql(schema.objects.find(object => object.name === name)!.sql);
    }
    const discovery: Record<string, unknown> = {};
    for (const [name, query] of Object.entries({
      tables: `SELECT name, engine, total_rows, sorting_key, primary_key, partition_key FROM system.tables WHERE database = '${database}' LIMIT 10`,
      columns: `SELECT name, type, comment FROM system.columns WHERE database = '${database}' AND table = 'metrics' ORDER BY position LIMIT 100`,
      indexes: `SELECT name, type_full, expr, granularity FROM system.data_skipping_indices WHERE database = '${database}' LIMIT 10`,
    })) discovery[name] = rows(await sql(`${query} FORMAT JSONEachRow`));
    console.log(`ClickHouse ${version}; seeding isolated canonical schema`);
    // Two insert batches per hour leave partial states to merge. The
    // synthetic hash is an injective fixture ID, not a replacement label encoding.
    for (let index = 0; index < 2; index++) {
      const series = index === 0 ? 1 : 10;
      for (let block = 0; block < hours; block++) for (let observation = 0; observation < 2; observation++) {
        await sql(`INSERT INTO metrics_ingest
SELECT '${tenant}', toUUID('${ids[index]}'), ts, toUInt32(5), toUInt128(s + 1), map('series', toString(s)),
  toFloat64(100 + s * 10 + 20 * sin(t / 700.) + 5 * sin(t / 17.) + if(t % 10007 = 0, 200, 0) + ${observation}), ts
FROM (SELECT number % ${series} AS s, intDiv(number, ${series}) + ${block * 720} AS t,
  toDateTime('${start.replace("T", " ").replace("Z", "")}', 'UTC') + toIntervalSecond(t * 5) AS ts
  FROM numbers(${720 * series}))`, {}, randomUUID(), database, { max_execution_time: 30, max_threads: 2 });
      }
      console.log(`Seeded ${series} series × ${buckets} buckets × 2 observations`);
    }
    // Stop merges only in our disposable table to stabilize read accounting.
    await sql(`SYSTEM STOP MERGES ${database}.metrics`);
    discovery.parts = rows(await sql(`SELECT count() AS parts, sum(rows) AS rows, sum(bytes_on_disk) AS bytes FROM system.parts WHERE database = '${database}' AND table = 'metrics' AND active FORMAT JSONEachRow`));
    discovery.sample = rows(await sql(`SELECT bucket_ts, labels, sumMerge(num_sum) AS value FROM metrics WHERE tenant_id = '${tenant}' AND metric_id = '${ids[0]}' GROUP BY bucket_ts, labels ORDER BY bucket_ts LIMIT 3 FORMAT JSONEachRow`));
    await writeFile(`${output}/discovery.json`, JSON.stringify(discovery, null, 2));
    // Fewer points than the target must pass through unchanged, including an
    // empty range. The first sum independently proves both observations merged.
    for (const offset of [0, -60_000]) {
      const req = { ...request(0, false), from: new Date(Date.parse(start) + offset).toISOString(),
        to: new Date(Date.parse(start) + offset + 10_000).toISOString() };
      const full = await measure(buildMetricVersionsQuery(req, [metric(0)], tenant), req, 0);
      const sampled = await measure(buildLttbPrototype(req, [metric(0)], tenant, 1500), req, 0);
      assert.deepEqual(sampled.result, full.result);
      if (offset === 0) assert.equal(full.result.series[0]!.points[0]!.value, 601);
      else assert.equal(full.result.series.length, 0);
    }
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    const cases = smoke ? [{ name: "3h-1-series-p99-smoke", index: 0, percentile: true, series: 1 },
      { name: "3h-10-series-sum-smoke", index: 1, percentile: false, series: 10 }] : [{ name: "7d-1-series-sum", index: 0, percentile: false, series: 1 },
      { name: "7d-10-series-sum", index: 1, percentile: false, series: 10 },
      { name: "7d-10-series-p99", index: 1, percentile: true, series: 10 },
      { name: "7d-10-series-sum-512MiB-diagnostic", index: 1, percentile: false, series: 10 }];
    const evidence: { scenario: string; variant: string; measurements: Measurement[]; nullQueries: string[];
      gzipBytes: number; browserMs: number[]; browserHeapBytes: number[]; summary?: Record<string, number> }[] = [];
    const failures: { scenario: string; variant: string; error: string }[] = [];
    for (const scenario of cases) {
      memoryLimit = scenario.name.includes("512MiB") ? 512 * 1024 * 1024 : budget.max_memory_usage;
      const req = request(scenario.index, scenario.percentile);
      const sampledRequest: MetricQueryRequest = production ? { ...req, pointLimit: 50_000, downsample: { method: "lttb", maxPointsPerSeries: 1500 } } : req;
      const variants = [{ name: "full", request: req, built: buildMetricVersionsQuery(req, [metric(scenario.index)], tenant) },
        { name: "lttb-1500", request: sampledRequest, built: production ? buildMetricVersionsQuery(sampledRequest, [metric(scenario.index)], tenant) : buildLttbPrototype(req, [metric(scenario.index)], tenant, 1500) }];
      const validation = new Map<string, QueryResponse>();
      for (const variant of variants) {
        try {
        await writeFile(`${output}/${scenario.name}-${variant.name}.sql`, variant.built.sql);
        await writeFile(`${output}/${scenario.name}-${variant.name}-explain.txt`, await sql(`EXPLAIN indexes = 1 ${variant.built.sql.replace(/\nFORMAT JSONEachRow$/, "")}`, variant.built.parameters));
        const warm = await measure(variant.built, variant.request, scenario.index);
        validation.set(variant.name, warm.result);
        const expected = scenario.series * (variant.name === "full" ? buckets : Math.min(buckets, 1500));
        assert.equal(warm.measurement.points, expected);
        await writeFile(`${output}/${scenario.name}-${variant.name}-response.json`, warm.json);
        // This is browser parse + time/value array preparation, not Grafana paint.
        const browserMetrics = await page.evaluate(async ({ json }) => {
          const times: number[] = [];
          const heaps: number[] = [];
          for (let n = 0; n < 6; n++) {
            const t = performance.now();
            const data = JSON.parse(json) as { series: { points: { bucket: string; value: number }[] }[] };
            const frames = data.series.map(s => ({ time: s.points.map(p => Date.parse(p.bucket)), value: s.points.map(p => p.value) }));
            const count = frames.reduce((sum, f) => sum + f.time.length, 0);
            if (!count) throw new Error("Empty frames");
            if (n) times.push(performance.now() - t);
            heaps.push((performance as Performance & { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? 0);
          }
          return { times, heaps };
        }, { json: warm.json });
        evidence.push({ scenario: scenario.name, variant: variant.name, measurements: [], nullQueries: [],
          gzipBytes: gzipSync(warm.json).byteLength, browserMs: browserMetrics.times, browserHeapBytes: browserMetrics.heaps });
        } catch (error) {
          failures.push({ scenario: scenario.name, variant: variant.name, error: String(error) });
          console.log(`${scenario.name} ${variant.name}: ${String(error).slice(0, 350)}`);
        }
      }
      // Assert actual source membership, endpoint retention and chronological
      // order per label/measurement; no averaged or fabricated sampled values.
      if (validation.has("full") && validation.has("lttb-1500")) for (let s = 0; s < validation.get("full")!.series.length; s++) {
        const full = validation.get("full")!.series[s]!;
        const sampled = validation.get("lttb-1500")!.series[s]!;
        assert.deepEqual(sampled.labels, full.labels);
        assert.deepEqual(sampled.points[0], full.points[0]);
        assert.deepEqual(sampled.points.at(-1), full.points.at(-1));
        const originals = new Map(full.points.map(p => [p.bucket, p.value]));
        let previous = "";
        for (const point of sampled.points) {
          assert(point.bucket > previous); previous = point.bucket;
          assert.equal(point.value, originals.get(point.bucket));
        }
      }
      // Alternate the order to avoid always favoring the same warm-cache path.
      for (let iteration = 0; iteration < samples; iteration++) {
        for (const variant of iteration % 2 ? [...variants].reverse() : variants) {
          const cell = evidence.find(e => e.scenario === scenario.name && e.variant === variant.name);
          if (!cell || failures.some(f => f.scenario === scenario.name && f.variant === variant.name)) continue;
          try {
          const measured = await measure(variant.built, variant.request, scenario.index);
          cell.measurements.push(measured.measurement);
          const queryId = randomUUID();
          await sql(variant.built.sql.replace(/FORMAT JSONEachRow$/, "FORMAT Null"), variant.built.parameters, queryId);
          cell.nullQueries.push(queryId);
          console.log(`${scenario.name} ${variant.name} ${iteration + 1}/${samples}: ${measured.measurement.wallMs.toFixed(1)}ms`);
          } catch (error) {
            failures.push({ scenario: scenario.name, variant: variant.name, error: String(error) });
            console.log(`${scenario.name} ${variant.name}: ${String(error).slice(0, 350)}`);
          }
        }
      }
      await writeFile(`${output}/partial.json`, JSON.stringify({ evidence, failures }, null, 2));
    }
    await sql("SYSTEM FLUSH LOGS");
    const errorLogs = failedQueries.length ? rows(await sql(`SELECT query_id, exception_code, exception,
      query_duration_ms, memory_usage FROM system.query_log WHERE event_date >= today() - 1
      AND type IN ('ExceptionBeforeStart', 'ExceptionWhileProcessing')
      AND query_id IN (${failedQueries.map(id => `'${id}'`).join(",")}) LIMIT 100 FORMAT JSONEachRow`, {}, randomUUID(), "")) : [];
    const allIds = evidence.flatMap(cell => [...cell.measurements.map(m => m.queryId), ...cell.nullQueries]);
    const logs = rows<Record<string, number> & { query_id: string }>(await sql(`SELECT query_id, query_duration_ms AS durationMs,
      read_rows AS readRows, read_bytes AS readBytes, memory_usage AS memoryBytes,
      ProfileEvents['UserTimeMicroseconds'] + ProfileEvents['SystemTimeMicroseconds'] AS cpuMicros
      FROM system.query_log WHERE event_date >= today() - 1 AND type = 'QueryFinish'
      AND query_id IN (${allIds.map(id => `'${id}'`).join(",")}) LIMIT 1000 FORMAT JSONEachRow`, {}, randomUUID(), "", { max_rows_to_read: 10_000_000 }));
    for (const cell of evidence) {
      if (cell.measurements.length !== samples || cell.nullQueries.length !== samples) continue;
      for (const measurement of cell.measurements) {
        const log = logs.find(l => l.query_id === measurement.queryId);
        assert(log, `Missing query log ${measurement.queryId}`);
        measurement.server = Object.fromEntries(Object.entries(log).filter(([key]) => key !== "query_id").map(([key, value]) => [key, Number(value)]));
      }
      const nullLogs = cell.nullQueries.map(id => { const log = logs.find(l => l.query_id === id); assert(log); return log; });
      cell.summary = { wallMs: median(cell.measurements.map(m => m.wallMs)), fetchMs: median(cell.measurements.map(m => m.fetchMs)),
        normalizeMs: median(cell.measurements.map(m => m.normalizeMs)), serializeMs: median(cell.measurements.map(m => m.serializeMs)),
        serverMs: median(cell.measurements.map(m => m.server!.durationMs!)), serverCpuMs: median(cell.measurements.map(m => m.server!.cpuMicros! / 1000)),
        peakMemoryBytes: Math.max(...cell.measurements.map(m => m.server!.memoryBytes!)),
        nullServerMs: median(nullLogs.map(l => Number(l.durationMs))), nullCpuMs: median(nullLogs.map(l => Number(l.cpuMicros) / 1000)),
        browserMs: median(cell.browserMs), upstreamBytes: cell.measurements[0]!.upstreamBytes, responseBytes: cell.measurements[0]!.responseBytes,
        gzipBytes: cell.gzipBytes, points: cell.measurements[0]!.points, readRows: median(cell.measurements.map(m => m.server!.readRows!)) };
    }
    const report = { timestamp: new Date().toISOString(), version, node: process.version, browser: browser.version(),
      cpu: os.cpus()[0]?.model, logicalCpus: os.cpus().length, totalMemory: os.totalmem(), samples, hours, smoke, implementation: production ? "production" : "prototype", budget, discovery,
      limitations: ["Synthetic dense single-node warm-cache workload; no concurrent clients", "API point/byte ceilings bypassed only in harness; no authenticated HTTP endpoint timing",
        "Browser timing is JSON parse and frame preparation, not Grafana rendering", "Dense benchmark; gap and equation correctness covered separately by live integration tests",
        "512MiB diagnostic raises memory only in the harness; primary cases retain 256MiB"], failures, errorLogs, evidence, logs };
    await writeFile(`${output}/results.json`, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(evidence.map(({ scenario, variant, summary }) => ({ scenario, variant, ...summary })), null, 2));
    if (smoke) assert.equal(failures.length, 0, "Smoke validation must not have failed variants");
  } finally {
    await browser?.close();
    await sql(`DROP DATABASE IF EXISTS ${database} SYNC`, {}, randomUUID(), "", { max_execution_time: 30 });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
