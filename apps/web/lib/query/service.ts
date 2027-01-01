import { bucketMilliseconds, validNextBucket } from "./bucket";
import { ResultBudget } from "./budget";
import { finiteNumber } from "./numeric";
import { currentTenantId } from "@/lib/db/client";
import "server-only";

import { executeClickHouseQuery } from "../clickhouse/client";
import { ApplicationError, notFound, validationError, ResourceLimitError, UpstreamLimitError } from "../errors/application-error";
import type { Aggregation, MetricQueryRequest, QueryRequest } from "./contract";
import { executeDerivedQuery } from "./derived-service";
import { resolveMetricVersions } from "./metadata";
import { buildMetricVersionsQuery } from "./sql";
import type { Measurement, QueryResponse, QuerySeries, ResolvedMetricVersion } from "./types";
import { parseSampledSeries } from "./sampling";

type QueryRow = { selected_metric_id: string; bucket: string; projected_labels: Record<string, string>; value?: number | string; values?: Array<number | string>; top_values?: { item: string; count: number | string; error: number | string }[]; total?: number | string; complete?: number };
export const MAX_QUERY_VERSIONS = 64;
export type QueryDependencies = {
  resolve: typeof resolveMetricVersions;
  execute: typeof executeClickHouseQuery;
  executeDerived: typeof executeDerivedQuery;
};

export function validateAgainstMetadata(request: MetricQueryRequest, metrics: ResolvedMetricVersion[]): void {
  if (!metrics.length) throw notFound("Metric definition or version");
  if (metrics.length > MAX_QUERY_VERSIONS) throw new ResourceLimitError({ version: [`selects more than ${MAX_QUERY_VERSIONS} versions`] });
  const valueTypes = new Set(metrics.map((metric) => metric.valueType));
  if (valueTypes.size !== 1) throw validationError({ version: ["selected versions have incompatible value types"] });
  const valueType = metrics[0]!.valueType;
  if (valueType === "string" ? !["approx_distinct", "count", "top_values"].includes(request.source.aggregation.kind) : ["approx_distinct", "top_values"].includes(request.source.aggregation.kind)) {
    throw validationError({ aggregation: [valueType === "string" ? "string metrics support approx_distinct, count, and top_values" : "numeric metrics do not support string aggregates"] });
  }
  const declared = new Set(metrics[0]!.labels.map((label) => label.name));
  if (metrics.some((metric) => metric.labels.some((label) => !declared.has(label.name)) || metric.labels.length !== declared.size)) {
    throw validationError({ version: ["selected versions have incompatible label declarations"] });
  }
  for (const label of [...request.groupBy, ...request.filters.map((filter) => filter.label)]) {
    if (!declared.has(label)) throw validationError({ labels: [`${label} is not declared by the metric version`] });
  }
  if (request.timeMode === "range") return;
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

function utf8Compare(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}
function sortedLabels(labels: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(labels).sort(([a], [b]) => utf8Compare(a, b)));
}

/**
 * Every measurement one aggregation produces, in response order. A percentile
 * request fans out into one scalar series per level so that a point's `value`
 * is always a number and no reader has to branch on its type.
 */
function measurementsOf(aggregation: Aggregation): Measurement[] {
  if (aggregation.kind === "top_values") return [];
  if (aggregation.kind !== "percentiles") return [{ kind: "aggregate", aggregation: aggregation.kind }];
  return aggregation.values.map((level) => ({ kind: "percentile", level }));
}

function measurementKey(measurement: Measurement): string {
  return measurement.kind === "top_values" ? `2:${measurement.value}` : measurement.kind === "percentile" ? `1:${measurement.level}` : `0:${measurement.kind === "aggregate" ? measurement.aggregation : ""}`;
}

function compareMeasurements(left: Measurement, right: Measurement): number {
  if (left.kind === "percentile" && right.kind === "percentile") return left.level - right.level;
  return utf8Compare(measurementKey(left), measurementKey(right));
}

