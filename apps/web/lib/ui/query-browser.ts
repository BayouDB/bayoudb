import type { Aggregation, LabelFilter, QueryRequest, VersionSelection } from "@/lib/query/contract";
import type { Measurement, QueryLabelDeclaration, QueryResponse } from "@/lib/query/types";

/**
 * The console authors filter values as text because it must reach LIKE patterns
 * and label values that discovery has not observed. `buildBrowserQuery` splits
 * the text into the request's value set, so a value containing a comma is not
 * expressible here — use the API directly for that.
 */
export type BrowserFilterDraft = { label: string; op: LabelFilter["op"]; values: string };

/**
 * One namespace as the query surface publishes it. Discovery is ordered
 * default-first by the server; the browser never re-sorts and never hard-codes
 * an identifier, because "default" is whichever row carries the marker.
 */
export type BrowserNamespace = { id: string; name: string; isDefault: boolean };
export type QueryBrowserLocation = {
  namespaceId: string;
  selection: {
    kind: "metric" | "derived_metric";
    definitionId: string;
  } | null;
};

type QueryBrowserParams = Pick<URLSearchParams, "getAll">;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The only serializer for Query browser location state. */
export function queryBrowserUrl(location: QueryBrowserLocation): string {
  const params = new URLSearchParams({ namespace: location.namespaceId });
  if (location.selection) {
    params.set("kind", location.selection.kind);
    params.set("selected", location.selection.definitionId);
  }
  return `/query?${params.toString()}`;
}

/**
 * Resolve URL state in two stages. Without a catalog, a syntactically valid
 * selection survives so membership can be checked only after metadata succeeds.
 */
export function parseQueryBrowserUrl(
  params: QueryBrowserParams,
  namespaces: readonly BrowserNamespace[],
  definitions?: readonly BrowserSource[],
): QueryBrowserLocation {
  const fallback = defaultNamespaceId(namespaces);
  const namespaceValues = params.getAll("namespace");
  const requestedNamespace = namespaceValues.length === 1 && UUID.test(namespaceValues[0] ?? "")
    ? namespaceValues[0]!
    : fallback;
  const namespaceId = namespaces.some(({ id }) => id === requestedNamespace)
    ? requestedNamespace
    : fallback;

  const kinds = params.getAll("kind");
  const selected = params.getAll("selected");
  const kind = kinds[0];
  const syntacticallyValid = kinds.length === 1
    && selected.length === 1
    && (kind === "metric" || kind === "derived_metric")
    && UUID.test(selected[0] ?? "");
  if (!syntacticallyValid) return { namespaceId, selection: null };

  const selection = {
    kind: kind as "metric" | "derived_metric",
    definitionId: selected[0]!,
  };
  if (definitions && !definitions.some((source) =>
    source.kind === selection.kind && source.definitionId === selection.definitionId)) {
    return { namespaceId, selection: null };
  }
  return { namespaceId, selection };
}


export type BrowserQueryState = {
  /**
   * The scope every request in this state is answered from. Changing it
   * invalidates the source, its versions, its labels, and any result already
   * on screen, so `selectNamespace` is the only sanctioned way to move.
   */
  namespaceId: string;
  sourceKind: "metric" | "derived_metric";
  definitionId: string;
  versionMode: "current" | "number" | "all";
  versionNumber: string;
  fromLocal: string;
  toLocal: string;
  bucketSeconds: string;
  aggregation: Aggregation["kind"];
  percentiles: string;
  groupBy: string[];
  filters: BrowserFilterDraft[];
};

export type BrowserTableRow = {
  key: string;
  chartSeriesKey: string;
  version: number;
  labels: string;
  labelsMap?: Record<string, string>;
  bucket: string;
  measurement: string;
  value: number;
};

/**
 * The chart's wire shape: one row per bucket, one numeric column per series.
 * Recharts consumes rows, not lines, so nothing here knows about pixels.
 */
export type BrowserChartData = {
  series: string[];
  points: Array<{ bucket: string } & Record<string, number>>;
};

/**
 * Preserve meaningful measurement precision without exposing binary Float64
 * artifacts such as 1359.3999999999999 in operator-facing tables.
 */
export function formatMeasurementValue(value: number): string {
  return value.toLocaleString(undefined, { maximumSignificantDigits: 12 });
}

// The discovery catalog, restated for the browser. `lib/query/metadata.ts` is
// server-only, so these mirror its wire shapes rather than importing them.
export type VersionQueryMetadata = {
  sourceVersionId: string;
  version: number;
  valueType: "numeric" | "string";
  granularitySeconds: number;
  labels: QueryLabelDeclaration[];
};

