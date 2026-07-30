import { DataSourceApi } from "@grafana/data";
import { getBackendSrv } from "@grafana/runtime";

import { buildApiRequest, metadataProxyPath, queryProxyPath, targetAggregations } from "./contract";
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
    const frames = await Promise.all(request.targets
      .filter((target) => !target.hide && target.definitionId)
      .flatMap((target) => targetAggregations(target).map(async (aggregation) => {
        const response = await this.backend.datasourceRequest<BayouApiResponse>({
          url: queryProxyPath(this.uid),
          method: "POST",
          data: buildApiRequest(target, aggregation, from, to, this.excludeInProgress),
        });
        return responseToFrames(response.data, target.refId, aggregation);
      })));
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
    const response = await this.backend.datasourceRequest<BayouApiResponse>({
      url: queryProxyPath(this.uid),
      method: "POST",
      data: buildApiRequest(
        { ...target, bucketSeconds, filters: (target.filters ?? []).filter((filter) => filter.label !== label) },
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
