import { DataSourceApi } from "@grafana/data";
import { getBackendSrv } from "@grafana/runtime";

import { buildApiRequest, buildDerivedApiRequest, isDerivedTarget, metadataProxyPath, queryProxyPath, targetAggregations } from "./contract";
import { responseToFrames } from "./mapping";
import type {
  BayouApiResponse,
  BayouDefinitionMetadata,
  BayouMetadataCatalogResponse,
  BayouOptions,
  BayouQuery,
} from "./types";

type BackendService = ReturnType<typeof getBackendSrv>;

export class BayouDataSource extends DataSourceApi<BayouQuery, BayouOptions> {
  private readonly uid: string;
  private readonly backend: BackendService;
  private readonly excludeInProgress: boolean;

  constructor(instanceSettings: { uid: string; jsonData: BayouOptions }, backend: BackendService = getBackendSrv()) {
    super(instanceSettings);
    this.uid = instanceSettings.uid;
    this.backend = backend;
    this.excludeInProgress = instanceSettings.jsonData.excludeInProgress ?? false;
  }

  async query(request: { targets: BayouQuery[]; range: { from: { toDate(): Date }; to: { toDate(): Date } } }): Promise<{ data: unknown[] }> {
    const from = request.range.from.toDate();
    const to = request.range.to.toDate();
    const active = request.targets.filter((target) => !target.hide && target.definitionId);
    const frames = await Promise.all(active.flatMap((target) => {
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
    return { data: frames.flat() };
  }

  async getQueryDefinitions(): Promise<BayouDefinitionMetadata[]> {
    const response = await this.backend.datasourceRequest<BayouMetadataCatalogResponse>({
      url: metadataProxyPath(this.uid),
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
      await this.backend.datasourceRequest<BayouMetadataCatalogResponse>({
        url: metadataProxyPath(this.uid),
        method: "GET",
      });
      return { status: "success", message: "BayouDB Query API is reachable and the machine credential is authorized." };
    } catch {
      return { status: "error", message: "BayouDB metadata discovery failed. Check the API origin and query key." };
    }
  }
}
