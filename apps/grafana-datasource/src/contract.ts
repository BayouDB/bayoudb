import type { BayouApiRequest, BayouFilter, BayouFunction, BayouQuery } from "./types";

export const DEFAULT_PERCENTILES = [0.5, 0.99];
/** Every non-percentile aggregation the frozen Query API accepts. */
export const SCALAR_KINDS = ["count", "min", "max", "sum", "avg", "first", "last", "variance", "stddev", "approx_distinct"] as const;

export function queryProxyPath(uid: string): string {
  return `/api/datasources/proxy/uid/${encodeURIComponent(uid)}/bayou/api/query/v1`;
}

export function metadataProxyPath(uid: string): string {
  return `${queryProxyPath(uid)}/metadata`;
}

/**
 * One target charts several functions, and the frozen Query API accepts exactly
 * one aggregation per request, so a target fans out into one request per
 * selected function. An empty selection is a deliberate state — the editor lets
 * the last function be removed — and charts nothing rather than a substituted
 * sum, so a target that selects nothing issues no requests.
 */
export function targetAggregations(target: BayouQuery): BayouFunction[] {
  return (target.aggregations ?? []).filter((aggregation) =>
    aggregation.kind === "percentiles" ? aggregation.values.length > 0 : SCALAR_KINDS.includes(aggregation.kind));
}

/**
 * A filter row exists in the editor before any value is chosen. An empty value
 * set is an unfinished row, not a predicate: `in []` would match nothing and
 * blank the panel, and the API rejects it outright.
 */
export function completeFilters(target: BayouQuery): BayouFilter[] {
  return (target.filters ?? []).filter((filter) => filter.label.length > 0 && filter.values.length > 0);
}

export function buildApiRequest(target: BayouQuery, charted: BayouFunction, from: Date, to: Date, excludeInProgress = false): BayouApiRequest {
  if (!target.definitionId) throw new Error(`${target.refId}: definition UUID is required`);
  const request: BayouApiRequest = {
    definitionId: target.definitionId,
    version: target.version ?? { mode: "current" },
    from: from.toISOString(),
    to: to.toISOString(),
    // The wire aggregation carries no grouping: the editor's per-function
    // projection becomes this request's `groupBy`.
    aggregation: charted.kind === "percentiles" ? { kind: "percentiles", values: charted.values } : { kind: charted.kind },
    groupBy: charted.groupBy ?? [],
    filters: completeFilters(target),
    seriesLimit: 1000,
    pointLimit: 50_000,
  };
  if (target.bucketSeconds !== undefined) request.bucketSeconds = target.bucketSeconds;
  if (excludeInProgress) request.excludeInProgress = true;
  return request;
}
