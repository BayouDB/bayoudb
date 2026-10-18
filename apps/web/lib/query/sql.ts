import { validateOffset, shiftedTimestamp } from "./offset";
import type { ClickHouseParameter } from "../clickhouse/client";
import type { MetricQueryRequest } from "./contract";
import type { ResolvedMetricVersion } from "./types";
import { rankingSql } from "./ranking";
import { samplingSql } from "./sampling";

export type BuiltMetricQuery = { sql: string; parameters: Record<string, ClickHouseParameter> };

function arrayParameter(values: string[]): string {
  return `[${values.map((value) => `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`).join(",")}]`;
}
function pairExpression(label: string, value: string): string {
  return `concat(toString(length(${label})), ':', ${label}, toString(length(${value})), ':', ${value})`;
}

export function metricCore(request: MetricQueryRequest, metrics: ResolvedMetricVersion[], tenantId: string, rankingBucketSeconds?: number, aggregateOverride?: string): BuiltMetricQuery {
  if (!metrics.length) throw new Error("At least one metric version is required");
  const bucketSeconds = request.bucketSeconds ?? metrics[0]!.granularitySeconds;
  const range = request.timeMode === "range";
  const offset = request.offsetSeconds ?? 0;
  for (const metric of metrics) validateOffset(offset, metric.granularitySeconds, request.from);
  const parameters: Record<string, ClickHouseParameter> = {
    tenant: { type: "String", value: tenantId },
    from: { type: "DateTime64(3, 'UTC')", value: shiftedTimestamp(request.from, offset).replace("T", " ").replace(/Z$/, "") },
    to: { type: "DateTime64(3, 'UTC')", value: shiftedTimestamp(request.to, offset).replace("T", " ").replace(/Z$/, "") },
    group_by: { type: "Array(String)", value: arrayParameter(request.groupBy) },
  };
  if (offset) {
    parameters.offset = { type: "UInt32", value: String(offset) };
    parameters.display_from = { type: "DateTime64(3, 'UTC')", value: request.from.replace("T", " ").replace(/Z$/, "") };
  }
  metrics.forEach((metric, index) => { parameters[`metric_id_${index}`] = { type: "UUID", value: metric.sourceVersionId }; });
  const metricParameters = metrics.map((_, index) => `{metric_id_${index}:UUID}`).join(", ");
  const predicates: string[] = [];
  if (range && request.excludeInProgress && rankingBucketSeconds) {
    predicates.push(`toStartOfInterval(bucket_ts + INTERVAL ${offset} SECOND, INTERVAL ${rankingBucketSeconds} SECOND, 'UTC') + INTERVAL ${rankingBucketSeconds - offset} SECOND <= now64(3)`);
  } else if (range && request.excludeInProgress) {
    // Filter states before merging; the synthetic range point has no interval.
    predicates.push(`(${metrics.map((metric, index) => `(metric_id = {metric_id_${index}:UUID} AND bucket_ts + INTERVAL ${metric.granularitySeconds} SECOND <= now64(3))`).join(" OR ")})`);
  }
  request.filters.forEach((filter, index) => {
    const label = `label_${index}`;
    const values = `values_${index}`;
    parameters[label] = { type: "String", value: filter.label };
    parameters[values] = { type: "Array(String)", value: arrayParameter(filter.values) };
    const key = `{${label}:String}`;
    const expected = `{${values}:Array(String)}`;
    if (filter.op === "in") {
      // `hasAny` over the correlated pair index keeps positive membership
      // granule-skippable: a granule survives only if it holds one of the pairs.
      const pairs = `arrayMap((k, v) -> ${pairExpression("k", "v")}, mapKeys(labels), mapValues(labels))`;
      const wanted = `arrayMap((v) -> ${pairExpression(key, "v")}, ${expected})`;
      predicates.push(`mapContains(labels, ${key}) AND has(${expected}, labels[${key}]) AND hasAny(${pairs}, ${wanted})`);
    } else if (filter.op === "not_in") {
      predicates.push(`(NOT mapContains(labels, ${key}) OR NOT has(${expected}, labels[${key}]))`);
    } else {
      predicates.push(`(NOT mapContains(labels, ${key}) OR NOT arrayExists((p) -> labels[${key}] LIKE p, ${expected}))`);
    }
  });

  const { aggregation } = request.source;
  let aggregate: string;
  if (aggregateOverride) {
    aggregate = aggregateOverride;
  } else if (aggregation.kind === "top_values") {
    aggregate = `arraySlice(topKMerge(20, 3, 'counts')(str_top), 1, ${aggregation.limit}) AS top_values, countMerge(str_count) AS total, min(str_analytics_complete) AS complete`;
  } else if (aggregation.kind === "count" && metrics[0]!.valueType === "string") {
    // Keep the completeness check in the value expression so ranking and
    // display sampling cannot discard it and return a partial historical count.
    aggregate = "countMerge(str_count) + throwIf(min(str_analytics_complete) = 0, 'String analytics history is incomplete') AS value, min(str_analytics_complete) AS complete";
  } else if (aggregation.kind === "percentiles") {
    aggregate = `quantilesDDMerge(0.01, ${aggregation.values.map(String).join(", ")})(num_quantiles) AS values`;
  } else {
    // Whole expressions, rendered by trusted code — never user input. `stddev`
    // needs no new machinery for that reason: it is `sqrt` over the one stored
    // population-variance state, not a second column.
    //
    // `uniqCombinedMerge(14)`'s precision must match the migration
    // (`0015_swap_str_uniq_to_uniq_combined.sql`, and the `-State` calls in
    // 0016/0017). A mismatch is `Code: 43 ILLEGAL_TYPE_OF_ARGUMENT` from the
    // server, never a silently wrong number, and `sql.test.ts` asserts the two
    // agree.
    const functions = {
      count: "countMerge(num_count)",
      min: "minMerge(num_min)",
      max: "maxMerge(num_max)",
      sum: "sumMerge(num_sum)",
      avg: "avgMerge(num_avg)",
      first: "argMinMerge(num_first)",
      last: "argMaxMerge(num_last)",
      variance: "varPopMerge(num_var)",
      stddev: "sqrt(varPopMerge(num_var))",
      approx_distinct: "uniqCombinedMerge(14)(str_uniq)",
    } as const;
    aggregate = `${functions[aggregation.kind]} AS value`;
  }

  const core = `WITH
  mapFilter((k, v) -> has({group_by:Array(String)}, k), labels) AS projected_labels,
  ${range ? (offset ? "{display_from:DateTime64(3, 'UTC')}" : "{from:DateTime64(3, 'UTC')}") : `toStartOfInterval(${offset ? "bucket_ts + toIntervalSecond({offset:UInt32})" : "bucket_ts"}, INTERVAL ${bucketSeconds} SECOND, 'UTC')`} AS output_bucket
SELECT
  toString(metric_id) AS selected_metric_id,
  formatDateTime(output_bucket, '${range ? "%Y-%m-%dT%H:%i:%S.%fZ" : "%Y-%m-%dT%H:%i:%SZ"}', 'UTC') AS bucket,
  projected_labels,
  ${aggregate}
FROM metrics
PREWHERE tenant_id = {tenant:String} AND metric_id IN (${metricParameters})
WHERE bucket_ts >= {from:DateTime64(3, 'UTC')} AND bucket_ts < {to:DateTime64(3, 'UTC')}${predicates.length ? `\n  AND ${predicates.join("\n  AND ")}` : ""}
GROUP BY metric_id, output_bucket, projected_labels`;
  return { sql: core, parameters };
}

