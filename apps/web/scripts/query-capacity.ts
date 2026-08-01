import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { FullStackFixture } from "../integration/full-stack-fixture";

const SERIES = 1_000;
const VERSIONS = 3;
const HOURS = 24;
const CLIENTS = 4;
const SAMPLES = 5;
const machineKey = `byq_${"Q".repeat(43)}`;
const root = path.resolve(process.cwd(), "../..");

type SavedDefinition = { snapshotVersion: string; value: { definitionId: string; metricId: string; version: number; revision: number } };
type Scenario = { name: string; body: Record<string, unknown> };
type Timing = { name: string; samplesMs: number[]; failures: number };

function percentile(values: number[], level: number): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * level) - 1)] ?? 0;
}

async function main(): Promise<void> {
  const previous = process.env.BAYOU_QUERY_KEY_SHA256;
  process.env.BAYOU_QUERY_KEY_SHA256 = createHash("sha256").update(machineKey).digest("hex");
  const fixture = await FullStackFixture.start();
  const startedAt = new Date();
  try {
    const cookie = await fixture.login();
    const descriptor = await fixture.mutate<{ value: { descriptorId: string } }>(cookie, "/api/control/descriptors", {
      name: "Query capacity fixture",
      selectors: [{ path: "capacity", expected: { type: "boolean", value: true } }],
      timestampSource: { kind: "wallClock" },
    });
    const draft = (expression: string) => ({
      name: "Query capacity numeric",
      enabled: true,
      descriptors: [{ descriptorId: descriptor.value.descriptorId }],
      valueExpression: expression,
      filterExpression: null,
      valueType: "numeric" as const,
      granularitySeconds: 30,
      labels: [
        { name: "host", path: "host" },
        { name: "platform", path: "platform" },
        { name: "region", path: "region" },
        { name: "optional", path: "optional" },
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
        await fixture.clickhouse(`INSERT INTO metrics_ingest (metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value)
          SELECT
            '${version.value.metricId}',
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
      definitionId,
      from: "2027-01-01T00:00:00Z",
      to: "2027-01-02T00:00:00Z",
      aggregation: { kind: "sum" },
      groupBy: [] as string[],
      filters: [] as unknown[],
      seriesLimit: 1_000,
      pointLimit: 50_000,
    };
    const scenarios: Scenario[] = [
      { name: "base-global-stored-bucket", body: { ...common, version: { mode: "current" }, bucketSeconds: 30 } },
      { name: "full-projection-boundary", body: { ...common, version: { mode: "current" }, bucketSeconds: 3_600, groupBy: ["host", "platform", "region"] } },
      { name: "coarse-rollup", body: { ...common, version: { mode: "current" }, bucketSeconds: 300, groupBy: ["region"] } },
      // Single-value membership is exactly the old positive-equality predicate, so
      // the frozen workload identity and its recorded evidence stay comparable.
      { name: "positive-equality", body: { ...common, version: { mode: "current" }, bucketSeconds: 300, groupBy: ["region"], filters: [{ label: "region", op: "in", values: ["r0"] }] } },
      { name: "negative-filter", body: { ...common, version: { mode: "current" }, bucketSeconds: 300, groupBy: ["region"], filters: [{ label: "optional", op: "not_like", values: ["blocked"] }] } },
      { name: "percentiles", body: { ...common, version: { mode: "current" }, bucketSeconds: 300, aggregation: { kind: "percentiles", values: [0.5, 0.99, 0.999] } } },
      { name: "history", body: { ...common, version: { mode: "all" }, bucketSeconds: 3_600, groupBy: ["platform", "region"] } },
    ];

    const request = async (scenario: Scenario): Promise<{ elapsedMs: number; data: { series: Array<{ points: Array<{ value: number | Record<string, number> }> }> } }> => {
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
      "percentiles": { series: 1, points: 288 },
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
        for (const point of points) {
          const value = point.value as Record<string, number>;
          for (const [level, expectedValue] of [["0.5", 50], ["0.99", 99], ["0.999", 100]] as const) {
            if (Math.abs(value[level]! - expectedValue) / expectedValue > 0.01) throw new Error(`${level} violates DDSketch 1% relative error`);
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
    if (previous === undefined) delete process.env.BAYOU_QUERY_KEY_SHA256;
    else process.env.BAYOU_QUERY_KEY_SHA256 = previous;
  }
}

await main();
