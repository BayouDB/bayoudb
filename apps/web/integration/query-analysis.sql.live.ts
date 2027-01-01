import { buildDerivedQuery } from "../lib/query/derived-sql";
import type { ResolvedDerivedMetricVersion } from "../lib/db/derived";
import type { DerivedCalculation } from "../lib/db/metadata-types";
import { DERIVED_CLICKHOUSE_BUDGET } from "../lib/clickhouse/client";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { testAsync as property } from "@hegeldev/hegel";
import { arrays, integers } from "@hegeldev/hegel/generators";
import { randomUUID } from "node:crypto";
import schema from "../lib/storage/schema.json";
import { parseAnalysisRequest } from "../lib/query/analysis-contract";
import { executeAnalysisUsing } from "../lib/query/analysis-service";
import { parseQueryRequest } from "../lib/query/contract";
import { executeQueryUsing } from "../lib/query/service";
import { executeClickHouseQueryUsing } from "../lib/clickhouse/client";
import type { ResolvedMetricVersion } from "../lib/query/types";

const database = `bayou_analysis_${process.pid}_${Date.now()}`;
const connection = { url: process.env.BAYOU_TEST_CLICKHOUSE_URL ?? "http://127.0.0.1:8123", database,
  username: process.env.BAYOU_TEST_CLICKHOUSE_USER ?? "bayoudb", password: process.env.BAYOU_TEST_CLICKHOUSE_PASSWORD ?? "bayoudb_dev_password" };
const namespaceId = randomUUID();
const metric = (valueType: "numeric" | "string"): ResolvedMetricVersion => ({ definitionId: randomUUID(), sourceVersionId: randomUUID(), version: 1, valueType, granularitySeconds: 30, labels: [{ name: "region", path: "region" }] });
const a = metric("numeric"), b = metric("numeric"), strings = metric("string"), other = metric("string");
const metadata = [a, b, strings, other];
const shared = { namespaceId, from: "2026-01-01T00:00:00Z", to: "2026-01-01T00:02:00Z" };
const input = (m: ResolvedMetricVersion, slot: number, kind = m.valueType === "string" ? "approx_distinct" : "avg") => ({ slot, definitionId: m.definitionId, version: { mode: "number", number: 1 }, aggregation: { kind }, groupBy: ["region"], filters: [] });
const execute = (sql: string, parameters = {}, maximum?: number, budget?: Parameters<typeof executeClickHouseQueryUsing>[5]) => executeClickHouseQueryUsing(fetch, connection, sql, parameters, maximum, budget);
const resolve = async (_namespace: string, source: { definitionId: string }) => metadata.filter(m => m.definitionId === source.definitionId);
async function ddl(sql: string, selected = true) {
  const url = new URL(connection.url); if (selected) url.searchParams.set("database", database);
  const response = await fetch(url, { method: "POST", body: sql, headers: { authorization: `Basic ${Buffer.from(`${connection.username}:${connection.password}`).toString("base64")}` } });
  const text = await response.text(); if (!response.ok) throw new Error(text); return text;
}
beforeAll(async () => {
  await ddl(`CREATE DATABASE ${database}`, false);
  for (const object of schema.objects) await ddl(object.sql);
  for (const step of [2, 0, 3, 1]) {
    const time = new Date(Date.parse(shared.from) + step * 30000).toISOString().replace("T", " ").replace(".000Z", "");
    await ddl(`INSERT INTO metrics_ingest (tenant_id,metric_id,bucket_ts,event_ts,granularity_s,label_hash,labels,value) VALUES
      ('default','${a.sourceVersionId}','${time}','${time}',30,1,map('region','us'),${step + 1}),
      ('default','${b.sourceVersionId}','${time}','${time}',30,1,map('region','us'),${(step + 1) * 2}),
      ('other-tenant','${a.sourceVersionId}','${time}','${time}',30,1,map('region','us'),999)`);
    for (const [m, values] of [[strings, ['a','a','b']], [other, ['b','c']]] as const) for (const value of values) await ddl(`INSERT INTO metrics_ingest_strings (tenant_id,metric_id,bucket_ts,granularity_s,label_hash,labels,value) VALUES ('default','${m.sourceVersionId}','${time}',30,1,map('region','us'),'${value}')`);
  }
});
afterAll(async () => { await ddl(`DROP DATABASE IF EXISTS ${database}`, false); });
const analyze = (operation: unknown, inputs: unknown[] = [input(a, 0)], extras = {}) => executeAnalysisUsing(parseAnalysisRequest({ ...shared, operation, inputs, ...extras }), { resolve, execute }, "default");
test("trend, correlation, SLO, and set operations use original states", async () => {
  expect((await analyze({ kind: "trend", output: "slope" })).series[0]!.points[0]!.value).toBeCloseTo(1/30);
  expect((await analyze({ kind: "trend", output: "line" })).series[0]!.points.map(p => p.value)).toEqual([1,2,3,4]);
  expect((await analyze({ kind: "trend", output: "time_to_threshold", threshold: 5 })).series[0]!.points[0]!.value).toBeCloseTo(30);
  expect((await analyze({ kind: "correlation" }, [input(a,0),input(b,1)])).series[0]!.points[0]!.value).toBeCloseTo(1);
  for (const timeMode of ["series", "range"]) {
    expect((await analyze({ kind: "slo", output: "compliance", objective: .99 }, [input(a,0,"sum"),input(b,1,"sum")], { timeMode })).series[0]!.points[0]!.value).toBe(.5);
    for (const [output, value] of [["union",3],["intersection",1],["difference",1],["jaccard",1/3],["intersection_ratio",1/2]] as const) {
      const result = await analyze({ kind: "set", output, identityDomain: "users" }, [input(strings,0),input(other,1)], { timeMode });
      expect(result.series[0]!.points[0]!.value).toBeCloseTo(value);
    }
  }
});

