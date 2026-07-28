export type BayouVersion = { mode: "current" | "all" } | { mode: "number"; number: number };
export type BayouAggregation =
  | { kind: "count" | "min" | "max" | "sum" | "avg" | "approx_distinct" }
  | { kind: "percentiles"; values: number[] };
export type BayouFilter = { label: string; op: "equals" | "not_equals" | "not_like"; value: string };

export type BayouQuery = {
  refId: string;
  hide?: boolean;
  definitionId?: string;
  version?: BayouVersion;
  bucketSeconds?: number;
  aggregation?: BayouAggregation;
  groupBy?: string[];
  filters?: BayouFilter[];
};

export type BayouOptions = {
  healthDefinitionId?: string;
};

export type BayouSecureOptions = { queryKey?: string };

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
