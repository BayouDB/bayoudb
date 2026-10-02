import { DataSourceApi } from "@grafana/data";
import type { BackendSrv } from "@grafana/runtime";
import { getBackendSrv } from "@grafana/runtime";

import {
  buildApiRequest,
  buildDerivedApiRequest,
  isConfiguredTarget,
  isDerivedTarget,
  metadataProxyPath,
  queryProxyPath,
  targetAggregations,
} from "./contract";
import type { GrafanaFrame } from "./mapping";
import { responseToFrames } from "./mapping";
import { buildEquationApiRequest, equationResponseToFrames, type ChartEquationResponse } from "./equation";
import type {
  BayouApiResponse,
  BayouDefinitionMetadata,
  BayouMetadataCatalogResponse,
  BayouNamespaceListResponse,
  BayouNamespaceSummary,
  BayouOptions,
  BayouQuery,
} from "./types";

/** Grafana renders `error` beside whatever frames the batch did produce. */
export type BayouQueryResult = { data: GrafanaFrame[]; error?: { message: string } };

function queryFailureMessage(cause: unknown): string {
  if (cause instanceof Error && cause.message) return cause.message;
  if (cause && typeof cause === "object") {
    const response = cause as { message?: unknown; data?: { message?: unknown; error?: { message?: unknown; fields?: Record<string, unknown> } } };
    const details = Object.values(response.data?.error?.fields ?? {}).flatMap((value) => Array.isArray(value) ? value.filter((message): message is string => typeof message === "string") : []);
    if (details.length) return details.slice(0, 4).join("; ");
    if (typeof response.data?.error?.message === "string") return response.data.error.message;
    if (typeof response.data?.message === "string") return response.data.message;
    if (typeof response.message === "string") return response.message;
  }
  return "BayouDB query failed.";
}

export class BayouDataSource extends DataSourceApi<BayouQuery, BayouOptions> {
  private readonly uid: string;
  private readonly backend: BackendSrv;
  private readonly excludeInProgress: boolean;

  constructor(instanceSettings: { uid: string; jsonData: BayouOptions }, backend: BackendSrv = getBackendSrv()) {
    super(instanceSettings);
    this.uid = instanceSettings.uid;
    this.backend = backend;
    this.excludeInProgress = instanceSettings.jsonData.excludeInProgress ?? false;
  }

  async query(request: { targets: BayouQuery[]; range: { from: { toDate(): Date }; to: { toDate(): Date } } }): Promise<BayouQueryResult> {
    const from = request.range.from.toDate();
    const to = request.range.to.toDate();
    const active = request.targets.filter((target) => !target.hide && isConfiguredTarget(target));
    // A panel of placeholders is not a failed query, it is a panel still being
    // built: it costs the backend nothing, not even namespace discovery.
    if (active.length === 0) return { data: [] };

    // One namespace list for the whole batch, before any query POST: a target
    // whose saved namespace is gone must not reach the Query API at all, and a
    // discovery failure is a batch failure rather than a silent unscoped run.
    const live = new Set((await this.getNamespaces()).map(({ id }) => id));
    const stale = active.filter((target) => !live.has(target.namespaceId!));
    const valid = active.filter((target) => live.has(target.namespaceId!));

    let frames: GrafanaFrame[][];
    try {
      frames = await Promise.all(valid.flatMap((target) => {
        if (target.sourceKind === "inline_equation") {
          const data = buildEquationApiRequest(target, from, to, this.excludeInProgress);
          return [this.backend.datasourceRequest<ChartEquationResponse>({ url: `${queryProxyPath(this.uid)}/equation`, method: "POST", data })
            .then((response) => equationResponseToFrames(response.data, target))];
        }
        // One request for a derived target; one per selected function for a base
        // metric, because the API accepts exactly one aggregation per request.
        const bodies = isDerivedTarget(target)
          ? [buildDerivedApiRequest(target, from, to, this.excludeInProgress)]
          : targetAggregations(target).map((aggregation) => buildApiRequest(target, aggregation, from, to, this.excludeInProgress));
        return bodies.map(async (data) => {
          const response = await this.backend.datasourceRequest<BayouApiResponse>({
            url: queryProxyPath(this.uid),
            method: "POST",
            data,
          });
          return responseToFrames(response.data, target.refId);
        });
      }));
    } catch (cause) {
      return { data: [], error: { message: queryFailureMessage(cause) } };
    }

    if (stale.length === 0) return { data: frames.flat() };
    const refIds = Array.from(new Set(stale.map(({ refId }) => refId))).sort((left, right) => left.localeCompare(right));
    return {
      data: frames.flat(),
      error: { message: `Saved namespace is unavailable for target(s): ${refIds.join(", ")}` },
    };
  }

  async getNamespaces(): Promise<BayouNamespaceSummary[]> {
    const response = await this.backend.datasourceRequest<BayouNamespaceListResponse>({
      url: metadataProxyPath(this.uid),
      method: "GET",
    });
    return response.data.namespaces;
  }

  async getQueryDefinitions(namespaceId: string): Promise<BayouDefinitionMetadata[]> {
    const response = await this.backend.datasourceRequest<BayouMetadataCatalogResponse>({
      url: metadataProxyPath(this.uid, { namespaceId }),
      method: "GET",
    });
    return response.data.definitions;
  }

  async getLabelValues(
    target: BayouQuery,
    label: string,
    valueType: "numeric" | "string",
    compatibleGranularitySeconds: number,
    from: Date,
    to: Date,
  ): Promise<string[]> {
    const rangeSeconds = Math.max(
      compatibleGranularitySeconds,
      Math.floor((to.getTime() - from.getTime()) / 1_000),
    );
    const bucketSeconds = Math.max(
      compatibleGranularitySeconds,
      Math.floor(rangeSeconds / compatibleGranularitySeconds) * compatibleGranularitySeconds,
    );
    // The one bucket covering the range is enough to enumerate a label's values,
    // and the label being edited is excluded so its own filter cannot hide the
    // rest of its values.
    const narrowed = { ...target, bucketSeconds, filters: (target.filters ?? []).filter((filter) => filter.label !== label) };
    const response = await this.backend.datasourceRequest<BayouApiResponse>({
      url: queryProxyPath(this.uid),
      method: "POST",
      // A derived target carries no caller aggregation, so its value discovery
      // is the derived query itself grouped by the one dimension.
      data: isDerivedTarget(target)
        ? buildDerivedApiRequest({ ...narrowed, groupBy: [label] }, from, to, this.excludeInProgress)
        : buildApiRequest(
          narrowed,
          valueType === "string" ? { kind: "approx_distinct", groupBy: [label] } : { kind: "count", groupBy: [label] },
          from,
          to,
          this.excludeInProgress,
        ),
    });
    return Array.from(new Set(
      response.data.series
        .map((series) => series.labels[label])
        .filter((value): value is string => value !== undefined),
    )).sort((left, right) => left.localeCompare(right));
  }

  async testDatasource(): Promise<{ status: "success" | "error"; message: string }> {
    try {
      // The namespace list, not a catalog: Save & test must pass on a reachable
      // credential before any metric exists to discover.
      await this.getNamespaces();
      return { status: "success", message: "BayouDB Query API is reachable and the machine credential is authorized." };
    } catch {
      return { status: "error", message: "BayouDB metadata discovery failed. Check the API origin and query key." };
    }
  }
}