test("whole-range sets compare the same metric across days after merging all buckets", async () => {
  const players = metric("string"); metadata.push(players);
  // Returning IDs occur in different buckets on each day. Per-bucket intersections
  // or adding distinct counts would give the wrong whole-range answer.
  const observations = [
    ["2026-01-01 00:00:00", "a"], ["2026-01-01 00:00:00", "b"],
    ["2026-01-01 12:00:00", "b"], ["2026-01-01 12:00:00", "c"],
    ["2026-01-02 00:00:00", "c"], ["2026-01-02 00:00:00", "d"],
    ["2026-01-02 12:00:00", "b"], ["2026-01-02 12:00:00", "e"],
    ["2026-01-03 00:00:00", "z"],
  ];
  await ddl(`INSERT INTO metrics_ingest_strings (tenant_id,metric_id,bucket_ts,granularity_s,label_hash,labels,value) VALUES ${observations.map(([time, value]) => `('default','${players.sourceVersionId}','${time}',30,1,map('region','us'),'${value}')`).join(",")}`);
  const bounds = { from: "2026-01-02T00:00:00Z", to: "2026-01-03T00:00:00Z", timeMode: "range" };
  for (const groupBy of [[], ["region"]]) {
    const inputs = [0, 1].map(slot => ({ ...input(players, slot), groupBy, offsetSeconds: slot * 86400 }));
    for (const [output, expected] of [["intersection", 2], ["intersection_ratio", 2/3], ["jaccard", 2/5]] as const) {
      const result = await analyze({ kind: "set", output }, inputs, bounds);
      expect(result.timeMode).toBe("range");
      expect(result.series).toHaveLength(1);
      expect(result.series[0]!.points).toHaveLength(1);
      expect(result.series[0]!.points[0]!.value).toBeCloseTo(expected);
      expect(result.series[0]!.points[0]!.bucket).toBe("2026-01-02T00:00:00.000Z");
      expect(result.unit).toBe(output === "intersection" ? undefined : "percentunit");
    }
    const reversed = inputs.map((value, slot) => ({ ...value, offsetSeconds: (1 - slot) * 86400 }));
    expect((await analyze({ kind: "set", output: "intersection_ratio" }, reversed, bounds)).series[0]!.points[0]!.value).toBeCloseTo(.5);
    const disjoint = await analyze({ kind: "set", output: "intersection_ratio" }, inputs, { ...bounds, from: "2026-01-03T00:00:00Z", to: "2026-01-04T00:00:00Z" });
    expect(disjoint.series[0]!.points[0]!.value).toBe(0);
    expect((await analyze({ kind: "set", output: "intersection_ratio" }, inputs.map(value => ({ ...value, offsetSeconds: 3 * 86400 })), bounds)).series).toEqual([]);
  }
});