export function buildMetricVersionsQuery(request: MetricQueryRequest, metrics: ResolvedMetricVersion[], tenantId: string): BuiltMetricQuery {
  const built = metricCore(request, metrics, tenantId);
  const parameters = built.parameters;
  const range = request.timeMode === "range";
  const bucketSeconds = request.bucketSeconds ?? metrics[0]!.granularitySeconds;
  const offset = request.offsetSeconds ?? 0;
  const aggregation = request.source.aggregation;
  const completed = request.excludeInProgress && !range ? ` HAVING output_bucket + INTERVAL ${bucketSeconds - offset} SECOND <= now64(3)` : "";
  let core = built.sql + ((request.ranking || request.downsample) ? completed : "");
  if (request.ranking) {
    const scores = request.ranking.by === "range" && !range
      ? metricCore({ ...request, timeMode: "range" }, metrics, tenantId, bucketSeconds).sql : core;
    const index = aggregation.kind === "percentiles" ? aggregation.values.indexOf(request.ranking.percentile!) + 1 : 0;
    core = rankingSql(core, scores, request.ranking, { identity: "selected_metric_id", labels: "projected_labels", value: index ? `values[${index}]` : "value" });
  }
  if (request.downsample && !range) {
    const percentile = aggregation.kind === "percentiles";
    return { parameters, sql: samplingSql(`SELECT selected_metric_id AS identity, projected_labels AS labels,
      ${percentile ? "measurement_index" : "toUInt8(0) AS measurement_index"},
      toUnixTimestamp(parseDateTimeBestEffort(bucket, 'UTC')) AS ts,
      ${percentile ? "values[measurement_index + 1]" : "value"} AS value
      FROM (${core})${percentile ? " ARRAY JOIN arrayMap(i -> i - 1, arrayEnumerate(values)) AS measurement_index" : ""}`,
      request, bucketSeconds, aggregation.kind === "count" || aggregation.kind === "approx_distinct") };
  }
  return {
    sql: `${core}
ORDER BY ${request.ranking ? "selected_metric_id ASC, bucket ASC" : "metric_id ASC, output_bucket ASC"}, projected_labels ASC
LIMIT ${request.pointLimit + 1}
FORMAT JSONEachRow`,
    parameters,
  };
}

export function buildMetricQuery(request: MetricQueryRequest, metric: ResolvedMetricVersion, tenantId: string): BuiltMetricQuery {
  return buildMetricVersionsQuery(request, [metric], tenantId);
}
