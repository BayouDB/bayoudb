import { DataSourceApi } from "@grafana/data";
import { getBackendSrv } from "@grafana/runtime";

import { buildApiRequest, queryProxyPath } from "./contract";
import { responseToFrames } from "./mapping";
import type { BayouApiResponse, BayouOptions, BayouQuery } from "./types";

export class BayouDataSource extends DataSourceApi<BayouQuery, BayouOptions> {
  private readonly uid: string;
  private readonly options: BayouOptions;

  constructor(instanceSettings: { uid: string; jsonData: BayouOptions }) {
    super(instanceSettings);
    this.uid = instanceSettings.uid;
    this.options = instanceSettings.jsonData;
  }

  async query(request: { targets: BayouQuery[]; range: { from: { toDate(): Date }; to: { toDate(): Date } } }): Promise<{ data: unknown[] }> {
    const frames = await Promise.all(request.targets.filter((target) => !target.hide).map(async (target) => {
      const response = await getBackendSrv().datasourceRequest<BayouApiResponse>({
        url: queryProxyPath(this.uid),
        method: "POST",
        data: buildApiRequest(target, request.range.from.toDate(), request.range.to.toDate()),
      });
      return responseToFrames(response.data, target.refId);
    }));
    return { data: frames.flat() };
  }

  async testDatasource(): Promise<{ status: "success" | "error"; message: string }> {
    if (!this.options.healthDefinitionId) {
      return { status: "error", message: "A health-check definition UUID is required." };
    }
    const to = new Date();
    const from = new Date(to.getTime() - 5 * 60_000);
    try {
      await getBackendSrv().datasourceRequest({
        url: queryProxyPath(this.uid),
        method: "POST",
        data: buildApiRequest({ refId: "health", definitionId: this.options.healthDefinitionId, aggregation: { kind: "count" } }, from, to),
      });
      return { status: "success", message: "BayouDB Query API is reachable and the machine credential is authorized." };
    } catch {
      return { status: "error", message: "BayouDB health query failed. Check the URL, query key, and definition UUID." };
    }
  }
}