test("range averages merge raw observations in the shifted half-open window", () => property(async (tc) => {
  const first = tc.draw(integers({ minValue: -1000, maxValue: 1000 }), "firstBucketValue");
  const second = tc.draw(arrays(integers({ minValue: -1000, maxValue: 1000 }), { minSize: 2, maxSize: 9 }), "secondBucketValues");
  const offset = tc.draw(integers({ minValue: 0, maxValue: 4 }), "offsetBuckets");
  const metricVersion = metric("numeric");
  const originalFrom = Date.parse(shared.from);
  const shiftedFrom = originalFrom - offset * 30_000;
  // Include out-of-window observations on both sides, including exactly at the
  // exclusive end, and use unequal bucket sizes to catch an average of averages.
  const observations = [[100_000], [first], second, [-100_000]];
  const rows = observations.flatMap((values, index) => {
    const time = new Date(shiftedFrom + (index - 1) * 30_000).toISOString().replace("T", " ").replace(".000Z", "");
    return values.map(value => `('default','${metricVersion.sourceVersionId}','${time}','${time}',30,1,map('region','us'),${value})`);
  });
  await ddl(`INSERT INTO metrics_ingest (tenant_id,metric_id,bucket_ts,event_ts,granularity_s,label_hash,labels,value) VALUES ${rows.join(",")}`);
  const request = parseQueryRequest({
    ...shared, to: new Date(originalFrom + 60_000).toISOString(), timeMode: "range",
    offsetSeconds: offset * 30, groupBy: ["region"],
    source: { kind: "metric", definitionId: metricVersion.definitionId, aggregation: { kind: "avg" } },
  });
  const result = await executeQueryUsing(request, {
    resolve: async () => [metricVersion], execute,
    executeDerived: async () => { throw new Error("unexpected derived query"); },
  }, "default");
  expect(result.series).toHaveLength(1);
  expect(result.series[0]!.labels).toEqual({ region: "us" });
  expect(result.series[0]!.points).toHaveLength(1);
  const point = result.series[0]!.points[0]!;
  expect(point.bucket).toBe(new Date(originalFrom).toISOString());
  expect(point.value).toBeCloseTo(second.reduce((sum, value) => sum + value, first) / (second.length + 1), 10);
  // Each case hits the live database; the pure query properties use the full profile.
}, { testCases: 30 }), 60_000);

test("an empty reference sketch omits an intersection ratio", async () => {
  const empty = metric("string"); metadata.push(empty);
  await ddl(`INSERT INTO metrics (tenant_id,metric_id,bucket_ts,granularity_s,label_hash,labels,str_set,str_analytics_complete)
    SELECT 'default','${empty.sourceVersionId}',toDateTime('2026-01-01 00:00:00','UTC'),30,1,map('region','us'),uniqThetaState(toString(number)),1 FROM numbers(0)`);
  expect((await analyze({ kind: "set", output: "intersection_ratio" }, [input(strings,0),input(empty,1)], { timeMode: "range" })).series).toEqual([]);
});
test("TopK and string counts merge interleaved observations", async () => {
  const read = async (aggregation: unknown) => executeQueryUsing(parseQueryRequest({ ...shared, timeMode: "range", groupBy: ["region"], source: { kind: "metric", definitionId: strings.definitionId, aggregation } }), { resolve, execute, executeDerived: async () => { throw new Error("unused"); } }, "default");
  expect((await read({ kind: "count" })).series[0]!.points[0]!.value).toBe(12);
  const result = await read({ kind: "top_values", limit: 2 });
  expect(result.series.map(s => [s.measurement, s.points[0]])).toEqual([
    [{kind:"top_values",value:"a"},{bucket:"2026-01-01T00:00:00.000Z",value:8,estimate:{error:0,total:12}}],
    [{kind:"top_values",value:"b"},{bucket:"2026-01-01T00:00:00.000Z",value:4,estimate:{error:0,total:12}}],
  ]);
});

