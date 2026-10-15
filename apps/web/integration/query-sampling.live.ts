import { expect, test } from "bun:test";
import type { QueryResponse } from "../lib/query/types";
import type { ChartEquationResponse } from "../lib/query/equation-contract";
import { FullStackFixture } from "./full-stack-fixture";

test("authenticated chart sampling preserves values, gaps, equations and response budgets", async () => {
  const fixture = await FullStackFixture.start();
  try {
    const cookie = await fixture.login();
    const namespaceId = await fixture.defaultNamespaceId(cookie);
    const descriptor = (await fixture.mutate<{ value: { descriptorId: string } }>(cookie, "/api/control/descriptors", {
      name: "Sampling fixture", selectors: [{ path: "sampling", expected: { type: "boolean", value: true } }], timestampSource: { kind: "wallClock" },
    })).value;
    const metric = (await fixture.mutate<{ value: { definitionId: string; metricId: string } }>(cookie, "/api/control/definitions", {
      namespaceId, name: "sampling_values", enabled: true, descriptors: [{ descriptorId: descriptor.descriptorId }],
      valueExpression: "value", filterExpression: null, valueType: "numeric", rowSource: { kind: "event" }, granularitySeconds: 5,
      labels: [{ name: "region", path: "region", source: "event" }], timestampSource: { kind: "wallClock" },
    })).value;
    const start = Date.parse("2026-01-01T00:00:00Z");
    const iso = (bucket: number) => new Date(start + bucket * 5000).toISOString();
    // More than the unsampled API point limit. Two observations per bucket;
    // B has a known real gap while A is continuous.
    for (let block = 0; block < 30; block++) {
      await fixture.clickhouse(`INSERT INTO metrics_ingest (tenant_id, metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value)
        SELECT 'default', '${metric.metricId}', ts, ts, 5, toUInt128(region + 1), map('region', if(region = 0, 'A', 'B')), toFloat64(n + observation)
        FROM (SELECT intDiv(number, 4) + ${block * 2000} AS n, intDiv(number % 4, 2) AS region, number % 2 AS observation,
          toDateTime('2026-01-01 00:00:00', 'UTC') + toIntervalSecond(n * 5) AS ts FROM numbers(8000))
        WHERE NOT (region = 1 AND n >= 20 AND n < 30)`, fixture.clickhouseDatabase);
    }
    const post = (body: unknown, equation = false) => fetch(`${fixture.controlOrigin}/api/query/v1${equation ? "/equation" : ""}`, {
      method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const read = async <T>(body: unknown, equation = false): Promise<T> => {
      const response = await post(body, equation);
      const text = await response.text();
      if (!response.ok) throw new Error(`Sampling failed (${response.status}): ${text}\n${fixture.logs()}`);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(Buffer.byteLength(text)).toBeLessThan(8 * 1024 * 1024);
      return JSON.parse(text) as T;
    };
    const base = { namespaceId, from: iso(0), to: iso(60000), bucketSeconds: 5, groupBy: ["region"],
      source: { kind: "metric", definitionId: metric.definitionId, aggregation: { kind: "sum" } } };
    const sampling = { downsample: { method: "lttb", maxPointsPerSeries: 80 }, pointLimit: 100 };
    const result = await read<QueryResponse>({ ...base, ...sampling });
    expect(result.series).toHaveLength(2);
    expect(result.series.map(s => s.sampling?.originalPoints)).toEqual([60000, 59990]);
    expect(result.series.reduce((n, s) => n + s.points.length + s.points.filter(p => p.breakBefore).length, 0)).toBeLessThanOrEqual(100);
    for (const series of result.series) {
      expect(series.sampling?.applied).toBe(true);
      expect(series.sampling?.effectiveMaxPoints).toBeLessThanOrEqual(80);
      expect(series.points[0]!.bucket).toBe(iso(0));
      expect(series.points.at(-1)!.bucket).toBe(iso(59999));
      for (const point of series.points) expect(point.value).toBe(2 * ((Date.parse(point.bucket) - start) / 5000) + 1);
    }
    expect(result.series[0]!.points.some(p => p.breakBefore)).toBe(false);
    expect(result.series[1]!.points.filter(p => p.breakBefore).map(p => p.bucket)).toEqual([iso(30)]);
    expect(result.series[1]!.points.some(p => p.bucket === iso(19))).toBe(true);
    const shifted = await read<QueryResponse>({ ...base, ...sampling, from: iso(20), to: iso(60020), offsetSeconds: 100 });
    expect(shifted.series[1]!.points.filter(p => p.breakBefore).map(p => p.bucket)).toEqual([iso(50)]);
    expect((await read<QueryResponse>({ ...base, ...sampling, excludeInProgress: true })).series).toEqual(result.series);
    expect((await post({ ...base, ...sampling, seriesLimit: 1 })).status).toBe(400);
    const tooSmall = await post({ ...base, ...sampling, pointLimit: 1 });
    expect(tooSmall.status).toBe(400);
    expect(JSON.stringify(await tooSmall.json())).toContain("preserve every series, gap, and endpoint");
    expect((await post({ ...base, ...sampling, timeMode: "range", bucketSeconds: undefined })).status).toBe(400);
    expect((await read<QueryResponse>({ ...base, ...sampling, from: iso(60000), to: iso(60001) })).series).toEqual([]);
    const tiny = await read<QueryResponse>({ ...base, ...sampling, to: iso(1), downsample: { method: "lttb", maxPointsPerSeries: 1 } });
    expect(tiny.series.every(s => s.points.length === 1 && s.sampling?.applied === false)).toBe(true);
    const fits = await read<QueryResponse>({ ...base, ...sampling, to: iso(40) });
    expect(fits.series.map(s => s.points.length)).toEqual([40, 30]);
    expect(fits.series.every(s => s.sampling?.applied === false)).toBe(true);
    const endpoints = await read<QueryResponse>({ ...base, ...sampling,
      filters: [{ label: "region", op: "in", values: ["A"] }],
      downsample: { method: "lttb", maxPointsPerSeries: 2 } });
    expect(endpoints.series[0]!.points.map(p => p.bucket)).toEqual([iso(0), iso(59999)]);

    // Multiple percentiles remain independent measurements; compare selected
    // points with an unsampled short range, not a second implementation of DDSketch.
    const percentile = { ...base, to: iso(100), source: { ...base.source, aggregation: { kind: "percentiles", values: [0.5, 0.99] } } };
    const fullPercentiles = await read<QueryResponse>(percentile);
    const sampledPercentiles = await read<QueryResponse>({ ...percentile, ...sampling });
    expect(sampledPercentiles.series).toHaveLength(4);
    for (const [i, series] of sampledPercentiles.series.entries()) {
      expect(series.measurement).toEqual(fullPercentiles.series[i]!.measurement);
      const original = new Map(fullPercentiles.series[i]!.points.map(p => [p.bucket, p.value]));
      for (const p of series.points) {
        expect(original.has(p.bucket)).toBe(true);
        expect(p.value).toBe(original.get(p.bucket)!);
      }
    }
    const inputs = ["sum", "count"].map((kind, slot) => ({ slot, definitionId: metric.definitionId,
      version: { mode: "number", number: 1 }, aggregation: { kind }, groupBy: ["region"], filters: [] }));
    const formulaAst = { kind: "binary", op: "/", left: { kind: "input", slot: 0 }, right: { kind: "input", slot: 1 } };
    const equation = { namespaceId, from: iso(0), to: iso(100), bucketSeconds: 5, inputs, formulaAst, ...sampling };
    const calculated = await read<ChartEquationResponse>(equation, true);
    for (const s of calculated.series) for (const p of s.points) expect(p.value).toBe((Date.parse(p.bucket) - start) / 5000 + 0.5);
    expect(calculated.series[1]!.points.filter(p => p.breakBefore).map(p => p.bucket)).toEqual([iso(30)]);
    const missing = await read<ChartEquationResponse>({ ...equation, inputs: inputs.map(input => input.slot === 1 ? {
      ...input, filters: [{ label: "region", op: "in", values: ["A"] }],
    } : input) }, true);
    expect(missing.series.map(s => s.labels)).toEqual([{ region: "A" }]);
    const zero = await read<ChartEquationResponse>({ ...equation, inputs: [inputs[0]], formulaAst: {
      kind: "binary", op: "/", left: { kind: "input", slot: 0 }, right: { kind: "binary", op: "-", left: { kind: "input", slot: 0 }, right: { kind: "constant", value: 41 } },
    } }, true);
    expect(zero.series[0]!.points.filter(p => p.breakBefore).map(p => p.bucket)).toEqual([iso(21)]);
    const dimensionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const saved = await fixture.mutate<{ definitionId: string }>(cookie, "/api/control/derived", {
      namespaceId, name: "sampled_equation", enabled: true, description: null, outputUnit: null, driverSlot: 0,
      outputDimensions: [{ id: dimensionId, name: "region", driverSourceLabelName: "region", driverMappingConfirmed: true }], formulaAst,
      inputs: inputs.map((input) => ({ slot: input.slot, alias: input.slot === 0 ? "total" : "count", sourceDefinitionId: metric.definitionId,
        sourceMetricVersionId: metric.metricId, aggregation: input.aggregation.kind, percentileLevel: null,
        aggregationConfirmed: true, filters: [], labelMappings: [{ outputDimensionId: dimensionId, sourceLabelName: "region" }], confirmedBroadcastDimensionIds: [], missingPolicy: "omit" })),
    });
    const published = await read<QueryResponse>({ ...base, to: iso(100), ...sampling, source: { kind: "derived_metric", definitionId: saved.definitionId } });
    expect(published.series.map(({ points, sampling }) => ({ points, sampling }))).toEqual(calculated.series.map(({ points, sampling }) => ({ points, sampling })));

    // Unfinished buckets must be removed before selecting endpoints, including
    // equations. A future bucket makes this independent of test clock boundaries.
    const future = Math.floor(Date.now() / 3_600_000) * 3600 + 3600;
    await fixture.clickhouse(`INSERT INTO metrics_ingest (tenant_id, metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value)
      SELECT 'default', '${metric.metricId}', toDateTime(${future}), toDateTime(${future}), 5, toUInt128(1), map('region', 'A'), toFloat64(10)`, fixture.clickhouseDatabase);
    const window = { from: new Date(future * 1000).toISOString(), to: new Date((future + 3600) * 1000).toISOString(), bucketSeconds: 3600 };
    for (const [body, inline] of [[{ ...base, ...sampling, ...window }, false], [{ ...equation, ...window }, true]] as const) {
      expect((await read<QueryResponse>(body, inline)).series[0]!.points).toHaveLength(1);
      expect((await read<QueryResponse>({ ...body, excludeInProgress: true }, inline)).series).toEqual([]);
    }
  } finally { await fixture.stop(); }
}, 240_000);