export type BrowserDependencyIssue = {
  slot: number;
  alias: string;
  issue: "unavailable" | "deleted" | "disabled" | "superseded";
  unavailableReason?: string;
};

export type BrowserMetricSource = {
  kind: "metric";
  definitionId: string;
  name: string;
  description: string | null;
  currentVersion: number;
  versions: VersionQueryMetadata[];
};

export type BrowserDerivedSource = {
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
  dependencyIssues: BrowserDependencyIssue[];
};

export type BrowserSource = BrowserMetricSource | BrowserDerivedSource;

export type HistoryQueryShape =
  | { compatible: true; valueType: "numeric" | "string"; granularitySeconds: number; labels: { name: string }[] }
  | { compatible: false; reason: string };

/**
 * What the builder may offer for the current selection. A derived source has
 * no aggregation choice and no value type: its aggregates belong to its
 * published version, and offering chips here would imply an authority the
 * caller does not have.
 */
export type BrowserBuilderShape =
  | { kind: "metric"; valueType: "numeric" | "string"; granularitySeconds: number; labels: { name: string }[] }
  | {
      kind: "derived_metric";
      granularitySeconds: number;
      labels: { name: string }[];
      status: BrowserDerivedSource["status"];
      outputUnit: string | null;
      formulaSummary: string;
      dependencyIssues: BrowserDependencyIssue[];
    };

function greatestCommonDivisor(left: number, right: number): number {
  while (right) [left, right] = [right, left % right];
  return left;
}

export function deriveHistoryQueryShape(versions: VersionQueryMetadata[]): HistoryQueryShape {
  if (!versions.length) return { compatible: false, reason: "No historical versions are available." };
  const valueType = versions[0]!.valueType;
  if (versions.some((version) => version.valueType !== valueType)) {
    return { compatible: false, reason: "History contains both numeric and string versions." };
  }
  const labelNames = versions[0]!.labels.map(({ name }) => name).sort();
  if (versions.some((version) => JSON.stringify(version.labels.map(({ name }) => name).sort()) !== JSON.stringify(labelNames))) {
    return { compatible: false, reason: "History contains incompatible label declarations." };
  }
  const granularitySeconds = versions.reduce((bucket, version) => {
    const divisor = greatestCommonDivisor(bucket, version.granularitySeconds);
    return (bucket / divisor) * version.granularitySeconds;
  }, 1);
  if (!Number.isSafeInteger(granularitySeconds)) {
    return { compatible: false, reason: "History has no safe shared output bucket." };
  }
  const declarations = new Map(versions[0]!.labels.map((label) => [label.name, label]));
  return {
    compatible: true,
    valueType,
    granularitySeconds,
    labels: labelNames.map((name) => declarations.get(name)!),
  };
}

export function localDateTime(date: Date): string {
  const offset = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 16);
}

function currentMetricVersion(source: BrowserMetricSource): VersionQueryMetadata | undefined {
  return source.versions.find(({ version }) => version === source.currentVersion);
}

/** The builder defaults one source implies: bucket, aggregation, grouping. */
export function defaultsForSource(source: BrowserSource): Partial<BrowserQueryState> {
  if (source.kind === "derived_metric") {
    return {
      sourceKind: "derived_metric",
      definitionId: source.definitionId,
      versionMode: "current",
      versionNumber: String(source.currentVersion),
      bucketSeconds: String(source.minimumGranularitySeconds),
      groupBy: source.dimensions.map(({ name }) => name),
      filters: [],
    };
  }
  const version = currentMetricVersion(source);
  return {
    sourceKind: "metric",
    definitionId: source.definitionId,
    versionMode: "current",
    versionNumber: String(version?.version ?? source.currentVersion),
    bucketSeconds: String(version?.granularitySeconds ?? 30),
    aggregation: version?.valueType === "string" ? "approx_distinct" : "sum",
    groupBy: version?.labels.map(({ name }) => name) ?? [],
    filters: [],
  };
}

/**
 * The namespace a new query starts in: the row the server marked default, or
 * the first one it returned. Never a literal UUID — the marker is the only
 * thing that survives a redeploy or a differently seeded database.
 */
export function defaultNamespaceId(namespaces: readonly BrowserNamespace[]): string {
  return (namespaces.find(({ isDefault }) => isDefault) ?? namespaces[0])?.id ?? "";
}

/**
 * One picker offers both catalogs, so an entry names its kind before its name:
 * two namespaced catalogs make same-name collisions across kinds ordinary, and
 * a reader has to be able to tell them apart before reading the name.
 */
