import type { BayouApiRequest, BayouDerivedVersion, BayouFilter, BayouFunction, BayouQuery } from "./types";

export const DEFAULT_PERCENTILES = [0.5, 0.99];
/** Every non-percentile aggregation the Query API accepts for a base metric. */
export const SCALAR_KINDS = ["count", "min", "max", "sum", "avg", "first", "last", "variance", "stddev", "approx_distinct"] as const;

export function queryProxyPath(uid: string): string {
  return `/api/datasources/proxy/uid/${encodeURIComponent(uid)}/bayou/api/query/v1`;
}

export function metadataProxyPath(uid: string): string {
  return `${queryProxyPath(uid)}/metadata`;
}

export function isDerivedTarget(target: Pick<BayouQuery, "sourceKind">): boolean {
  return target.sourceKind === "derived_metric";
}

/**
 * One base-metric target charts several functions, and the Query API accepts
 * exactly one aggregation per request, so such a target fans out into one
 * request per selected function. An empty selection is a deliberate state — the
 * editor lets the last function be removed — and charts nothing rather than a
 * substituted sum.
 *
 * A derived target selects no functions at all: its aggregates are part of its
 * published version, so it is exactly one request and one value field.
 */
export function targetAggregations(target: BayouQuery): BayouFunction[] {
  if (isDerivedTarget(target)) return [];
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

function sharedRequestFields(target: BayouQuery, from: Date, to: Date, groupBy: string[], excludeInProgress: boolean) {
  const shared = {
    from: from.toISOString(),
    to: to.toISOString(),
    groupBy,
    filters: completeFilters(target),
    seriesLimit: 1000,
    pointLimit: 50_000,
  };
  return {
    ...shared,
    ...(target.bucketSeconds !== undefined ? { bucketSeconds: target.bucketSeconds } : {}),
    ...(excludeInProgress ? { excludeInProgress: true } : {}),
  };
}

/**
 * A derived target's whole request. `charted` has no counterpart here: passing
 * an aggregation for a derived source is rejected by the API, which is the
 * behavior we want — the version decides, not the panel.
 */
export function buildDerivedApiRequest(target: BayouQuery, from: Date, to: Date, excludeInProgress = false): BayouApiRequest {
  if (!target.definitionId) throw new Error(`${target.refId}: definition UUID is required`);
  const version = target.version && target.version.mode !== "all"
    ? (target.version as BayouDerivedVersion)
    : ({ mode: "current" } as const);
  return {
    source: { kind: "derived_metric", definitionId: target.definitionId, version },
    ...sharedRequestFields(target, from, to, target.groupBy ?? [], excludeInProgress),
  };
}

export function buildApiRequest(target: BayouQuery, charted: BayouFunction, from: Date, to: Date, excludeInProgress = false): BayouApiRequest {
  if (!target.definitionId) throw new Error(`${target.refId}: definition UUID is required`);
  return {
    source: {
      kind: "metric",
      definitionId: target.definitionId,
      version: target.version ?? { mode: "current" },
      // The wire aggregation carries no grouping: the editor's per-function
      // projection becomes this request's `groupBy`.
      aggregation: charted.kind === "percentiles" ? { kind: "percentiles", values: charted.values } : { kind: charted.kind },
    },
    ...sharedRequestFields(target, from, to, charted.groupBy ?? [], excludeInProgress),
  };
}
