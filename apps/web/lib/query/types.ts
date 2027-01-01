import type { LabelDeclaration } from "../db/metadata-types";
import type { SamplingMetadata } from "./sampling";
/** Query metadata intentionally excludes base extraction label scope. */
export type QueryLabelDeclaration = Pick<LabelDeclaration, "name" | "path">;

export type ResolvedMetricVersion = {
  definitionId: string;
  /** The version UUID written as `metric_id` to ClickHouse. */
  sourceVersionId: string;
  version: number;
  valueType: "numeric" | "string";
  granularitySeconds: number;
  labels: QueryLabelDeclaration[];
};

/**
 * What one series' numbers mean. A base percentile request produces one series
 * per level rather than one series of objects, so every point stays a scalar
 * and a chart never has to unpack a value.
 */
export type Measurement =
  | { kind: "derived" }
  | { kind: "aggregate"; aggregation: "count" | "min" | "max" | "sum" | "avg" | "first" | "last" | "variance" | "stddev" | "approx_distinct" }
  | { kind: "percentile"; level: number }
  | { kind: "top_values"; value: string };

export type QueryPoint = { bucket: string; value: number; estimate?: { error: number; total: number }; breakBefore?: boolean };
export type QuerySeries = {
  sampling?: SamplingMetadata;
  /**
   * The immutable version row this series came from: a metric version UUID for
   * a base source, a derived version UUID for a derived one.
   */
  sourceVersionId: string;
  version: number;
  measurement: Measurement;
  labels: Record<string, string>;
  points: QueryPoint[];
};
export type QueryResponse = {
  bucketSeconds?: number;
  unit?: string;
  notices?: string[];
  apiVersion: "v1";
  source: { namespaceId: string; kind: "metric" | "derived_metric"; definitionId: string };
  from: string;
  to: string;
  series: QuerySeries[];
};