async function numeric(values: [number, number][]) {
  const m = metric("numeric"); metadata.push(m);
  for (const [step, value] of values) {
    const time = new Date(Date.parse(shared.from) + step * 30000).toISOString().replace("T", " ").replace(".000Z", "");
    await ddl(`INSERT INTO metrics_ingest (tenant_id,metric_id,bucket_ts,event_ts,granularity_s,label_hash,labels,value) VALUES ('default','${m.sourceVersionId}','${time}','${time}',30,1,map('region','us'),${value})`);
  }
  return m;
}
test("sparse, constant, absent and zero-denominator inputs never become fabricated observations", async () => {
  const constant = await numeric([[0,1],[1,1],[2,1],[3,1]]), sparse = await numeric([[0,10],[2,30],[3,40]]), zero = await numeric([[0,0],[1,0],[2,0],[3,0]]);
  expect((await analyze({ kind: "correlation" }, [input(a,0),input(constant,1)])).series).toEqual([]);
  expect((await analyze({ kind: "correlation" }, [input(a,0),input(sparse,1)])).series[0]!.points[0]!.value).toBeCloseTo(1);
  expect((await analyze({ kind: "trend", output: "line" }, [input(sparse,0)])).series[0]!.points.map(p => p.value)).toEqual([10,30,40]);
  expect((await analyze({ kind: "trend", output: "slope" }, [input(a,0)], { to: "2026-01-01T00:01:00Z" })).series).toEqual([]);
  expect((await analyze({ kind: "trend", output: "time_to_threshold", threshold: 5 }, [input(constant,0)])).series).toEqual([]);
  expect((await analyze({ kind: "trend", output: "time_to_threshold", threshold: 3 })).series[0]!.points[0]!.value).toBe(0);
  expect((await analyze({ kind: "slo", output: "compliance", objective: .99 }, [input(zero,0,"sum"),input(zero,1,"sum")])).series).toEqual([]);
  await expect(analyze({ kind: "slo", output: "compliance", objective: .99 }, [input(b,0,"sum"),input(a,1,"sum")])).rejects.toThrow();
  const absent = metric("numeric"); metadata.push(absent);
  expect((await analyze({ kind: "correlation" }, [input(a,0),input(absent,1)])).series).toEqual([]);
  expect((await analyze({ kind: "slo", output: "burn_rate", objective: .99 }, [input(a,0,"sum"),input(b,1,"sum")], { timeMode: "range" })).series[0]!.points[0]!.value).toBeCloseTo(50);
  expect((await analyze({ kind: "slo", output: "budget_remaining", objective: .99 }, [input(a,0,"sum"),input(b,1,"sum")], { timeMode: "range" })).series[0]!.points[0]!.value).toBeCloseTo(-49);
});
test("analysis keeps offsets, filters, rollups and tenant scope in each source", async () => {
  const shifted = await analyze({ kind: "correlation" }, [input(a,0), { ...input(b,1), offsetSeconds: 30 }]);
  expect(shifted.series[0]!.points[0]!.value).toBeCloseTo(1);
  const filtered = await analyze({ kind: "trend", output: "slope" }, [{ ...input(a,0), filters: [{ label: "region", op: "in", values: ["eu"] }] }]);
  expect(filtered.series).toEqual([]);
  const rolled = await analyze({ kind: "slo", output: "compliance", objective: .99 }, [input(a,0,"sum"),input(b,1,"sum")], { bucketSeconds: 60 });
  expect(rolled.series[0]!.points.map(p => p.value)).toEqual([.5,.5]);
  const request = parseAnalysisRequest({ ...shared, inputs: [input(a,0)], operation: { kind: "trend", output: "slope" } });
  expect((await executeAnalysisUsing(request, { resolve, execute }, "absent-tenant")).series).toEqual([]);
});
test("new string analytics reject old aggregate-only history even after states merge", async () => {
  const old = metric("string"); metadata.push(old);
  await ddl(`INSERT INTO metrics (tenant_id,metric_id,bucket_ts,granularity_s,label_hash,labels,str_uniq)
    SELECT 'default','${old.sourceVersionId}',toDateTime('2026-01-01 00:00:00','UTC'),30,1,map('region','us'),uniqCombinedState(14)('old')`);
  await ddl(`INSERT INTO metrics_ingest_strings (tenant_id,metric_id,bucket_ts,granularity_s,label_hash,labels,value) VALUES ('default','${old.sourceVersionId}','2026-01-01 00:00:00',30,1,map('region','us'),'new')`);
  await ddl("OPTIMIZE TABLE metrics FINAL");
  const read = (aggregation: unknown, extras = {}) => executeQueryUsing(parseQueryRequest({ ...shared, source: { kind: "metric", definitionId: old.definitionId, aggregation }, ...extras }), { resolve, execute, executeDerived: async () => { throw new Error("unused"); } }, "default");
  expect((await read({ kind: "approx_distinct" })).series[0]!.points[0]!.value).toBe(2);
  await expect(read({ kind: "top_values", limit: 2 })).rejects.toThrow();
  await expect(read({ kind: "count" })).rejects.toThrow();
  await expect(read({ kind: "count" }, { downsample: { method: "lttb", maxPointsPerSeries: 10 } })).rejects.toThrow();
  await expect(read({ kind: "count" }, { groupBy: ["region"], ranking: { direction: "top", by: "range", limit: 1 } })).rejects.toThrow();
  await expect(analyze({ kind: "slo", output: "compliance", objective: .99 },
    [input(old,0,"count"), input(strings,1,"count")])).rejects.toMatchObject({
      code: "validation", fieldErrors: { from: [expect.stringContaining("predates analytics collection")] },
    });
  await expect(analyze({ kind: "set", output: "union", identityDomain: "users" }, [input(old,0),input(strings,1)])).rejects.toThrow();
});
test("TopK retains bounded candidates and estimate metadata under high cardinality", async () => {
  const large = metric("string"); metadata.push(large);
  await ddl(`INSERT INTO metrics_ingest_strings (tenant_id,metric_id,bucket_ts,granularity_s,label_hash,labels,value)
    SELECT 'default','${large.sourceVersionId}',toDateTime('2026-01-01 00:00:00','UTC'),30,1,map('region','us'),if(number%2=0,'hot',toString(number)) FROM numbers(10000)`);
  const result = await executeQueryUsing(parseQueryRequest({ ...shared, source: { kind: "metric", definitionId: large.definitionId, aggregation: { kind: "top_values", limit: 5 } } }), { resolve, execute, executeDerived: async () => { throw new Error("unused"); } }, "default");
  expect(result.series).toHaveLength(5);
  const hot = result.series.find(s => s.measurement.kind === "top_values" && s.measurement.value === "hot")!.points[0]!;
  expect(hot.value).toBeGreaterThanOrEqual(5000);
  expect(hot.value - hot.estimate!.error).toBeLessThanOrEqual(5000);
  expect(hot.estimate!.total).toBe(10000);
});

