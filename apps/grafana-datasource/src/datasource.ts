import { rpcRequest, rpcResponse, type DashboardRequest, type ResultEvent } from "./grpc";
import { buildAnalysisApiRequest, analysisResponseToFrames } from "./analysis";
import type { AnalysisResponse } from "../../web/lib/query/analysis-contract";
import { DataSourceApi, type ScopedVars, type MetricFindValue } from "@grafana/data";
import type { BackendSrv, TemplateSrv } from "@grafana/runtime";
import { getBackendSrv, getTemplateSrv } from "@grafana/runtime";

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
import { responseToFrames, rankedFrames } from "./mapping";
import { buildEquationApiRequest, equationResponseToFrames, type ChartEquationResponse } from "./equation";
import type {
  BayouApiResponse,
  BayouDefinitionMetadata,
  BayouDerivedVersionMetadata,
  BayouMetadataCatalogResponse,
  BayouMetadataVersionsResponse,
  BayouNamespaceListResponse,
  BayouNamespaceSummary,
  BayouOptions,
  BayouQuery,
  BayouTimeMode,
  BayouVariableQuery,
} from "./types";

import { BayouTemplating, hasTemplate } from "./templating";
import { BayouVariableSupport } from "./variables";

export type BayouVariableOptions = {
  scopedVars?: ScopedVars;
  range?: { from: { toDate(): Date }; to: { toDate(): Date } };
};

