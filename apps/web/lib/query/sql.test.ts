import { describe, expect, test } from "bun:test";
import storageSchema from "../storage/schema.json";

import { parseQueryRequest, type MetricQueryRequest } from "./contract";
import { buildMetricQuery } from "./sql";

const metric = {
  definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0987a",
  sourceVersionId: "018f47a8-20cf-7af7-8f14-4fe57df0987b",
  version: 1,
  valueType: "numeric" as const,
  granularitySeconds: 5,
  labels: [{ name: "region", path: "region" }, { name: "platform", path: "platform" }],
};
/**
 * Every case here is a base-metric case, so the narrowing assertion states a
 * fact the parser already proved rather than papering over an unchecked shape.
 */
function request(overrides: Record<string, unknown> = {}, aggregation: unknown = { kind: "sum" }): MetricQueryRequest {
  const parsed = parseQueryRequest({
    namespaceId: "018f47a8-20cf-7af7-8f14-4fe57df09800",
    source: { kind: "metric", definitionId: metric.definitionId, aggregation },
    from: "2027-01-01T00:00:00Z",
    to: "2027-01-01T01:00:00Z",
    bucketSeconds: 300,
    groupBy: ["region"],
    filters: [],
    ...overrides,
  });
  if (parsed.source.kind !== "metric") throw new Error("expected a metric source");
  return { ...parsed, source: parsed.source };
}

describe("pure aggregate SQL builder", () => {
  test("range merging keeps raw bounds and grouping without epoch time windows", () => {
    const built = buildMetricQuery(request({ timeMode: "range", bucketSeconds: undefined, excludeInProgress: true }, { kind: "avg" }), metric, "default");
    expect(built.sql).not.toContain("toStartOfInterval");
    expect(built.sql).toContain("{from:DateTime64(3, 'UTC')} AS output_bucket");
    expect(built.sql).toContain("avgMerge(num_avg)");
    expect(built.sql).toContain("bucket_ts + INTERVAL 5 SECOND <= now64(3)");
    expect(built.sql).toContain("GROUP BY metric_id, output_bucket, projected_labels");
  });

  test("uses PREWHERE, half-open bounds, exact Map projection and trusted coarse interval", () => {
    const built = buildMetricQuery(request(), metric, "default");
    expect(built.sql).toContain("PREWHERE tenant_id = {tenant:String} AND metric_id IN ({metric_id_0:UUID})");
    expect(built.sql).toContain("bucket_ts >= {from:DateTime64(3, 'UTC')} AND bucket_ts < {to:DateTime64(3, 'UTC')}");
    expect(built.sql).toContain("mapFilter");
    expect(built.sql).toContain("INTERVAL 300 SECOND");
    expect(built.sql).toContain("GROUP BY metric_id, output_bucket, projected_labels");
    expect(built.sql).not.toContain(metric.sourceVersionId);
    // Membership was proved in Postgres; the version UUID is globally unique,
    // so no namespace predicate has anything to add to the ClickHouse read.
    expect(built.sql).not.toContain("namespace");
    expect(JSON.stringify(built.parameters)).not.toContain("018f47a8-20cf-7af7-8f14-4fe57df09800");
  });

  test("parameterizes injection payloads and makes missing-label semantics explicit", () => {
    const payload = "x' OR 1=1 --";
    const filters = [
      { label: "region", op: "in", values: [payload, "us"] },
      { label: "region", op: "not_in", values: [""] },
      { label: "platform", op: "not_like", values: ["pc\\_%", "bot%"] },
    ];
    const built = buildMetricQuery(request({ filters }), metric, "default");
    expect(built.sql).not.toContain(payload);
    expect(built.parameters.values_0).toEqual({ type: "Array(String)", value: `['x\\' OR 1=1 --','us']` });
    expect(built.parameters.values_1?.value).toBe("['']");
    // Positive membership keeps the correlated pair expression the bloom index indexes.
    expect(built.sql).toContain("hasAny(arrayMap((k, v) -> concat(");
    expect(built.sql.match(/NOT mapContains/g)?.length).toBe(2);
    expect(built.sql).toContain("NOT arrayExists((p) -> labels[{label_2:String}] LIKE p, {values_2:Array(String)})");
  });

  test("renders one fixed-accuracy multi-level sketch merge", () => {
    const built = buildMetricQuery(request({}, { kind: "percentiles", values: [0.999, 0.5, 0.99] }), metric, "default");
    expect(built.sql.match(/quantilesDDMerge/g)?.length).toBe(1);
    expect(built.sql).toContain("quantilesDDMerge(0.01, 0.5, 0.99, 0.999)(num_quantiles)");
  });

  test("each scalar kind renders its own merge expression", () => {
    for (const [kind, expression] of [
      ["count", "countMerge(num_count) AS value"],
      ["min", "minMerge(num_min) AS value"],
      ["max", "maxMerge(num_max) AS value"],
      ["sum", "sumMerge(num_sum) AS value"],
      ["avg", "avgMerge(num_avg) AS value"],
      ["first", "argMinMerge(num_first) AS value"],
      ["last", "argMaxMerge(num_last) AS value"],
      ["variance", "varPopMerge(num_var) AS value"],
      // One stored variance state serves both dispersion readings.
      ["stddev", "sqrt(varPopMerge(num_var)) AS value"],
      ["approx_distinct", "uniqCombinedMerge(14)(str_uniq) AS value"],
    ]) {
      const built = buildMetricQuery(request({}, { kind }), metric, "default");
      expect(built.sql).toContain(expression);
    }
  });

  /**
   * The `uniqCombined` precision is named in two places — the canonical schema that
   * declares the column and the read above. The server rejects a mismatch with
   * `Code: 43 ILLEGAL_TYPE_OF_ARGUMENT` rather than answering wrongly, so a
   * plain agreement test is sufficient and a guard newtype would be overkill.
   */
  test("the read precision matches the precision the schema stores", () => {
    const declared = storageSchema.objects.find((object) => object.name === "metrics")!.sql.match(/AggregateFunction\(uniqCombined\((\d+)\), String\)/);
    expect(declared?.[1]).toBeDefined();

    const built = buildMetricQuery(request({}, { kind: "approx_distinct" }), metric, "default");
    expect(built.sql).toContain(`uniqCombinedMerge(${declared![1]})(str_uniq)`);
  });

  test("empty and reordered projections are parameters, never hashes", () => {
    const empty = buildMetricQuery(request({ groupBy: [] }), metric, "default");
    const reordered = buildMetricQuery(request({ groupBy: ["platform", "region"] }), metric, "default");
    expect(empty.parameters.group_by?.value).toBe("[]");
    expect(reordered.parameters.group_by?.value).toContain("platform");
    expect(reordered.sql).not.toContain("label_hash");
  });
});