async function executeBaseMetricQuery(
  request: MetricQueryRequest,
  metrics: ResolvedMetricVersion[],
  dependencies: Pick<QueryDependencies, "execute">,
  tenantId: string,
): Promise<QuerySeries[]> {
  validateAgainstMetadata(request, metrics);
  const measurements = measurementsOf(request.source.aggregation);
  const descriptors = new ResultBudget();
  const seriesByKey = new Map<string, QuerySeries>();
  const metricsById = new Map(metrics.map((metric) => [metric.sourceVersionId.toLowerCase(), metric]));
  let points = 0;
  const built = buildMetricVersionsQuery(request, metrics, tenantId);
  let text: string;
  try {
    text = await dependencies.execute(built.sql, built.parameters);
  } catch (error) {
    if (error instanceof UpstreamLimitError) throw error;
    if (error instanceof ApplicationError && (error.code === "storage_not_configured" || error.code === "storage_unavailable")) throw error;
    throw new ApplicationError("upstream", "Aggregate query service unavailable");
  }
  let rows: QueryRow[];
  if (request.downsample) {
    return parseSampledSeries(text, request).map((series): QuerySeries => {
      const metric = metricsById.get(series.identity.toLowerCase());
      const measurement = measurements[series.measurementIndex];
      if (!metric || !measurement) throw new ApplicationError("upstream", "Aggregate query service returned invalid data");
      if (request.source.aggregation.kind === "count" || request.source.aggregation.kind === "approx_distinct") {
        for (const point of series.points) finiteNumber(point.value, true);
      }
      return { sourceVersionId: metric.sourceVersionId, version: metric.version, measurement, labels: series.labels, points: series.points, sampling: series.sampling };
    }).sort((a, b) => a.version - b.version || compareMeasurements(a.measurement, b.measurement) || utf8Compare(JSON.stringify(a.labels), JSON.stringify(b.labels)));
  }
  try {
    rows = text.trim() ? text.trimEnd().split("\n").map((line) => JSON.parse(line) as QueryRow) : [];
  } catch {
    throw new ApplicationError("upstream", "Aggregate query service returned invalid data");
  }
  if (rows.length > request.pointLimit) throw new ResourceLimitError({ pointLimit: ["query result exceeds the requested point limit"] });
  const topBuckets = new Map<string, { bucket: string }>();
  const rangeStart = request.timeMode === "range" ? request.from : undefined;
  for (const row of rows) {
    const metric = typeof row?.selected_metric_id === "string" ? metricsById.get(row.selected_metric_id.toLowerCase()) : undefined;
    const parsedBucket = bucketMilliseconds(row?.bucket);
    if (!metric || !row.projected_labels || typeof row.projected_labels !== "object" || Array.isArray(row.projected_labels) || Object.values(row.projected_labels).some(label => typeof label !== "string") || !Number.isFinite(parsedBucket)) throw new ApplicationError("upstream", "Aggregate query service returned invalid data");
    // A bucket is "in progress" while its end boundary `[B, B+W)` lies in
    // the future; excludeInProgress drops those so a live dashboard does not
    // read a half-filled bucket as a misleading trough.
    if (request.excludeInProgress && request.timeMode !== "range") {
      const widthSeconds = request.bucketSeconds ?? metric.granularitySeconds;
      if (Date.now() < parsedBucket + (widthSeconds - (request.offsetSeconds ?? 0)) * 1000) continue;
    }
    if (row.complete === 0) throw validationError({ from: ["Selected string history predates analytics collection; choose fully collected buckets or a new metric version"] });
    if (metric.valueType === "string" && request.source.aggregation.kind === "count" && row.complete !== 1) throw new ApplicationError("upstream", "Invalid string analytics result");
    const labels = sortedLabels(row.projected_labels);
    if (request.source.aggregation.kind === "top_values") {
      if (row.complete !== 1 || !Array.isArray(row.top_values) || row.top_values.length > request.source.aggregation.limit || row.total === undefined) throw new ApplicationError("upstream", "Invalid string analytics result");
      // TopK limits apply to the group as a whole, including categories
      // that did not appear in any of its previous buckets.
      const group = JSON.stringify([metric.sourceVersionId, labels]);
      if (!validNextBucket(topBuckets.get(group), parsedBucket, rangeStart)) throw new ApplicationError("upstream", "Invalid TopK bucket order");
      const bucket = new Date(parsedBucket).toISOString();
      topBuckets.set(group, { bucket });
      const total = finiteNumber(row.total, true);
      const categories = new Set<string>();
      for (const entry of row.top_values) {
        if (!entry || typeof entry.item !== "string" || categories.has(entry.item)) throw new ApplicationError("upstream", "Invalid string analytics result");
        categories.add(entry.item);
        const { item: category, count, error } = entry;
        const value = finiteNumber(count, true), uncertainty = finiteNumber(error, true);
        if (value < 0 || uncertainty < 0 || uncertainty > value || total < value) throw new ApplicationError("upstream", "Invalid string analytics count");
        const key = JSON.stringify([metric.sourceVersionId, labels, category]);
        let series = seriesByKey.get(key);
        if (!series) {
          if (seriesByKey.size >= request.seriesLimit) throw new ResourceLimitError({ seriesLimit: ["query result exceeds the requested series limit"] });
          series = { sourceVersionId: metric.sourceVersionId, version: metric.version, measurement: { kind: "top_values", value: category }, labels, points: [] };
          descriptors.json(series);
          seriesByKey.set(key, series);
        }
        const previous = series.points.at(-1);
        const breakBefore = request.timeMode !== "range" && previous && parsedBucket - Date.parse(previous.bucket) > (request.bucketSeconds ?? metric.granularitySeconds) * 1000;
        series.points.push({ bucket, value, estimate: { error: uncertainty, total }, ...(breakBefore ? { breakBefore: true } : {}) });
        if (++points > request.pointLimit) throw new ResourceLimitError({ pointLimit: ["query result exceeds the requested point limit"] });
      }
      continue;
    }
    // One upstream row carries every level of a percentile request, so it fans
    // out here into the scalar series the envelope promises.
    const values: number[] = [];
    if (request.source.aggregation.kind === "percentiles") {
      if (!Array.isArray(row.values) || row.values.length !== measurements.length) throw new ApplicationError("upstream", "Aggregate query service returned invalid data");
      for (const value of row.values) values.push(finiteNumber(value));
    } else if (row.value !== undefined) {
      values.push(finiteNumber(
        row.value,
        request.source.aggregation.kind === "count" || request.source.aggregation.kind === "approx_distinct",
      ));
    } else throw new ApplicationError("upstream", "Aggregate query service returned invalid data");

    measurements.forEach((measurement, index) => {
      const key = `${metric.sourceVersionId}\0${measurementKey(measurement)}\0${JSON.stringify(labels)}`;
      let series = seriesByKey.get(key);
      if (!series) {
        if (seriesByKey.size >= request.seriesLimit) throw new ResourceLimitError({ seriesLimit: ["query result exceeds the requested series limit"] });
        series = { sourceVersionId: metric.sourceVersionId, version: metric.version, measurement, labels, points: [] };
        descriptors.json(series);
        seriesByKey.set(key, series);
      }
      if (!validNextBucket(series.points.at(-1), parsedBucket, rangeStart)) throw new ApplicationError("upstream", "Invalid bucket order");
      series.points.push({ bucket: new Date(parsedBucket).toISOString(), value: values[index]! });
      points += 1;
      if (points > request.pointLimit) throw new ResourceLimitError({ pointLimit: ["query result exceeds the requested point limit"] });
    });
  }
  return [...seriesByKey.values()].sort(
    (a, b) =>
      a.version - b.version ||
      compareMeasurements(a.measurement, b.measurement) ||
      utf8Compare(JSON.stringify(a.labels), JSON.stringify(b.labels)),
  );
}

