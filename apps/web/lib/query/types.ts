import type { LabelDeclaration } from "../db/metadata-types";

export type ResolvedMetricVersion = {
  definitionId: string;
  metricId: string;
  version: number;
  valueType: "numeric" | "string";
  granularitySeconds: number;
  labels: LabelDeclaration[];
};

export type QueryPoint = { bucket: string; value: number | Record<string, number> };
export type QuerySeries = {
  metricId: string;
  version: number;
  labels: Record<string, string>;
  points: QueryPoint[];
};
export type QueryResponse = {
  apiVersion: "v1";
  definitionId: string;
  from: string;
  to: string;
  series: QuerySeries[];
};