export function sourceOptionLabel(source: BrowserSource): string {
  return `${source.kind === "derived_metric" ? "equation" : "metric"} · ${source.name}`;
}

/**
 * Total order over a combined catalog: name, then kind, then UUID. Names are no
 * longer unique across kinds within a namespace, so the last two keys are what
 * make the list stable rather than decorative.
 */
export function sortBrowserSources<
  T extends Pick<BrowserSource, "definitionId" | "kind" | "name">,
>(sources: readonly T[]): T[] {
  return [...sources].sort((left, right) =>
    left.name.toLowerCase().localeCompare(right.name.toLowerCase()) ||
    left.kind.localeCompare(right.kind) ||
    left.definitionId.localeCompare(right.definitionId));
}

/**
 * A blank query in one namespace. Sources are usually empty here: the catalog
 * is fetched *after* the namespace is known, and `seedSource` fills the
 * selection in once it arrives.
 */
export function initialBrowserQuery(
  namespaces: readonly BrowserNamespace[],
  sources: readonly BrowserSource[] = [],
  now = new Date(),
): BrowserQueryState {
  const base: BrowserQueryState = {
    namespaceId: defaultNamespaceId(namespaces),
    sourceKind: "metric",
    definitionId: "",
    versionMode: "current",
    versionNumber: "1",
    fromLocal: localDateTime(new Date(now.getTime() - 60 * 60_000)),
    toLocal: localDateTime(now),
    bucketSeconds: "30",
    aggregation: "sum",
    percentiles: "0.5, 0.99, 0.999",
    groupBy: [],
    filters: [],
  };
  return seedSource(base, sources);
}

/**
 * Adopt the first source of a freshly loaded catalog, leaving an already valid
 * selection alone. A selection that the active namespace does not offer is
 * dropped rather than carried: it belongs to a scope this state has left.
 */
export function seedSource(state: BrowserQueryState, sources: readonly BrowserSource[]): BrowserQueryState {
  const ordered = sortBrowserSources(sources);
  if (ordered.some(({ definitionId }) => definitionId === state.definitionId)) return state;
  const selected = ordered[0];
  return selected ? { ...state, ...defaultsForSource(selected) } : { ...state, definitionId: "" };
}

/**
 * Move to another namespace. Everything downstream of the scope goes: the
 * source, its version, its labels, and its filters were all named inside the
 * namespace being left. The resulting state has no `definitionId`, which is
 * also the caller's cue to discard any result still on screen — a chart from
 * the old scope under the new scope's name is the one outcome worth preventing.
 * The time window survives, because a wall-clock range means the same thing
 * everywhere.
 */
export function selectNamespace(state: BrowserQueryState, namespaceId: string): BrowserQueryState {
  if (namespaceId === state.namespaceId) return state;
  return {
    ...state,
    namespaceId,
    sourceKind: "metric",
    definitionId: "",
    versionMode: "current",
    versionNumber: "1",
    bucketSeconds: "30",
    aggregation: "sum",
    groupBy: [],
    filters: [],
  };
}

/**
 * The dimensions, bucket, and (for a base metric) value type the builder is
 * currently offering. `undefined` means the selection cannot be built at all.
 */
export function builderShape(state: BrowserQueryState, sources: BrowserSource[]): BrowserBuilderShape | undefined {
  const source = sources.find(({ definitionId }) => definitionId === state.definitionId);
  if (!source) return undefined;
  if (source.kind === "derived_metric") {
    return {
      kind: "derived_metric",
      granularitySeconds: source.minimumGranularitySeconds,
      labels: source.dimensions.map(({ name }) => ({ name })),
      status: source.status,
      outputUnit: source.outputUnit,
      formulaSummary: source.formulaSummary,
      dependencyIssues: source.dependencyIssues,
    };
  }
  const shape = state.versionMode === "all"
    ? deriveHistoryQueryShape(source.versions)
    : state.versionMode === "number"
      ? source.versions.find(({ version }) => version === Number(state.versionNumber))
      : currentMetricVersion(source);
  if (!shape) return undefined;
  if ("compatible" in shape) {
    return shape.compatible
      ? { kind: "metric", valueType: shape.valueType, granularitySeconds: shape.granularitySeconds, labels: shape.labels }
      : undefined;
  }
  return { kind: "metric", valueType: shape.valueType, granularitySeconds: shape.granularitySeconds, labels: shape.labels };
}

/** Why the current selection cannot be run, in the operator's words. */
export function builderError(state: BrowserQueryState, sources: BrowserSource[]): string | null {
  const source = sources.find(({ definitionId }) => definitionId === state.definitionId);
  if (!source || source.kind !== "metric" || state.versionMode !== "all") return null;
  const history = deriveHistoryQueryShape(source.versions);
  return history.compatible ? null : history.reason;
}

