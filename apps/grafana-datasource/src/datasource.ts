import { DataSourceApi } from "@grafana/data";
import { getBackendSrv } from "@grafana/runtime";

import { buildApiRequest, metadataProxyPath, queryProxyPath } from "./contract";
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

  constructor(instanceSettings: { uid: string; jsonData: BayouOptions }, backend: BackendService = getBackendSrv()) {
    super(instanceSettings);
    this.uid = instanceSettings.uid;
    this.backend = backend;
  }

  async query(request: { targets: BayouQuery[]; range: { from: { toDate(): Date }; to: { toDate(): Date } } }): Promise<{ data: unknown[] }> {
    const frames = await Promise.all(request.targets.filter((target) => !target.hide).map(async (target) => {
      const response = await this.backend.datasourceRequest<BayouApiResponse>({
        url: queryProxyPath(this.uid),
        method: "POST",
        data: buildApiRequest(target, request.range.from.toDate(), request.range.to.toDate()),
      });
      return responseToFrames(response.data, target.refId);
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
    const response = await this.backend.datasourceRequest<BayouApiResponse>({
      url: queryProxyPath(this.uid),
      method: "POST",
      data: buildApiRequest({
        ...target,
        aggregation: valueType === "string" ? { kind: "approx_distinct" } : { kind: "count" },
        bucketSeconds,
        groupBy: [label],
        filters: (target.filters ?? []).filter((filter) => filter.label !== label && filter.value.length > 0),
      }, from, to),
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
