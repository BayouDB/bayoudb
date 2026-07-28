import type { ClickHouseParameter } from "../clickhouse/client";
import type { QueryRequest } from "./contract";
import type { ResolvedMetricVersion } from "./types";

export type BuiltMetricQuery = { sql: string; parameters: Record<string, ClickHouseParameter> };

function arrayParameter(values: string[]): string {
  return `[${values.map((value) => `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`).join(",")}]`;
}
function pairExpression(label: string, value: string): string {
  return `concat(toString(length(${label})), ':', ${label}, toString(length(${value})), ':', ${value})`;
}

export function buildMetricVersionsQuery(request: QueryRequest, metrics: ResolvedMetricVersion[]): BuiltMetricQuery {
  if (!metrics.length) throw new Error("At least one metric version is required");
  const bucketSeconds = request.bucketSeconds ?? metrics[0]!.granularitySeconds;
  const parameters: Record<string, ClickHouseParameter> = {
    tenant: { type: "String", value: "default" },
    from: { type: "DateTime64(3, 'UTC')", value: request.from.replace("T", " ").replace(/Z$/, "") },
    to: { type: "DateTime64(3, 'UTC')", value: request.to.replace("T", " ").replace(/Z$/, "") },
    group_by: { type: "Array(String)", value: arrayParameter(request.groupBy) },
  };
  metrics.forEach((metric, index) => { parameters[`metric_id_${index}`] = { type: "UUID", value: metric.metricId }; });
  const metricParameters = metrics.map((_, index) => `{metric_id_${index}:UUID}`).join(", ");
  const predicates: string[] = [];
  request.filters.forEach((filter, index) => {
    const label = `label_${index}`;
    const value = `value_${index}`;
    parameters[label] = { type: "String", value: filter.label };
    parameters[value] = { type: "String", value: filter.value };
    const key = `{${label}:String}`;
    const expected = `{${value}:String}`;
    if (filter.op === "equals") {
      const pairs = `arrayMap((k, v) -> ${pairExpression("k", "v")}, mapKeys(labels), mapValues(labels))`;
      predicates.push(`mapContains(labels, ${key}) AND labels[${key}] = ${expected} AND has(${pairs}, ${pairExpression(key, expected)})`);
    } else if (filter.op === "not_equals") {
      predicates.push(`(NOT mapContains(labels, ${key}) OR labels[${key}] != ${expected})`);
    } else {
      predicates.push(`(NOT mapContains(labels, ${key}) OR labels[${key}] NOT LIKE ${expected})`);
    }
  });

  let aggregate: string;
  if (request.aggregation.kind === "percentiles") {
    aggregate = `quantilesDDMerge(0.01, ${request.aggregation.values.map(String).join(", ")})(num_quantiles) AS values`;
  } else {
    const functions = {
      count: "countMerge(num_count)",
      min: "minMerge(num_min)",
      max: "maxMerge(num_max)",
      sum: "sumMerge(num_sum)",
      avg: "avgMerge(num_avg)",
      approx_distinct: "uniqMerge(str_uniq)",
    } as const;
    aggregate = `${functions[request.aggregation.kind]} AS value`;
  }

  return {
    sql: `WITH
  mapFilter((k, v) -> has({group_by:Array(String)}, k), labels) AS projected_labels,
  toStartOfInterval(bucket_ts, INTERVAL ${bucketSeconds} SECOND, 'UTC') AS output_bucket
SELECT
  toString(metric_id) AS selected_metric_id,
  formatDateTime(output_bucket, '%Y-%m-%dT%H:%i:%SZ', 'UTC') AS bucket,
  projected_labels,
  ${aggregate}
FROM metrics
PREWHERE tenant_id = {tenant:String} AND metric_id IN (${metricParameters})
WHERE bucket_ts >= {from:DateTime64(3, 'UTC')} AND bucket_ts < {to:DateTime64(3, 'UTC')}${predicates.length ? `\n  AND ${predicates.join("\n  AND ")}` : ""}
GROUP BY metric_id, output_bucket, projected_labels
ORDER BY metric_id ASC, output_bucket ASC, projected_labels ASC
LIMIT ${request.pointLimit + 1}
FORMAT JSONEachRow`,
    parameters,
  };
}

export function buildMetricQuery(request: QueryRequest, metric: ResolvedMetricVersion): BuiltMetricQuery {
  return buildMetricVersionsQuery(request, [metric]);
}