function composed(sources: ResolvedMetricVersion[], operation: DerivedCalculation["operation"], scalar = false): ResolvedDerivedMetricVersion {
  return { namespaceId, definitionId: randomUUID(), sourceVersionId: randomUUID(), version: 1, driverSlot: 0,
    outputDimensions: [{ id: "region", name: "region", driverSourceLabelName: "region" }],
    formulaAst: { kind: "binary", op: "*", left: { kind: "input", slot: 8 }, right: { kind: "constant", value: 2 } },
    calculations: [{ slot: 8, alias: "computed", operation, inputSlots: sources.map((_, slot) => slot), ...(scalar ? { bucketSeconds: 30 } : {}) }],
    outputUnit: null, minimumGranularitySeconds: 30, dependencyStatus: { status: "current", issues: [] },
    inputs: sources.map((m, slot) => ({ slot, alias: `source_${slot}`, sourceDefinitionId: m.definitionId, sourceMetricVersionId: m.sourceVersionId,
      sourceDefinitionName: null, sourceMetricVersion: 1, aggregation: m.valueType === "string" ? "approx_distinct" : "sum", percentileLevel: null,
      filters: [], labelMappings: [{ outputDimensionId: "region", sourceLabelName: "region" }], missingPolicy: "omit",
      valueType: m.valueType, granularitySeconds: 30, sourceLabels: m.labels })) };
}
async function calculate(version: ResolvedDerivedMetricVersion, extras = {}, tenantId = "default", projection: "result" | "preview" = "result") {
  const built = buildDerivedQuery(version, { ...shared, definitionId: version.definitionId, version: { mode: "current" },
    groupBy: ["region"], filters: [], pointLimit: 5000, seriesLimit: 100, excludeInProgress: false, ...extras }, projection, tenantId);
  const result = await execute(built.sql, built.parameters, undefined, DERIVED_CLICKHOUSE_BUDGET);
  return result.trim() ? result.trim().split("\n").map(line => JSON.parse(line)) : [];
}
test("composed analyses evaluate set/SLO arithmetic in series and range and trend/correlation at explicit shape", async () => {
  for (const timeMode of ["series", "range"]) {
    for (const [output, value] of [["intersection", 2], ["intersection_ratio", 1], ["union", 6], ["difference", 2], ["jaccard", 2/3]] as const) {
      const rows = await calculate(composed([strings, other], { kind: "set", output }), { timeMode });
      expect(rows).toHaveLength(timeMode === "range" ? 1 : 4);
      for (const row of rows) expect(Number(row.value)).toBeCloseTo(value);
    }
    const rows = await calculate(composed([a,b], { kind: "slo", output: "compliance", objective: .99 }), { timeMode });
    for (const row of rows) expect(Number(row.value)).toBe(1);
  }
  for (const [operation, value] of [[{ kind: "correlation" }, 2], [{ kind: "trend", output: "slope" }, 2/30], [{ kind: "trend", output: "time_to_threshold", threshold: 5 }, 60]] as const) {
    const v = composed(operation.kind === "correlation" ? [a,b] : [a], operation, true);
    const rows = await calculate(v, { timeMode: "range" });
    expect(rows).toHaveLength(1); expect(Number(rows[0].value)).toBeCloseTo(value);
    await expect(calculate(v)).rejects.toThrow("Request validation failed");
  }
  const line = composed([a], { kind: "trend", output: "line" });
  expect((await calculate(line)).map(row => Number(row.value))).toEqual([2,4,6,8]);
  await expect(calculate(line, { timeMode: "range" })).rejects.toThrow("Request validation failed");
});
test("saved calculations filter environment independently of the projected region", async () => {
  const sources = [metric("numeric"), metric("numeric")];
  for (const [index, source] of sources.entries()) {
    source.labels.push({ name: "environment", path: "environment" });
    await ddl(`INSERT INTO metrics_ingest (tenant_id,metric_id,bucket_ts,event_ts,granularity_s,label_hash,labels,value) VALUES
      ('default','${source.sourceVersionId}','2026-01-01 00:00:00','2026-01-01 00:00:00',30,1,map('region','us','environment','prod'),${index + 1}),
      ('default','${source.sourceVersionId}','2026-01-01 00:00:00','2026-01-01 00:00:00',30,2,map('region','us','environment','dev'),10)`);
  }
  const saved = composed(sources, { kind: "slo", output: "compliance", objective: .99 });
  for (const source of saved.inputs) source.filters = [{ label: "environment", op: "in", values: ["prod"] }];
  for (const timeMode of ["series", "range"]) {
    const rows = await calculate(saved, { timeMode });
    expect(rows).toHaveLength(1);
    expect(rows[0].labels).toEqual({ region: "us" });
    expect(Number(rows[0].value)).toBe(1); // 2 * (1 / 2), excluding dev
  }
});

