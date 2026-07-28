import React from "react";

import type { BayouDataSource } from "./datasource";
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
type QueryEditorFormProps = {
  query: BayouQuery;
  definitions: BayouDefinitionMetadata[];
  loading: boolean;
  error: string | null;
  labelValues: ReadonlyMap<string, string[]>;
  loadingLabels: ReadonlySet<string>;
  onPatch(changes: Partial<BayouQuery>): void;
  onLoadLabelValues(label: string): void;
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
const FILTER_OPERATORS: SelectOption[] = [
  { value: "equals", label: "is" },
  { value: "not_equals", label: "is not" },
  { value: "not_like", label: "does not match" },
];
const COMMON_ROLLUPS = [10, 30, 60, 300, 900, 3_600, 21_600, 86_400, 604_800, 2_678_400];
const MAX_ROLLUP_SECONDS = 31 * 24 * 60 * 60;

const STYLES: Record<string, Style> = {
  root: { display: "grid", gap: 14, padding: 12, color: "inherit" },
  summary: {
    alignItems: "center", background: "linear-gradient(110deg, rgba(255,120,73,.14), rgba(169,112,255,.12))",
    border: "1px solid rgba(181,148,255,.28)", borderRadius: 8, display: "flex", flexWrap: "wrap", gap: 8, padding: "10px 12px",
  },
  functionPill: { background: "#ff7849", borderRadius: 999, color: "#1d1110", fontFamily: "monospace", fontWeight: 700, padding: "4px 9px" },
  summaryText: { opacity: 0.82 },
  grid: { display: "grid", gap: 12, gridTemplateColumns: "repeat(auto-fit,minmax(210px,1fr))" },
  field: { display: "grid", gap: 6, minWidth: 0 },
  fieldLabel: { fontSize: 12, fontWeight: 650, opacity: 0.72 },
  control: {
    background: "var(--background-primary, rgba(17,18,24,.68))", border: "1px solid var(--border-medium, rgba(170,170,190,.28))",
    borderRadius: 6, color: "inherit", minHeight: 34, padding: "6px 9px", width: "100%",
  },
  section: { borderTop: "1px solid rgba(170,170,190,.18)", display: "grid", gap: 10, paddingTop: 12 },
  sectionHeading: { alignItems: "center", display: "flex", justifyContent: "space-between", gap: 10 },
  heading: { fontSize: 12, fontWeight: 700, letterSpacing: ".04em", margin: 0, textTransform: "uppercase" },
  chipList: { display: "flex", flexWrap: "wrap", gap: 7 },
  chip: {
    background: "rgba(169,112,255,.14)", border: "1px solid rgba(169,112,255,.42)", borderRadius: 999,
    color: "inherit", fontSize: 12, padding: "5px 9px",
  },
  chipSelected: { background: "rgba(255,120,73,.2)", border: "1px solid #ff7849", color: "inherit", borderRadius: 999, fontSize: 12, padding: "5px 9px" },
  addButton: { background: "transparent", border: "1px solid rgba(169,112,255,.55)", borderRadius: 6, color: "inherit", fontSize: 12, padding: "6px 9px" },
  filterRow: {
    alignItems: "end", background: "rgba(170,170,190,.06)", border: "1px solid rgba(170,170,190,.16)", borderRadius: 8,
    display: "grid", gap: 8, gridTemplateColumns: "minmax(140px,1fr) minmax(130px,.8fr) minmax(160px,1fr) auto", padding: 10,
  },
  removeButton: { background: "transparent", border: "1px solid rgba(255,120,73,.45)", borderRadius: 6, color: "#ff9a78", minHeight: 34, padding: "6px 10px" },
  warning: { background: "rgba(255,120,73,.1)", borderLeft: "3px solid #ff7849", margin: 0, padding: "9px 11px" },
  muted: { fontSize: 12, margin: 0, opacity: 0.62 },
  config: { display: "grid", gap: 16, maxWidth: 720 },
};

function defaultAggregation(valueType: "numeric" | "string"): BayouAggregation {
  return valueType === "string" ? { kind: "approx_distinct" } : { kind: "sum" };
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

function SelectControl({ label, value, options, disabled, onChange }: {
  label: string;
  value: string;
  options: SelectOption[];
  disabled?: boolean;
  onChange(value: string): void;
}) {
  return h("label", { style: STYLES.field },
    h("span", { style: STYLES.fieldLabel }, label),
    h("select", {
      style: STYLES.control,
      value,
      disabled,
      onChange: (event: InputEvent) => onChange(event.target.value),
    }, options.map((option) => h("option", { key: option.value, value: option.value, disabled: option.disabled }, option.label))),
  );
}

export function QueryEditorForm({
  query,
  definitions,
  loading,
  error,
  labelValues,
  loadingLabels,
  onPatch,
  onLoadLabelValues,
}: QueryEditorFormProps) {
  const definition = definitions.find((item) => item.definitionId === query.definitionId);
  const version = query.version ?? { mode: "current" as const };
  const versions = selectedVersions(definition, version);
  const metadataCompatible = versionsAreCompatible(versions);
  const metadata = versions[0];
  const labels = metadataCompatible ? (metadata?.labels ?? []) : [];
  const granularitySeconds = compatibleGranularity(versions);
  const aggregationOptions = metadata?.valueType === "string" ? STRING_FUNCTIONS : NUMERIC_FUNCTIONS;
  const aggregation = query.aggregation ?? (metadata ? defaultAggregation(metadata.valueType) : { kind: "sum" as const });
  const selectedPercentiles = aggregation.kind === "percentiles" ? aggregation.values : [0.5, 0.99];
  const definitionOptions: SelectOption[] = [
    { value: "", label: loading ? "Discovering definitions…" : "Choose a metric definition", disabled: true },
    ...definitions.map((item) => ({ value: item.definitionId, label: item.name })),
  ];
  if (query.definitionId && !definition) {
    definitionOptions.push({ value: query.definitionId, label: "Saved definition is unavailable", disabled: true });
  }
  const allCompatible = definition ? versionsAreCompatible(definition.versions) : true;
  const versionOptions: SelectOption[] = definition ? [
    { value: "current", label: `Current · v${definition.currentVersion}` },
    ...definition.versions.map((item) => ({ value: `v:${item.version}`, label: `Version ${item.version}` })),
    { value: "all", label: "All compatible history", disabled: !allCompatible },
  ] : [{ value: "current", label: "Current", disabled: true }];
  const versionValue = version.mode === "number" ? `v:${version.number}` : version.mode;
  const availableGroupLabels = labels.filter(({ name }) => !(query.groupBy ?? []).includes(name));
  const rollups = granularitySeconds > 0 ? rollupOptions(granularitySeconds) : [];
  const rollupNeedsSelection = version.mode === "all" && new Set(versions.map((item) => item.granularitySeconds)).size > 1;
  const rollupValue = query.bucketSeconds === undefined ? "" : String(query.bucketSeconds);
  const definitionName = definition?.name ?? "Choose a definition";

  function changeDefinition(definitionId: string) {
    const nextDefinition = definitions.find((item) => item.definitionId === definitionId);
    const current = nextDefinition?.versions.find((item) => item.version === nextDefinition.currentVersion);
    if (!nextDefinition || !current) return;
    onPatch({
      definitionId,
      version: { mode: "current" },
      aggregation: defaultAggregation(current.valueType),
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
    const supportedKinds = nextMetadata.valueType === "string" ? STRING_FUNCTIONS : NUMERIC_FUNCTIONS;
    onPatch({
      version: nextVersion,
      aggregation: supportedKinds.some(({ value: kind }) => kind === aggregation.kind)
        ? aggregation
        : defaultAggregation(nextMetadata.valueType),
      bucketSeconds: nextVersion.mode === "all" && differentGranularities ? compatibleGranularity(nextVersions) : undefined,
      groupBy: (query.groupBy ?? []).filter((label) => nextLabels.has(label)),
      filters: (query.filters ?? []).filter((filter) => nextLabels.has(filter.label)),
    });
  }

  function changeFilter(index: number, changes: Partial<BayouFilter>) {
    onPatch({ filters: (query.filters ?? []).map((filter, itemIndex) => itemIndex === index ? { ...filter, ...changes } : filter) });
  }

  return h("div", { style: STYLES.root },
    h("div", { style: STYLES.summary, "aria-label": "Visual query summary" },
      h("span", { style: STYLES.functionPill }, `${aggregation.kind}()`),
      h("span", { style: STYLES.summaryText }, definitionName),
      query.bucketSeconds ? h("span", { style: STYLES.summaryText }, `rollup(${formatDuration(query.bucketSeconds)})`) : null,
      (query.groupBy ?? []).length ? h("span", { style: STYLES.summaryText }, `by(${query.groupBy!.join(", ")})`) : null,
      (query.filters ?? []).length ? h("span", { style: STYLES.summaryText }, `${query.filters!.length} filter${query.filters!.length === 1 ? "" : "s"}`) : null,
    ),
    error ? h("p", { style: STYLES.warning, role: "status" }, error) : null,
    !metadataCompatible ? h("p", { style: STYLES.warning }, "The selected historical versions use incompatible value types or labels. Choose a specific version.") : null,
    h("div", { style: STYLES.grid },
      h(SelectControl, { label: "Metric", value: query.definitionId ?? "", options: definitionOptions, disabled: loading || definitions.length === 0, onChange: changeDefinition }),
      h(SelectControl, { label: "Version", value: versionValue, options: versionOptions, disabled: !definition, onChange: changeVersion }),
      h(SelectControl, {
        label: "Function",
        value: aggregation.kind,
        options: aggregationOptions,
        disabled: !metadata || !metadataCompatible,
        onChange: (kind: string) => onPatch({ aggregation: kind === "percentiles" ? { kind, values: [0.5, 0.99] } : { kind } as BayouAggregation }),
      }),
      h(SelectControl, {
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
    aggregation.kind === "percentiles" ? h("div", { style: STYLES.section },
      h("div", { style: STYLES.sectionHeading }, h("h4", { style: STYLES.heading }, "Percentiles"), h("p", { style: STYLES.muted }, "Choose up to eight")),
      h("div", { style: STYLES.chipList }, PERCENTILES.map((percentile) => {
        const selected = selectedPercentiles.includes(percentile);
        return h("button", {
          key: percentile,
          type: "button",
          style: selected ? STYLES.chipSelected : STYLES.chip,
          "aria-pressed": selected,
          disabled: selected && selectedPercentiles.length === 1,
          onClick: () => onPatch({ aggregation: {
            kind: "percentiles",
            values: (selected ? selectedPercentiles.filter((value) => value !== percentile) : [...selectedPercentiles, percentile]).sort((left, right) => left - right),
          } }),
        }, `p${percentile * 100}`);
      })),
    ) : null,
    h("div", { style: STYLES.section },
      h("div", { style: STYLES.sectionHeading },
        h("h4", { style: STYLES.heading }, "Group series"),
        h("p", { style: STYLES.muted }, labels.length ? "Declared labels only" : "No labels declared"),
      ),
      h("div", { style: STYLES.chipList },
        ...(query.groupBy ?? []).map((label) => h("button", {
          key: label,
          type: "button",
          style: STYLES.chipSelected,
          title: `Remove ${label} grouping`,
          onClick: () => onPatch({ groupBy: (query.groupBy ?? []).filter((item) => item !== label) }),
        }, `${label} ×`)),
        availableGroupLabels.length ? h("select", {
          style: { ...STYLES.control, width: "auto" },
          value: "",
          onChange: (event: InputEvent) => event.target.value && onPatch({ groupBy: [...(query.groupBy ?? []), event.target.value] }),
          "aria-label": "Add group-by label",
        }, [h("option", { key: "", value: "", disabled: true }, "+ Add label"), ...availableGroupLabels.map(({ name }) => h("option", { key: name, value: name }, name))]) : null,
      ),
    ),
    h("div", { style: STYLES.section },
      h("div", { style: STYLES.sectionHeading },
        h("h4", { style: STYLES.heading }, "Filter series"),
        h("button", {
          type: "button",
          style: STYLES.addButton,
          disabled: labels.length === 0,
          onClick: () => {
            const label = labels[0]?.name;
            if (!label) return;
            onPatch({ filters: [...(query.filters ?? []), { label, op: "equals", value: "" }] });
            onLoadLabelValues(label);
          },
        }, "+ Add filter"),
      ),
      (query.filters ?? []).length === 0 ? h("p", { style: STYLES.muted }, "No filters. Add one to narrow label values in this panel range.") : null,
      ...(query.filters ?? []).map((filter, index) => {
        const discoveredValues = labelValues.get(filter.label) ?? [];
        const values = filter.value && !discoveredValues.includes(filter.value) ? [filter.value, ...discoveredValues] : discoveredValues;
        const valuesLoading = loadingLabels.has(filter.label);
        return h("div", { key: `${index}:${filter.label}`, style: STYLES.filterRow },
          h(SelectControl, {
            label: "Label",
            value: filter.label,
            options: labels.map(({ name }) => ({ value: name, label: name })),
            onChange: (label: string) => {
              changeFilter(index, { label, value: "" });
              onLoadLabelValues(label);
            },
          }),
          h(SelectControl, { label: "Operator", value: filter.op, options: FILTER_OPERATORS, onChange: (op: string) => changeFilter(index, { op: op as BayouFilter["op"] }) }),
          h("label", { style: STYLES.field },
            h("span", { style: STYLES.fieldLabel }, "Value"),
            h("select", {
              style: STYLES.control,
              value: filter.value,
              disabled: valuesLoading || values.length === 0,
              onFocus: () => onLoadLabelValues(filter.label),
              onChange: (event: InputEvent) => changeFilter(index, { value: event.target.value }),
            }, [
              h("option", { key: "", value: "", disabled: true }, valuesLoading ? "Discovering values…" : values.length ? "Choose a value" : "No values in range"),
              ...values.map((value) => h("option", { key: value, value }, value)),
            ]),
          ),
          h("button", {
            type: "button",
            style: STYLES.removeButton,
            "aria-label": `Remove ${filter.label} filter`,
            onClick: () => onPatch({ filters: (query.filters ?? []).filter((_, itemIndex) => itemIndex !== index) }),
          }, "Remove"),
        );
      }),
    ),
  );
}

export function QueryEditor({ query, datasource, range, onChange, onRunQuery }: QueryEditorProps) {
  const [definitions, setDefinitions] = React.useState<BayouDefinitionMetadata[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [labelValues, setLabelValues] = React.useState<Map<string, string[]>>(new Map());
  const [loadingLabels, setLoadingLabels] = React.useState<Set<string>>(new Set());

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
            aggregation: defaultAggregation(current.valueType),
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

  function patch(changes: Partial<BayouQuery>) {
    if ("definitionId" in changes || "version" in changes) setLabelValues(new Map());
    onChange({ ...query, ...changes });
    onRunQuery();
  }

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

  return h(QueryEditorForm, {
    query,
    definitions,
    loading,
    error,
    labelValues,
    loadingLabels,
    onPatch: patch,
    onLoadLabelValues: (label: string) => void loadLabelValues(label),
  });
}

export function ConfigEditor({ options, onOptionsChange }: ConfigEditorProps) {
  return h("div", { style: STYLES.config },
    h("p", null, "The API origin is administrator-controlled at plugin build time. Metric definitions are discovered automatically after the query credential is configured."),
    h("label", { style: STYLES.field },
      h("span", { style: STYLES.fieldLabel }, options.secureJsonFields?.queryKey ? "Query key (configured; enter to replace)" : "Query key"),
      h("input", {
        style: STYLES.control,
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
