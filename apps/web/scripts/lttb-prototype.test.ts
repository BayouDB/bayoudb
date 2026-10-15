import { expect, test } from "bun:test";
import type { MetricQueryRequest } from "../lib/query/contract";
import type { ResolvedMetricVersion } from "../lib/query/types";
import { buildLttbPrototype } from "./lttb-prototype";

const id = "11111111-1111-4111-8111-111111111111";
const metric: ResolvedMetricVersion = { definitionId: id, sourceVersionId: id, version: 1,
  valueType: "numeric", granularitySeconds: 5, labels: [{ name: "region", path: "region" }] };
const request: MetricQueryRequest = { namespaceId: id,
  source: { kind: "metric", definitionId: id, version: { mode: "current" }, aggregation: { kind: "sum" } },
  from: "2026-09-01T00:00:00Z", to: "2026-09-08T00:00:00Z", bucketSeconds: 5,
  groupBy: ["region"], filters: [{ label: "region", op: "in", values: ["us"] }],
  pointLimit: 1500, seriesLimit: 1, excludeInProgress: false };

test("sampling cannot truncate input before aggregation or lose tenant/filter bindings", () => {
  const built = buildLttbPrototype(request, [metric], "tenant-a", 1500);
  expect(built.sql.match(/LIMIT/g)).toHaveLength(1);
  expect(built.sql.indexOf("LIMIT")).toBeGreaterThan(built.sql.indexOf("ARRAY JOIN"));
  expect(built.parameters.tenant?.value).toBe("tenant-a");
  expect(built.parameters.values_0?.value).toBe("['us']");
  expect(built.sql).toContain("GROUP BY selected_metric_id, projected_labels");
});

test("unsupported semantics fail explicitly", () => {
  expect(() => buildLttbPrototype({ ...request, timeMode: "range" }, [metric], "t", 1500)).toThrow();
  expect(() => buildLttbPrototype({ ...request, excludeInProgress: true }, [metric], "t", 1500)).toThrow();
  expect(() => buildLttbPrototype({ ...request, source: { ...request.source,
    aggregation: { kind: "percentiles", values: [0.5, 0.99] } } }, [metric], "t", 1500)).toThrow();
  for (const target of [0, 2, 3.5, NaN, Infinity, 50_001]) {
    expect(() => buildLttbPrototype(request, [metric], "t", target)).toThrow();
  }
});
