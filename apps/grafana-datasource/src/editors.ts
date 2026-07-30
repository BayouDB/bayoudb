import React from "react";

import type { BayouDataSource } from "./datasource";
import { DEFAULT_PERCENTILES, targetAggregations } from "./contract";
import type {
  BayouAggregation,
  BayouDefinitionMetadata,
  BayouFilter,
  BayouMetricVersionMetadata,
  BayouOptions,
  BayouQuery,
  BayouSecureOptions,
  BayouVersion,
} from "./types";

type QueryEditorProps = {
  query: BayouQuery;
  datasource: Pick<BayouDataSource, "getQueryDefinitions" | "getLabelValues">;
  range?: { from: { toDate(): Date }; to: { toDate(): Date } };
  onChange(query: BayouQuery): void;
  onRunQuery(): void;
};
/** Browsing state for the metric explorer, owned by the stateful wrapper so the form stays a pure render. */
export type ExplorerState = { open: boolean; search: string };
type QueryEditorFormProps = {
  query: BayouQuery;
  definitions: BayouDefinitionMetadata[];
  loading: boolean;
  error: string | null;
  labelValues: ReadonlyMap<string, string[]>;
  loadingLabels: ReadonlySet<string>;
  explorer: ExplorerState;
  onPatch(changes: Partial<BayouQuery>): void;
  onLoadLabelValues(label: string): void;
  onExplorer(changes: Partial<ExplorerState>): void;
};
type ConfigEditorProps = {
  options: { jsonData: BayouOptions; secureJsonData?: BayouSecureOptions; secureJsonFields?: { queryKey?: boolean } };
  onOptionsChange(options: ConfigEditorProps["options"]): void;
};
type InputEvent = { target: { value: string } };
type SelectOption = { value: string; label: string; disabled?: boolean };
type Style = Record<string, string | number | undefined>;

const h = React.createElement;
const NUMERIC_FUNCTIONS: SelectOption[] = [
  { value: "sum", label: "sum()" },
  { value: "avg", label: "avg()" },
  { value: "min", label: "min()" },
  { value: "max", label: "max()" },
  { value: "count", label: "count()" },
  { value: "percentiles", label: "percentiles()" },
];
const STRING_FUNCTIONS: SelectOption[] = [{ value: "approx_distinct", label: "approx_distinct()" }];
const PERCENTILES = [0.5, 0.75, 0.9, 0.95, 0.99, 0.999] as const;
// The editor authors values by picking discovered ones, so it never offers
// `not_like`: a discovered literal containing `%` or `_` would silently widen
// into a wildcard. Pattern filters remain available through the Query API.
const FILTER_OPERATORS: SelectOption[] = [
  { value: "in", label: "in" },
  { value: "not_in", label: "not in" },
];
const COMMON_ROLLUPS = [10, 30, 60, 300, 900, 3_600, 21_600, 86_400, 604_800, 2_678_400];
const MAX_ROLLUP_SECONDS = 31 * 24 * 60 * 60;
const EXPLORER_OPTION = "\u0000explorer";

