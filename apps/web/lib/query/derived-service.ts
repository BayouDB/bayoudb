import { bucketMilliseconds, validNextBucket } from "./bucket";
import { finiteNumber } from "./numeric";
import { calculationMetadata } from "../derived/calculations";
import { currentTenantId } from "@/lib/db/client";
import "server-only";

import {
  DERIVED_CLICKHOUSE_BUDGET,
  executeClickHouseQuery,
} from "../clickhouse/client";
import { resolveDerivedMetricVersion, type ResolvedDerivedMetricVersion } from "../db/derived";
import { ApplicationError, notFound, validationError, ResourceLimitError, UpstreamLimitError } from "../errors/application-error";
import { buildDerivedQuery, projectsCount, type DerivedQueryExecutionRequest } from "./derived-sql";
import { parseSampledSeries, type SamplingMetadata, type SampledPoint } from "./sampling";

export type DerivedQuerySeries = {
  sampling?: SamplingMetadata;
  labels: Record<string, string>;
  points: SampledPoint[];
};

export type DerivedQueryExecutionResult = {
  bucketSeconds?: number;
  unit?: string;
  notices?: string[];
  sourceVersionId: string;
  version: number;
  series: DerivedQuerySeries[];
};

/**
 * One safe completion record per execution. Deliberately carries no SQL, no
 * credentials, no upstream body, and no filter labels or values: the point is
 * to explain cost and outcome, and a filter value is customer data.
 */
export type DerivedQueryObservation = {
  outcome: "completed" | "failed";
  definitionId: string;
  sourceVersionId: string;
  version: number;
  sourceCount: number;
  from: string;
  to: string;
  timeMode: "series" | "range";
  bucketSeconds?: number;
  outputRows: number;
  durationMs: number;
  /** Generic classification only — never the upstream message. */
  failure?: "upstream_unavailable" | "upstream_invalid" | "limit_exceeded";
};

export type DerivedQueryDependencies = {
  resolve: typeof resolveDerivedMetricVersion;
  execute: typeof executeClickHouseQuery;
  observe?: (observation: DerivedQueryObservation) => void;
  now?: () => number;
};

type DerivedRow = { bucket: string; labels: Record<string, string>; value: number | string | null };

