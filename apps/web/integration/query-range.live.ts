import { expect, test } from "bun:test";
import type { QueryResponse } from "../lib/query/types";
import type { ChartEquationResponse } from "../lib/query/equation-contract";
import { FullStackFixture } from "./full-stack-fixture";

test("range stats merge stored states through authenticated metric and equation APIs", async () => {
  const fixture = await FullStackFixture.start();
  try {
    const cookie = await fixture.login();
    const namespaceId = await fixture.defaultNamespaceId(cookie);
    const descriptor = await fixture.mutate<{ value: { descriptorId: string } }>(cookie, "/api/control/descriptors", {
      name: "Range stats fixture", selectors: [{ path: "fixture", expected: { type: "boolean", value: true } }], timestampSource: { kind: "wallClock" },
    });
    const metric = (name: string, valueType: "numeric" | "string") => fixture.mutate<{ value: { definitionId: string; metricId: string } }>(cookie, "/api/control/definitions", {
      namespaceId, name, enabled: true, descriptors: [{ descriptorId: descriptor.value.descriptorId }],
      valueExpression: "value", filterExpression: null, valueType, rowSource: { kind: "event" }, granularitySeconds: 30,
      labels: [{ name: "region", path: "region", source: "event" }], timestampSource: { kind: "wallClock" },
    });
    const numeric = (await metric("range_values", "numeric")).value;
    const users = (await metric("range_users", "string")).value;
    // Unequal bucket populations expose averages-of-averages and reductions of
    // finalized percentiles. Boundary rows must not leak into the range.
    await fixture.clickhouse(`INSERT INTO metrics_ingest (tenant_id, metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value)
      SELECT 'default', '${numeric.metricId}', toDateTime('2026-01-01 00:00:30', 'UTC'), toDateTime('2026-01-01 00:00:30', 'UTC'),
        30, number + 1, map('region', if(number < 50, 'us', 'eu')), 1 FROM numbers(99)`, fixture.clickhouseDatabase);
    await fixture.clickhouse(`INSERT INTO metrics_ingest (tenant_id, metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value) VALUES
      ('default','${numeric.metricId}','2026-01-01 00:00:00','2026-01-01 00:00:00',30,201,map('region','eu'),100000),
      ('default','${numeric.metricId}','2026-01-01 00:01:00','2026-01-01 00:01:00',30,202,map('region','eu'),1000),
      ('default','${numeric.metricId}','2026-01-01 00:01:30','2026-01-01 00:01:30',30,203,map('region','eu'),200000)`, fixture.clickhouseDatabase);
    await fixture.clickhouse(`INSERT INTO metrics_ingest_strings (tenant_id, metric_id, bucket_ts, granularity_s, label_hash, labels, value) VALUES
      ('default','${users.metricId}','2026-01-01 00:00:30',30,301,map('region','us'),'a'),
      ('default','${users.metricId}','2026-01-01 00:00:30',30,302,map('region','eu'),'b'),
      ('default','${users.metricId}','2026-01-01 00:01:00',30,303,map('region','us'),'a'),
      ('default','${users.metricId}','2026-01-01 00:01:00',30,304,map('region','eu'),'c')`, fixture.clickhouseDatabase);

    const shared = { namespaceId, timeMode: "range", from: "2026-01-01T00:00:15.123Z", to: "2026-01-01T00:01:30Z" };
    const post = async (body: unknown, equation = false) => fetch(`${fixture.controlOrigin}/api/query/v1${equation ? "/equation" : ""}`, {
      method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const read = async <T>(body: unknown, equation = false): Promise<T> => {
      const response = await post(body, equation);
      const text = await response.text();
      if (!response.ok) throw new Error(`Range query failed (${response.status}): ${text}\n${fixture.logs()}`);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      return JSON.parse(text) as T;
    };
    const base = { ...shared, source: { kind: "metric", definitionId: numeric.definitionId, aggregation: { kind: "sum" } }, groupBy: [] };
    const values = Array.from({ length: 99 }, () => 1).concat(1000);
    const average = 1099 / 100;
    const variance = values.reduce((sum, value) => sum + (value - average) ** 2, 0) / values.length;
    for (const [kind, expected] of [["count", 100], ["sum", 1099], ["avg", average], ["min", 1], ["max", 1000], ["first", 1], ["last", 1000], ["variance", variance], ["stddev", Math.sqrt(variance)]] as const) {
      const result = await read<QueryResponse>({ ...base, source: { ...base.source, aggregation: { kind } } });
      expect(result.series).toHaveLength(1);
      expect(result.series[0]!.points).toHaveLength(1);
      expect(result.series[0]!.points[0]!.bucket).toBe(shared.from);
      expect(result.series[0]!.points[0]!.value).toBeCloseTo(expected, 6);
    }
    const percentiles = await read<QueryResponse>({ ...base, source: { ...base.source, aggregation: { kind: "percentiles", values: [0.5, 0.99] } } });
    expect(percentiles.series).toHaveLength(2);
    for (const series of percentiles.series) {
      expect(series.points).toHaveLength(1);
      expect(Math.abs(series.points[0]!.value - 1)).toBeLessThanOrEqual(0.01 + Number.EPSILON);
    }
    const distinct = await read<QueryResponse>({ ...base, source: { kind: "metric", definitionId: users.definitionId, aggregation: { kind: "approx_distinct" } } });
    expect(distinct.series[0]!.points[0]!.value).toBe(3);
    const grouped = await read<QueryResponse>({ ...base, groupBy: ["region"] });
    expect(grouped.series.map(({ labels, points }) => [labels.region, points[0]!.value])).toEqual([["eu", 1049], ["us", 50]]);
    const filtered = await read<QueryResponse>({ ...base, filters: [{ label: "region", op: "in", values: ["us"] }] });
    expect(filtered.series[0]!.points[0]!.value).toBe(50);
    expect((await read<QueryResponse>({ ...base, from: "2026-01-02T00:00:00Z", to: "2026-01-02T00:01:00Z" })).series).toEqual([]);
    expect((await post({ ...base, bucketSeconds: 60 })).status).toBe(400);
    expect((await post({ ...base, groupBy: ["region"], seriesLimit: 1 })).status).toBe(400);
    expect((await post({ ...base, source: { ...base.source, aggregation: { kind: "percentiles", values: [0.5, 0.99] } }, pointLimit: 1 })).status).toBe(400);

    const inputs = [
      { slot: 0, definitionId: numeric.definitionId, version: { mode: "number", number: 1 }, aggregation: { kind: "avg" }, groupBy: [], filters: [] },
      { slot: 1, definitionId: users.definitionId, version: { mode: "number", number: 1 }, aggregation: { kind: "approx_distinct" }, groupBy: [], filters: [] },
    ];
    const formulaAst = { kind: "binary", op: "/", left: { kind: "input", slot: 0 }, right: { kind: "input", slot: 1 } };
    const equation = { ...shared, inputs, formulaAst };
    const calculated = await read<ChartEquationResponse>(equation, true);
    expect(calculated).not.toHaveProperty("bucketSeconds");
    expect(calculated.series[0]!.points).toEqual([{ bucket: shared.from, value: average / 3 }]);
    for (const slot of [0, 1]) {
      const missing = await read<ChartEquationResponse>({ ...equation, inputs: inputs.map((input) => input.slot === slot ? { ...input, filters: [{ label: "region", op: "in", values: ["absent"] }] } : input) }, true);
      expect(missing.series).toEqual([]);
    }
    const shares = await read<ChartEquationResponse>({ ...shared, formulaAst, inputs: [
      { ...inputs[0], aggregation: { kind: "count" }, groupBy: ["region"] },
      { ...inputs[0], slot: 1, aggregation: { kind: "count" } },
    ] }, true);
    expect(shares.series.map(({ labels, points }) => [labels.region, points[0]!.value])).toEqual([["eu", 0.5], ["us", 0.5]]);
    const saved = await fixture.mutate<{ definitionId: string }>(cookie, "/api/control/derived", {
      namespaceId, name: "range_equation", enabled: true, description: null, outputUnit: null, driverSlot: 0, outputDimensions: [], formulaAst,
      inputs: [numeric, users].map((source, slot) => ({ slot, alias: slot === 0 ? "amount" : "users", sourceDefinitionId: source.definitionId,
        sourceMetricVersionId: source.metricId, aggregation: slot === 0 ? "avg" : "approx_distinct", percentileLevel: null,
        aggregationConfirmed: true, filters: [], labelMappings: [], confirmedBroadcastDimensionIds: [], missingPolicy: "omit" })),
    });
    const published = await read<QueryResponse>({ ...shared, source: { kind: "derived_metric", definitionId: saved.definitionId } });
    expect(published.series[0]!.points).toEqual(calculated.series[0]!.points);

    // Historical ranges keep their whole stat when unfinished buckets are
    // excluded. A far-future stored bucket is excluded before either merger.
    expect((await read<QueryResponse>({ ...base, excludeInProgress: true })).series[0]!.points[0]!.value).toBe(1099);
    await fixture.clickhouse(`INSERT INTO metrics_ingest (tenant_id, metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value) VALUES
      ('default','${numeric.metricId}','2099-01-01 00:00:00','2099-01-01 00:00:00',30,999,map('region','eu'),7)`, fixture.clickhouseDatabase);
    const future = { from: "2099-01-01T00:00:00Z", to: "2099-01-01T00:01:00Z" };
    expect((await read<QueryResponse>({ ...base, ...future })).series[0]!.points[0]!.value).toBe(7);
    expect((await read<QueryResponse>({ ...base, ...future, excludeInProgress: true })).series).toEqual([]);
    expect((await read<ChartEquationResponse>({ ...shared, ...future, excludeInProgress: true, inputs: [inputs[0]], formulaAst: { kind: "input", slot: 0 } }, true)).series).toEqual([]);
  } finally {
    await fixture.stop();
  }
}, 180_000);