/** Discovery time mode comes from the selected definition version, not the chart. */
export type LabelDiscoveryTarget = BayouQuery & { discoveryTimeMode?: BayouTimeMode };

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
  readonly variables = new BayouVariableSupport(this);
  private readonly grpc: boolean;
  private readonly uid: string;
  private readonly backend: BackendSrv;
  private readonly excludeInProgress: boolean;

  constructor(instanceSettings: { uid: string; jsonData: BayouOptions }, backend: BackendSrv = getBackendSrv(), private readonly templateSrv: TemplateSrv = getTemplateSrv()) {
    super(instanceSettings);
    this.grpc = !!instanceSettings.jsonData.grpcUrl;
    this.uid = instanceSettings.uid;
    this.backend = backend;
    this.excludeInProgress = instanceSettings.jsonData.excludeInProgress ?? false;
  }

  private resource(path: string) {
    return `/api/datasources/uid/${encodeURIComponent(this.uid)}/resources/${path}`;
  }

  private async post<T>(data: DashboardRequest): Promise<{ data: T }> {
    const path = "source" in data ? "query" : "operation" in data ? "analysis" : "equation";
    if (!this.grpc) {
      const url = queryProxyPath(this.uid) + (path === "query" ? "" : "/" + path);
      return this.backend.datasourceRequest<T>({ url, method: "POST", data });
    }
    const response = await this.backend.datasourceRequest<ResultEvent[]>({
      url: this.resource(path), method: "POST", data: rpcRequest(data),
    });
    return { data: rpcResponse(data, response.data) as T };
  }

  resolveTemplate(value: string, scopedVars: ScopedVars = {}): string {
    return new BayouTemplating(this.templateSrv, scopedVars).scalar(value);
  }

  templateOptions(): Array<{ value: string; label: string; group: string }> {
    return this.templateSrv.getVariables().filter((variable) => variable.type !== "adhoc" && variable.type !== "datasource")
      .map((variable) => ({ value: `$${variable.name}`, label: `$${variable.name}`, group: "Dashboard variables" }));
  }

  applyTemplateVariables(target: BayouQuery, scopedVars: ScopedVars = {}): BayouQuery {
    return new BayouTemplating(this.templateSrv, scopedVars).query(target);
  }

  interpolateVariablesInQueries(queries: BayouQuery[], scopedVars: ScopedVars = {}): BayouQuery[] {
    return queries.map((query) => this.applyTemplateVariables(query, scopedVars));
  }

  targetContainsTemplate(target: BayouQuery): boolean { return hasTemplate(JSON.stringify(target)); }

  async metricFindQuery(query: BayouVariableQuery, options: BayouVariableOptions = {}): Promise<MetricFindValue[]> {
    if (!query) return [];
    const template = new BayouTemplating(this.templateSrv, options.scopedVars);
    if (query.queryType === "namespaces") {
      return (await this.getNamespaces()).map(({ id, name }) => ({ text: name, value: id }));
    }
    if (!query.namespaceId) return [];
    const namespaceId = template.selectorId(query.namespaceId);
    const definitions = await this.getQueryDefinitions(namespaceId);
    if (query.queryType === "metrics" || query.queryType === "derived_metrics") {
      const kind = query.queryType === "metrics" ? "metric" : "derived_metric";
      return definitions.filter((definition) => definition.kind === kind)
        .map(({ name, definitionId }) => ({ text: name, value: definitionId }));
    }
    if (!query.definitionId) return [];
    const definitionId = template.selectorId(query.definitionId);
    const definition = definitions.find((item) => item.definitionId === definitionId && item.kind === (query.sourceKind ?? "metric"));
    if (!definition) throw new Error("Variable query definition is unavailable in the selected namespace");
    const metadata = definition.kind === "metric" ? definition.versions.find((version) => version.version === definition.currentVersion) : undefined;
    const labels = definition.kind === "derived_metric" ? definition.dimensions : metadata?.labels ?? [];
    if (query.queryType === "labels") return labels.map(({ name }) => ({ text: name, value: name }));
    if (query.queryType !== "label_values") throw new Error("Unknown BayouDB variable query type");
    if (!query.label) return [];
    const label = template.scalar(query.label);
    if (!labels.some(({ name }) => name === label)) throw new Error(`Variable query label ${label} is not declared by the selected definition`);
    if (!options.range) throw new Error("Label-value variables require a dashboard time range");
    const values = await this.fetchLabelValues({ refId: query.refId, namespaceId, definitionId, sourceKind: definition.kind,
      version: definition.kind === "derived_metric" ? { mode: "number", number: definition.currentVersion } : { mode: "current" },
      filters: template.filters(query.filters),
      discoveryTimeMode: definition.kind === "derived_metric" ? definition.analysis?.timeMode : undefined }, label, metadata?.valueType ?? "numeric",
      options.range.from.toDate(), options.range.to.toDate());
    return values.map((value) => ({ text: value, value }));
  }

  async query(request: { maxDataPoints?: number; scopedVars?: ScopedVars; targets: BayouQuery[]; range: { from: { toDate(): Date }; to: { toDate(): Date } } }): Promise<BayouQueryResult> {
    const from = request.range.from.toDate();
    const to = request.range.to.toDate();
    let active: BayouQuery[];
    try {
      active = request.targets.filter((target) => !target.hide && isConfiguredTarget(target))
        .map((target) => this.applyTemplateVariables(target, request.scopedVars));
    } catch (cause) {
      return { data: [], error: { message: queryFailureMessage(cause) } };
    }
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
        if (target.sourceKind === "analysis") {
          const data = buildAnalysisApiRequest(target, from, to, this.excludeInProgress);
          return [this.post<AnalysisResponse>(data)
            .then(response => analysisResponseToFrames(response.data, target))];
        }
        if (target.sourceKind === "inline_equation") {
          const data = buildEquationApiRequest(target, from, to, this.excludeInProgress, request.maxDataPoints ?? 1000);
          return [this.post<ChartEquationResponse>(data)
            .then((response) => rankedFrames(equationResponseToFrames(response.data, target), data.ranking))];
        }
        // One request for a derived target; one per selected function for a base
        // metric, because the API accepts exactly one aggregation per request.
        const bodies = isDerivedTarget(target)
          ? [buildDerivedApiRequest(target, from, to, this.excludeInProgress, request.maxDataPoints ?? 1000)]
          : targetAggregations(target).map((aggregation) => buildApiRequest(target, aggregation, from, to, this.excludeInProgress, request.maxDataPoints ?? 1000));
        return bodies.map(async (data) => {
          const response = await this.post<BayouApiResponse>(data);
          return rankedFrames(responseToFrames(response.data, target.refId, target.timeMode, data.offsetSeconds), data.ranking);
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

  async getDerivedVersions(namespaceId: string, definitionId: string): Promise<BayouDerivedVersionMetadata[]> {
    const response = await this.backend.datasourceRequest<BayouMetadataVersionsResponse>({
      url: metadataProxyPath(this.uid, { namespaceId, kind: "derived_metric", definitionId }),
      method: "GET",
    });
    if (response.data.kind !== "derived_metric") throw new Error("Expected saved equation version metadata.");
    return response.data.versions;
  }

  async getLabelValues(
    target: LabelDiscoveryTarget,
    label: string,
    valueType: "numeric" | "string",
    from: Date,
    to: Date,
    scopedVars: ScopedVars = {},
  ): Promise<string[]> {
    label = this.resolveTemplate(label, scopedVars);
    // Editor suggestions exclude their own predicate before interpolation so an
    // empty selection can still discover candidates. Query variables instead
    // retain all explicitly authored predicates in fetchLabelValues.
    const narrowed: BayouQuery = { ...target, timeMode: "range", bucketSeconds: undefined, aggregations: undefined, groupBy: undefined,
      filters: (target.filters ?? []).filter((filter) => this.resolveTemplate(filter.label, scopedVars) !== label) };
    return this.fetchLabelValues({ ...this.applyTemplateVariables(narrowed, scopedVars), discoveryTimeMode: target.discoveryTimeMode }, label, valueType, from, to);
  }

  private async fetchLabelValues(target: LabelDiscoveryTarget, label: string, valueType: "numeric" | "string", from: Date, to: Date): Promise<string[]> {
    // Prefer one range result per label value, except when the saved analysis
    // requires bucketed inputs. Neither chart ranking nor sampling belongs here.
    const timeMode = isDerivedTarget(target) ? target.discoveryTimeMode ?? "range" : "range";
    const narrowed: BayouQuery = { ...target, timeMode, bucketSeconds: undefined, ranking: undefined, sampling: "off" };
    const response = await this.post<BayouApiResponse>(
      // A derived target carries no caller aggregation, so its value discovery
      // is the derived query itself grouped by the one dimension.
      isDerivedTarget(target)
        ? buildDerivedApiRequest({ ...narrowed, groupBy: [label] }, from, to, this.excludeInProgress)
        : buildApiRequest(
          narrowed,
          valueType === "string" ? { kind: "approx_distinct", groupBy: [label] } : { kind: "count", groupBy: [label] },
          from,
          to,
          this.excludeInProgress,
        ),
    );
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
      if (this.grpc) await this.backend.datasourceRequest({ url: this.resource("health"), method: "POST", data: {} });
      return { status: "success", message: "BayouDB Query API is reachable and the machine credential is authorized." };
    } catch {
      return { status: "error", message: this.grpc ? "BayouDB discovery failed. Check the API and gRPC origins and query key." : "BayouDB metadata discovery failed. Check the API origin and query key." };
    }
  }
}