test("composed results retain query filters, offsets, grouping, missing values, and source isolation", async () => {
  const v = composed([strings, other], { kind: "set", output: "intersection" });
  v.formulaAst = { kind: "binary", op: "/", left: { kind: "input", slot: 8 }, right: { kind: "input", slot: 0 } };
  expect((await calculate(v)).map(row => Number(row.value))).toEqual([.5,.5,.5,.5]);
  expect(await calculate(v, { filters: [{ label: "region", op: "in", values: ["absent"] }] })).toEqual([]);
  expect(await calculate(v, {}, "other-tenant")).toEqual([]);
  expect((await calculate(v, { groupBy: [], timeMode: "range" }))[0].labels).toEqual({});
  v.inputs[1]!.offsetSeconds = 30;
  expect(await calculate(v)).toHaveLength(3);
  const preview = await calculate(v, {}, "default", "preview");
  expect(preview).toHaveLength(4); expect(preview[0].value).toBeNull(); expect(Number(preview[0].missing_input)).toBe(1);
  v.inputs[1]!.offsetSeconds = 86400;
  v.inputs[1]!.missingPolicy = "zero";
  expect(await calculate(v)).toEqual([]);
  await expect(calculate(v, { downsample: { method: "lttb", maxPointsPerSeries: 3 } })).rejects.toThrow("Request validation failed");
});
test("invalid SLO and incomplete set history fail in composed arithmetic and preview", async () => {
  const bad = composed([b,a], { kind: "slo", output: "compliance", objective: .99 });
  await expect(calculate(bad)).rejects.toThrow();
  await expect(calculate(bad, {}, "default", "preview")).rejects.toThrow();
  const emptyDriver = composed([a,b,a], { kind: "slo", output: "compliance", objective: .99 });
  emptyDriver.calculations![0]!.inputSlots = [1,2];
  emptyDriver.inputs[0]!.offsetSeconds = 86400;
  await expect(calculate(emptyDriver)).rejects.toThrow();
  const nullArithmetic = { ...bad, formulaAst: { kind: "binary" as const, op: "/" as const, left: bad.formulaAst, right: { kind: "constant" as const, value: 0 } } };
  await expect(calculate(nullArithmetic, { pointLimit: 1 })).rejects.toThrow();
  const old = metric("string");
  await ddl(`INSERT INTO metrics (tenant_id,metric_id,bucket_ts,granularity_s,label_hash,labels,str_uniq)
    SELECT 'default','${old.sourceVersionId}',toDateTime('2026-01-01 00:00:00','UTC'),30,1,map('region','us'),uniqCombinedState(14)('old')`);
  const v = composed([strings,old], { kind: "set", output: "intersection" });
  await expect(calculate(v)).rejects.toThrow();
  await expect(calculate(v, {}, "default", "preview")).rejects.toThrow();
});

