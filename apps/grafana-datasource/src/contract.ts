import type { BayouApiRequest, BayouQuery } from "./types";

export function queryProxyPath(uid: string): string {
  return `/api/datasources/proxy/uid/${encodeURIComponent(uid)}/bayou/api/query/v1`;
}

export function metadataProxyPath(uid: string): string {
  return `${queryProxyPath(uid)}/metadata`;
}

export function buildApiRequest(target: BayouQuery, from: Date, to: Date): BayouApiRequest {
  if (!target.definitionId) throw new Error(`${target.refId}: definition UUID is required`);
  const request: BayouApiRequest = {
    definitionId: target.definitionId,
    version: target.version ?? { mode: "current" },
    from: from.toISOString(),
    to: to.toISOString(),
    aggregation: target.aggregation ?? { kind: "sum" },
    groupBy: target.groupBy ?? [],
    filters: target.filters ?? [],
    seriesLimit: 1000,
    pointLimit: 50_000,
  };
  if (target.bucketSeconds !== undefined) request.bucketSeconds = target.bucketSeconds;
  return request;
}
