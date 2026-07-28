import { describe, expect, test } from "bun:test";

import { parseQueryRequest } from "./contract";
import { buildMetricQuery } from "./sql";

const metric = {
  definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0987a",
  metricId: "018f47a8-20cf-7af7-8f14-4fe57df0987b",
  version: 1,
  valueType: "numeric" as const,
  granularitySeconds: 5,
  labels: [{ name: "region", path: "region" }, { name: "platform", path: "platform" }],
};
function request(overrides: Record<string, unknown> = {}) {
  return parseQueryRequest({
    definitionId: metric.definitionId,
    from: "2027-01-01T00:00:00Z",
    to: "2027-01-01T01:00:00Z",
    bucketSeconds: 300,
    aggregation: { kind: "sum" },
    groupBy: ["region"],
    filters: [],
    ...overrides,
  });
}

describe("pure aggregate SQL builder", () => {
  test("uses PREWHERE, half-open bounds, exact Map projection and trusted coarse interval", () => {
    const built = buildMetricQuery(request(), metric);
    expect(built.sql).toContain("PREWHERE tenant_id = {tenant:String} AND metric_id IN ({metric_id_0:UUID})");
    expect(built.sql).toContain("bucket_ts >= {from:DateTime64(3, 'UTC')} AND bucket_ts < {to:DateTime64(3, 'UTC')}");
    expect(built.sql).toContain("mapFilter");
    expect(built.sql).toContain("INTERVAL 300 SECOND");
    expect(built.sql).toContain("GROUP BY metric_id, output_bucket, projected_labels");
    expect(built.sql).not.toContain(metric.metricId);
  });

  test("parameterizes injection payloads and makes missing-label semantics explicit", () => {
    const payload = "x' OR 1=1 --";
    const filters = [
      { label: "region", op: "equals", value: payload },
      { label: "region", op: "not_equals", value: "" },
      { label: "platform", op: "not_like", value: "pc\\_%" },
    ];
    const built = buildMetricQuery(request({ filters }), metric);
    expect(built.sql).not.toContain(payload);
    expect(built.parameters.value_0?.value).toBe(payload);
    expect(built.sql).toContain("idx_label_pairs".replace("idx_label_pairs", "arrayMap"));
    expect(built.sql.match(/NOT mapContains/g)?.length).toBe(2);
    expect(built.sql).toContain("NOT LIKE {value_2:String}");
  });

  test("renders one fixed-accuracy multi-level sketch merge", () => {
    const built = buildMetricQuery(request({ aggregation: { kind: "percentiles", values: [0.999, 0.5, 0.99] } }), metric);
    expect(built.sql.match(/quantilesDDMerge/g)?.length).toBe(1);
    expect(built.sql).toContain("quantilesDDMerge(0.01, 0.5, 0.99, 0.999)(num_quantiles)");
  });

  test("empty and reordered projections are parameters, never hashes", () => {
    const empty = buildMetricQuery(request({ groupBy: [] }), metric);
    const reordered = buildMetricQuery(request({ groupBy: ["platform", "region"] }), metric);
    expect(empty.parameters.group_by?.value).toBe("[]");
    expect(reordered.parameters.group_by?.value).toContain("platform");
    expect(reordered.sql).not.toContain("label_hash");
  });
});