test("analysis joins respect renamed dimensions and explicitly coarser broadcasts", async () => {
  const renamed = metric("string"); renamed.labels = [{ name: "datacenter", path: "datacenter" }];
  await ddl(`INSERT INTO metrics_ingest_strings (tenant_id,metric_id,bucket_ts,granularity_s,label_hash,labels,value)
    SELECT 'default','${renamed.sourceVersionId}',toDateTime('2026-01-01 00:00:00','UTC'),30,1,map('datacenter','us'),'b'`);
  const v = composed([strings, renamed], { kind: "set", output: "intersection" });
  v.inputs[1]!.labelMappings = [{ outputDimensionId: "region", sourceLabelName: "datacenter" }];
  const rows = await calculate(v, { timeMode: "range", filters: [{ label: "region", op: "in", values: ["us"] }] });
  expect(rows[0].labels).toEqual({ region: "us" }); expect(Number(rows[0].value)).toBe(2);
  expect(await calculate(v, { timeMode: "range", filters: [{ label: "region", op: "in", values: ["eu"] }] })).toEqual([]);
  const broadcast = composed([a, strings, other], { kind: "set", output: "intersection" });
  broadcast.calculations![0]!.inputSlots = [1,2];
  broadcast.inputs[1]!.labelMappings = []; broadcast.inputs[2]!.labelMappings = [];
  broadcast.formulaAst = { kind: "binary", op: "+", left: { kind: "input", slot: 8 }, right: { kind: "input", slot: 0 } };
  expect((await calculate(broadcast)).map(row => Number(row.value))).toEqual([2,3,4,5]);
});