const ACCENT = "#ff7849";
const BORDER = "var(--border-weak, rgba(170,170,190,.24))";
const SURFACE = "var(--background-secondary, rgba(170,170,190,.07))";
const STYLES: Record<string, Style> = {
  root: { display: "grid", fontSize: 12, gap: 6 },
  row: { alignItems: "center", display: "flex", flexWrap: "wrap", gap: 6, minWidth: 0 },
  rowLabel: { flex: "0 0 auto", fontSize: 11, fontWeight: 600, letterSpacing: ".03em", opacity: 0.6, textTransform: "uppercase", width: 62 },
  group: { alignItems: "stretch", border: `1px solid ${BORDER}`, borderRadius: 3, display: "flex", minWidth: 0, overflow: "hidden" },
  groupLabel: { background: SURFACE, borderRight: `1px solid ${BORDER}`, fontSize: 11, lineHeight: "26px", opacity: 0.72, padding: "0 7px", whiteSpace: "nowrap" },
  groupSelect: { background: "transparent", border: "none", color: "inherit", fontSize: 12, height: 26, maxWidth: 280, padding: "0 4px" },
  chip: { background: "transparent", border: `1px solid ${BORDER}`, borderRadius: 3, color: "inherit", cursor: "pointer", fontFamily: "monospace", fontSize: 12, height: 26, padding: "0 8px" },
  chipOn: { background: "rgba(255,120,73,.18)", border: `1px solid ${ACCENT}`, borderRadius: 3, color: "inherit", cursor: "pointer", fontFamily: "monospace", fontSize: 12, height: 26, padding: "0 8px" },
  chipOff: { background: "transparent", border: `1px dashed ${BORDER}`, borderRadius: 3, color: "inherit", cursor: "pointer", fontFamily: "monospace", fontSize: 11, height: 26, opacity: 0.75, padding: "0 8px" },
  divider: { alignSelf: "stretch", borderLeft: `1px solid ${BORDER}`, margin: "2px 3px" },
  filterRow: { alignItems: "center", display: "flex", flexWrap: "wrap", gap: 6, minWidth: 0, paddingLeft: 68 },
  picker: { background: "transparent", border: `1px dashed ${BORDER}`, borderRadius: 3, color: "inherit", fontSize: 11, height: 26, padding: "0 4px", width: "auto" },
  select: { background: "var(--background-primary, rgba(17,18,24,.6))", border: `1px solid ${BORDER}`, borderRadius: 3, color: "inherit", fontSize: 12, height: 26, minWidth: 0, padding: "0 4px", width: "100%" },
  remove: { background: "transparent", border: `1px solid ${BORDER}`, borderRadius: 3, color: "inherit", cursor: "pointer", height: 26, lineHeight: "24px", opacity: 0.7, padding: 0, width: 26 },
  expression: { background: SURFACE, border: `1px solid ${BORDER}`, borderRadius: 3, fontFamily: "monospace", fontSize: 12, margin: 0, overflowX: "auto", padding: "5px 8px", whiteSpace: "nowrap" },
  warning: { background: "rgba(255,120,73,.1)", borderLeft: `3px solid ${ACCENT}`, fontSize: 12, margin: 0, padding: "6px 9px" },
  muted: { fontSize: 11, margin: 0, opacity: 0.55 },
  overlay: { alignItems: "flex-start", background: "rgba(0,0,0,.6)", display: "flex", inset: 0, justifyContent: "center", padding: "7vh 16px", position: "fixed", zIndex: 1050 },
  modal: {
    background: "var(--background-primary, #16171d)", border: `1px solid ${BORDER}`, borderRadius: 6, boxShadow: "0 12px 40px rgba(0,0,0,.5)",
    display: "flex", flexDirection: "column", maxHeight: "72vh", overflow: "hidden", width: "min(760px,100%)",
  },
  modalHead: { alignItems: "center", borderBottom: `1px solid ${BORDER}`, display: "flex", gap: 10, justifyContent: "space-between", padding: "10px 12px" },
  modalTitle: { fontSize: 14, fontWeight: 600, margin: 0 },
  modalSearch: { borderBottom: `1px solid ${BORDER}`, display: "grid", gap: 4, padding: "8px 12px" },
  input: { background: "var(--background-primary, rgba(17,18,24,.6))", border: `1px solid ${BORDER}`, borderRadius: 3, color: "inherit", fontSize: 13, height: 30, padding: "0 8px", width: "100%" },
  list: { display: "grid", gap: 2, overflowY: "auto", padding: 6 },
  item: { background: "transparent", border: "1px solid transparent", borderRadius: 3, color: "inherit", cursor: "pointer", display: "grid", gap: 2, padding: "7px 9px", textAlign: "left", width: "100%" },
  itemOn: { background: "rgba(255,120,73,.14)", border: `1px solid ${ACCENT}`, borderRadius: 3, color: "inherit", cursor: "pointer", display: "grid", gap: 2, padding: "7px 9px", textAlign: "left", width: "100%" },
  itemName: { fontSize: 13, fontWeight: 600 },
  itemDescription: { fontSize: 12, opacity: 0.7 },
  itemMeta: { fontFamily: "monospace", fontSize: 11, opacity: 0.55 },
  close: { background: "transparent", border: `1px solid ${BORDER}`, borderRadius: 3, color: "inherit", cursor: "pointer", fontSize: 12, height: 26, padding: "0 9px" },
  config: { display: "grid", gap: 16, maxWidth: 720 },
  field: { display: "grid", gap: 6, minWidth: 0 },
  fieldLabel: { fontSize: 12, fontWeight: 650, opacity: 0.72 },
};

