import { buildMetricVersionsQuery, type BuiltMetricQuery } from "../lib/query/sql";
import type { MetricQueryRequest } from "../lib/query/contract";
import type { ResolvedMetricVersion } from "../lib/query/types";

/** Experimental final-result sampling; deliberately not wired into the API.
 * Dense scalar line series only. Gaps, bands, stacks, and equations need their
 * own contracts before this can become a product feature.
 */
export function buildLttbPrototype(
  request: MetricQueryRequest,
  metrics: ResolvedMetricVersion[],
  tenant: string,
  target: number,
): BuiltMetricQuery {
  if (!Number.isSafeInteger(target) || target < 3 || target > 50_000) throw new Error("Invalid display budget");
  if (request.timeMode === "range" || request.excludeInProgress) throw new Error("Prototype requires completed time series");
  const aggregation = request.source.aggregation;
  const percentile = aggregation.kind === "percentiles";
  if (percentile && aggregation.values.length !== 1) throw new Error("Prototype requires one percentile");
  const built = buildMetricVersionsQuery(request, metrics, tenant);
  // A LIMIT before sampling would silently discard the end of the window.
  // Fail closed if the production builder changes its expected suffix.
  const suffix = /\nORDER BY metric_id ASC, output_bucket ASC, projected_labels ASC\nLIMIT \d+\nFORMAT JSONEachRow$/;
  if (!suffix.test(built.sql)) throw new Error("Production SQL suffix changed; review prototype");
  const inner = built.sql.replace(suffix, "");
  return {
    parameters: built.parameters,
    sql: `SELECT selected_metric_id,
  formatDateTime(point.1, '%Y-%m-%dT%H:%i:%SZ', 'UTC') AS bucket,
  projected_labels,
  ${percentile ? "[point.2] AS values" : "point.2 AS value"}
FROM (
  SELECT selected_metric_id, projected_labels,
    largestTriangleThreeBuckets(${target})(parseDateTimeBestEffort(bucket, 'UTC'), ${percentile ? "values[1]" : "value"}) AS sampled
  FROM (${inner})
  GROUP BY selected_metric_id, projected_labels
)
ARRAY JOIN sampled AS point
ORDER BY selected_metric_id, bucket, projected_labels
LIMIT ${request.pointLimit + 1}
FORMAT JSONEachRow`,
  };
}
