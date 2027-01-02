import type { SeriesRanking } from "../../web/lib/query/ranking";
import { parseOffsetDuration } from "../../web/lib/query/offset";
import type { BayouApiRequest, BayouDerivedVersion, BayouFilter, BayouFunction, BayouQuery, BayouSourceKind } from "./types";
import { bucketSeconds } from "./interval";

export const DEFAULT_PERCENTILES = [0.5, 0.99];
/** Every non-percentile aggregation the Query API accepts for a base metric. */
export const SCALAR_KINDS = ["count", "min", "max", "sum", "avg", "first", "last", "variance", "stddev", "approx_distinct"] as const;

export function queryProxyPath(uid: string): string {
  return `/api/datasources/proxy/uid/${encodeURIComponent(uid)}/bayou/api/query/v1`;
}

/**
 * The one metadata URL builder. The Query API answers three envelopes off the
 * same path — every namespace, one namespace's catalog, one definition's
 * versions — and which one it answers with is decided entirely by these
 * parameters, so there is one helper rather than a path per envelope. A partial
 * combination is a 400 upstream; nothing here invents a default to complete it.
 */
export type MetadataQuery = { namespaceId?: string; kind?: BayouSourceKind; definitionId?: string };

export function metadataProxyPath(uid: string, parameters: MetadataQuery = {}): string {
  const search = Object.entries(parameters)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
    .join("&");
  return `${queryProxyPath(uid)}/metadata${search ? `?${search}` : ""}`;
}

export function isDerivedTarget(target: Pick<BayouQuery, "sourceKind">): boolean {
  return target.sourceKind === "derived_metric";
}

/**
 * A target without a namespace or any selected definition is a placeholder.
 * Formula and Analysis drafts retain their input rows after a namespace clear;
 * once any input is selected, request validation still checks the whole chart.
 */
export function isConfiguredTarget(target: BayouQuery): target is BayouQuery & { namespaceId: string } {
  if (target.namespaceId === undefined) return false;
  if (target.sourceKind === "analysis") return target.analysis?.inputs.some(input => !!input.definitionId) ?? false;
  if (target.sourceKind === "inline_equation") return target.equation?.inputs.some(input => !!input.definitionId) ?? false;
  return target.definitionId !== undefined;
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
  if (isDerivedTarget(target) || ["inline_equation", "analysis"].includes(target.sourceKind ?? "")) return [];
  return (target.aggregations ?? []).filter((aggregation) =>
    aggregation.kind === "percentiles" ? aggregation.values.length > 0 : aggregation.kind === "top_values" ? true : SCALAR_KINDS.includes(aggregation.kind));
}

/**
 * A filter row exists in the editor before any value is chosen. An empty value
 * set is an unfinished row, not a predicate: `in []` would match nothing and
 * blank the panel, and the API rejects it outright.
 */
export function completeFilters(target: BayouQuery): BayouFilter[] {
  return (target.filters ?? []).filter((filter) => filter.label.length > 0 && filter.values.length > 0);
}

export function chartSampling(target: BayouQuery, maxDataPoints?: number) {
  if (target.timeMode === "range" || target.sampling === "off" || maxDataPoints === undefined) return {};
  const count = Number.isFinite(maxDataPoints) && maxDataPoints >= 1 ? Math.floor(maxDataPoints) : 1000;
  return { downsample: { method: "lttb" as const, maxPointsPerSeries: Math.min(50_000, count) } };
}

function sharedRequestFields(target: BayouQuery, from: Date, to: Date, groupBy: string[], excludeInProgress: boolean, maxDataPoints?: number) {
  const shared = {
    ...(target.offsetSeconds === undefined ? {} : { offsetSeconds: parseOffsetDuration(target.offsetSeconds) }),
    from: from.toISOString(),
    to: to.toISOString(),
    groupBy,
    filters: completeFilters(target),
    seriesLimit: 1000,
    pointLimit: 50_000,
  };
  return {
    ...chartSampling(target, maxDataPoints),
    ...shared,
    ...(target.timeMode === "range" ? { timeMode: "range" as const } : target.bucketSeconds !== undefined ? { bucketSeconds: bucketSeconds(target.bucketSeconds) } : {}),
    ...(excludeInProgress ? { excludeInProgress: true } : {}),
  };
}

/**
 * The scope every request needs. A target is unconfigured until an operator has
 * named both, and a caller that builds a request from one anyway has skipped
 * the editor's own gate — so this refuses by `refId` rather than inventing a
 * namespace the operator never chose.
 */
function requireScope(target: BayouQuery): { namespaceId: string; definitionId: string } {
  if (!target.namespaceId) throw new Error(`${target.refId}: namespace UUID is required`);
  if (!target.definitionId) throw new Error(`${target.refId}: definition UUID is required`);
  return { namespaceId: target.namespaceId, definitionId: target.definitionId };
}

/**
 * A derived target's whole request. `charted` has no counterpart here: passing
 * an aggregation for a derived source is rejected by the API, which is the
 * behavior we want — the version decides, not the panel.
 */
export function buildDerivedApiRequest(target: BayouQuery, from: Date, to: Date, excludeInProgress = false, maxDataPoints?: number): BayouApiRequest {
  const { namespaceId, definitionId } = requireScope(target);
  const version = target.version && target.version.mode !== "all"
    ? (target.version as BayouDerivedVersion)
    : ({ mode: "current" } as const);
  return {
    namespaceId,
    ...chartRanking(target.ranking, target),
    source: { kind: "derived_metric", definitionId, version },
    ...sharedRequestFields(target, from, to, target.groupBy ?? [], excludeInProgress, maxDataPoints),
  };
}

export function buildApiRequest(target: BayouQuery, charted: BayouFunction, from: Date, to: Date, excludeInProgress = false, maxDataPoints?: number): BayouApiRequest {
  const { namespaceId, definitionId } = requireScope(target);
  return {
    namespaceId,
    ...chartRanking(charted.ranking, target),
    source: {
      kind: "metric",
      definitionId,
      version: target.version ?? { mode: "current" },
      // The wire aggregation carries no grouping: the editor's per-function
      // projection becomes this request's `groupBy`.
      aggregation: charted.kind === "percentiles" ? { kind: "percentiles", values: charted.values } : charted.kind === "top_values" ? { kind: "top_values", limit: charted.limit } : { kind: charted.kind },
    },
    ...sharedRequestFields(target, from, to, charted.groupBy ?? [], excludeInProgress, charted.kind === "top_values" ? undefined : maxDataPoints),
  };
}

/** Range stats have one value; retain the chart's ranking preference in its draft. */
export function chartRanking(ranking: SeriesRanking | undefined, target: BayouQuery) {
  return ranking ? { ranking: { ...ranking, ...(target.timeMode === "range" ? { by: "range" as const } : {}) } } : {};
}
