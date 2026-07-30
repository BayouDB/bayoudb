import "server-only";

import { executeClickHouseQuery } from "../clickhouse/client";
import { ApplicationError, notFound, validationError } from "../errors/application-error";
import type { QueryRequest } from "./contract";
import { resolveMetricVersions } from "./metadata";
import { buildMetricVersionsQuery } from "./sql";
import type { QueryResponse, QuerySeries, ResolvedMetricVersion } from "./types";

type QueryRow = { selected_metric_id: string; bucket: string; projected_labels: Record<string, string>; value?: number | string; values?: Array<number | string> };
export const MAX_QUERY_VERSIONS = 64;
export type QueryDependencies = {
  resolve: typeof resolveMetricVersions;
  execute: typeof executeClickHouseQuery;
};

function validateAgainstMetadata(request: QueryRequest, metrics: ResolvedMetricVersion[]): void {
  if (!metrics.length) throw notFound("Metric definition or version");
  if (metrics.length > MAX_QUERY_VERSIONS) throw validationError({ version: [`selects more than ${MAX_QUERY_VERSIONS} versions`] });
  const valueTypes = new Set(metrics.map((metric) => metric.valueType));
  if (valueTypes.size !== 1) throw validationError({ version: ["selected versions have incompatible value types"] });
  const valueType = metrics[0]!.valueType;
  if ((valueType === "string") !== (request.aggregation.kind === "approx_distinct")) {
    throw validationError({ aggregation: [valueType === "string" ? "string metrics support approx_distinct only" : "numeric metrics do not support approx_distinct"] });
  }
  const declared = new Set(metrics[0]!.labels.map((label) => label.name));
  if (metrics.some((metric) => metric.labels.some((label) => !declared.has(label.name)) || metric.labels.length !== declared.size)) {
    throw validationError({ version: ["selected versions have incompatible label declarations"] });
  }
  for (const label of [...request.groupBy, ...request.filters.map((filter) => filter.label)]) {
    if (!declared.has(label)) throw validationError({ labels: [`${label} is not declared by the metric version`] });
  }
  for (const metric of metrics) {
    const bucket = request.bucketSeconds ?? metric.granularitySeconds;
    if (bucket < metric.granularitySeconds || bucket % metric.granularitySeconds !== 0) {
      throw validationError({ bucketSeconds: [`must be a multiple of stored granularity ${metric.granularitySeconds}`] });
    }
  }
  if (metrics.length > 1 && request.bucketSeconds === undefined && new Set(metrics.map((metric) => metric.granularitySeconds)).size > 1) {
    throw validationError({ bucketSeconds: ["is required when historical versions have different granularities"] });
  }
}

function finiteNumber(value: number | string, requireSafeInteger = false): number {
  const number = Number(value);
  if (!Number.isFinite(number) || (requireSafeInteger && !Number.isSafeInteger(number))) {
    throw new ApplicationError("upstream", "Aggregate query service returned invalid data");
  }
  return number;
}
function utf8Compare(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}
function sortedLabels(labels: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(labels).sort(([a], [b]) => utf8Compare(a, b)));
}

export async function executeMetricQueryUsing(
  request: QueryRequest,
  dependencies: QueryDependencies,
): Promise<QueryResponse> {
  const metrics = await dependencies.resolve(request);
  validateAgainstMetadata(request, metrics);
  const seriesByKey = new Map<string, QuerySeries>();
  const metricsById = new Map(metrics.map((metric) => [metric.metricId.toLowerCase(), metric]));
  let points = 0;
  const built = buildMetricVersionsQuery(request, metrics);
  let text: string;
  try {
    text = await dependencies.execute(built.sql, built.parameters);
  } catch {
    throw new ApplicationError("upstream", "Aggregate query service unavailable");
  }
  let rows: QueryRow[];
  try {
    rows = text.trim() ? text.trimEnd().split("\n").map((line) => JSON.parse(line) as QueryRow) : [];
  } catch {
    throw new ApplicationError("upstream", "Aggregate query service returned invalid data");
  }
  if (rows.length > request.pointLimit) throw validationError({ pointLimit: ["query result exceeds the requested point limit"] });
  for (const row of rows) {
      const metric = typeof row.selected_metric_id === "string" ? metricsById.get(row.selected_metric_id.toLowerCase()) : undefined;
      if (!metric || !row.projected_labels || typeof row.projected_labels !== "object" || Number.isNaN(Date.parse(row.bucket))) throw new ApplicationError("upstream", "Aggregate query service returned invalid data");
      // A bucket is "in progress" while its end boundary `[B, B+W)` lies in
      // the future; excludeInProgress drops those so a live dashboard does not
      // read a half-filled bucket as a misleading trough.
      if (request.excludeInProgress) {
        const widthSeconds = request.bucketSeconds ?? metric.granularitySeconds;
        if (Date.now() < Date.parse(row.bucket) + widthSeconds * 1000) continue;
      }
      const labels = sortedLabels(row.projected_labels);
      const key = `${metric.metricId}\0${JSON.stringify(labels)}`;
      let series = seriesByKey.get(key);
      if (!series) {
        if (seriesByKey.size >= request.seriesLimit) throw validationError({ seriesLimit: ["query result exceeds the requested series limit"] });
        series = { metricId: metric.metricId, version: metric.version, labels, points: [] };
        seriesByKey.set(key, series);
      }
      let value: number | Record<string, number>;
      if (request.aggregation.kind === "percentiles") {
        if (!Array.isArray(row.values) || row.values.length !== request.aggregation.values.length) throw new ApplicationError("upstream", "Aggregate query service returned invalid data");
        value = Object.fromEntries(request.aggregation.values.map((percentile, index) => [String(percentile), finiteNumber(row.values![index]!)]));
      } else if (row.value !== undefined) value = finiteNumber(
        row.value,
        request.aggregation.kind === "count" || request.aggregation.kind === "approx_distinct",
      );
      else throw new ApplicationError("upstream", "Aggregate query service returned invalid data");
      series.points.push({ bucket: new Date(row.bucket).toISOString(), value });
      points += 1;
      if (points > request.pointLimit) throw validationError({ pointLimit: ["query result exceeds the requested point limit"] });
  }
  const series = [...seriesByKey.values()].sort((a, b) => a.version - b.version || utf8Compare(JSON.stringify(a.labels), JSON.stringify(b.labels)));
  return { apiVersion: "v1", definitionId: request.definitionId, from: new Date(request.from).toISOString(), to: new Date(request.to).toISOString(), series };
}

export function executeMetricQuery(request: QueryRequest): Promise<QueryResponse> {
  return executeMetricQueryUsing(request, { resolve: resolveMetricVersions, execute: executeClickHouseQuery });
}
