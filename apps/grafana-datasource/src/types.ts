export type BayouVersion = { mode: "current" | "all" } | { mode: "number"; number: number };
export type BayouAggregation =
  | { kind: "count" | "min" | "max" | "sum" | "avg" | "approx_distinct" }
  | { kind: "percentiles"; values: number[] };
/**
 * A charted function: an API aggregation plus the label projection it is
 * charted at. Grouping is per function, not per target, so one panel can hold
 * `max` across everything beside `p99` split by region. The extra field never
 * reaches the wire — `buildApiRequest` lifts it into the request's `groupBy`.
 */
export type BayouFunction = BayouAggregation & { groupBy?: string[] };
export type BayouFilter = { label: string; op: "in" | "not_in" | "not_like"; values: string[] };

export type BayouQuery = {
  refId: string;
  hide?: boolean;
  definitionId?: string;
  version?: BayouVersion;
  bucketSeconds?: number;
  aggregations?: BayouFunction[];
  filters?: BayouFilter[];
};

export type BayouOptions = {
  healthDefinitionId?: string;
};

export type BayouSecureOptions = { queryKey?: string };

export type BayouLabelDeclaration = { name: string; path: string };
export type BayouMetricVersionMetadata = {
  definitionId: string;
  metricId: string;
  version: number;
  valueType: "numeric" | "string";
  granularitySeconds: number;
  labels: BayouLabelDeclaration[];
};
export type BayouDefinitionMetadata = {
  definitionId: string;
  name: string;
  description: string | null;
  currentVersion: number;
  versions: BayouMetricVersionMetadata[];
};
export type BayouMetadataCatalogResponse = { definitions: BayouDefinitionMetadata[] };

export type BayouApiPoint = { bucket: string; value: number | Record<string, number> };
export type BayouApiSeries = { metricId: string; version: number; labels: Record<string, string>; points: BayouApiPoint[] };
export type BayouApiResponse = { apiVersion: "v1"; definitionId: string; from: string; to: string; series: BayouApiSeries[] };

export type BayouApiRequest = {
  definitionId: string;
  version: BayouVersion;
  from: string;
  to: string;
  bucketSeconds?: number;
  aggregation: BayouAggregation;
  groupBy: string[];
  filters: BayouFilter[];
  seriesLimit: number;
  pointLimit: number;
};