function defaultAggregations(valueType: "numeric" | "string"): BayouAggregation[] {
  return [valueType === "string" ? { kind: "approx_distinct" } : { kind: "sum" }];
}

function greatestCommonDivisor(left: number, right: number): number {
  let a = left;
  let b = right;
  while (b !== 0) [a, b] = [b, a % b];
  return a;
}

function compatibleGranularity(versions: BayouMetricVersionMetadata[]): number {
  return versions.reduce((result, version) => {
    const divisor = greatestCommonDivisor(result, version.granularitySeconds);
    return (result / divisor) * version.granularitySeconds;
  }, 1);
}

function formatDuration(seconds: number): string {
  if (seconds % 86_400 === 0) return `${seconds / 86_400}d`;
  if (seconds % 3_600 === 0) return `${seconds / 3_600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}m`;
  return `${seconds}s`;
}

function selectedVersions(definition: BayouDefinitionMetadata | undefined, version: BayouVersion): BayouMetricVersionMetadata[] {
  if (!definition) return [];
  if (version.mode === "all") return definition.versions;
  const number = version.mode === "number" ? version.number : definition.currentVersion;
  return definition.versions.filter((item) => item.version === number);
}

function versionsAreCompatible(versions: BayouMetricVersionMetadata[]): boolean {
  if (versions.length < 2) return true;
  const valueType = versions[0]!.valueType;
  const labels = new Set(versions[0]!.labels.map(({ name }) => name));
  return versions.every((version) =>
    version.valueType === valueType
    && version.labels.length === labels.size
    && version.labels.every(({ name }) => labels.has(name)));
}

function rollupOptions(granularitySeconds: number): SelectOption[] {
  const values = Array.from(new Set([
    granularitySeconds,
    granularitySeconds * 2,
    granularitySeconds * 5,
    granularitySeconds * 10,
    ...COMMON_ROLLUPS,
  ])).filter((seconds) => seconds <= MAX_ROLLUP_SECONDS && seconds >= granularitySeconds && seconds % granularitySeconds === 0)
    .sort((left, right) => left - right);
  return values.map((seconds) => ({ value: String(seconds), label: formatDuration(seconds) }));
}

/** Keeps legends stable by charting functions in menu order rather than click order. */
function orderedAggregations(aggregations: BayouAggregation[], options: SelectOption[]): BayouAggregation[] {
  return options
    .map(({ value }) => aggregations.find((aggregation) => aggregation.kind === value))
    .filter((aggregation): aggregation is BayouAggregation => aggregation !== undefined);
}

function InlineSelect({ label, value, options, disabled, title, ariaLabel, onChange }: {
  label: string;
  value: string;
  options: SelectOption[];
  disabled?: boolean;
  title?: string;
  ariaLabel?: string;
  onChange(value: string): void;
}) {
  return h("div", { style: disabled ? { ...STYLES.group, opacity: 0.55 } : STYLES.group, title },
    h("span", { style: STYLES.groupLabel }, label),
    h("select", {
      style: STYLES.groupSelect,
      value,
      disabled,
      "aria-label": ariaLabel ?? label,
      onChange: (event: InputEvent) => onChange(event.target.value),
    }, options.map((option) => h("option", { key: option.value, value: option.value, disabled: option.disabled }, option.label))),
  );
}

