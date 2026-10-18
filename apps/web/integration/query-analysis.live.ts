import type { DerivedMetricDraft } from "../lib/derived/draft";
import type { DerivedMetricMutationResult, DerivedMetricAuthoringView } from "../lib/db/derived";
import { expect, test } from "bun:test";
import { FullStackFixture } from "./full-stack-fixture";
import { buildAnalysisApiRequest } from "../../grafana-datasource/src/analysis";
import type { BayouQuery } from "../../grafana-datasource/src/types";

test("authenticated analysis and Grafana alert adapter agree against real catalog and storage", async () => {
  const fixture = await FullStackFixture.start();
  try {
    const cookie = await fixture.login();
    const namespaceId = await fixture.defaultNamespaceId(cookie);
    const descriptor = await fixture.mutate<{ value: { descriptorId: string } }>(cookie, "/api/control/descriptors", { name: "Analysis fixture", selectors: [{ path: "fixture", expected: { type: "boolean", value: true } }], timestampSource: { kind: "wallClock" } });
    const create = async (name: string, valueType: "numeric" | "string") => (await fixture.mutate<{ value: { definitionId: string; metricId: string } }>(cookie, "/api/control/definitions", {
      namespaceId, name, enabled: true, descriptors: [{ descriptorId: descriptor.value.descriptorId }], valueExpression: "value", filterExpression: null, valueType,
      rowSource: { kind: "event" }, granularitySeconds: 30, labels: [{ name: "region", path: "region", source: "event" }], timestampSource: { kind: "wallClock" },
    })).value;
    const numeric = await create("analysis_values", "numeric"), strings = await create("analysis_users", "string");
    await fixture.clickhouse(`INSERT INTO metrics_ingest (tenant_id,metric_id,bucket_ts,event_ts,granularity_s,label_hash,labels,value)
      SELECT 'default','${numeric.metricId}', toDateTime('2026-01-01 00:00:00','UTC') + toIntervalSecond(number*30), toDateTime('2026-01-01 00:00:00','UTC') + toIntervalSecond(number*30), 30,1,map('region','us'),number+1 FROM numbers(4)`, fixture.clickhouseDatabase);
    await fixture.clickhouse(`INSERT INTO metrics_ingest_strings (tenant_id,metric_id,bucket_ts,granularity_s,label_hash,labels,value)
      SELECT 'default','${strings.metricId}', toDateTime('2026-01-01 00:00:00','UTC') + toIntervalSecond(number*30),30,1,map('region','us'),'customer-a' FROM numbers(4)`, fixture.clickhouseDatabase);
    const key = await fixture.mutate<{ key: string }>(cookie, "/api/control/query-keys", { name: "Analysis integration" });
    const bounds = { from: "2026-01-01T00:00:00Z", to: "2026-01-01T00:02:00Z" };
    const post = (path: string, body: unknown, authorization = `Bearer ${key.key}`) => fetch(`${fixture.controlOrigin}/api/query/v1${path}`, { method: "POST", headers: { authorization, "content-type": "application/json" }, body: JSON.stringify(body) });
    const read = async (path: string, body: unknown) => { const response = await post(path, body); const result = await response.json(); if (!response.ok) throw new Error(JSON.stringify(result)); return result; };
    const target: BayouQuery = { refId: "A", namespaceId, sourceKind: "analysis", analysis: { operation: { kind: "trend", output: "time_to_threshold", threshold: 5 }, inputs: [{ slot: 0, definitionId: numeric.definitionId, version: 1, aggregation: { kind: "avg" }, filters: [], groupBy: ["region"] }] } };
    const request = buildAnalysisApiRequest(target, new Date(bounds.from), new Date(bounds.to));
    const direct = await read("/analysis", request);
    const alert = await read("/grafana", { ...bounds, query: target });
    expect(direct.series[0].points[0].value).toBeCloseTo(30);
    expect(alert.frames[0].fields[0].values).toEqual([direct.series[0].points[0].value]);
    expect(alert.frames[0].fields[0].config.unit).toBe("s");
    expect(alert.frames[0].fields[0].labels.region).toBe("us");
    expect((await post("/analysis", request, "Bearer wrong")).status).toBe(401);
    expect((await post("/analysis", { ...request, inputs: [{ ...request.inputs[0], definitionId: crypto.randomUUID() }] })).status).toBe(404);
    expect((await post("/analysis", { ...request, inputs: [{ ...request.inputs[0], groupBy: ["undeclared"] }] })).status).toBe(400);
    const top = await read("", { ...bounds, namespaceId, timeMode: "range", source: { kind: "metric", definitionId: strings.definitionId, aggregation: { kind: "top_values", limit: 5 } } });
    expect(top.series[0].measurement).toEqual({ kind: "top_values", value: "customer-a" });
    expect(top.series[0].points[0]).toMatchObject({ value: 4, estimate: { error: 0, total: 4 } });
    const setTarget: BayouQuery = { ...target, timeMode: "range", analysis: { operation: { kind: "set", output: "jaccard", identityDomain: "customer_id" }, inputs: [0,1].map(slot => ({ slot, definitionId: strings.definitionId, version: 1, aggregation: { kind: "approx_distinct" }, filters: [], groupBy: ["region"] })) } };
    const sets = await read("/grafana", { ...bounds, query: setTarget });
    expect(sets.frames[0].fields[0].values).toEqual([1]);
    expect(sets.frames[0].meta.notices[0].text).toContain("Approximate");
    await fixture.clickhouse(`INSERT INTO metrics_ingest_strings (tenant_id,metric_id,bucket_ts,granularity_s,label_hash,labels,value)
      SELECT 'default','${strings.metricId}',toDateTime('2025-12-31 00:00:00','UTC'),30,1,map('region','us'),arrayJoin(['customer-a','customer-b'])`, fixture.clickhouseDatabase);
    const ratioTarget: BayouQuery = { ...setTarget, analysis: { ...setTarget.analysis!, operation: { kind: "set", output: "intersection_ratio" },
      inputs: setTarget.analysis!.inputs.map(input => ({ ...input, offsetSeconds: input.slot ? "1d" : "0s" })) } };
    const ratioRequest = buildAnalysisApiRequest(ratioTarget, new Date(bounds.from), new Date(bounds.to));
    const ratio = await read("/analysis", ratioRequest);
    expect(ratio.series[0].points).toEqual([{ bucket: "2026-01-01T00:00:00.000Z", value: .5 }]);
    const ratioAlert = await read("/grafana", { ...bounds, query: ratioTarget });
    expect(ratioAlert.frames[0].fields).toHaveLength(1);
    expect(ratioAlert.frames[0].fields[0].values).toEqual([.5]);
    expect(ratioAlert.frames[0].fields[0].config.unit).toBe("percentunit");
    const draft: DerivedMetricDraft = { namespaceId, name: "published_overlap", description: null, enabled: true, outputUnit: "percentunit", driverSlot: 0,
      outputDimensions: [{ id: "region", name: "region", driverSourceLabelName: "region", driverMappingConfirmed: true }],
      inputs: [0,1].map(slot => ({ slot, alias: `players_${slot}`, sourceDefinitionId: strings.definitionId, sourceMetricVersionId: strings.metricId,
        aggregation: "approx_distinct", percentileLevel: null, aggregationConfirmed: true, filters: [],
        labelMappings: [{ outputDimensionId: "region", sourceLabelName: "region" }], confirmedBroadcastDimensionIds: [], missingPolicy: "omit", offsetSeconds: slot * 86400 })),
      calculations: [{ slot: 8, alias: "returning", operation: { kind: "set", output: "intersection_ratio" }, inputSlots: [0,1] }],
      formulaAst: { kind: "input", slot: 8 } };
    const preview = await fixture.mutate<{ rows: { value: number }[]; columns: { alias: string }[] }>(cookie, "/api/control/derived/preview", { stage: "calculation", draft,
      query: { ...bounds, timeMode: "range", groupBy: ["region"] } });
    expect(preview.rows[0]!.value).toBe(.5);
    expect(preview.columns.map(c => c.alias)).toContain("returning");
    const saved = await fixture.mutate<DerivedMetricMutationResult>(cookie, "/api/control/derived", draft);
    expect(saved.version).toBe(1);
    const query = { ...bounds, namespaceId, timeMode: "range", groupBy: ["region"], source: { kind: "derived_metric", definitionId: saved.definitionId } };
    const published = await read("", query);
    expect(published.series[0].points[0].value).toBe(.5);
    expect(published.notices[0]).toContain("Approximate");
    const frame = await read("/grafana", { ...bounds, query: { refId: "A", namespaceId, sourceKind: "derived_metric", definitionId: saved.definitionId, timeMode: "range", groupBy: ["region"] } });
    expect(frame.frames[0].fields[0].values).toEqual([.5]);
    expect(frame.frames[0].fields[0].config.unit).toBe("percentunit");
    expect(frame.frames[0].meta.notices[0].text).toContain("Approximate");
    const reopened = await (await fetch(`${fixture.controlOrigin}/api/control/derived/${saved.definitionId}`, { headers: { cookie } })).json() as DerivedMetricAuthoringView;
    expect(reopened.currentVersion.calculations).toEqual(draft.calculations);
    const unchanged = await fixture.request<DerivedMetricMutationResult>(cookie, "PATCH", `/api/control/derived/${saved.definitionId}`, { ...draft, revision: saved.revision });
    expect(unchanged.versionCreated).toBe(false);
    const changed = { ...draft, calculations: [{ ...draft.calculations![0]!, operation: { kind: "set" as const, output: "union" as const } }] };
    const updated = await fixture.request<DerivedMetricMutationResult>(cookie, "PATCH", `/api/control/derived/${saved.definitionId}`, { ...changed, revision: unchanged.revision });
    expect(updated.version).toBe(2);
    expect((await read("", query)).series[0].points[0].value).toBe(2);
    expect((await read("", { ...query, source: { ...query.source, version: { mode: "number", number: 1 } } })).series[0].points[0].value).toBe(.5);
    const reviewed = await fixture.mutate<{ draft: DerivedMetricDraft }>(cookie, `/api/control/derived/${saved.definitionId}/review-source-update`, { revision: updated.revision });
    expect(reviewed.draft.calculations).toEqual(changed.calculations);
    const metadata = await (await fetch(`${fixture.controlOrigin}/api/query/v1/metadata?namespaceId=${namespaceId}`, { headers: { authorization: `Bearer ${key.key}` } })).json();
    const entry = metadata.definitions.find((item: { definitionId: string }) => item.definitionId === saved.definitionId);
    expect(entry.analysis.notices[0]).toContain("Approximate");
    expect(entry.calculations).toBeUndefined();
    expect((await post("", query, "Bearer wrong")).status).toBe(401);
    expect((await post("", { ...query, namespaceId: crypto.randomUUID() })).status).toBe(404);

  } finally { await fixture.stop(); }
}, 180_000);