function versionSelection(state: BrowserQueryState): VersionSelection {
  if (state.versionMode === "number") return { mode: "number", number: Number(state.versionNumber) };
  return { mode: state.versionMode };
}

export function buildBrowserQuery(state: BrowserQueryState): QueryRequest {
  const shared = {
    namespaceId: state.namespaceId,
    from: new Date(state.fromLocal).toISOString(),
    to: new Date(state.toLocal).toISOString(),
    bucketSeconds: Number(state.bucketSeconds),
    groupBy: state.groupBy,
    filters: state.filters
      .map(({ label, op, values }) => ({ label, op, values: [...new Set(values.split(",").map((value) => value.trim()).filter(Boolean))] }))
      .filter(({ values }) => values.length > 0),
    seriesLimit: 100,
    pointLimit: 50_000,
    excludeInProgress: false,
  };
  if (state.sourceKind === "derived_metric") {
    // A derived source carries no caller aggregation and no `all` history; the
    // API rejects both, so the builder never offers them.
    const version = state.versionMode === "number"
      ? ({ mode: "number", number: Number(state.versionNumber) } as const)
      : ({ mode: "current" } as const);
    return { source: { kind: "derived_metric", definitionId: state.definitionId, version }, ...shared };
  }
  const aggregation: Aggregation = state.aggregation === "percentiles"
    ? { kind: "percentiles", values: state.percentiles.split(",").map(Number).filter((value) => Number.isFinite(value)) }
    : { kind: state.aggregation as Exclude<Aggregation["kind"], "percentiles"> };
  return {
    source: { kind: "metric", definitionId: state.definitionId, version: versionSelection(state), aggregation },
    ...shared,
  };
}

/** The operator-facing name of one measurement. */
export function seriesDisplayName({
  sourceKind,
  sourceName,
  measurement,
  labels,
}: {
  sourceKind: "metric" | "derived_metric";
  sourceName: string;
  measurement: string;
  labels: Record<string, string>;
}): string {
  const dimensions = Object.entries(labels)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}=${value}`)
    .join(", ");
  const suffix = dimensions || "global";
  return sourceKind === "metric"
    ? `${measurement} · ${suffix}`
    : `${sourceName} · ${suffix}`;
}

export function measurementLabel(measurement: Measurement): string {
  if (measurement.kind === "derived") return "equation";
  if (measurement.kind === "percentile") return `p${measurement.level * 100}`;
  return measurement.aggregation.replace("_", " ");
}

function measurementKey(measurement: Measurement): string {
  if (measurement.kind === "derived") return "derived";
  return measurement.kind === "percentile" ? `p:${measurement.level}` : `a:${measurement.aggregation}`;
}

export function queryTableRows(response: QueryResponse): BrowserTableRow[] {
  return response.series.flatMap((series, seriesIndex) => {
    const labels = Object.entries(series.labels).map(([key, value]) => `${key}=${value}`).join(", ") || "All labels";
    const measurement = measurementLabel(series.measurement);
    const chartSeriesKey = `${series.sourceVersionId}:${JSON.stringify(series.labels)}:${measurementKey(series.measurement)}`;
    return series.points.map((point, pointIndex) => ({
      key: `${seriesIndex}:${pointIndex}`,
      chartSeriesKey,
      version: series.version,
      labels,
      labelsMap: series.labels,
      bucket: point.bucket,
      measurement,
      value: point.value,
    }));
  });
}

/**
 * Pivots table rows into chart rows, bucket-ascending.
 *
 * A series with no value in a bucket is *absent* from that point rather than
 * zero: Recharts breaks the line across an undefined key, which is the honest
 * rendering of "this series reported nothing here".
 */
export function queryChartData(rows: BrowserTableRow[]): BrowserChartData {
  const series: string[] = [];
  const seen = new Set<string>();
  const buckets = new Map<string, Record<string, number>>();
  for (const { chartSeriesKey, bucket, value } of rows) {
    if (!seen.has(chartSeriesKey)) {
      seen.add(chartSeriesKey);
      series.push(chartSeriesKey);
    }
    const point = buckets.get(bucket) ?? {};
    point[chartSeriesKey] = value;
    buckets.set(bucket, point);
  }
  const points = [...buckets]
    .sort(([left], [right]) => Date.parse(left) - Date.parse(right))
    .map(([bucket, values]) => Object.assign({ bucket }, values));
  return { series, points };
}