function MetricExplorer({ definitions, selectedId, search, onSearch, onSelect, onClose }: {
  definitions: BayouDefinitionMetadata[];
  selectedId: string;
  search: string;
  onSearch(search: string): void;
  onSelect(definitionId: string): void;
  onClose(): void;
}) {
  const needle = search.trim().toLowerCase();
  const matches = needle
    ? definitions.filter((definition) =>
      definition.name.toLowerCase().includes(needle) || (definition.description ?? "").toLowerCase().includes(needle))
    : definitions;
  return h("div", {
    style: STYLES.overlay,
    role: "dialog",
    "aria-modal": true,
    "aria-label": "Metric explorer",
    onClick: onClose,
  }, h("div", {
    style: STYLES.modal,
    onClick: (event: { stopPropagation(): void }) => event.stopPropagation(),
    onKeyDown: (event: { key: string }) => { if (event.key === "Escape") onClose(); },
  },
    h("div", { style: STYLES.modalHead },
      h("h3", { style: STYLES.modalTitle }, "Metric explorer"),
      h("button", { type: "button", style: STYLES.close, onClick: onClose }, "Close"),
    ),
    h("div", { style: STYLES.modalSearch },
      h("input", {
        style: STYLES.input,
        type: "search",
        value: search,
        autoFocus: true,
        placeholder: "Search metrics by name or description",
        "aria-label": "Search metrics",
        onChange: (event: InputEvent) => onSearch(event.target.value),
      }),
      h("p", { style: STYLES.muted }, `${matches.length} of ${definitions.length} metrics`),
    ),
    h("div", { style: STYLES.list },
      matches.length === 0 ? h("p", { style: STYLES.muted }, "No metric matches this search.") : null,
      ...matches.map((definition) => {
        const current = definition.versions.find((item) => item.version === definition.currentVersion);
        const labels = current?.labels.map(({ name }) => name) ?? [];
        return h("button", {
          key: definition.definitionId,
          type: "button",
          style: definition.definitionId === selectedId ? STYLES.itemOn : STYLES.item,
          onClick: () => onSelect(definition.definitionId),
        },
          h("span", { style: STYLES.itemName }, definition.name),
          definition.description ? h("span", { style: STYLES.itemDescription }, definition.description) : null,
          h("span", { style: STYLES.itemMeta },
            `v${definition.currentVersion} · ${current?.valueType ?? "unknown"} · ${current ? formatDuration(current.granularitySeconds) : "?"} · ${labels.length ? labels.join(" ") : "no labels"}`),
        );
      }),
    ),
  ));
}