export async function executeQueryUsing(
  request: QueryRequest,
  dependencies: QueryDependencies,
  tenantId: string,
): Promise<QueryResponse> {
  const envelope = {
    apiVersion: "v1" as const,
    source: {
      namespaceId: request.namespaceId,
      kind: request.source.kind,
      definitionId: request.source.definitionId,
    },
    from: new Date(request.from).toISOString(),
    to: new Date(request.to).toISOString(),
  };
  if (request.source.kind === "derived_metric") {
    const derived = await dependencies.executeDerived({
      ...(request.downsample ? { downsample: request.downsample } : {}),
      ...(request.ranking ? { ranking: request.ranking } : {}),
      namespaceId: request.namespaceId,
      definitionId: request.source.definitionId,
      version: request.source.version,
      from: request.from,
      to: request.to,
      timeMode: request.timeMode,
      offsetSeconds: request.offsetSeconds,
      bucketSeconds: request.bucketSeconds,
      groupBy: request.groupBy,
      filters: request.filters,
      seriesLimit: request.seriesLimit,
      pointLimit: request.pointLimit,
      excludeInProgress: request.excludeInProgress,
    });
    return {
      ...envelope,
      ...(derived.bucketSeconds ? { bucketSeconds: derived.bucketSeconds } : {}),
      ...(derived.unit ? { unit: derived.unit } : {}),
      ...(derived.notices ? { notices: derived.notices } : {}),
      series: derived.series.map((series) => ({
        sourceVersionId: derived.sourceVersionId,
        version: derived.version,
        measurement: { kind: "derived" as const },
        labels: series.labels,
        points: series.points,
        ...(series.sampling ? { sampling: series.sampling } : {}),
      })),
    };
  }
  const metricRequest: MetricQueryRequest = { ...request, source: request.source };
  const metrics = await dependencies.resolve(request.namespaceId, request.source,
    request.source.version.mode === "all" ? { after: 0, size: MAX_QUERY_VERSIONS + 1 } : undefined);
  const series = await executeBaseMetricQuery(metricRequest, metrics, dependencies, tenantId);
  return {
    ...envelope,
    ...(request.timeMode === "range" ? {} : { bucketSeconds: request.bucketSeconds ?? metrics[0]!.granularitySeconds }),
    series,
  };
}

export function executeQuery(request: QueryRequest): Promise<QueryResponse> {
  return executeQueryUsing(request, {
    resolve: resolveMetricVersions,
    execute: executeClickHouseQuery,
    executeDerived: executeDerivedQuery,
  }, currentTenantId());
}
