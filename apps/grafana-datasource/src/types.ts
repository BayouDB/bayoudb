export type BayouVersion = { mode: "current" | "all" } | { mode: "number"; number: number };
export type BayouDerivedVersion = { mode: "current" } | { mode: "number"; number: number };
export type BayouAggregation =
  | { kind: "count" | "min" | "max" | "sum" | "avg" | "first" | "last" | "variance" | "stddev" | "approx_distinct" }
  | { kind: "percentiles"; values: number[] };
/**
 * A charted function: an API aggregation plus the label projection it is
 * charted at. Grouping is per function, not per target, so one panel can hold
 * `max` across everything beside `p99` split by region. The extra field never
 * reaches the wire — `buildApiRequest` lifts it into the request's `groupBy`.
 */
export type BayouFunction = BayouAggregation & { groupBy?: string[] };
export type BayouFilter = { label: string; op: "in" | "not_in" | "not_like"; values: string[] };

export type BayouSourceKind = "metric" | "derived_metric";

export type BayouQuery = {
  refId: string;
  hide?: boolean;
  /** Which catalog `definitionId` names. Absent reads as a base metric. */
  sourceKind?: BayouSourceKind;
  definitionId?: string;
  version?: BayouVersion;
  bucketSeconds?: number;
  /**
   * Base metrics only. A derived metric's aggregates belong to its published
   * version, so a derived target charts exactly one value field and this is
   * ignored — `targetAggregations` returns none for it.
   */
  aggregations?: BayouFunction[];
  /** Derived targets group by canonical dimension names. */
  groupBy?: string[];
  filters?: BayouFilter[];
};

export type BayouOptions = {
  healthDefinitionId?: string;
  /**
   * When the datasource is used for live Grafana dashboards, hold back the
   * still-filling "current" bucket so a half-empty interval does not read as a
   * trough. Applied to every query this datasource issues; queries with an
   * explicit historical `to` are unaffected (no bucket is in progress).
   */
  excludeInProgress?: boolean;
};

export type BayouSecureOptions = { queryKey?: string };

export type BayouLabelDeclaration = { name: string; path: string };
export type BayouMetricVersionMetadata = {
  definitionId: string;
  sourceVersionId: string;
  version: number;
  valueType: "numeric" | "string";
  granularitySeconds: number;
  labels: BayouLabelDeclaration[];
};
export type BayouMetricDefinitionMetadata = {
  kind: "metric";
  definitionId: string;
  name: string;
  description: string | null;
  currentVersion: number;
  versions: BayouMetricVersionMetadata[];
};

export type BayouDependencyIssue = {
  slot: number;
  alias: string;
  issue: "unavailable" | "deleted" | "disabled" | "superseded";
  unavailableReason?: string;
};
export type BayouDerivedDefinitionMetadata = {
  kind: "derived_metric";
  definitionId: string;
  name: string;
  description: string | null;
  currentVersion: number;
  status: "current" | "needs_review" | "disabled";
  minimumGranularitySeconds: number;
  dimensions: { id: string; name: string }[];
  outputUnit: string | null;
  formulaSummary: string;
  dependencyIssues: BayouDependencyIssue[];
};
export type BayouDefinitionMetadata = BayouMetricDefinitionMetadata | BayouDerivedDefinitionMetadata;
export type BayouMetadataCatalogResponse = { definitions: BayouDefinitionMetadata[] };

export type BayouMeasurement =
  | { kind: "derived" }
  | { kind: "aggregate"; aggregation: string }
  | { kind: "percentile"; level: number };
export type BayouApiPoint = { bucket: string; value: number };
export type BayouApiSeries = {
  sourceVersionId: string;
  version: number;
  measurement: BayouMeasurement;
  labels: Record<string, string>;
  points: BayouApiPoint[];
};
export type BayouApiResponse = {
  apiVersion: "v1";
  source: { kind: BayouSourceKind; definitionId: string };
  from: string;
  to: string;
  series: BayouApiSeries[];
};

export type BayouMetricRequestSource = {
  kind: "metric";
  definitionId: string;
  version: BayouVersion;
  aggregation: BayouAggregation;
};
export type BayouDerivedRequestSource = {
  kind: "derived_metric";
  definitionId: string;
  version: BayouDerivedVersion;
};

export type BayouApiRequest = {
  source: BayouMetricRequestSource | BayouDerivedRequestSource;
  from: string;
  to: string;
  bucketSeconds?: number;
  groupBy: string[];
  filters: BayouFilter[];
  seriesLimit: number;
  pointLimit: number;
  excludeInProgress?: boolean;
};