export function QueryEditorForm({
  query,
  definitions,
  loading,
  error,
  labelValues,
  loadingLabels,
  explorer,
  onPatch,
  onLoadLabelValues,
  onExplorer,
}: QueryEditorFormProps) {
  const definition = definitions.find((item) => item.definitionId === query.definitionId);
  const version = query.version ?? { mode: "current" as const };
  const versions = selectedVersions(definition, version);
  const metadataCompatible = versionsAreCompatible(versions);
  const metadata = versions[0];
  const labels = metadataCompatible ? (metadata?.labels ?? []) : [];
  const granularitySeconds = compatibleGranularity(versions);
  const functionOptions = metadata?.valueType === "string" ? STRING_FUNCTIONS : NUMERIC_FUNCTIONS;
  const aggregations = targetAggregations(query);
  const percentiles = aggregations.find((item) => item.kind === "percentiles");
  const selectedPercentiles = percentiles?.kind === "percentiles" ? percentiles.values : DEFAULT_PERCENTILES;
  const definitionOptions: SelectOption[] = [
    { value: "", label: loading ? "Discovering definitions…" : "Choose a metric definition", disabled: true },
    ...definitions.map((item) => ({ value: item.definitionId, label: item.name })),
  ];
  if (query.definitionId && !definition) {
    definitionOptions.push({ value: query.definitionId, label: "Saved definition is unavailable", disabled: true });
  }
  definitionOptions.push({ value: EXPLORER_OPTION, label: "⌕ Metric explorer…" });
  const allCompatible = definition ? versionsAreCompatible(definition.versions) : true;
  const versionOptions: SelectOption[] = definition ? [
    { value: "current", label: `Current · v${definition.currentVersion}` },
    ...definition.versions.map((item) => ({ value: `v:${item.version}`, label: `Version ${item.version}` })),
    { value: "all", label: "All compatible history", disabled: !allCompatible },
  ] : [{ value: "current", label: "Current", disabled: true }];
  const versionValue = version.mode === "number" ? `v:${version.number}` : version.mode;
  const availableFunctions = functionOptions.filter(({ value }) => !aggregations.some((item) => item.kind === value));
  const availableGroupLabels = labels.filter(({ name }) => !(query.groupBy ?? []).includes(name));
  const rollups = granularitySeconds > 0 ? rollupOptions(granularitySeconds) : [];
  const rollupNeedsSelection = version.mode === "all" && new Set(versions.map((item) => item.granularitySeconds)).size > 1;
  const rollupValue = query.bucketSeconds === undefined ? "" : String(query.bucketSeconds);
  const filters = query.filters ?? [];
  const filtersUsable = labels.length > 0 && metadataCompatible;
  const incompleteFilters = filters.filter((filter) => filter.values.length === 0).length;
  const charted = aggregations.flatMap((item) =>
    item.kind === "percentiles" ? item.values.map((value) => `p${value * 100}`) : [item.kind]);
  const complete = filters.filter((filter) => filter.values.length > 0);
  const expression = [
    charted.join(", ") || "sum",
    definition ? `"${definition.name}"` : "«choose a metric»",
    version.mode === "all" ? "all versions" : `v${version.mode === "number" ? version.number : definition?.currentVersion ?? "?"}`,
    (query.groupBy ?? []).length ? `by (${query.groupBy!.join(", ")})` : "",
    complete.length
      ? `{${complete
        .map((filter) => `${filter.label} ${FILTER_OPERATORS.find(({ value }) => value === filter.op)?.label ?? filter.op} (${filter.values.map((value) => `"${value}"`).join(", ")})`)
        .join(", ")}}`
      : "",
    `every ${formatDuration(query.bucketSeconds ?? granularitySeconds)}`,
  ].filter(Boolean).join(" ");

  function changeDefinition(definitionId: string) {
    const nextDefinition = definitions.find((item) => item.definitionId === definitionId);
    const current = nextDefinition?.versions.find((item) => item.version === nextDefinition.currentVersion);
    if (!nextDefinition || !current) return;
    onPatch({
      definitionId,
      version: { mode: "current" },
      aggregations: defaultAggregations(current.valueType),
      bucketSeconds: undefined,
      groupBy: [],
      filters: [],
    });
  }

  function changeVersion(value: string) {
    if (!definition) return;
    const nextVersion: BayouVersion = value === "all"
      ? { mode: "all" }
      : value === "current"
        ? { mode: "current" }
        : { mode: "number", number: Number(value.slice(2)) };
    const nextVersions = selectedVersions(definition, nextVersion);
    const nextMetadata = nextVersions[0];
    if (!nextMetadata || !versionsAreCompatible(nextVersions)) return;
    const nextLabels = new Set(nextMetadata.labels.map(({ name }) => name));
    const differentGranularities = new Set(nextVersions.map((item) => item.granularitySeconds)).size > 1;
    const supported = nextMetadata.valueType === "string" ? STRING_FUNCTIONS : NUMERIC_FUNCTIONS;
    const kept = aggregations.filter((item) => supported.some(({ value: kind }) => kind === item.kind));
    onPatch({
      version: nextVersion,
      aggregations: kept.length ? kept : defaultAggregations(nextMetadata.valueType),
      bucketSeconds: nextVersion.mode === "all" && differentGranularities ? compatibleGranularity(nextVersions) : undefined,
      groupBy: (query.groupBy ?? []).filter((label) => nextLabels.has(label)),
      filters: filters.filter((filter) => nextLabels.has(filter.label)),
    });
  }

  function addFunction(kind: string) {
    if (!kind || aggregations.some((item) => item.kind === kind)) return;
    const added: BayouAggregation = kind === "percentiles"
      ? { kind, values: [...DEFAULT_PERCENTILES] }
      : { kind } as BayouAggregation;
    onPatch({ aggregations: orderedAggregations([...aggregations, added], functionOptions) });
  }

  function changeFilter(index: number, changes: Partial<BayouFilter>) {
    onPatch({ filters: filters.map((filter, itemIndex) => itemIndex === index ? { ...filter, ...changes } : filter) });
  }

  return h("div", { style: STYLES.root },
    error ? h("p", { style: STYLES.warning, role: "status" }, error) : null,
    !metadataCompatible ? h("p", { style: STYLES.warning }, "The selected historical versions use incompatible value types or labels. Choose a specific version.") : null,
    h("div", { style: STYLES.row },
      h(InlineSelect, {
        label: "Metric",
        value: query.definitionId ?? "",
        options: definitionOptions,
        disabled: loading || definitions.length === 0,
        onChange: (value: string) => value === EXPLORER_OPTION ? onExplorer({ open: true, search: "" }) : changeDefinition(value),
      }),
      h(InlineSelect, { label: "Version", value: versionValue, options: versionOptions, disabled: !definition, onChange: changeVersion }),
      h(InlineSelect, {
        label: "Rollup",
        value: rollupValue,
        options: [
          { value: "", label: rollupNeedsSelection ? "Choose a compatible rollup" : "Stored resolution", disabled: rollupNeedsSelection },
          ...rollups,
        ],
        disabled: !metadata || !metadataCompatible,
        onChange: (value: string) => onPatch({ bucketSeconds: value ? Number(value) : undefined }),
      }),
    ),
    h("div", { style: STYLES.row },
      h("span", { style: STYLES.rowLabel }, "Functions"),
      ...aggregations.map((aggregation) => {
        const option = functionOptions.find(({ value }) => value === aggregation.kind);
        const last = aggregations.length === 1;
        return h("button", {
          key: aggregation.kind,
          type: "button",
          style: last ? { ...STYLES.chipOn, cursor: "default", opacity: 0.8 } : STYLES.chipOn,
          disabled: last,
          title: last ? "At least one function must stay selected" : `Remove ${aggregation.kind}`,
          onClick: () => onPatch({ aggregations: aggregations.filter((item) => item.kind !== aggregation.kind) }),
        }, `${option?.label ?? aggregation.kind} ${last ? "" : "×"}`.trim());
      }),
      availableFunctions.length ? h("select", {
        style: STYLES.picker,
        value: "",
        disabled: !metadata || !metadataCompatible,
        "aria-label": "Add function",
        onChange: (event: InputEvent) => addFunction(event.target.value),
      }, [
        h("option", { key: "", value: "", disabled: true }, "+ function"),
        ...availableFunctions.map((option) => h("option", { key: option.value, value: option.value }, option.label)),
      ]) : null,
      percentiles ? h("span", { style: STYLES.divider }) : null,
      ...(percentiles ? PERCENTILES.map((percentile) => {
        const selected = selectedPercentiles.includes(percentile);
        return h("button", {
          key: percentile,
          type: "button",
          style: selected ? STYLES.chipOn : STYLES.chipOff,
          "aria-pressed": selected,
          disabled: selected && selectedPercentiles.length === 1,
          onClick: () => onPatch({
            aggregations: aggregations.map((item) => item.kind === "percentiles"
              ? {
                kind: "percentiles",
                values: (selected
                  ? selectedPercentiles.filter((value) => value !== percentile)
                  : [...selectedPercentiles, percentile]).sort((left, right) => left - right),
              }
              : item),
          }),
        }, `p${percentile * 100}`);
      }) : []),
    ),
    h("div", { style: STYLES.row },
      h("span", { style: STYLES.rowLabel }, "Group by"),
      ...(query.groupBy ?? []).map((label) => h("button", {
        key: label,
        type: "button",
        style: STYLES.chipOn,
        title: `Remove ${label} grouping`,
        onClick: () => onPatch({ groupBy: (query.groupBy ?? []).filter((item) => item !== label) }),
      }, `${label} ×`)),
      availableGroupLabels.length ? h("select", {
        style: { ...STYLES.select, width: "auto" },
        value: "",
        onChange: (event: InputEvent) => event.target.value && onPatch({ groupBy: [...(query.groupBy ?? []), event.target.value] }),
        "aria-label": "Add group-by label",
      }, [
        h("option", { key: "", value: "", disabled: true }, "+ label"),
        ...availableGroupLabels.map(({ name }) => h("option", { key: name, value: name }, name)),
      ]) : null,
      labels.length === 0 ? h("span", { style: STYLES.muted }, "Metric declares no labels") : null,
    ),
    h("div", { style: STYLES.row },
      h("span", { style: STYLES.rowLabel }, "Filters"),
      h("button", {
        type: "button",
        style: filtersUsable ? STYLES.chip : { ...STYLES.chip, cursor: "not-allowed", opacity: 0.45 },
        disabled: !filtersUsable,
        title: filtersUsable ? "Filter on a declared label" : "This metric declares no labels to filter on",
        onClick: () => {
          const label = labels[0]?.name;
          if (!label) return;
          onPatch({ filters: [...filters, { label, op: "in", values: [] }] });
          onLoadLabelValues(label);
        },
      }, "+ filter"),
      incompleteFilters ? h("span", { style: STYLES.muted }, `${incompleteFilters} filter${incompleteFilters === 1 ? "" : "s"} without a value ${incompleteFilters === 1 ? "is" : "are"} ignored`) : null,
    ),
    ...filters.map((filter, index) => {
      const discovered = labelValues.get(filter.label) ?? [];
      const available = discovered.filter((value) => !filter.values.includes(value));
      const valuesLoading = loadingLabels.has(filter.label);
      return h("div", { key: `${index}:${filter.label}`, style: STYLES.filterRow },
        h("select", {
          style: { ...STYLES.select, width: "auto" },
          value: filter.label,
          "aria-label": "Filter label",
          onChange: (event: InputEvent) => {
            changeFilter(index, { label: event.target.value, values: [] });
            onLoadLabelValues(event.target.value);
          },
        }, labels.map(({ name }) => h("option", { key: name, value: name }, name))),
        h("select", {
          style: { ...STYLES.select, width: "auto" },
          value: filter.op,
          "aria-label": "Filter operator",
          onChange: (event: InputEvent) => changeFilter(index, { op: event.target.value as BayouFilter["op"] }),
        }, FILTER_OPERATORS.map((option) => h("option", { key: option.value, value: option.value }, option.label))),
        ...filter.values.map((value) => h("button", {
          key: value,
          type: "button",
          style: STYLES.chipOn,
          title: `Remove ${value}`,
          onClick: () => changeFilter(index, { values: filter.values.filter((item) => item !== value) }),
        }, `${value} ×`)),
        h("select", {
          style: STYLES.picker,
          value: "",
          "aria-label": "Add filter value",
          disabled: valuesLoading || available.length === 0,
          onChange: (event: InputEvent) => event.target.value
            && changeFilter(index, { values: [...filter.values, event.target.value].sort((left, right) => left.localeCompare(right)) }),
        }, [
          h("option", { key: "", value: "", disabled: true },
            valuesLoading ? "Discovering values…" : available.length ? "+ value" : discovered.length ? "All values selected" : "No values in range"),
          ...available.map((value) => h("option", { key: value, value }, value)),
        ]),
        h("button", {
          type: "button",
          style: STYLES.remove,
          "aria-label": `Remove ${filter.label} filter`,
          title: `Remove ${filter.label} filter`,
          onClick: () => onPatch({ filters: filters.filter((_, itemIndex) => itemIndex !== index) }),
        }, "×"),
      );
    }),
    h("p", { style: STYLES.expression, "aria-label": "Visual query summary" }, expression),
    explorer.open ? h(MetricExplorer, {
      definitions,
      selectedId: query.definitionId ?? "",
      search: explorer.search,
      onSearch: (search: string) => onExplorer({ search }),
      onSelect: (definitionId: string) => {
        changeDefinition(definitionId);
        onExplorer({ open: false, search: "" });
      },
      onClose: () => onExplorer({ open: false, search: "" }),
    }) : null,
  );
}