function utf8Compare(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

/**
 * Reject the pins a query cannot honestly answer. A *deleted*, *disabled*, or
 * *superseded* source is still exactly the series it was pinned to, so those
 * stay queryable on purpose; only `unavailable` means the row set is gone.
 */
function assertQueryable(version: ResolvedDerivedMetricVersion): void {
  const unavailable = version.dependencyStatus.issues.filter((issue) => issue.issue === "unavailable");
  if (!unavailable.length) return;
  throw validationError({
    inputs: unavailable.map(
      (issue) => `input ${issue.alias} cannot be queried: its pinned source is ${issue.unavailableReason}`,
    ),
  });
}

export async function executeDerivedQueryUsing(
  request: DerivedQueryExecutionRequest,
  dependencies: DerivedQueryDependencies,
  tenantId: string,
): Promise<DerivedQueryExecutionResult> {
  const now = dependencies.now ?? Date.now;
  const startedAt = now();
  const version = await dependencies.resolve(request.namespaceId, request.definitionId, request.version);
  if (!version.inputs.length) throw notFound("Equation version");
  assertQueryable(version);

  const built = buildDerivedQuery(version, request, "result", tenantId);
  const observe = (outcome: DerivedQueryObservation["outcome"], outputRows: number, failure?: DerivedQueryObservation["failure"]) => {
    dependencies.observe?.({
      outcome,
      definitionId: version.definitionId,
      sourceVersionId: version.sourceVersionId,
      version: version.version,
      sourceCount: version.inputs.length,
      from: request.from,
      to: request.to,
      timeMode: request.timeMode ?? "series",
      bucketSeconds: built.bucketSeconds,
      outputRows,
      durationMs: now() - startedAt,
      ...(failure ? { failure } : {}),
    });
  };

  let text: string;
  try {
    // One statement, one budget. Aggregation, alignment, missing-value
    // handling, and arithmetic all happen server-side; nothing here fetches
    // per-input series or evaluates the formula in application memory.
    text = await dependencies.execute(built.sql, built.parameters, undefined, DERIVED_CLICKHOUSE_BUDGET);
  } catch (error) {
    if (error instanceof UpstreamLimitError) {
      observe("failed", 0, "limit_exceeded");
      throw error;
    }
    if (error instanceof ApplicationError && (error.code === "storage_not_configured" || error.code === "storage_unavailable")) throw error;
    observe("failed", 0, "upstream_unavailable");
    throw new ApplicationError("upstream", "Aggregate query service unavailable");
  }

  const metadata = {
    ...(built.bucketSeconds ? { bucketSeconds: built.bucketSeconds } : {}),
    sourceVersionId: version.sourceVersionId,
    version: version.version,
    ...(version.outputUnit ? { unit: version.outputUnit } : {}),
    ...(version.calculations?.length ? { notices: calculationMetadata(version.calculations).analysis!.notices } : {}),
  };
  const count = projectsCount(version);
  let rows: DerivedRow[];
  if (request.downsample && request.timeMode !== "range") {
    let series: DerivedQuerySeries[];
    try {
      series = parseSampledSeries(text, request).map(({ labels, points, sampling }) => {
        if (count) for (const point of points) finiteNumber(point.value, true);
        return { labels, points, sampling };
      });
    } catch (error) {
      observe("failed", 0, error instanceof ApplicationError && error.code === "validation" ? "limit_exceeded" : "upstream_invalid");
      throw error;
    }
    observe("completed", series.reduce((count, item) => count + item.points.length, 0));
    return { ...metadata,
      series: series.sort((a, b) => utf8Compare(JSON.stringify(a.labels), JSON.stringify(b.labels))) };
  }
  try {
    rows = text.trim() ? text.trimEnd().split("\n").map((line) => JSON.parse(line) as DerivedRow) : [];
  } catch {
    observe("failed", 0, "upstream_invalid");
    throw new ApplicationError("upstream", "Aggregate query service returned invalid data");
  }
  if (rows.length > request.pointLimit) {
    observe("failed", rows.length, "limit_exceeded");
    throw new ResourceLimitError({ pointLimit: ["query result exceeds the requested point limit"] });
  }

  const seriesByKey = new Map<string, DerivedQuerySeries>();
  let points = 0;
  for (const row of rows) {
    if (!row || typeof row.bucket !== "string" || !row.labels || typeof row.labels !== "object" || Array.isArray(row.labels) || Object.values(row.labels).some(label => typeof label !== "string")) {
      observe("failed", rows.length, "upstream_invalid");
      throw new ApplicationError("upstream", "Aggregate query service returned invalid data");
    }
    const parsedBucket = bucketMilliseconds(row.bucket);
    let value: number;
    try { value = finiteNumber(row.value, count); }
    catch (error) {
      observe("failed", rows.length, "upstream_invalid");
      throw error;
    }
    if (!Number.isFinite(parsedBucket)) {
      observe("failed", rows.length, "upstream_invalid");
      throw new ApplicationError("upstream", "Aggregate query service returned invalid data");
    }
    const labels = Object.fromEntries(Object.entries(row.labels).sort(([a], [b]) => utf8Compare(a, b)));
    const key = JSON.stringify(labels);
    let series = seriesByKey.get(key);
    if (!series) {
      if (seriesByKey.size >= request.seriesLimit) {
        observe("failed", rows.length, "limit_exceeded");
        throw new ResourceLimitError({ seriesLimit: ["query result exceeds the requested series limit"] });
      }
      series = { labels, points: [] };
      seriesByKey.set(key, series);
    }
    if (!validNextBucket(series.points.at(-1), parsedBucket, request.timeMode === "range" ? request.from : undefined)) {
      observe("failed", rows.length, "upstream_invalid");
      throw new ApplicationError("upstream", "Invalid derived bucket order");
    }
    series.points.push({ bucket: new Date(parsedBucket).toISOString(), value });
    points += 1;
    if (points > request.pointLimit) {
      observe("failed", rows.length, "limit_exceeded");
      throw new ResourceLimitError({ pointLimit: ["query result exceeds the requested point limit"] });
    }
  }

  observe("completed", points);
  return {
    ...metadata,
    series: [...seriesByKey.values()].sort((a, b) => utf8Compare(JSON.stringify(a.labels), JSON.stringify(b.labels))),
  };
}

export function executeDerivedQuery(request: DerivedQueryExecutionRequest): Promise<DerivedQueryExecutionResult> {
  return executeDerivedQueryUsing(request, {
    resolve: resolveDerivedMetricVersion,
    execute: executeClickHouseQuery,
  }, currentTenantId());
}