test("eight independent calculation nodes compose without alias or parameter collisions", async () => {
  const v = composed([strings,other,a,b], { kind: "set", output: "intersection" });
  v.calculations = [
    ...(["intersection", "union", "difference", "jaccard", "intersection_ratio"] as const).map((output, i) => ({ slot: 8 + i, alias: `set_${i}`, operation: { kind: "set" as const, output }, inputSlots: [0,1] })),
    ...(["compliance", "burn_rate", "budget_remaining"] as const).map((output, i) => ({ slot: 13 + i, alias: `slo_${i}`, operation: { kind: "slo" as const, output, objective: .99 }, inputSlots: [2,3] })),
  ];
  v.formulaAst = v.calculations.slice(1).reduce<ResolvedDerivedMetricVersion["formulaAst"]>((left, c) => ({ kind: "binary", op: "+", left, right: { kind: "input", slot: c.slot } }), { kind: "input", slot: 8 });
  for (const timeMode of ["series", "range"]) {
    const rows = await calculate(v, { timeMode });
    expect(rows).toHaveLength(timeMode === "range" ? 1 : 4);
    for (const row of rows) expect(Number(row.value)).toBeCloseTo(7 + 1/3);
  }
});

test("unmatched invalid buckets fail direct and composed analyses while valid gaps are omitted", async () => {
  const good = metric("numeric"), total = metric("numeric"), left = metric("string"), right = metric("string");
  metadata.push(good, total, left, right);
  const slo = { kind: "slo", output: "compliance", objective: .99 } as const;
  const union = { kind: "set", output: "union" } as const;
  const readSlo = () => analyze(slo, [input(good,0,"sum"), input(total,1,"sum")]);
  const readSet = () => analyze(union, [input(left,0), input(right,1)]);
  for (const m of [good, total, left, right]) {
    const table = m.valueType === "numeric" ? "metrics_ingest" : "metrics_ingest_strings";
    const time = "'2026-01-01 00:00:00'";
    const numeric = m.valueType === "numeric";
    await ddl(`INSERT INTO ${table} (tenant_id,metric_id,bucket_ts,${numeric ? "event_ts," : ""}granularity_s,label_hash,labels,value)
      VALUES ('default','${m.sourceVersionId}',${time},${numeric ? time+"," : ""}30,1,map('region','us'),${numeric ? "1" : "'x'"})`);
  }
  const addCount = (second: string, n: number) => ddl(`INSERT INTO metrics_ingest (tenant_id,metric_id,bucket_ts,event_ts,granularity_s,label_hash,labels,value)
    VALUES ('default','${good.sourceVersionId}','2026-01-01 00:${second}','2026-01-01 00:${second}',30,1,map('region','us'),${n})`);
  await addCount("00:30", 2);
  expect((await readSlo()).series[0]!.points).toHaveLength(1);
  await ddl(`INSERT INTO metrics_ingest_strings (tenant_id,metric_id,bucket_ts,granularity_s,label_hash,labels,value)
    VALUES ('default','${left.sourceVersionId}','2026-01-01 00:01:00',30,1,map('region','us'),'unpaired')`);
  expect((await readSet()).series[0]!.points).toEqual([{bucket: "2026-01-01T00:00:00.000Z", value: 1}]);
  await addCount("01:00", -1);
  await ddl(`INSERT INTO metrics (tenant_id,metric_id,bucket_ts,granularity_s,label_hash,labels,str_uniq)
    SELECT 'default','${right.sourceVersionId}',toDateTime('2026-01-01 00:00:30','UTC'),30,1,map('region','us'),uniqCombinedState(14)('old')`);
  await expect(readSlo()).rejects.toMatchObject({ code: "validation" });
  await expect(readSet()).rejects.toMatchObject({ code: "validation" });
  await expect(calculate(composed([good, total], slo))).rejects.toThrow();
  await expect(calculate(composed([left, right], union))).rejects.toThrow();
});
