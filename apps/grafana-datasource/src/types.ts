import type { SeriesRanking } from "../../web/lib/query/ranking";
import type { Downsample, SamplingMetadata } from "../../web/lib/query/sampling";
export type BayouVersion = { mode: "current" | "all" } | { mode: "number"; number: number };
export type BayouDerivedVersion = { mode: "current" } | { mode: "number"; number: number };
export type BayouAggregation = import("../../web/lib/query/contract").Aggregation;
export type BayouAnalysis = {
  operation: import("../../web/lib/query/analysis-contract").AnalysisOperation;
  inputs: BayouEquationInput[];
  bucketSeconds?: number | string;
  name?: string;
};
/**
 * A charted function: an API aggregation plus the label projection it is
 * charted at. Grouping is per function, not per target, so one panel can hold
 * `max` across everything beside `p99` split by region. The extra field never
 * reaches the wire — `buildApiRequest` lifts it into the request's `groupBy`.
 */
export type BayouFunction = BayouAggregation & { groupBy?: string[]; ranking?: SeriesRanking };
export type BayouFilter = { label: string; op: "in" | "not_in" | "not_like"; values: string[] };

export type BayouSourceKind = "metric" | "derived_metric";
export type BayouTimeMode = "series" | "range";

export type BayouQuery = {
  ranking?: SeriesRanking;
  sampling?: "auto" | "off";
  refId: string;
  hide?: boolean;
  /**
   * The namespace this target reads from. Optional only because a freshly
   * placed target is genuinely unconfigured until discovery names a namespace;
   * every request built from a target carries it.
   */
  namespaceId?: string;
  /** Which catalog `definitionId` names. Absent reads as a base metric. */
  sourceKind?: BayouSourceKind | "inline_equation" | "analysis";
  /** The authored kind of the catalog draft while Formula or Analysis is active. */
  catalogSourceKind?: BayouSourceKind;
  analysis?: BayouAnalysis;
  equation?: BayouChartEquation;
  definitionId?: string;
  version?: BayouVersion;
  timeMode?: BayouTimeMode;
  offsetSeconds?: number | string;
  /** Numeric seconds, a duration, or a single-valued dashboard variable. */
  bucketSeconds?: number | string;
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

export type BayouEquationInput = {
  offsetSeconds?: number | string;
  /** A=0 through D=3. Removing a row never renumbers another input. */
  slot: number;
  definitionId?: string;
  version?: number;
  aggregation: Exclude<BayouAggregation, { kind: "top_values" }>;
  filters: BayouFilter[];
  /** First input defines the result groups; later inputs choose subsets. [] is a total. */
  groupBy: string[];
};
export type BayouChartEquation = {
  expression: string;
  bucketSeconds?: number | string;
  name?: string;
  inputs: BayouEquationInput[];
};

export type BayouOptions = {
  /** HTTP(S) origin the Grafana server uses for Query API proxy requests. */
  apiUrl?: string;
  grpcUrl?: string;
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
  namespaceId: string;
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
  namespaceId: string;
  definitionId: string;
  name: string;
  description: string | null;
  currentVersion: number;
  status: "current" | "needs_review" | "disabled";
  minimumGranularitySeconds: number;
  dimensions: { id: string; name: string }[];
  outputUnit: string | null;
  formulaSummary: string;
  analysis?: { timeMode?: "series" | "range"; notices: string[] };
  dependencyIssues: BayouDependencyIssue[];
};
export type BayouDefinitionMetadata = BayouMetricDefinitionMetadata | BayouDerivedDefinitionMetadata;

/** A namespace as the Query API's discovery surface names it. */
export type BayouNamespaceSummary = { id: string; name: string; isDefault: boolean };
/** Metadata with no parameters: every namespace this credential can read. */
export type BayouNamespaceListResponse = { namespaces: BayouNamespaceSummary[] };
/** Metadata scoped to one namespace: that namespace's whole catalog. */
export type BayouMetadataCatalogResponse = { namespace: BayouNamespaceSummary; definitions: BayouDefinitionMetadata[] };
/**
 * One derived version as discovery publishes it. A derived version can change
 * formula and dimensions outright, so every field a caller charts belongs to
 * the version rather than to the definition.
 */
export type BayouDerivedVersionMetadata = {
  sourceVersionId: string;
  version: number;
  status: BayouDerivedDefinitionMetadata["status"];
  minimumGranularitySeconds: number;
  dimensions: { id: string; name: string }[];
  outputUnit: string | null;
  formulaSummary: string;
  analysis?: { timeMode?: "series" | "range"; notices: string[] };
  dependencyIssues: BayouDependencyIssue[];
};
/**
 * Metadata scoped to one definition. The plugin never asks for this envelope —
 * a catalog entry already carries every version it charts — but the metadata
 * URL helper accepts the parameters that produce it, so the shape it answers
 * with is named rather than left implicit.
 */
export type BayouMetadataVersionsResponse =
  | { namespace: BayouNamespaceSummary; kind: "metric"; definitionId: string; versions: BayouMetricVersionMetadata[] }
  | { namespace: BayouNamespaceSummary; kind: "derived_metric"; definitionId: string; versions: BayouDerivedVersionMetadata[] };

export type BayouMeasurement =
  | { kind: "derived" }
  | { kind: "aggregate"; aggregation: string }
  | { kind: "percentile"; level: number }
  | { kind: "top_values"; value: string };
export type BayouApiPoint = { bucket: string; value: number; estimate?: { error: number; total: number }; breakBefore?: boolean };
export type BayouApiSeries = {
  sampling?: SamplingMetadata;
  sourceVersionId: string;
  version: number;
  measurement: BayouMeasurement;
  labels: Record<string, string>;
  points: BayouApiPoint[];
};
export type BayouApiResponse = {
  unit?: string;
  notices?: string[];
  apiVersion: "v1";
  source: { namespaceId: string; kind: BayouSourceKind; definitionId: string };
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
  ranking?: SeriesRanking;
  downsample?: Downsample;
  /**
   * The namespace the source is proven to belong to. Top level, not inside
   * `source`: the API resolves membership in Postgres before it resolves the
   * definition at all, and a definition UUID paired with the wrong namespace is
   * a 404 rather than a leak.
   */
  namespaceId: string;
  source: BayouMetricRequestSource | BayouDerivedRequestSource;
  from: string;
  to: string;
  timeMode?: BayouTimeMode;
  offsetSeconds?: number;
  bucketSeconds?: number;
  groupBy: string[];
  filters: BayouFilter[];
  seriesLimit: number;
  pointLimit: number;
  excludeInProgress?: boolean;
};

/** Query variables carry names for display and stable IDs for selectors. */
export type BayouVariableQuery = {
  refId: string;
  queryType: "namespaces" | "metrics" | "derived_metrics" | "labels" | "label_values";
  namespaceId?: string;
  definitionId?: string;
  sourceKind?: BayouSourceKind;
  label?: string;
  filters?: BayouFilter[];
};