export function QueryEditor({ query, datasource, range, onChange, onRunQuery }: QueryEditorProps) {
  const [definitions, setDefinitions] = React.useState<BayouDefinitionMetadata[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [labelValues, setLabelValues] = React.useState<Map<string, string[]>>(new Map());
  const [loadingLabels, setLoadingLabels] = React.useState<Set<string>>(new Set());
  const [explorer, setExplorer] = React.useState<ExplorerState>({ open: false, search: "" });

  React.useEffect(() => {
    let active = true;
    void datasource.getQueryDefinitions()
      .then((items) => {
        if (!active) return;
        setDefinitions(items);
        setError(null);
        const first = items[0];
        const current = first?.versions.find((item) => item.version === first.currentVersion);
        if (!query.definitionId && first && current) {
          onChange({
            ...query,
            definitionId: first.definitionId,
            version: { mode: "current" },
            aggregations: defaultAggregations(current.valueType),
            bucketSeconds: undefined,
            groupBy: [],
            filters: [],
          });
          onRunQuery();
        }
      })
      .catch((reason) => {
        if (active) setError(reason instanceof Error ? reason.message : "Could not discover BayouDB definitions.");
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [datasource]);

  async function loadLabelValues(label: string) {
    if (!query.definitionId || loadingLabels.has(label)) return;
    const definition = definitions.find((item) => item.definitionId === query.definitionId);
    const versions = selectedVersions(definition, query.version ?? { mode: "current" });
    const metadata = versions[0];
    if (!metadata || !versionsAreCompatible(versions)) return;
    setLoadingLabels((current) => new Set(current).add(label));
    const to = range?.to.toDate() ?? new Date();
    const from = range?.from.toDate() ?? new Date(to.getTime() - 60 * 60_000);
    try {
      const values = await datasource.getLabelValues(query, label, metadata.valueType, compatibleGranularity(versions), from, to);
      setLabelValues((current) => new Map(current).set(label, values));
      setError(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : `Could not discover values for ${label}.`);
    } finally {
      setLoadingLabels((current) => {
        const next = new Set(current);
        next.delete(label);
        return next;
      });
    }
  }

  // A value dropdown must arrive populated: a filter row restored from a saved
  // dashboard never receives the focus or click that used to trigger discovery.
  const filterLabels = Array.from(new Set((query.filters ?? []).map((filter) => filter.label))).sort();
  React.useEffect(() => {
    for (const label of filterLabels) {
      if (!labelValues.has(label) && !loadingLabels.has(label)) void loadLabelValues(label);
    }
  }, [filterLabels.join("\u0000"), query.definitionId, JSON.stringify(query.version ?? {}), definitions.length]);

  function patch(changes: Partial<BayouQuery>) {
    if ("definitionId" in changes || "version" in changes) setLabelValues(new Map());
    onChange({ ...query, ...changes });
    onRunQuery();
  }

  return h(QueryEditorForm, {
    query,
    definitions,
    loading,
    error,
    labelValues,
    loadingLabels,
    explorer,
    onPatch: patch,
    onLoadLabelValues: (label: string) => void loadLabelValues(label),
    onExplorer: (changes: Partial<ExplorerState>) => setExplorer((current) => ({ ...current, ...changes })),
  });
}

export function ConfigEditor({ options, onOptionsChange }: ConfigEditorProps) {
  return h("div", { style: STYLES.config },
    h("p", null, "The API origin is administrator-controlled at plugin build time. Metric definitions are discovered automatically after the query credential is configured."),
    h("label", { style: STYLES.field },
      h("span", { style: STYLES.fieldLabel }, options.secureJsonFields?.queryKey ? "Query key (configured; enter to replace)" : "Query key"),
      h("input", {
        style: STYLES.input,
        type: "password",
        value: "",
        placeholder: "byq_…",
        onChange: (event: InputEvent) => onOptionsChange({
          ...options,
          secureJsonData: { ...options.secureJsonData, queryKey: event.target.value },
          secureJsonFields: { ...options.secureJsonFields, queryKey: false },
        }),
      }),
    ),
  );
}
