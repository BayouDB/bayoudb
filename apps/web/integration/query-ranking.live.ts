import { expect, test } from "bun:test";
import type { QueryResponse } from "../lib/query/types";
import type { ChartEquationResponse } from "../lib/query/equation-contract";
import { FullStackFixture } from "./full-stack-fixture";

test("ranking selects groups before limits and sampling through authenticated APIs", async () => {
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

    const shared = { namespaceId, from: "2026-01-01T00:00:15.123Z", to: "2026-01-01T00:01:30Z", seriesLimit: 1000 };
    const post = (body: unknown, equation = false) => fetch(`${fixture.controlOrigin}/api/query/v1${equation ? "/equation" : ""}`, {
      method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const read = async (body: unknown, equation = false): Promise<QueryResponse | ChartEquationResponse> => {
      const response = await post(body, equation);
      const text = await response.text();
      if (!response.ok) throw new Error(`Ranking query failed (${response.status}): ${text}\n${fixture.logs()}`);
      return JSON.parse(text);
    };
    const base = { ...shared, groupBy: ["region"], source: { kind: "metric", definitionId: numeric.definitionId, aggregation: { kind: "sum" } } };
    const ranking = { direction: "top", limit: 1, by: "range" };
    for (const by of ["range", "peak", "latest"]) for (const sampled of [false, true]) {
      const result = await read({ ...base, ranking: { ...ranking, by }, ...(sampled ? { downsample: { method: "lttb", maxPointsPerSeries: 2 } } : {}) });
      expect(result.series.map(s => s.labels.region)).toEqual(["eu"]);
      expect(result.series[0]!.points.map(p => p.value)).toEqual([49, 1000]);
    }
    expect((await read({ ...base, ranking: { ...ranking, direction: "bottom" } })).series[0]!.labels.region).toBe("us");
    expect((await read({ ...base, ranking, timeMode: "range" })).series[0]!.points[0]!.value).toBe(1049);
    const multi = await read({ ...base, ranking: { ...ranking, percentile: 0.99 }, source: { ...base.source, aggregation: { kind: "percentiles", values: [0.5, 0.99] } }, downsample: { method: "lttb", maxPointsPerSeries: 2 } });
    expect(multi.series).toHaveLength(2);
    expect(new Set(multi.series.map(s => s.labels.region)).size).toBe(1);
    for (const direction of ["top", "bottom"]) {
      const distinct = await read({ ...base, source: { kind: "metric", definitionId: users.definitionId, aggregation: { kind: "approx_distinct" } }, ranking: { ...ranking, direction } });
      expect(distinct.series[0]!.labels.region).toBe(direction === "top" ? "eu" : "us");
    }
    const input = { slot: 0, definitionId: numeric.definitionId, version: { mode: "number", number: 1 }, aggregation: { kind: "sum" }, groupBy: ["region"], filters: [] };
    const formulaAst = { kind: "negate", operand: { kind: "input", slot: 0 } };
    const equation = { ...shared, inputs: [input], formulaAst, ranking };
    for (const by of ["range", "peak", "latest"]) for (const sampled of [false, true]) {
      const result = await read({ ...equation, ranking: { ...ranking, by }, ...(sampled ? { downsample: { method: "lttb", maxPointsPerSeries: 2 } } : {}) }, true);
      // Range/latest pick -50 (us); peak picks -49 (eu).
      expect(result.series[0]!.labels.region).toBe(by === "peak" ? "eu" : "us");
    }
    const dimension = "018f47a8-20cf-7af7-8f14-4fe57df0e001";
    const saved = await fixture.mutate<{ definitionId: string }>(cookie, "/api/control/derived", {
      namespaceId, name: "rank_equation", enabled: true, description: null, outputUnit: null, driverSlot: 0,
      outputDimensions: [{ id: dimension, name: "region", driverSourceLabelName: "region", driverMappingConfirmed: true }], formulaAst,
      inputs: [{ slot: 0, alias: "amount", sourceDefinitionId: numeric.definitionId, sourceMetricVersionId: numeric.metricId,
        aggregation: "sum", percentileLevel: null, aggregationConfirmed: true, filters: [],
        labelMappings: [{ outputDimensionId: dimension, sourceLabelName: "region" }], confirmedBroadcastDimensionIds: [], missingPolicy: "omit" }],
    });
    const published = await read({ ...base, source: { kind: "derived_metric", definitionId: saved.definitionId }, ranking });
    expect(published.series[0]!.labels.region).toBe("us");
    const shifted = await read({ ...base, ranking, offsetSeconds: 86400, from: "2026-01-02T00:00:15.123Z", to: "2026-01-02T00:01:30Z" });
    expect(shifted.series[0]!.points[0]!.bucket).toBe("2026-01-02T00:00:30.000Z");
    expect((await read({ ...base, ranking, filters: [{ label: "region", op: "in", values: ["us"] }] })).series[0]!.labels.region).toBe("us");
    expect((await read({ ...base, ranking, from: "2026-03-01T00:00:00Z", to: "2026-03-01T00:01:00Z" })).series).toEqual([]);
    expect((await post({ ...base, ranking, pointLimit: 1 })).status).toBe(400);
    expect((await post({ ...base, ranking: { ...ranking, limit: 0 } })).status).toBe(400);

    // Unequal populations: range average chooses steady 20 over 99 ones and
    // one 1000; peak/latest choose the spike. Equal scores break by labels.
    await fixture.clickhouse(`INSERT INTO metrics_ingest (tenant_id, metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value)
      SELECT 'default', '${numeric.metricId}', toDateTime('2026-03-01 00:00:00', 'UTC'), toDateTime('2026-03-01 00:00:00', 'UTC'),
        30, 2001, map('region', 'a'), 1 FROM numbers(99)`, fixture.clickhouseDatabase);
    await fixture.clickhouse(`INSERT INTO metrics_ingest (tenant_id, metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value) VALUES
      ('default','${numeric.metricId}','2026-03-01 00:00:30','2026-03-01 00:00:30',30,2001,map('region','a'),1000),
      ('default','${numeric.metricId}','2026-03-01 00:00:00','2026-03-01 00:00:00',30,2002,map('region','b'),20),
      ('default','${numeric.metricId}','2026-03-01 00:00:30','2026-03-01 00:00:30',30,2002,map('region','b'),20),
      ('default','${numeric.metricId}','2026-03-01 00:00:00','2026-03-01 00:00:00',30,2003,map('region','c'),20)`, fixture.clickhouseDatabase);
    const weighted = { ...base, from: "2026-03-01T00:00:00Z", to: "2026-03-01T00:01:00Z", source: { ...base.source, aggregation: { kind: "avg" } } };
    expect((await read({ ...weighted, ranking })).series[0]!.labels.region).toBe("b");
    for (const by of ["peak", "latest"]) expect((await read({ ...weighted, ranking: { ...ranking, by } })).series[0]!.labels.region).toBe("a");
    // Undefined formulas must not win Bottom-N as fabricated zeroes.
    const ratio = { ...shared, ranking: { ...ranking, direction: "bottom" }, inputs: [input, { ...input, slot: 1,
      filters: [{ label: "region", op: "in", values: ["eu"] }] }], formulaAst: { kind: "binary", op: "/", left: { kind: "input", slot: 0 }, right: { kind: "input", slot: 1 } } };
    expect((await read(ratio, true)).series.map(s => s.labels.region)).toEqual(["eu"]);
    const zero = { ...equation, ranking, formulaAst: { kind: "binary", op: "/", left: { kind: "input", slot: 0 }, right: { kind: "constant", value: 0 } } };
    expect((await read(zero, true)).series).toEqual([]);

    // Scores and chart data exclude the same unfinished coarsened bucket.
    const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    const stamp = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace(".000Z", "");
    await fixture.clickhouse(`INSERT INTO metrics_ingest (tenant_id, metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value) VALUES
      ('default','${numeric.metricId}','${stamp(hour - 3_600_000)}','${stamp(hour - 3_600_000)}',30,3001,map('region','a'),10),
      ('default','${numeric.metricId}','${stamp(hour - 3_600_000)}','${stamp(hour - 3_600_000)}',30,3002,map('region','b'),1),
      ('default','${numeric.metricId}','${stamp(hour)}','${stamp(hour)}',30,3002,map('region','b'),1000)`, fixture.clickhouseDatabase);
    const completed = { ...base, from: new Date(hour - 3_600_000).toISOString(), to: new Date(hour + 3_600_000).toISOString(), bucketSeconds: 3600, excludeInProgress: true, ranking };
    for (const by of ["range", "peak", "latest"]) {
      expect((await read({ ...completed, ranking: { ...ranking, by } })).series.map(s => s.labels.region)).toEqual(["a"]);
      const equationShared = { namespaceId, from: completed.from, to: completed.to, bucketSeconds: 3600, excludeInProgress: true };
      expect((await read({ ...equationShared, inputs: [input], formulaAst: { kind: "input", slot: 0 }, ranking: { ...ranking, by } }, true)).series.map(s => s.labels.region)).toEqual(["a"]);
    }

    // 1200 candidates, negative values, and complete three-point histories.
    await fixture.clickhouse(`INSERT INTO metrics_ingest (tenant_id, metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value)
      SELECT 'default', '${numeric.metricId}', toDateTime('2026-02-01 00:00:00', 'UTC') + toIntervalSecond(step * 30),
        toDateTime('2026-02-01 00:00:00', 'UTC') + toIntervalSecond(step * 30), 30, number + 1,
        map('region', concat('host-', leftPad(toString(number), 4, '0'))), toFloat64(number) - 600
      FROM numbers(1200) ARRAY JOIN [0, 1, 2] AS step`, fixture.clickhouseDatabase);
    const many = { ...base, from: "2026-02-01T00:00:00Z", to: "2026-02-01T00:01:30Z" };
    expect((await post(many)).status).toBe(400);
    for (const direction of ["top", "bottom"]) for (const sampled of [false, true]) {
      const result = await read({ ...many, ranking: { ...ranking, direction, limit: 2 }, ...(sampled ? { downsample: { method: "lttb", maxPointsPerSeries: 2 } } : {}) });
      expect(result.series.map(s => s.labels.region)).toEqual(direction === "top" ? ["host-1198", "host-1199"] : ["host-0000", "host-0001"]);
      expect(result.series.every(s => s.points.length === (sampled ? 2 : 3))).toBe(true);
      expect(result.series[0]!.points.at(-1)!.bucket).toBe("2026-02-01T00:01:00.000Z");
    }
  } finally { await fixture.stop(); }
}, 180_000);
