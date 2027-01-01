import { bucketMilliseconds, validNextBucket } from "./bucket";
import { MAX_QUERY_RANGE_MS } from "./contract";
import { finiteNumber } from "./numeric";
import "server-only";
import { currentTenantId } from "../db/client";
import { executeClickHouseQuery, DERIVED_CLICKHOUSE_BUDGET } from "../clickhouse/client";
import { minimumBucketSeconds } from "../derived/formula";
import { ApplicationError, notFound, validationError, ResourceLimitError, UpstreamLimitError } from "../errors/application-error";
import { resolveMetricVersions } from "./metadata";
import { validateAgainstMetadata } from "./service";
import { buildAnalysisQuery } from "./analysis-sql";
import type { AnalysisRequest, AnalysisResponse } from "./analysis-contract";
import type { ResolvedMetricVersion } from "./types";

type Dependencies = { resolve: typeof resolveMetricVersions; execute: typeof executeClickHouseQuery };
export async function executeAnalysisUsing(request: AnalysisRequest, dependencies: Dependencies, tenantId: string): Promise<AnalysisResponse> {
  const metrics: ResolvedMetricVersion[] = [];
  for (const input of request.inputs) {
    const versions = await dependencies.resolve(request.namespaceId, { definitionId: input.definitionId, version: input.version });
    const metric = versions[0];
    if (versions.length !== 1 || !metric || metric.version !== input.version.number || metric.definitionId.toLowerCase() !== input.definitionId.toLowerCase()) throw notFound("Analysis input version");
    if (!Number.isSafeInteger(metric.granularitySeconds) || metric.granularitySeconds <= 0) throw validationError({ inputs: ["Selected metric has no usable stored granularity"] });
    if ((request.operation.kind === "set" && metric.valueType !== "string") || (["trend", "correlation"].includes(request.operation.kind) && metric.valueType !== "numeric")) throw validationError({ inputs: ["Selected metric type is incompatible with this analysis"] });
    metrics.push(metric);
  }
  const width = request.timeMode === "range" ? undefined : request.bucketSeconds ?? minimumBucketSeconds(metrics.map(metric => metric.granularitySeconds));
  if (width !== undefined && width > MAX_QUERY_RANGE_MS / 1000) throw validationError({ bucketSeconds: ["inputs cannot share a bucket within 31 days"] });
  request.inputs.forEach((input, index) => validateAgainstMetadata({ ...request, bucketSeconds: width,
    groupBy: input.groupBy, filters: input.filters, source: { kind: "metric", ...input } }, [metrics[index]!]));
  const built = buildAnalysisQuery(request, metrics, tenantId, width);
  let text: string;
  try { text = await dependencies.execute(built.sql, built.parameters, undefined, DERIVED_CLICKHOUSE_BUDGET); }
  catch (error) {
    if (error instanceof UpstreamLimitError) throw error;
    if (error instanceof ApplicationError && ["storage_not_configured", "storage_unavailable"].includes(error.code)) throw error;
    throw new ApplicationError("upstream", "Analysis query service unavailable");
  }
  type Row = { labels: Record<string, string>; bucket: string; value: number | string | null; complete: number; invalid: number };
  let rows: Row[];
  try { rows = text.trim() ? text.trimEnd().split("\n").map(line => JSON.parse(line)) : []; }
  catch { throw new ApplicationError("upstream", "Invalid analysis query response"); }
  if (rows.length > request.pointLimit) throw new ResourceLimitError({ pointLimit: ["analysis exceeds the requested point limit"] });
  const cardinality = request.operation.kind === "set" && ["union", "intersection", "difference"].includes(request.operation.output);
  const op = request.operation;
  const scalar = op.kind === "correlation" || (op.kind === "trend" && op.output !== "line") || request.timeMode === "range";
  const series = new Map<string, AnalysisResponse["series"][number]>();
  for (const row of rows) {
    if (!row) throw new ApplicationError("upstream", "Invalid analysis query response");
    if (row.complete === 0) throw validationError({ from: ["Selected string history predates analytics collection; choose fully collected buckets or a new metric version"] });
    if (row.invalid === 1) throw validationError({ inputs: ["SLO inputs require nonnegative counts with good observations no greater than total observations"] });
    const parsedBucket = bucketMilliseconds(row.bucket);
    if (row.complete !== 1 || row.invalid !== 0 || !Number.isFinite(parsedBucket) || !row.labels || Array.isArray(row.labels) || typeof row.labels !== "object" || Object.values(row.labels).some(value => typeof value !== "string")) throw new ApplicationError("upstream", "Invalid analysis query response");
    const labels = Object.fromEntries(Object.entries(row.labels).sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b))));
    const key = JSON.stringify(labels);
    let item = series.get(key);
    if (!item) {
      if (series.size >= request.seriesLimit) throw new ResourceLimitError({ seriesLimit: ["analysis exceeds the requested series limit"] });
      item = { labels, points: [] }; series.set(key, item);
    }
    const bucket = new Date(parsedBucket).toISOString();
    if (!validNextBucket(item.points.at(-1), parsedBucket, scalar ? request.from : undefined)) throw new ApplicationError("upstream", "Invalid analysis bucket order");
    item.points.push({ bucket, value: finiteNumber(row.value, cardinality) });
  }
  const notices = op.kind === "set" ? ["Approximate set cardinality. Inputs must use the same entity identity domain; small intersections can have large relative error."]
    : op.kind === "trend" ? ["Linear fit over unsampled bucket aggregates; extrapolation is a trend estimate."]
    : op.kind === "correlation" ? ["Pearson correlation over paired, unsampled buckets; correlation does not establish causation."] : [];
  const unit = op.kind === "trend" && op.output === "time_to_threshold" ? "s"
    : (op.kind === "slo" && op.output !== "burn_rate") || (op.kind === "set" && ["jaccard", "intersection_ratio"].includes(op.output)) ? "percentunit" : undefined;
  return { apiVersion: "v1", source: { kind: "analysis", namespaceId: request.namespaceId }, operation: op,
    from: new Date(request.from).toISOString(), to: new Date(request.to).toISOString(), timeMode: scalar ? "range" : "series",
    ...(!scalar ? { bucketSeconds: width } : {}), ...(unit ? { unit } : {}), notices, series: [...series.values()] };
}
export function executeAnalysis(request: AnalysisRequest) {
  return executeAnalysisUsing(request, { resolve: resolveMetricVersions, execute: executeClickHouseQuery }, currentTenantId());
}
