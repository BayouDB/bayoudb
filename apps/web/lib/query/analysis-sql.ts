import type { AnalysisRequest } from "./analysis-contract";
import type { ResolvedMetricVersion } from "./types";
import { metricCore, type BuiltMetricQuery } from "./sql";

/** All fragments are trusted; input values remain typed ClickHouse parameters. */
export function buildAnalysisCore(request: AnalysisRequest, metrics: ResolvedMetricVersion[], tenantId: string, width: number | undefined, canonicalLabels?: string[]): BuiltMetricQuery {
  const parameters: BuiltMetricQuery["parameters"] = {
    analysis_from: { type: "DateTime64(3, 'UTC')", value: request.from.replace("T", " ").replace(/Z$/, "") },
  };
  const operation = request.operation;
  const range = request.timeMode === "range";
  if (!range && !width) throw new Error("Series analysis requires a bucket");
  const inputs = request.inputs.map((input, index) => {
    const stringCount = metrics[index]!.valueType === "string" && input.aggregation.kind === "count";
    const override = operation.kind === "set"
      ? "uniqThetaMergeState(str_set) AS sketch, min(str_analytics_complete) AS complete"
      : stringCount
        ? "countMerge(str_count) AS value, min(str_analytics_complete) AS complete"
        : undefined;
    const built = metricCore({ ...request, bucketSeconds: range ? undefined : width, groupBy: input.groupBy, filters: input.filters,
      offsetSeconds: input.offsetSeconds, source: { kind: "metric", definitionId: input.definitionId, version: input.version, aggregation: input.aggregation } }, [metrics[index]!], tenantId, undefined, override);
    let sql = built.sql;
    for (const [name, value] of Object.entries(built.parameters)) {
      const key = `i${index}_${name}`;
      sql = sql.replaceAll(`{${name}:`, `{${key}:`);
      parameters[key] = value;
    }
    if (width && !range && request.excludeInProgress) sql += ` HAVING output_bucket + INTERVAL ${width - (input.offsetSeconds ?? 0)} SECOND <= now64(3)`;
    const value = operation.kind === "set" ? "sketch" : input.aggregation.kind === "percentiles" ? "values[1] AS value" : "value";
    const complete = operation.kind === "set" || stringCount ? "complete" : "toUInt8(1) AS complete";
    let labels = "projected_labels";
    if (canonicalLabels) {
      labels = canonicalLabels.length ? `map(${canonicalLabels.map((name, position) => {
        parameters[`i${index}_dimension_${position}`] = { type: "String", value: input.groupBy[position]! };
        parameters[`i${index}_canonical_${position}`] = { type: "String", value: name };
        return `{i${index}_canonical_${position}:String}, projected_labels[{i${index}_dimension_${position}:String}]`;
      }).join(", ")})` : "map()";
    }
    return `i${index} AS (SELECT bucket, ${labels} AS labels, arraySort(arrayZip(mapKeys(labels), mapValues(labels))) AS label_key, ${value}, ${complete} FROM (${sql}))`;
  });
  let select: string;
  if (operation.kind === "trend") {
    inputs.push(`samples AS (SELECT *, dateDiff('second', {analysis_from:DateTime64(3, 'UTC')}, parseDateTime64BestEffort(bucket, 3, 'UTC')) AS x FROM i0)`);
    inputs.push(`fits AS (SELECT label_key, any(labels) AS labels, simpleLinearRegression(toFloat64(x), value) AS fit, max(x) AS last_x, count() AS n FROM samples GROUP BY label_key HAVING n >= 3)`);
    if (operation.output === "line") {
      select = "SELECT s.labels AS labels, s.bucket AS bucket, f.fit.1 * s.x + f.fit.2 AS value, toUInt8(1) AS complete, toUInt8(0) AS invalid FROM samples s INNER JOIN fits f ON s.label_key = f.label_key";
    } else {
      let value = "fit.1";
      if (operation.output === "time_to_threshold") {
        parameters.threshold = { type: "Float64", value: String(operation.threshold) };
        value = "if(fit.1 * last_x + fit.2 >= {threshold:Float64}, 0., if(fit.1 > 0, ({threshold:Float64} - (fit.1 * last_x + fit.2)) / fit.1, nan))";
      }
      select = `SELECT labels, formatDateTime({analysis_from:DateTime64(3, 'UTC')}, '%Y-%m-%dT%H:%i:%S.%fZ', 'UTC') AS bucket, ${value} AS value, toUInt8(1) AS complete, toUInt8(0) AS invalid FROM fits`;
    }
  } else {
    // join_use_nulls=1 distinguishes an absent bucket from a genuine zero.
    // Keep invalid unpaired source states, dropping only valid unpaired rows.
    const join = operation.kind === "correlation" ? "INNER" : "FULL OUTER";
    const joined = `FROM i0 a ${join} JOIN i1 b ON a.label_key = b.label_key AND a.bucket = b.bucket`;
    const complete = "least(ifNull(a.complete, 1), ifNull(b.complete, 1))";
    const invalid = "toUInt8(ifNull(a.value < 0 OR NOT isFinite(a.value), 0) OR ifNull(b.value < 0 OR NOT isFinite(b.value), 0) OR ifNull(a.value > b.value, 0))";
    const paired = "a.bucket IS NOT NULL AND b.bucket IS NOT NULL";
    if (operation.kind === "correlation") {
      select = `SELECT any(a.labels) AS labels, formatDateTime({analysis_from:DateTime64(3, 'UTC')}, '%Y-%m-%dT%H:%i:%S.%fZ', 'UTC') AS bucket,
        corrStable(a.value, b.value) AS value, min(least(a.complete, b.complete)) AS complete, toUInt8(0) AS invalid ${joined}
        GROUP BY a.label_key HAVING count() >= 3`;
    } else if (operation.kind === "slo") {
      parameters.objective = { type: "Float64", value: String(operation.objective) };
      const ratio = "a.value / nullIf(b.value, 0)";
      const burn = `(1 - ${ratio}) / (1 - {objective:Float64})`;
      const value = operation.output === "compliance" ? ratio : operation.output === "burn_rate" ? burn : `1 - ${burn}`;
      select = `SELECT a.labels AS labels, a.bucket AS bucket, ${value} AS value, ${complete} AS complete,
        ${invalid} AS invalid ${joined} WHERE (${paired}) OR ${complete} = 0 OR ${invalid} = 1`;
    } else {
      const union = "finalizeAggregation(uniqThetaUnion(a.sketch, b.sketch))";
      const intersection = "finalizeAggregation(uniqThetaIntersect(a.sketch, b.sketch))";
      const value = operation.output === "union" ? union : operation.output === "intersection" ? intersection
        : operation.output === "difference" ? "finalizeAggregation(uniqThetaNot(a.sketch, b.sketch))"
        : operation.output === "intersection_ratio" ? `${intersection} / nullIf(finalizeAggregation(b.sketch), 0)`
        : `${intersection} / nullIf(${union}, 0)`;
      select = `SELECT a.labels AS labels, a.bucket AS bucket, ${value} AS value, ${complete} AS complete, toUInt8(0) AS invalid ${joined} WHERE (${paired}) OR ${complete} = 0`;
    }
  }
  return { parameters, sql: `WITH ${inputs.join(",\n")}\nSELECT * FROM (${select}) WHERE complete = 0 OR invalid = 1 OR isFinite(value)
` };
}

export function buildAnalysisQuery(request: AnalysisRequest, metrics: ResolvedMetricVersion[], tenantId: string, width: number | undefined): BuiltMetricQuery {
  const core = buildAnalysisCore(request, metrics, tenantId, width);
  return { ...core, sql: `${core.sql} ORDER BY labels, bucket LIMIT ${request.pointLimit + 1} FORMAT JSONEachRow` };
}
