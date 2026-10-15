import { expect, test } from "bun:test";
import type { QueryResponse } from "../lib/query/types";
import type { ChartEquationResponse } from "../lib/query/equation-contract";
import { FullStackFixture } from "./full-stack-fixture";

test("time offsets align historical states before aggregation, formula evaluation, and range stats", async () => {
  const fixture = await FullStackFixture.start();
  try {
    const cookie = await fixture.login();
    const namespaceId = await fixture.defaultNamespaceId(cookie);
    const descriptor = await fixture.mutate<{ value: { descriptorId: string } }>(cookie, "/api/control/descriptors", {
      name: "Offset fixture", selectors: [{ path: "fixture", expected: { type: "boolean", value: true } }], timestampSource: { kind: "wallClock" },
    });
    const source = (await fixture.mutate<{ value: { definitionId: string; metricId: string } }>(cookie, "/api/control/definitions", {
      namespaceId, name: "offset_ccu", enabled: true, descriptors: [{ descriptorId: descriptor.value.descriptorId }],
      valueExpression: "value", filterExpression: null, valueType: "numeric", rowSource: { kind: "event" }, granularitySeconds: 30,
      labels: [{ name: "region", path: "region", source: "event" }], timestampSource: { kind: "wallClock" },
    })).value;
    await fixture.clickhouse(`INSERT INTO metrics_ingest (tenant_id, metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value) VALUES
      ('default','${source.metricId}','2026-01-01 00:00:00','2026-01-01 00:00:00',30,1,map('region','us'),10),
      ('default','${source.metricId}','2026-01-01 00:00:30','2026-01-01 00:00:30',30,1,map('region','us'),20),
      ('default','${source.metricId}','2026-01-01 00:01:00','2026-01-01 00:01:00',30,1,map('region','us'),999),
      ('default','${source.metricId}','2026-01-02 00:00:00','2026-01-02 00:00:00',30,1,map('region','us'),50),
      ('default','${source.metricId}','2026-01-02 00:00:30','2026-01-02 00:00:30',30,1,map('region','us'),80),
      ('default','${source.metricId}','2026-01-02 00:00:00','2026-01-02 00:00:00',30,2,map('region','eu'),100)`, fixture.clickhouseDatabase);
    const post = (body: unknown, equation = false) => fetch(`${fixture.controlOrigin}/api/query/v1${equation ? "/equation" : ""}`, {
      method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const read = async (body: unknown, equation = false): Promise<QueryResponse | ChartEquationResponse> => {
      const response = await post(body, equation);
      const text = await response.text();
      if (!response.ok) throw new Error(`Offset query (${response.status}): ${text}\n${fixture.logs()}`);
      return JSON.parse(text);
    };
    const shared = { namespaceId, from: "2026-01-02T00:00:00Z", to: "2026-01-02T00:01:00Z" };
    const base = { ...shared, source: { kind: "metric", definitionId: source.definitionId, aggregation: { kind: "sum" } }, groupBy: ["region"] };
    const history = await read({ ...base, offsetSeconds: 86400 });
    expect(history.from).toBe("2026-01-02T00:00:00.000Z");
    expect(history.series.map(({ labels, points }) => ({ labels, points }))).toEqual([{ labels: { region: "us" }, points: [
      { bucket: "2026-01-02T00:00:00.000Z", value: 10 }, { bucket: "2026-01-02T00:00:30.000Z", value: 20 },
    ] }]);
    expect((await read({ ...base, offsetSeconds: 86400, timeMode: "range" })).series[0]!.points).toEqual([{ bucket: history.from, value: 30 }]);
    const inputs = [0, 3].map((slot) => ({ slot, definitionId: source.definitionId, version: { mode: "number", number: 1 },
      aggregation: { kind: "sum" }, filters: [], groupBy: ["region"], offsetSeconds: slot === 3 ? 86400 : 0 }));
    const formulaAst = { kind: "binary", op: "-", left: { kind: "input", slot: 0 }, right: { kind: "input", slot: 3 } };
    const equation = { ...shared, inputs, formulaAst };
    const compared = await read(equation, true);
    expect(compared.series).toEqual([{ labels: { region: "us" }, points: [
      { bucket: history.from, value: 40 }, { bucket: "2026-01-02T00:00:30.000Z", value: 60 },
    ] }]); // eu has no history: omission, never a fabricated zero.
    expect((await read({ ...equation, timeMode: "range" }, true)).series[0]!.points).toEqual([{ bucket: history.from, value: 100 }]);
    // 30s shifts must happen BEFORE a 60s rollup; shifting finalized buckets
    // would put the two inputs on different grids and silently lose matches.
    const shifted = await read({ ...base, from: "2026-01-01T00:00:30Z", to: "2026-01-01T00:01:30Z", offsetSeconds: 30, bucketSeconds: 60 });
    expect(shifted.series[0]!.points).toEqual([
      { bucket: "2026-01-01T00:00:00.000Z", value: 10 }, { bucket: "2026-01-01T00:01:00.000Z", value: 20 },
    ]);
    const coarsened = await read({ ...equation, bucketSeconds: 60, inputs: inputs.map((input) => input.slot === 3 ? { ...input, offsetSeconds: 86370 } : input) }, true);
    expect(coarsened.series[0]!.points).toEqual([{ bucket: history.from, value: 130 - 1019 }]);
    expect((await post({ ...base, offsetSeconds: 1 })).status).toBe(400);
    expect((await post({ ...base, timeMode: "range", offsetSeconds: 1 })).status).toBe(400);
    expect((await post({ ...equation, inputs: inputs.map((input) => ({ ...input, offsetSeconds: 1 })) }, true)).status).toBe(400);
    expect((await post({ ...equation, offsetSeconds: 366 * 86400 }, true)).status).toBe(400);
    expect((await read({ ...base, offsetSeconds: 7 * 86400 })).series).toEqual([]);
    const shiftedRange = await read({ ...base, timeMode: "range", offsetSeconds: 86400, from: "2026-01-02T00:00:00.123Z" });
    expect(shiftedRange.series[0]!.points).toEqual([{ bucket: "2026-01-02T00:00:00.123Z", value: 20 }]);
    const draft = {
      namespaceId, name: "ccu_day_change", enabled: true, description: null, outputUnit: null, driverSlot: 0, outputDimensions: [], formulaAst,
      inputs: inputs.map((input) => ({ slot: input.slot, alias: input.slot === 0 ? "now" : "yesterday", sourceDefinitionId: source.definitionId,
        sourceMetricVersionId: source.metricId, aggregation: "sum", percentileLevel: null, offsetSeconds: input.offsetSeconds,
        aggregationConfirmed: true, filters: [{ label: "region", op: "in", values: ["us"] }], labelMappings: [], confirmedBroadcastDimensionIds: [], missingPolicy: "omit" })),
    };
    const preview = await fixture.mutate<{ rows: { value: number }[] }>(cookie, "/api/control/derived/preview", { stage: "calculation", draft, query: { from: shared.from, to: shared.to } });
    expect(preview.rows.map(({ value }) => value)).toEqual([40, 60]);
    const saved = await fixture.mutate<{ definitionId: string }>(cookie, "/api/control/derived", draft);
    const savedQuery = { ...shared, source: { kind: "derived_metric", definitionId: saved.definitionId } };
    expect((await read(savedQuery)).series[0]!.points).toEqual(compared.series[0]!.points);
    expect((await read({ ...savedQuery, timeMode: "range" })).series[0]!.points).toEqual([{ bucket: history.from, value: 100 }]);
    expect((await read({ ...savedQuery, from: "2026-01-03T00:00:00Z", to: "2026-01-03T00:01:00Z", offsetSeconds: 86400 })).series[0]!.points.map(({ value }) => value)).toEqual([40, 60]);
    // Completed history shown in a future display period is still complete.
    const tomorrow = new Date(Date.now() + 86400000);
    const displayFrom = new Date(Math.floor(tomorrow.getTime() / 60000) * 60000);
    const past = new Date(displayFrom.getTime() - 7 * 86400000).toISOString().replace("T", " ").slice(0, 19);
    await fixture.clickhouse(`INSERT INTO metrics_ingest (tenant_id, metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value) VALUES
      ('default','${source.metricId}','${past}','${past}',30,1,map('region','us'),7)`, fixture.clickhouseDatabase);
    const live = { ...shared, from: displayFrom.toISOString(), to: new Date(displayFrom.getTime() + 60000).toISOString(), offsetSeconds: 7 * 86400, excludeInProgress: true };
    expect((await read({ ...base, ...live })).series[0]!.points[0]!.value).toBe(7);
    expect((await read({ ...live, inputs: [{ ...inputs[0], offsetSeconds: 0 }], formulaAst: { kind: "input", slot: 0 } }, true)).series[0]!.points[0]!.value).toBe(7);
  } finally { await fixture.stop(); }
}, 180_000);
