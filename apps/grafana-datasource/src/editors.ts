import type { SeriesRanking } from "../../web/lib/query/ranking";
import { parseOffsetDuration, formatOffset } from "../../web/lib/query/offset";
import React from "react";
import { MAX_LABEL_FILTERS, MAX_PERCENTILES, MAX_QUERY_SERIES, MAX_QUERY_VERSIONS } from "../../web/lib/query/contract";
import type { AnalysisOperation } from "../../web/lib/query/analysis-contract";
import { MAX_ANALYSIS_LEGEND_LENGTH, MAX_FORMULA_LEGEND_LENGTH, TOP_VALUES_CATEGORY_LABEL } from "./alert-contract";
import { FormulaAutoRun } from "./auto-run";
import { BayouQLEditor } from "./code-editor";
import { MAX_METRIC_FUNCTIONS } from "./dsl";
import { Combobox, Drawer, FilterInput, Icon, IconButton, InlineField, Tooltip } from "@grafana/ui";
import type { ComboboxOption, ComboboxProps } from "@grafana/ui";

import type { BayouDataSource } from "./datasource";
import { equationInputMetadata, inputLetter } from "./equation";
import { canonicalSelectorId, hasTemplate, isSelectorUuid } from "./templating";
import { bucketSeconds, MAX_ROLLUP_SECONDS } from "./interval";
import { DEFAULT_PERCENTILES, targetAggregations } from "./contract";
import { compatibleGranularity, defaultAggregations, durationFits, selectedVersions, versionsAreCompatible } from "./metadata";
import { chartGranularity, TargetValidationError, unavailableDependency, validateChartTarget, validateDerivedTarget, validateMetricTarget, validateMetricVersions, type DerivedShape } from "./target-validation";
import type { CatalogLabelDiscovery, EditorSessionState, ExplorerState } from "./session";
import { codeDraftTargetKey, EditorSession, INITIAL_SESSION_STATE, labelDiscoveryKey } from "./session";
import type {
  BayouAnalysis,
  BayouChartEquation,
  BayouEquationInput,
  BayouDefinitionMetadata,
  BayouDependencyIssue,
  BayouDerivedDefinitionMetadata,
  BayouDerivedVersion,
  BayouDerivedVersionMetadata,
  BayouFilter,
  BayouFunction,
  BayouMetricDefinitionMetadata,
  BayouMetricVersionMetadata,
  BayouNamespaceSummary,
  BayouOptions,
  BayouQuery,
  BayouSecureOptions,
  BayouVersion,
} from "./types";

export type { ExplorerState } from "./session";

type QueryEditorProps = {
  query: BayouQuery;
  datasource: Pick<BayouDataSource, "getNamespaces" | "getQueryDefinitions" | "getDerivedVersions" | "getLabelValues" | "resolveTemplate" | "templateOptions" | "applyTemplateVariables">;
  range?: { from: { toDate(): Date }; to: { toDate(): Date } };
  onChange(query: BayouQuery): void;
  onRunQuery(): void;
};
type CatalogIdentity = Pick<BayouDefinitionMetadata, "namespaceId" | "definitionId" | "kind">;
type PendingCatalogSelection = { kind: CatalogIdentity["kind"]; previous?: CatalogIdentity };
type InputPin = Pick<BayouEquationInput, "definitionId" | "version">;
type PendingInputSelection = { selector: string; previous: InputPin };
type BuilderPatchOptions = { pendingDefinition?: PendingCatalogSelection; pendingInput?: PendingInputSelection & { slot: number } };
type PendingBuilderSelections = {
  datasource: QueryEditorProps["datasource"];
  key: string;
  scope: string;
  definition?: PendingCatalogSelection;
  equation: ReadonlyMap<number, PendingInputSelection>;
  analysis: ReadonlyMap<number, PendingInputSelection>;
};
type QueryEditorFormProps = {
  templateError?: string;
  catalogError?: string;
  templateOptions?: Option[];
  resolveTemplate?: (value: string) => string;
  applyTemplateVariables?: QueryEditorProps["datasource"]["applyTemplateVariables"];
  resolvedQuery?: BayouQuery;
  query: BayouQuery;
  namespaces: BayouNamespaceSummary[];
  namespacesLoading: boolean;
  namespacesError: string | null;
  definitions: BayouDefinitionMetadata[];
  historicalDerived?: { loading: boolean; version?: BayouDerivedVersionMetadata; error?: string };
  derivedVersionSelection?: { loading: boolean; error?: string };
  loading: boolean;
  definitionsError: string | null;
  catalogLabelDiscovery?: CatalogLabelDiscovery;
  labelValues: ReadonlyMap<string, string[]>;
  loadingLabels: ReadonlySet<string>;
  labelErrors: ReadonlyMap<string, string>;
  explorer: ExplorerState;
  editingFunctionIndex: number | null;
  onPatch(changes: Partial<BayouQuery>, run?: boolean, options?: BuilderPatchOptions): void;
  pendingDefinition?: PendingCatalogSelection;
  pendingInputs?: ReadonlyMap<number, PendingInputSelection>;
  onDerivedVersion(definition: BayouDerivedDefinitionMetadata, version: BayouDerivedVersion): void;
  autoRun: FormulaAutoRun;
  isAutoRunCurrent(key: string): boolean;
  onNamespace(namespaceId: string): void;
  onRetryNamespaces(): void;
  onRetryDefinitions(): void;
  onLoadLabelValues(label: string, slot?: number): void;
  onEditingFunction(index: number | null): void;
  onExplorer(changes: Partial<ExplorerState>): void;
};
type ConfigEditorProps = {
  options: { jsonData: BayouOptions; secureJsonData?: BayouSecureOptions; secureJsonFields?: { queryKey?: boolean } };
  onOptionsChange(options: ConfigEditorProps["options"]): void;
};
type InputEvent = { target: { value: string } };
type Option = ComboboxOption<string>;
type Style = Record<string, string | number | undefined>;

const h = React.createElement;
// Each option glosses what the function computes on its own dimmed second line,
// the way the metric dropdown reads. A `Combobox` puts each description on one
// `text-overflow: ellipsis` line whose width comes from the menu, and the menu
// is `max(measured longest label, the input's own width)` — descriptions are
// never measured. Short labels therefore buy no room at all, so the picker
// carries a fixed width wide enough for the longest gloss below (measured in
// the real component: ~210px of text inside a 240px control), and every gloss
// is written to stay under it.
const NUMERIC_FUNCTIONS: Option[] = [
  { value: "sum", label: "sum()", description: "Adds up the bucket's values" },
  { value: "avg", label: "avg()", description: "Mean of the bucket's values" },
  { value: "min", label: "min()", description: "Smallest value in the bucket" },
  { value: "max", label: "max()", description: "Largest value in the bucket" },
  { value: "count", label: "count()", description: "How many values in the bucket" },
  { value: "last", label: "last()", description: "Newest value in the bucket" },
  { value: "first", label: "first()", description: "Oldest value in the bucket" },
  { value: "stddev", label: "stddev()", description: "Spread around the bucket's mean" },
  { value: "variance", label: "variance()", description: "Squared spread around the mean" },
  { value: "percentiles", label: "percentiles()", description: "Value each chosen share falls below" },
];
const STRING_FUNCTIONS: Option[] = [
  { value: "top_values", label: "top_values()", description: "Most frequent values, approximate counts" },
  { value: "count", label: "count()", description: "Number of string observations" },
  { value: "approx_distinct", label: "approx_distinct()", description: "Estimated count of distinct values" },
];
const PERCENTILES = [0.5, 0.75, 0.9, 0.95, 0.99, 0.999] as const;
// The editor authors values by picking discovered ones, so it never offers
// `not_like`: a discovered literal containing `%` or `_` would silently widen
// into a wildcard. Pattern filters remain available through the Query API.
const FILTER_OPERATORS: Option[] = [
  { value: "in", label: "in" },
  { value: "not_in", label: "not in" },
];
const COMMON_ROLLUPS = [10, 30, 60, 300, 900, 3_600, 21_600, 86_400, 604_800, 2_678_400];
const CATALOG_ROW_LIMIT = 200;

const ACCENT = "#ff7849";
const BORDER = "var(--border-weak, rgba(170,170,190,.24))";
const SURFACE = "var(--background-secondary, rgba(170,170,190,.07))";
const STYLES: Record<string, Style> = {
  root: { display: "grid", fontSize: 12, gap: 14 },
  mode: { background: "transparent", border: 0, borderBottom: "2px solid transparent", color: "inherit", cursor: "pointer", fontFamily: "inherit", fontSize: 12, padding: "7px 0", whiteSpace: "nowrap" },
  textAction: { background: "transparent", border: 0, borderRadius: 3, color: "inherit", cursor: "pointer", fontFamily: "inherit", fontSize: 12, padding: "3px 0", textAlign: "left" },
  equationHint: { fontSize: 11, margin: 0, opacity: 0.65 },
  advancedSummary: { cursor: "pointer", fontSize: 12, opacity: 0.7, padding: "3px 0", width: "fit-content" },
  row: { alignItems: "center", display: "flex", flexWrap: "wrap", gap: 10, minWidth: 0 },
  rowLabel: { flex: "0 0 auto", fontSize: 11, fontWeight: 600, letterSpacing: ".03em", opacity: 0.6, textTransform: "uppercase", width: 96 },
  chip: { background: "transparent", border: `1px solid ${BORDER}`, borderRadius: 3, color: "inherit", cursor: "pointer", fontFamily: "monospace", fontSize: 12, height: 26, padding: "0 8px" },
  chipOn: { background: "rgba(255,120,73,.18)", border: `1px solid ${ACCENT}`, borderRadius: 3, color: "inherit", cursor: "pointer", fontFamily: "monospace", fontSize: 12, height: 26, padding: "0 8px" },
  chipOff: { background: "transparent", border: `1px dashed ${BORDER}`, borderRadius: 3, color: "inherit", cursor: "pointer", fontFamily: "monospace", fontSize: 11, height: 26, opacity: 0.75, padding: "0 8px" },
  smart: { alignItems: "stretch", background: SURFACE, border: `1px solid ${BORDER}`, borderRadius: 5, display: "inline-flex", position: "relative" },
  smartLabel: { background: "transparent", border: "none", color: "inherit", cursor: "pointer", fontFamily: "monospace", fontSize: 12, height: 30, padding: "0 10px", whiteSpace: "nowrap" },
  smartRemove: { background: "transparent", border: "none", borderLeft: `1px solid ${BORDER}`, color: "inherit", cursor: "pointer", fontSize: 12, height: 30, opacity: 0.75, padding: "0 6px" },
  backdrop: { inset: 0, position: "fixed", zIndex: 1035 },
  popover: {
    background: "var(--background-primary, #16171d)", border: `1px solid ${BORDER}`, borderRadius: 4, boxShadow: "0 10px 30px rgba(0,0,0,.45)",
    display: "grid", gap: 9, left: 0, minWidth: 210, width: 420, maxWidth: "calc(100vw - 64px)", boxSizing: "border-box", padding: "9px 10px", position: "absolute", textAlign: "left", top: "calc(100% + 5px)", zIndex: 1040,
  },
  section: { display: "grid", gap: 5 },
  sectionLabel: { fontSize: 10, fontWeight: 600, letterSpacing: ".05em", opacity: 0.55, textTransform: "uppercase" },
  tags: { display: "flex", flexWrap: "wrap", gap: 4 },
  tagOn: { background: "rgba(255,120,73,.18)", border: `1px solid ${ACCENT}`, borderRadius: 3, color: "inherit", cursor: "pointer", fontFamily: "monospace", fontSize: 11, height: 22, padding: "0 6px" },
  tagOff: { background: "transparent", border: `1px dashed ${BORDER}`, borderRadius: 3, color: "inherit", cursor: "pointer", fontFamily: "monospace", fontSize: 11, height: 22, opacity: 0.75, padding: "0 6px" },
  // A continuation of the row above it, indented past the row label so its
  // contents line up under that row's first control: function chips, filter rows.
  subRow: { alignItems: "center", display: "flex", flexWrap: "wrap", gap: 10, minWidth: 0, paddingLeft: 106 },
  picker: { alignItems: "center", display: "inline-flex" },
  srOnly: { border: 0, clip: "rect(0 0 0 0)", height: 1, margin: -1, overflow: "hidden", padding: 0, position: "absolute", whiteSpace: "nowrap", width: 1 },
  remove: { background: "transparent", border: `1px solid ${BORDER}`, borderRadius: 3, color: "inherit", cursor: "pointer", height: 26, lineHeight: "24px", opacity: 0.7, padding: 0, width: 26 },
  expression: { background: SURFACE, border: `1px solid ${BORDER}`, borderRadius: 3, fontFamily: "monospace", fontSize: 12, margin: 0, overflowX: "auto", padding: "5px 8px", whiteSpace: "nowrap" },
  warning: { background: "rgba(255,120,73,.1)", borderLeft: `3px solid ${ACCENT}`, fontSize: 12, margin: 0, padding: "6px 9px" },
  muted: { fontSize: 11, margin: 0, opacity: 0.55 },
  catalog: { display: "grid", gap: 10 },
  list: { display: "grid", gap: 3 },
  // CSS truncates the preview only; search and the tooltip retain the full text.
  item: { background: "transparent", border: "1px solid transparent", borderRadius: 3, color: "inherit", cursor: "pointer", display: "grid", gap: 2, minWidth: 0, padding: "6px 10px", textAlign: "left", width: "100%" },
  itemOn: { background: "rgba(255,120,73,.14)", border: `1px solid ${ACCENT}`, borderRadius: 3, color: "inherit", cursor: "pointer", display: "grid", gap: 2, minWidth: 0, padding: "6px 10px", textAlign: "left", width: "100%" },
  itemName: { fontSize: 13, fontWeight: 600 },
  itemDescription: { fontSize: 12, minWidth: 0, opacity: 0.75, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  itemMeta: { fontFamily: "monospace", fontSize: 11, opacity: 0.55, whiteSpace: "normal" },
  input: { background: "var(--background-primary, rgba(17,18,24,.6))", border: `1px solid ${BORDER}`, borderRadius: 3, color: "inherit", fontSize: 13, height: 30, padding: "0 8px", width: "100%" },
  config: { display: "grid", gap: 16, maxWidth: 720 },
  field: { display: "grid", gap: 6, minWidth: 0 },
  fieldLabel: { fontSize: 12, fontWeight: 650, opacity: 0.72 },
};

// Grafana seeds filtered-menu keyboard focus from the selected option index.
function selectedFirst(options: Option[], selected: string): Option[] {
  return [...options.filter(option => option.value === selected), ...options.filter(option => option.value !== selected)];
}

function formatDuration(seconds: number | string): string {
  if (typeof seconds === "string") return seconds;
  if (seconds % 86_400 === 0) return `${seconds / 86_400}d`;
  if (seconds % 3_600 === 0) return `${seconds / 3_600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}m`;
  return `${seconds}s`;
}

function selectedInterval(value: string): number | string | undefined {
  return !value || value === "range" ? undefined : /^\d+$/.test(value) ? Number(value) : value;
}

/** Source kinds stay recognizable without becoming part of the metric name. */
function definitionIcon(definition: BayouDefinitionMetadata): "chart-line" | "calculator-alt" {
  return definition.kind === "metric" ? "chart-line" : "calculator-alt";
}

function definitionKindLabel(definition: BayouDefinitionMetadata): string {
  return definition.kind === "metric" ? "Metric" : "Saved equation";
}

/** Name first, then kind, then UUID: a stable order the operator can predict. */
function catalogOrder(definitions: BayouDefinitionMetadata[]): BayouDefinitionMetadata[] {
  return [...definitions].sort((left, right) =>
    left.name.toLowerCase().localeCompare(right.name.toLowerCase())
    || left.kind.localeCompare(right.kind)
    || left.definitionId.localeCompare(right.definitionId));
}

/** How a derived definition's health reads wherever it is named. */
const DERIVED_STATUS: Record<BayouDerivedDefinitionMetadata["status"], string> = {
  current: "current",
  needs_review: "needs review",
  disabled: "disabled",
};
/** Why a pinned dependency is worth mentioning, in the operator's words. */
const DEPENDENCY_ISSUE: Record<BayouDependencyIssue["issue"], string> = {
  unavailable: "is unavailable",
  deleted: "was deleted",
  disabled: "is disabled",
  superseded: "has a newer version",
};

/**
 * What tells two similarly named definitions apart, in a fixed short form that
 * survives a dropdown menu's one ellipsized line. A derived definition has no
 * value type and no stored resolution of its own, so its shape leads with the
 * health of its pins and reads its canonical dimensions where a base metric
 * reads declared labels.
 */
function definitionShape(definition: BayouDefinitionMetadata): string {
  if (definition.kind === "derived_metric") {
    const dimensions = definition.dimensions.map(({ name }) => name);
    return [
      formatDuration(definition.minimumGranularitySeconds),
      ...definition.outputUnit ? [definition.outputUnit] : [],
      dimensions.length ? dimensions.join(" ") : "no dimensions",
    ].join(" · ");
  }
  const current = definition.versions.find((item) => item.version === definition.currentVersion);
  const labels = current?.labels.map(({ name }) => name) ?? [];
  return [
    current?.valueType ?? "unknown",
    current ? formatDuration(current.granularitySeconds) : "?",
    labels.length ? labels.join(" ") : "no labels",
  ].join(" · ");
}

/**
 * Shape distinguishes otherwise similar definitions; prose trails the technical
 * detail and may ellipsize with the menu. Source kind is shown by an icon in the
 * selected field and a group heading in the menu.
 */
function describeDefinition(definition: BayouDefinitionMetadata): string {
  const shape = definitionShape(definition);
  return definition.description ? `${shape} — ${definition.description}` : shape;
}

function rollupOptions(granularitySeconds: number): Option[] {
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
function orderedAggregations(aggregations: BayouFunction[], options: Option[]): BayouFunction[] {
  const order = new Map(options.map(({ value }, index) => [value, index]));
  return [...aggregations].sort((a, b) => (order.get(a.kind) ?? options.length) - (order.get(b.kind) ?? options.length));
}

/**
 * A charted scalar function reads as one call whose argument is its grouping
 * projection. An absent projection rolls every series into the wildcard.
 * Percentiles retain their selected levels as their primary arguments.
 */
function functionLabel(charted: BayouFunction, timeMode?: "series" | "range"): string {
  const keys = charted.groupBy ?? [];
  const call = charted.kind === "top_values" ? `top_values(${charted.limit}${keys.length ? `; ${keys.join(", ")}` : ""})` : charted.kind !== "percentiles" ? `${charted.kind}(${keys.length ? keys.join(", ") : "*"})`
    : `percentiles(${charted.values.join(", ")}${keys.length ? `; ${keys.join(", ")}` : ""})`;
  return call + (charted.ranking ? ` · ${rankingLabel(charted.ranking, timeMode)}` : "");
}

/** Absent rather than empty grouping keeps an ungrouped target minimal in the saved dashboard. */
function chartedFunction(kind: BayouFunction["kind"], values: number[], keys: string[], limit = 10): BayouFunction {
  const base: BayouFunction = kind === "percentiles" ? { kind, values } : kind === "top_values" ? { kind, limit } : { kind };
  return keys.length ? { ...base, groupBy: keys } : base;
}

/**
 * One function as an editable expression: the label opens a popover that
 * authors that function's own arguments, so grouping is chosen per function
 * instead of once for the whole target. Every chip removes, including the last
 * one — an empty selection charts nothing, which is a state the editor names
 * rather than a click it refuses.
 */
function SmartFunction({ id, charted, labels, timeMode, ranksVersions, templateOptions = [], open, onToggle, onChange, onRemove }: {
  id: string;
  charted: BayouFunction;
  ranksVersions: boolean;
  timeMode?: "series" | "range";
  labels: string[];
  templateOptions?: Option[];
  open: boolean;
  onToggle(): void;
  onChange(next: BayouFunction): void;
  onRemove(): void;
}) {
  const anchor = React.useRef<HTMLButtonElement | null>(null);
  const [placement, setPlacement] = React.useState<{ above: boolean; height: number; left: number }>({ above: false, height: 480, left: 0 });
  const toggle = () => {
    const rect = anchor.current?.getBoundingClientRect();
    if (rect && typeof window !== "undefined") {
      const below = window.innerHeight - rect.bottom - 20;
      const above = rect.top - 20;
      setPlacement({ left: Math.min(0, window.innerWidth - rect.left - 440), above: below < 380 && above > below, height: Math.min(480, Math.max(180, below < 380 && above > below ? above : below)) });
    }
    onToggle();
  };
  const keys = charted.groupBy ?? [];
  const availableLabels = charted.kind === "top_values" ? labels.filter(label => label !== TOP_VALUES_CATEGORY_LABEL) : labels;
  const groupOptions = [...new Set([...availableLabels, ...keys.filter(key => !hasTemplate(key))])];
  const values = charted.kind === "percentiles" ? charted.values : [];
  const changeArguments = (next: BayouFunction) => {
    const nextValues = next.kind === "percentiles" ? next.values : [];
    // A percentile edit does not remove any ranking groups. In particular,
    // versions are still separate groups even without projected labels.
    const ranking = next.kind !== "top_values" && (next.groupBy?.length || ranksVersions || keys.length === 0) && charted.ranking ? { ...charted.ranking,
      limit: Math.min(charted.ranking.limit, rankingLimit(nextValues)),
      ...(nextValues.length ? { percentile: nextValues.includes(charted.ranking.percentile!) ? charted.ranking.percentile : nextValues.at(-1)! } : {}),
    } : undefined;
    onChange({ ...next, ...(next.kind === "top_values" && charted.kind === "top_values" ? { limit: charted.limit } : {}), ranking });
  };
  const tag = (text: string, selected: boolean, ariaLabel: string, disabled: boolean, onClick: () => void) => h("button", {
    key: text,
    type: "button",
    style: selected ? STYLES.tagOn : STYLES.tagOff,
    "aria-label": ariaLabel,
    "aria-pressed": selected,
    disabled,
    onClick,
  }, text);
  return h("span", { style: STYLES.smart },
    h("button", {
      ref: anchor,
      type: "button",
      style: { ...STYLES.smartLabel, position: "relative", zIndex: open ? 1040 : undefined },
      "aria-label": `Edit ${charted.kind}`,
      "aria-expanded": open,
      title: charted.kind === "percentiles" ? "Choose percentiles, grouping, and Top/Bottom groups" : "Choose grouping and Top/Bottom groups",
      onClick: toggle,
    }, functionLabel(charted, timeMode)),
    h("button", {
      type: "button",
      style: STYLES.smartRemove,
      "aria-label": `Remove ${charted.kind}`,
      title: `Remove ${charted.kind}`,
      onClick: onRemove,
    }, "×"),
    open ? h("span", { style: STYLES.backdrop, "aria-hidden": true, onClick: onToggle }) : null,
    open ? h("div", { style: { ...STYLES.popover, left: placement.left, top: placement.above ? "auto" : "calc(100% + 5px)", bottom: placement.above ? "calc(100% + 5px)" : undefined, maxHeight: placement.height, overflowY: "auto" }, role: "group", "aria-label": `${charted.kind} arguments` },
      charted.kind === "percentiles" ? h("div", { style: STYLES.section },
        h("span", { style: STYLES.sectionLabel }, "Percentiles"),
        h("div", { style: STYLES.tags }, [...new Set([...PERCENTILES, ...values])].sort((a, b) => a - b).map((percentile) => {
          const selected = values.includes(percentile);
          const disabled = selected ? values.length === 1 : values.length >= MAX_PERCENTILES;
          return tag(`p${percentile * 100}`, selected, `${selected ? "Remove" : "Add"} percentile ${percentile}`, disabled, () => {
            if (disabled) return;
            changeArguments(chartedFunction(charted.kind,
              (selected ? values.filter((value) => value !== percentile) : [...values, percentile]).sort((a, b) => a - b), keys));
          });
        })),
      ) : null,
      h("div", { style: STYLES.section },
        h("span", { style: STYLES.sectionLabel }, "Group by"),
        groupOptions.length === 0
          ? h("span", { style: STYLES.muted }, "Metric declares no labels")
          : h("div", { style: STYLES.tags }, groupOptions.map((label) => {
            const selected = keys.includes(label);
            return tag(label, selected, `${selected ? "Ungroup" : "Group"} ${charted.kind} by ${label}`, false, () => changeArguments(chartedFunction(
              charted.kind,
              values,
              selected ? keys.filter(name => name !== label) : [...keys, label],
            )));
          })),
        templateOptions.length || keys.some(hasTemplate) ? h(FilterValues, { id: `bayou-${id}-${charted.kind}-group-variable`, label: `${charted.kind} grouping variable`,
          values: keys.filter(hasTemplate), discovered: [], loading: false, templateOptions,
          onChange: (variables) => changeArguments(chartedFunction(charted.kind, values, [...keys.filter((key) => !hasTemplate(key)), ...variables])), onRetry: () => {} }) : null,
        keys.length === 0 && ranksVersions && charted.kind !== "top_values"
          ? h("span", { style: STYLES.muted }, "Each version ranks as its own group without projected labels.")
          : labels.length > 0 && keys.length === 0 && !ranksVersions
            ? h("span", { style: STYLES.muted }, `${charted.kind} charts one line across every series`)
            : null,
      ),
      charted.kind === "top_values" ? h(Dropdown, { id: `top-values-${id}`, label: "Values", stacked: true,
        value: String(charted.limit), options: selectedFirst(Array.from({ length: 20 }, (_, i) => ({ value: String(i + 1), label: String(i + 1) })), String(charted.limit)),
        onChange: option => onChange({ ...charted, limit: Number(option.value) }) }) : h(RankingEditor, { id: `ranking-${id}-${charted.kind}`, ranking: charted.ranking, timeMode,
        grouped: keys.length > 0 || ranksVersions, percentiles: values,
        onChange: (ranking) => onChange({ ...charted, ranking }) }),
    ) : null,
  );
}

/**
 * Every dropdown is Grafana's own Combobox: type-ahead filtering, a virtualized
 * menu, and host theming, none of which a native `select` offers. It carries no
 * `aria-label` — only an `id` a label element points at — so a titled control
 * shows that label inline the way the Prometheus editor does, and a bare picker
 * keeps it screen-reader-only so the control reads as its own affordance
 * (`+ function`).
 */
type DropdownProps = ComboboxProps<string> & { id: string; label: string; inline?: boolean; stacked?: boolean; title?: string };

export function Dropdown({ label, inline, stacked, title, ...combobox }: DropdownProps) {
  if (stacked) return h("div", { style: STYLES.field, title },
    h("label", { htmlFor: combobox.id, style: STYLES.fieldLabel }, label), h(Combobox, combobox));
  if (inline) return h(InlineField, { label, tooltip: title, disabled: combobox.disabled }, h(Combobox, combobox));
  return h("span", { style: STYLES.picker, title },
    h("label", { htmlFor: combobox.id, style: STYLES.srOnly }, label),
    h(Combobox, combobox),
  );
}

/** Identical value discovery and keyboard selection in both query modes. */
export function FilterValues({ id, label, values, discovered, loading, error, disabled, onChange, onRetry, templateOptions = [] }: {
  id: string; label: string; values: string[]; discovered: string[]; loading: boolean;
  error?: string; disabled?: boolean; templateOptions?: Option[]; onChange(values: string[]): void; onRetry(): void;
}) {
  // A discovered literal containing a reference would be interpolated if saved.
  const available = discovered.filter((value) => !hasTemplate(value) && !values.includes(value));
  return h("div", { style: STYLES.row },
    ...values.map((value) => h("button", { key: value, type: "button",
      style: { ...STYLES.chipOn, borderRadius: 14 }, title: `Remove ${value}`,
      "aria-label": `Remove ${label} ${value}`,
      onClick: () => onChange(values.filter((item) => item !== value)) }, `${value} ×`)),
    h(Dropdown, { key: `add-value-${values.length}`, id, label,
      options: [...available.map((value) => ({ value, label: value })), ...templateOptions.filter((option) => !values.includes(option.value))], value: null, createCustomValue: true,
      placeholder: "Value or $variable",
      loading, disabled: !!disabled, width: "auto", minWidth: 20, maxWidth: 28,
      onChange: (option) => onChange([...new Set([...values, option.value])].sort((a, b) => a.localeCompare(b))) }),
    error ? h("span", { style: STYLES.row, role: "status" },
      h("span", { style: STYLES.muted }, error),
      h("button", { type: "button", style: STYLES.textAction, onClick: onRetry, "aria-label": `Retry ${label}` }, "Retry")) : null,
  );
}

/**
 * The reading path for the catalog: a Grafana drawer wide enough (50vw, at least
 * 568px) that a name, its description preview, and its shape each get a line.
 * The full description stays searchable and readable on hover or focus. It names the
 * namespace it is listing, because the same definition name may exist in
 * several and the drawer is where that ambiguity would otherwise read as a
 * duplicate.
 */
function MetricCatalog({ definitions, namespaceName, selectedId, search, onSearch, onSelect, onClose }: {
  definitions: BayouDefinitionMetadata[];
  namespaceName: string;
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
  // These rows are three lines each and not virtualized, so the list is bounded
  // and says so: browsing thousands of definitions is what the search is for.
  const shown = matches.slice(0, CATALOG_ROW_LIMIT);
  return h(Drawer, {
    title: `Metric catalog · ${namespaceName}`,
    subtitle: `${matches.length} of ${definitions.length} definitions in ${namespaceName}`,
    size: "md",
    onClose,
  }, h("div", { style: STYLES.catalog },
    h(FilterInput, {
      value: search,
      placeholder: "Search definitions by name or description",
      autoFocus: true,
      // The needle is compared literally, so it must not arrive regex-escaped.
      escapeRegex: false,
      onChange: onSearch,
    }),
    h("div", { style: STYLES.list },
      // An empty namespace and an over-narrow search are different problems and
      // only one of them is fixed by typing less.
      definitions.length === 0
        ? h("p", { style: STYLES.muted }, `${namespaceName} holds no definitions yet.`)
        : matches.length === 0 ? h("p", { style: STYLES.muted }, "No definition matches this search.") : null,
      ...shown.map((definition) => {
        const selected = definition.definitionId === selectedId;
        const row = h("button", {
          key: definition.definitionId,
          type: "button",
          style: selected ? STYLES.itemOn : STYLES.item,
          // Selection is announced, not only tinted; the button keeps the host
          // theme's own focus ring because nothing here overrides `outline`.
          "aria-current": selected ? "true" : undefined,
          "aria-pressed": selected,
          onClick: () => onSelect(definition.definitionId),
        },
          h("span", { style: { ...STYLES.itemName, display: "flex", alignItems: "center", gap: 8 } },
            h(Icon, { name: definitionIcon(definition), title: definitionKindLabel(definition), size: "sm" }), definition.name),
          definition.description ? h("span", { style: STYLES.itemDescription }, definition.description) : null,
          h("span", { style: STYLES.itemMeta }, [
            `v${definition.currentVersion}`,
            ...definition.kind === "derived_metric" ? [DERIVED_STATUS[definition.status]] : [],
            definitionShape(definition),
          ].join(" · ")),
        );
        return definition.description
          ? h(Tooltip, { key: definition.definitionId, content: definition.description, placement: "left", interactive: true }, row)
          : row;
      }),
      shown.length < matches.length
        ? h("p", { style: STYLES.muted }, `Showing the first ${shown.length} matches — search to narrow the remaining ${matches.length - shown.length}.`)
        : null,
    ),
  ));
}

function SamplingOptions({ query, onPatch, savedAnalysis, metadataPending }: Pick<QueryEditorFormProps, "query" | "onPatch"> & {
  savedAnalysis?: boolean; metadataPending?: boolean;
}) {
  const auto = { value: "auto", label: "Auto · panel Max data points" };
  return h("div", { style: STYLES.field },
    h(Dropdown, { id: `bayou-${query.refId}-sampling`, label: "Sampling", stacked: true, width: 30,
      value: savedAnalysis && query.sampling !== "off" ? auto : query.sampling ?? "auto",
      disabled: metadataPending || query.timeMode === "range" || (savedAnalysis && query.sampling === "off"),
      options: [...!savedAnalysis ? [auto] : [], { value: "off", label: "Off · all points" }],
      onChange: (option) => { if (!savedAnalysis || option.value === "off") onPatch({ sampling: option.value as "auto" | "off" }); } }),
    h("p", { style: STYLES.muted }, query.timeMode === "range" ? "Entire-range stats are never sampled."
      : savedAnalysis ? "Saved analysis calculations require sampling to be off."
        : "Auto preserves the aggregation interval. Use Off for calculations, stacks, or bands that need full, aligned points."));
}

function reconcileDerivedShape(origin: BayouQuery, shape: BayouDerivedDefinitionMetadata | BayouDerivedVersionMetadata,
  resolve: (value: string) => string, interpolate: QueryEditorProps["datasource"]["applyTemplateVariables"]): Partial<BayouQuery> {
  const dimensions = new Set(shape.dimensions.map(({ name }) => name));
  const groupBy = origin.groupBy?.filter(group => {
    if (!hasTemplate(group)) return dimensions.has(group);
    try {
      return interpolate({ refId: origin.refId, sourceKind: "derived_metric", groupBy: [group] }).groupBy?.every(label => dimensions.has(label));
    } catch { return true; }
  });
  const filters = origin.filters?.filter(filter => {
    try {
      const label = resolve(filter.label);
      // A populated predicate with an empty label must fail validation, not disappear.
      return dimensions.has(label) || (label === "" && filter.values.length > 0);
    } catch { return hasTemplate(filter.label); }
  });
  const widths = [shape.minimumGranularitySeconds];
  return {
    ...(groupBy?.length !== origin.groupBy?.length ? { groupBy: groupBy?.length ? groupBy : undefined } : {}),
    ...(filters?.length !== origin.filters?.length ? { filters } : {}),
    ...(origin.bucketSeconds !== undefined && !durationFits(origin.bucketSeconds, bucketSeconds, widths, resolve) ? { bucketSeconds: undefined } : {}),
    ...(origin.offsetSeconds !== undefined && !durationFits(origin.offsetSeconds, parseOffsetDuration, widths, resolve) ? { offsetSeconds: undefined } : {}),
    ...(origin.ranking && (!groupBy?.length || shape.analysis) ? { ranking: undefined } : {}),
    ...(shape.analysis ? { sampling: "off", timeMode: shape.analysis.timeMode ?? origin.timeMode } : {}),
  };
}

function unavailableDependencyError(shape: BayouDerivedDefinitionMetadata | BayouDerivedVersionMetadata | undefined): string | undefined {
  const message = unavailableDependency(shape);
  return message && `${message}.`;
}

function metricFunctionOptions(valueType: "numeric" | "string"): Option[] {
  return valueType === "string" ? STRING_FUNCTIONS : NUMERIC_FUNCTIONS;
}

// Explicit version edits keep the compatible functions, including an empty selection.
function reconcileMetricVersion(query: BayouQuery, versions: BayouMetricDefinitionMetadata["versions"],
  resolve: (value: string) => string): Partial<BayouQuery> {
  const metadata = versions[0]!;
  const labels = new Set(metadata.labels.map(({ name }) => name));
  const supported = metricFunctionOptions(metadata.valueType);
  return {
    aggregations: targetAggregations(query).filter(fn => supported.some(({ value }) => value === fn.kind)).map(fn => {
      const groupBy = fn.groupBy?.filter(label => labels.has(label) || hasTemplate(label));
      return { ...fn, ...(fn.groupBy ? { groupBy } : {}),
        ...(fn.ranking && !groupBy?.length && versions.length === 1 ? { ranking: undefined } : {}) };
    }),
    ...(query.offsetSeconds !== undefined && !durationFits(query.offsetSeconds, parseOffsetDuration, versions.map(item => item.granularitySeconds), resolve) ? { offsetSeconds: undefined } : {}),
    filters: (query.filters ?? []).filter(filter => labels.has(filter.label) || hasTemplate(filter.label)),
  };
}

function catalogProblem(query: BayouQuery, definition?: BayouDefinitionMetadata, shape?: DerivedShape): string | undefined {
  if (!definition) return "The selected definition is unavailable. Choose a readable definition.";
  if (definition.kind !== (query.sourceKind ?? "metric")) return `The selector now resolves to a ${definitionKindLabel(definition).toLowerCase()}. Reselect it in Metrics to change the query's source kind.`;
  const version = query.version ?? { mode: "current" };
  try {
    if (definition.kind === "derived_metric") {
      if (version.mode === "all") return "Saved equations require a single version. Choose Current or a specific version.";
      if (!shape) return "The selected saved equation version is unavailable.";
      validateDerivedTarget(query, shape);
    } else {
      const versions = selectedVersions(definition, version);
      validateMetricVersions(versions);
      validateMetricTarget(query, versions);
    }
  } catch (error) {
    if (!(error instanceof TargetValidationError)) throw error;
    const { label, granularity, requiredTime, aggregate, mixedHistory } = error.detail;
    if (requiredTime) return `This saved analysis requires ${requiredTime === "range" ? "Entire range (stat)" : "time series"}. Change Granularity to run it.`;
    if (error.location.field === "sampling") return "This saved analysis requires sampling to be off.";
    if (error.location.field === "ranking") return "This saved analysis does not support ranking. Remove group ranking to run it.";
    if (aggregate !== undefined) return `The selected metric version does not support ${aggregate}(). Remove the function to run this query.`;
    if (label !== undefined) return label === TOP_VALUES_CATEGORY_LABEL && error.message.startsWith("top_values reserves")
      ? `${error.message}. Remove it from top_values grouping to run this query.`
      : `The selected version does not declare “${label}”. Remove it from grouping or filters to run this query.`;
    if (mixedHistory) return "Choose an explicit bucket for history with different stored resolutions.";
    if (granularity !== undefined) return `The ${error.location.field === "offset" ? "time offset" : "bucket"} must be a multiple of stored resolution ${formatDuration(granularity)}.`;
    return error.message.replace(`must contain at most ${MAX_LABEL_FILTERS} filters`, `Use at most ${MAX_LABEL_FILTERS} filters. Remove a populated filter to run this query`) + ".";
  }
}

function sameCatalogIdentity(previous: CatalogIdentity | undefined, next: CatalogIdentity): boolean {
  return previous?.namespaceId === next.namespaceId && previous.definitionId === next.definitionId && previous.kind === next.kind;
}

function changeCatalogSource(query: BayouQuery, definitionId: string, definition: BayouDefinitionMetadata,
  resolve: (value: string) => string, interpolate: QueryEditorProps["datasource"]["applyTemplateVariables"]): Partial<BayouQuery> | undefined {
  const selection = { definitionId, sourceKind: definition.kind, version: { mode: "current" as const } };
  if (definition.kind === "derived_metric") {
    const origin = query.sourceKind === "derived_metric" ? query : { ...query, groupBy: undefined };
    const changes = reconcileDerivedShape(origin, definition, resolve, interpolate);
    return {
      ...selection,
      // The published version owns the aggregates.
      aggregations: undefined,
      groupBy: origin.groupBy,
      bucketSeconds: query.bucketSeconds,
      filters: query.filters ?? [],
      ...changes,
      ...((changes.timeMode ?? query.timeMode) === "range" ? { bucketSeconds: undefined } : {}),
    };
  }
  const current = definition.versions.find((item) => item.version === definition.currentVersion);
  if (!current) return;
  return {
    ...selection,
    aggregations: defaultAggregations(current.valueType),
    // Target-wide grouping belongs to a derived source alone; a base metric groups per function.
    groupBy: undefined,
    bucketSeconds: undefined,
    ...(query.offsetSeconds !== undefined && !durationFits(query.offsetSeconds, parseOffsetDuration, [current.granularitySeconds], resolve) ? { offsetSeconds: undefined } : {}),
    ...(query.ranking ? { ranking: undefined } : {}),
    filters: [],
  };
}

export function QueryEditorForm({
  query,
  templateError,
  catalogError,
  templateOptions = [],
  resolveTemplate: interpolateScalar = (value) => value,
  applyTemplateVariables = (target) => target,
  resolvedQuery = query,
  namespaces,
  namespacesLoading,
  namespacesError,
  definitions,
  historicalDerived,
  derivedVersionSelection,
  loading,
  definitionsError,
  catalogLabelDiscovery,
  labelValues,
  loadingLabels,
  labelErrors,
  explorer,
  editingFunctionIndex,
  onPatch,
  pendingDefinition,
  pendingInputs,
  onDerivedVersion,
  autoRun,
  isAutoRunCurrent,
  onNamespace,
  onRetryNamespaces,
  onRetryDefinitions,
  onLoadLabelValues,
  onEditingFunction,
  onExplorer,
}: QueryEditorFormProps) {
  const resolveTemplate = (value: string) => {
    try { return canonicalSelectorId(interpolateScalar(value)); } catch { return value; }
  };
  const namespace = namespaces.find((item) => item.id === resolveTemplate(query.namespaceId ?? ""));
  // Three ways a target can hold no usable namespace, and each reads
  // differently: discovery has not answered yet, the target predates any
  // namespace at all, or the namespace it names is gone. None of them infers
  // one, because inferring would chart a namespace nobody chose.
  const namespaceUnset = query.namespaceId === undefined;
  const namespaceUnavailable = !namespaceUnset && !namespace && !namespacesLoading && !loading && !definitionsError && namespacesError === null;
  const scoped = namespace !== undefined;
  const catalog = catalogOrder(definitions.filter(item => item.namespaceId === namespace?.id));
  const definition = catalog.find((item) => item.definitionId === resolveTemplate(query.definitionId ?? ""));
  const catalogKindMatches = definition?.kind === (query.sourceKind ?? "metric");
  const catalogMode = query.sourceKind !== "inline_equation" && query.sourceKind !== "analysis";
  const derived = catalogKindMatches && definition?.kind === "derived_metric" ? definition : undefined;
  const derivedShape = historicalDerived ? historicalDerived.version : derived;
  const base = (!catalogMode || catalogKindMatches) && definition?.kind === "metric" ? definition : undefined;
  // A saved derived target whose definition has not arrived yet still hides the
  // base-metric controls, so the form never offers an aggregation the API would
  // reject the moment discovery catches up.
  const derivedTarget = query.sourceKind === "derived_metric";
  const version = query.version ?? { mode: "current" as const };
  const versions = selectedVersions(base, version);
  const metadataCompatible = versionsAreCompatible(versions);
  const metadata = versions[0];
  const labels = metadataCompatible ? (metadata?.labels ?? []) : [];
  // Grouping and filtering read the same either way: a derived version publishes
  // canonical dimension names where a base version declares labels.
  const projection = derived ? (derivedShape?.dimensions ?? []).map(({ name }) => name) : labels.map(({ name }) => name);
  const granularitySeconds = derived ? derivedShape?.minimumGranularitySeconds ?? 0 : compatibleGranularity(versions);
  const functionOptions = metricFunctionOptions(metadata?.valueType ?? "numeric");
  const aggregations = targetAggregations(query);
  // A derived target groups once for the whole request; only a base metric's
  // grouping is per function.
  const groupBy = derivedTarget ? query.groupBy ?? [] : [];
  const undeclaredGrouping = derivedShape ? groupBy.filter(name => !projection.includes(name) && !hasTemplate(name)) : [];
  const dependencyError = unavailableDependencyError(derivedShape);
  const analysisTimeMode = derivedShape?.analysis?.timeMode;
  const definitionPending = !!query.definitionId && !definition
    && (namespacesLoading || loading || !!namespacesError || !!definitionsError);
  // A dropdown's value is always a plain id resolved against its own options, so
  // discovery in flight reads as its placeholder rather than as a raw UUID, and a
  // deleted namespace or definition names itself through an option of its own
  // rather than a value the menu cannot explain.
  const namespaceOptions: Option[] = [...templateOptions, ...namespaces.map((item) => ({
    value: item.id,
    label: item.name,
    ...item.isDefault ? { description: "Default namespace" } : {},
  }))];
  if (namespaceUnavailable && !hasTemplate(query.namespaceId!)) {
    namespaceOptions.push({
      value: query.namespaceId!,
      label: "Saved namespace is unavailable",
      description: "This namespace was deleted, or this credential cannot see it.",
    });
  }
  const namespaceValue = namespace || namespaceUnavailable || hasTemplate(query.namespaceId ?? "") ? query.namespaceId! : null;
  const definitionOptions: Option[] = ["metric", "derived_metric"].flatMap((kind) =>
    catalog.filter((item) => item.kind === kind).map((item) => ({
      value: item.definitionId,
      label: item.name,
      group: item.kind === "metric" ? "Metrics" : "Saved equations",
      description: describeDefinition(item),
    })));
  definitionOptions.push(...templateOptions);
  if (query.definitionId && !definition && !loading && scoped && !hasTemplate(query.definitionId)) {
    definitionOptions.push({
      value: query.definitionId,
      label: "Saved definition is unavailable",
      description: "This definition was deleted, or this credential cannot see it.",
    });
  }
  const modePicker = h("div", { style: { ...STYLES.row, gap: 20 }, role: "group", "aria-label": "Query mode" },
    ...[{ value: "catalog", label: "Metrics" }, { value: "inline_equation", label: "Formula" }, { value: "analysis", label: "Analysis" }].map((mode) => {
      const waiting = definitionPending && (mode.value === "catalog" ? !catalogMode : mode.value === "analysis" ? !query.analysis : !query.equation);
      return h("button", {
        key: mode.value, type: "button", style: {
          ...STYLES.mode,
          ...((["inline_equation", "analysis"].includes(query.sourceKind ?? "") ? query.sourceKind : "catalog") === mode.value
            ? { borderBottomColor: ACCENT, fontWeight: 600 } : { opacity: 0.65 }),
        },
        "aria-pressed": (["inline_equation", "analysis"].includes(query.sourceKind ?? "") ? query.sourceKind : "catalog") === mode.value,
        disabled: waiting,
        title: waiting ? "Waiting for the selected definition's metadata" : undefined,
        onClick: () => {
          if (waiting || (["inline_equation", "analysis"].includes(query.sourceKind ?? "") ? query.sourceKind : "catalog") === mode.value) return;
          if (mode.value === "catalog") {
            onPatch({ sourceKind: pendingDefinition?.kind ?? definition?.kind ?? "metric" });
            return;
          }
          const inputVersion = version.mode === "number" ? metadata : base?.versions.find(item => item.version === base.currentVersion);
          if (mode.value === "analysis") {
            const numeric = inputVersion?.valueType === "numeric" ? inputVersion : undefined;
            onPatch({ sourceKind: "analysis", timeMode: query.analysis && ["slo", "set"].includes(query.analysis.operation.kind) ? query.timeMode : "series", analysis: query.analysis ?? {
              operation: { kind: "trend", output: "slope" }, inputs: [{ slot: 0,
                definitionId: numeric ? query.definitionId : undefined,
                version: numeric?.version, aggregation: { kind: "avg" }, filters: [], groupBy: [] }] } }, false);
            return;
          }
          const valueType = inputVersion?.valueType ?? "numeric";
          const first = aggregations.find((item): item is Exclude<BayouFunction, { kind: "top_values" }> =>
            valueType === "string" ? item.kind === "approx_distinct" : NUMERIC_FUNCTIONS.some(option => option.value === item.kind));
          const groupingSource = first ?? (valueType === "string" ? aggregations.find(item => item.kind === "count") : undefined);
          const initial: BayouChartEquation = { expression: "A / B * 100", inputs: [
            { slot: 0, definitionId: inputVersion ? query.definitionId : undefined, version: inputVersion?.version,
              aggregation: first?.kind === "percentiles" ? { kind: "percentiles", values: [first.values[0]!] } : { kind: first?.kind ?? (valueType === "string" ? "approx_distinct" : "sum") }, filters: inputVersion ? query.filters ?? [] : [], groupBy: groupingSource?.groupBy ?? [] },
            { slot: 1, aggregation: { kind: "sum" }, filters: [], groupBy: [] },
          ] };
          onPatch({ sourceKind: "inline_equation", equation: query.equation ?? initial }, false);
        },
      }, mode.label);
    }),
  );
  const header = h("div", { style: { ...STYLES.row, justifyContent: "space-between", borderBottom: `1px solid ${BORDER}`, paddingBottom: 8 } },
    modePicker,
    h(Dropdown, { id: "bayou-namespace", label: "Namespace", inline: true, options: namespaceOptions, value: namespaceValue,
      loading: namespacesLoading, createCustomValue: true, width: 24,
      placeholder: "Choose a namespace", onChange: (option) => onNamespace(option.value) }));
  if (query.sourceKind === "inline_equation" || query.sourceKind === "analysis") return h("div", { style: STYLES.root, "data-testid": "bayou-equation-editor" },
    header,
    h("p", { style: STYLES.equationHint }, query.sourceKind === "analysis" ? "Analyze stored observations. Saved with this panel and available to alert rules." : "Combine metrics here. Saved with this panel."),
    namespacesError ? h("p", { role: "alert", style: STYLES.warning }, namespacesError,
      h("button", { type: "button", onClick: onRetryNamespaces }, "Retry namespaces")) : null,
    definitionsError ? h("p", { role: "alert", style: STYLES.warning }, definitionsError,
      h("button", { type: "button", onClick: onRetryDefinitions }, "Retry metrics")) : null,
    namespaceUnavailable ? h("p", { role: "alert", style: STYLES.warning }, "Saved namespace is unavailable. Choose a readable namespace.") : null,
    h(ChartEquationEditor, { query, resolvedQuery, templateError, templateOptions, resolveTemplate, definitions: catalog, loading, disabled: !scoped || loading || !!definitionsError, onPatch, pendingInputs, autoRun, isAutoRunCurrent, labelValues, loadingLabels, labelErrors, onLoadLabelValues }),
  );
  const definitionValue = definition || (query.definitionId && !loading && scoped) ? query.definitionId : null;
  const versionOptions: Option[] = derived
    ? [
      { value: "current", label: `Current · v${derived.currentVersion}` },
      // A derived version can change formula and dimensions outright, so there
      // is no compatible history to chart together: exactly one resolves.
      ...Array.from({ length: derived.currentVersion }, (_, index) => ({ value: `v:${index + 1}`, label: `Version ${index + 1}` })),
    ]
    : base ? [
      { value: "current", label: `Current · v${base.currentVersion}` },
      ...base.versions.map((item) => ({ value: `v:${item.version}`, label: `Version ${item.version}` })),
      // An incompatible history cannot be charted, so it is absent from the menu
      // rather than offered and then refused.
      ...base.versions.length <= MAX_QUERY_VERSIONS && versionsAreCompatible(base.versions) ? [{ value: "all", label: "All compatible history" }] : [],
    ] : [];
  const versionValue = definition ? version.mode === "number" ? `v:${version.number}` : version.mode : null;
  const functionLimitReached = aggregations.length >= MAX_METRIC_FUNCTIONS;
  const availableFunctions = functionLimitReached ? [] : functionOptions.filter(({ value }) => !aggregations.some((item) => item.kind === value));
  const rollups = granularitySeconds > 0 ? rollupOptions(granularitySeconds) : [];
  const rollupNeedsSelection = version.mode === "all" && new Set(versions.map((item) => item.granularitySeconds)).size > 1;
  const rollupValue = query.timeMode === "range" ? "range" : query.bucketSeconds === undefined ? rollupNeedsSelection ? null : "" : String(query.bucketSeconds);
  const rollupOptionsForMode = [
    ...analysisTimeMode !== "series" ? [{ value: "range", label: "Entire range (stat)" }] : [],
    ...analysisTimeMode !== "range" ? [
      ...!rollupNeedsSelection ? [{ value: "", label: metadata || derivedShape ? `Stored resolution · ${formatDuration(granularitySeconds)}` : "Stored resolution" }] : [],
      ...rollups, ...templateOptions,
    ] : [],
  ];
  const filters = query.filters ?? [];
  const filtersUsable = projection.length > 0 && metadataCompatible && catalogKindMatches;
  const incompleteFilters = filters.filter((filter) => filter.values.length === 0).length;
  function changeDefinition(definitionId: string) {
    const nextDefinition = catalog.find((item) => item.definitionId === resolveTemplate(definitionId));
    const sourceKind = derivedTarget ? "derived_metric" : "metric";
    const previousNamespaceId = resolveTemplate(query.namespaceId ?? "");
    const previousDefinitionId = resolveTemplate(query.definitionId ?? "");
    const previous: CatalogIdentity | undefined = pendingDefinition ? pendingDefinition.previous
      : isSelectorUuid(previousNamespaceId) && isSelectorUuid(previousDefinitionId)
        ? { namespaceId: previousNamespaceId, definitionId: previousDefinitionId, kind: sourceKind }
        : undefined;
    if (!nextDefinition) {
      if (definitionId !== query.definitionId && hasTemplate(definitionId)) {
        onPatch({ definitionId, sourceKind }, false, { pendingDefinition: { kind: sourceKind, previous } });
      }
      return;
    }
    if (sameCatalogIdentity(previous, nextDefinition)) {
      if (definitionId !== query.definitionId || pendingDefinition) onPatch({ definitionId });
      return;
    }
    const changes = changeCatalogSource(query, definitionId, nextDefinition, interpolateScalar, applyTemplateVariables);
    if (changes) onPatch(changes);
  }

  function changeVersion(value: string) {
    if (derived) {
      // `all` is never offered for a derived source, and a stray one is refused
      // rather than sent for the API to reject.
      if (value === "all") return;
      onDerivedVersion(derived, value === "current" ? { mode: "current" } : { mode: "number", number: Number(value.slice(2)) });
      return;
    }
    if (!base) return;
    const nextVersion: BayouVersion = value === "all"
      ? { mode: "all" }
      : value === "current"
        ? { mode: "current" }
        : { mode: "number", number: Number(value.slice(2)) };
    const nextVersions = selectedVersions(base, nextVersion);
    const nextMetadata = nextVersions[0];
    if (!nextMetadata || !versionsAreCompatible(nextVersions)) return;
    const differentGranularities = new Set(nextVersions.map((item) => item.granularitySeconds)).size > 1;
    onPatch({
      version: nextVersion,
      ...reconcileMetricVersion(query, nextVersions, interpolateScalar),
      bucketSeconds: nextVersion.mode === "all" && differentGranularities ? compatibleGranularity(nextVersions) : undefined,
    });
  }

  function addFunction(kind: string) {
    if (functionLimitReached || !kind || aggregations.some((item) => item.kind === kind)) return;
    const added = chartedFunction(kind as BayouFunction["kind"], [...DEFAULT_PERCENTILES], []);
    onEditingFunction(null);
    onPatch({ aggregations: orderedAggregations([...aggregations, added], functionOptions) });
  }

  function changeFilter(index: number, changes: Partial<BayouFilter>) {
    onPatch({ filters: filters.map((filter, itemIndex) => itemIndex === index ? { ...filter, ...changes } : filter) });
  }

  return h("div", { style: STYLES.root, "data-testid": "bayou-metric-editor" },
    header,
    namespacesError ? h("p", { style: STYLES.warning, role: "alert" },
      namespacesError,
      " ",
      h("button", { type: "button", style: STYLES.chip, "aria-label": "Retry namespace discovery", onClick: onRetryNamespaces }, "Retry"),
    ) : null,
    // A namespace whose catalog failed is worth retrying on its own; the
    // namespace list itself is fine, so it is not reloaded to get one catalog.
    definitionsError ? h("p", { style: STYLES.warning, role: "alert" },
      definitionsError,
      " ",
      h("button", { type: "button", style: STYLES.chip, "aria-label": "Retry definition discovery", onClick: onRetryDefinitions }, "Retry"),
    ) : null,
    // A target carrying a definition but no namespace cannot be repaired here:
    // which namespace owns that UUID is the question, so the form asks it.
    namespaceUnset && query.definitionId !== undefined
      ? h("p", { style: STYLES.warning, role: "status" }, "Select a namespace — this target names a definition without one and charts nothing until a namespace is chosen.")
      : null,
    namespaceUnavailable
      ? h("p", { style: STYLES.warning, role: "status" }, "Saved namespace is unavailable — this panel charts nothing until a readable namespace is chosen.")
      : null,
    !namespacesLoading && !namespacesError && namespaces.length === 0
      ? h("p", { style: STYLES.muted }, "No namespace is readable with this query credential.")
      : null,
    !metadataCompatible ? h("p", { style: STYLES.warning }, "The selected historical versions use incompatible value types or labels. Choose a specific version.") : null,
    catalogError && catalogError !== dependencyError ? h("p", { role: "alert", style: STYLES.warning }, catalogError) : null,
    h("div", { style: { ...STYLES.row, alignItems: "flex-end", gap: 4, padding: "4px 0" } },
      h(Dropdown, {
        id: "bayou-metric",
        label: "Metric",
        stacked: true,
        prefixIcon: definition ? definitionIcon(definition) : undefined,
        title: definition ? definitionKindLabel(definition) : undefined,
        options: definitionOptions,
        value: definitionValue,
        placeholder: loading
          ? "Discovering definitions…"
          : !scoped ? "Select a namespace" : definitions.length === 0 ? "This namespace holds no definitions" : "Choose a metric definition",
        loading,
        disabled: !scoped,
        createCustomValue: true,
        width: "auto",
        minWidth: 30,
        maxWidth: 48,
        onChange: (option) => changeDefinition(option.value),
      }),
      h("span", { style: { ...STYLES.picker, justifyContent: "center", height: 32, width: 32 } }, h(IconButton, {
        name: "search",
        tooltip: "Browse the catalog with full descriptions",
        variant: "secondary",
        // An empty namespace is worth opening: the drawer is where it says so.
        disabled: !scoped,
        onClick: () => onExplorer({ open: true, search: "" }),
      })),
    ),
    h("div", { style: { ...STYLES.row, borderTop: `1px solid ${BORDER}`, paddingTop: 16 } },
      h("span", { style: STYLES.rowLabel }, "Granularity"),
      h(Dropdown, {
        id: "bayou-rollup",
        label: "Granularity",
        options: rollupOptionsForMode,
        createCustomValue: analysisTimeMode !== "range",
        title: "Choose the time interval for each data point, or use a variable containing seconds or a duration such as 5m.",
        value: rollupValue,
        placeholder: "Choose a compatible granularity",
        disabled: !scoped || (derivedTarget ? !derivedShape : !metadata || !metadataCompatible),
        width: 30,
        onChange: (option) => {
          const timeMode = option.value === "range" ? "range" : "series";
          if (!analysisTimeMode || timeMode === analysisTimeMode) onPatch({ timeMode, bucketSeconds: selectedInterval(option.value) });
        },
      }),
    ),
    // A derived source explains itself where a base metric offers functions:
    // the panel cannot change what it computes, so it says what that is.
    historicalDerived?.loading ? h("p", { role: "status", style: STYLES.muted }, "Loading saved equation version…") : null,
    historicalDerived?.error ? h("p", { role: "alert", style: STYLES.warning }, historicalDerived.error) : null,
    derivedShape ? h("div", { style: STYLES.row },
      h("span", { style: STYLES.rowLabel }, "Derived"),
      h("span", {
        style: derivedShape.status === "current" ? STYLES.tagOff : STYLES.tagOn,
        "aria-label": "Derived metric status",
      }, DERIVED_STATUS[derivedShape.status]),
      h("span", { style: STYLES.muted }, `minimum granularity ${formatDuration(derivedShape.minimumGranularitySeconds)}${derivedShape.outputUnit ? ` · unit ${derivedShape.outputUnit}` : ""}`),
    ) : null,
    derivedShape ? h("p", { style: STYLES.expression, "aria-label": "Formula summary" }, derivedShape.formulaSummary) : null,
    derivedShape?.analysis ? h("p", { style: STYLES.muted, role: "status" },
      `Contains saved analysis calculations. Sampling and ranking must be off.${derivedShape.analysis.timeMode ? ` Requires ${derivedShape.analysis.timeMode === "range" ? "Entire range (stat)" : "time series"}.` : ""} ${derivedShape.analysis.notices.join(" ")}`) : null,
    dependencyError ? h("p", { role: "alert", style: STYLES.warning }, dependencyError) : null,
    derivedShape && derivedShape.dependencyIssues.length ? h("div", { style: STYLES.subRow },
      ...derivedShape.dependencyIssues.map((issue) => h("span", {
        key: `${issue.slot}:${issue.alias}`,
        style: STYLES.muted,
      }, `${issue.alias} ${DEPENDENCY_ISSUE[issue.issue]}${issue.unavailableReason ? ` (${issue.unavailableReason})` : ""}`)),
    ) : null,
    // Grouping is target-wide for a derived source, so it gets a row of its own
    // rather than living inside a function it does not have.
    derivedTarget ? h("div", { style: STYLES.row },
      h("span", { style: STYLES.rowLabel }, "Group by"),
      projection.length === 0
        ? h("span", { style: STYLES.muted }, derivedShape ? "This derived metric declares no dimensions" : "No dimension metadata available")
        : h("div", { style: STYLES.tags }, projection.map((name) => {
          const selected = groupBy.includes(name);
          return h("button", {
            key: name,
            type: "button",
            style: selected ? STYLES.tagOn : STYLES.tagOff,
            "aria-label": `${selected ? "Ungroup" : "Group"} by ${name}`,
            "aria-pressed": selected,
            onClick: () => {
              // Dimension order, not click order, keeps legends stable.
              const next = [...projection.filter((item) => item === name ? !selected : groupBy.includes(item)), ...groupBy.filter(item => !projection.includes(item))];
              onPatch({ groupBy: next.length ? next : undefined });
            },
          }, name);
        })),
      ...undeclaredGrouping.map(name => h("button", { key: name, type: "button", style: STYLES.chipOff,
        "aria-label": `Remove undeclared grouping ${name}`,
        onClick: () => onPatch({ groupBy: groupBy.filter(item => item !== name) }),
      }, `${name} (undeclared) ×`)),
      templateOptions.length || groupBy.some(hasTemplate) ? h(FilterValues, { id: "bayou-derived-group-variable", label: "Grouping variable", values: groupBy.filter(hasTemplate),
        discovered: [], loading: false, templateOptions, onChange: (variables) => onPatch({ groupBy: [...groupBy.filter((key) => !hasTemplate(key)), ...variables] }), onRetry: () => {} }) : null,
      projection.length > 0 && groupBy.length === 0
        ? h("span", { style: STYLES.muted }, query.timeMode === "range" ? "One stat across every series" : "Charts one line across every series")
        : null,
    ) : null,
    derivedTarget && derivedShape?.analysis ? query.ranking ? h("button", { type: "button", style: STYLES.textAction,
      onClick: () => onPatch({ ranking: undefined }) }, "Remove group ranking") : null
      : derivedTarget ? h(RankingEditor, { id: `ranking-${query.refId}`, ranking: query.ranking, timeMode: query.timeMode,
        grouped: groupBy.length > 0, disabled: !derivedShape, onChange: (ranking) => onPatch({ ranking }) }) : null,
    derivedTarget ? null : h("div", { style: { ...STYLES.row, borderTop: `1px solid ${BORDER}`, paddingTop: 16 } },
      h("span", { style: STYLES.rowLabel }, "Functions"),
      // The picker owns this row alone and the selection flows left to right on
      // the row beneath it, so neither the control that adds a function nor an
      // already-placed chip moves as the selection grows.
      // A Combobox flushes its pick into its own input when the menu closes, so
      // a control that holds no value is remounted on every add — otherwise it
      // keeps reading as the function it just added and filters its menu with
      // that stale text.
      h(Dropdown, {
        key: `add-function-${availableFunctions.length}`,
        id: "bayou-add-function",
        label: "Add function",
        options: availableFunctions,
        value: null,
        placeholder: "+ function",
        disabled: !metadata || !metadataCompatible || availableFunctions.length === 0,
        title: functionLimitReached ? `At most ${MAX_METRIC_FUNCTIONS} functions can be charted` : availableFunctions.length ? "Chart another function in this panel" : "Every function is already charted",
        // Fixed, not `auto`: the menu can be no narrower than this control, and
        // that is the only lever on it — option descriptions are never measured,
        // and these labels are too short to widen the menu themselves. 30 spacing
        // units (240px) is what the longest gloss needs to read whole.
        width: 30,
        onChange: (option) => addFunction(option.value),
      }),
      // Removing the last function is allowed, so the panel can legitimately
      // hold nothing to chart. Say so where the functions are, not by blanking
      // the panel without explanation.
      aggregations.length === 0
        ? h("span", { style: STYLES.muted }, "No function selected — this panel charts nothing until one is applied")
        : null,
    ),
    !derivedTarget && aggregations.length ? h("div", { style: STYLES.subRow },
      ...aggregations.map((charted, index) => h(SmartFunction, {
        key: `${index}:${charted.kind}`,
        id: `${query.refId}-${index}`, charted, timeMode: query.timeMode, ranksVersions: versions.length > 1,
        labels: labels.map(({ name }) => name), templateOptions,
        open: editingFunctionIndex === index,
        onToggle: () => onEditingFunction(editingFunctionIndex === index ? null : index),
        onChange: (next: BayouFunction) => onPatch({
          aggregations: aggregations.map((item, itemIndex) => itemIndex === index ? next : item),
        }),
        onRemove: () => {
          onEditingFunction(null);
          onPatch({ aggregations: aggregations.filter((_, itemIndex) => itemIndex !== index) });
        },
      })),
    ) : null,
    h("div", { style: { ...STYLES.row, borderTop: `1px solid ${BORDER}`, paddingTop: 16 } },
      h("span", { style: STYLES.rowLabel }, "Filters"),
      h("button", {
        type: "button",
        style: { ...STYLES.textAction, opacity: filtersUsable ? 0.85 : 0.45 },
        disabled: !filtersUsable,
        title: filtersUsable
          ? derivedTarget ? "Filter on a canonical dimension" : "Filter on a declared label"
          : derivedTarget ? "This derived metric declares no dimensions to filter on" : "This metric declares no labels to filter on",
        onClick: () => {
          const label = projection[0];
          if (!label) return;
          onPatch({ filters: [...filters, { label, op: "in", values: [] }] });
        },
      }, "+ filter"),
      incompleteFilters ? h("span", { style: STYLES.muted }, `${incompleteFilters} filter${incompleteFilters === 1 ? "" : "s"} without a value ${incompleteFilters === 1 ? "is" : "are"} ignored`) : null,
    ),
    ...filters.map((filter, index) => {
      const key = labelDiscoveryKey(query, filter.label, undefined, catalogLabelDiscovery);
      return h("div", { key: `${index}:${filter.label}`, style: STYLES.subRow },
        h(Dropdown, {
          id: `bayou-filter-${index}-label`,
          label: "Filter label",
          options: [...projection.map((name) => ({ value: name, label: name })), ...templateOptions],
          createCustomValue: true,
          value: filter.label,
          width: "auto",
          minWidth: 12,
          maxWidth: 24,
          onChange: (option) => {
            changeFilter(index, { label: option.value, values: [] });
          },
        }),
        h(Dropdown, {
          id: `bayou-filter-${index}-operator`,
          label: "Filter operator",
          options: FILTER_OPERATORS,
          value: filter.op,
          width: "auto",
          minWidth: 8,
          maxWidth: 14,
          onChange: (option) => changeFilter(index, { op: option.value as BayouFilter["op"] }),
        }),
        h(FilterValues, { id: `bayou-filter-${index}-value`, label: "Add filter value", values: filter.values,
          templateOptions, discovered: labelValues.get(key) ?? [], loading: loadingLabels.has(key), error: labelErrors.get(key),
          onChange: (values) => changeFilter(index, { values }), onRetry: () => onLoadLabelValues(filter.label) }),
        h("button", {
          type: "button",
          style: STYLES.remove,
          "aria-label": `Remove ${filter.label} filter`,
          title: `Remove ${filter.label} filter`,
          onClick: () => onPatch({ filters: filters.filter((_, itemIndex) => itemIndex !== index) }),
        }, "×"),
      );
    }),
    h("details", { key: "catalog-advanced", "data-testid": "bayou-metric-advanced" },
      h("summary", { style: STYLES.advancedSummary, title: "Advanced query options" }, "Advanced",
        version.mode === "number" ? ` · pinned to v${version.number}` : version.mode === "all" ? " · all versions" : ""),
      // Restore Grafana's inherited box sizing across the browser's details content wrapper.
      h("div", { style: { ...STYLES.section, boxSizing: "border-box", gap: 16, paddingTop: 12 } },
        h(SamplingOptions, { query, onPatch, savedAnalysis: !!derivedShape?.analysis, metadataPending: derivedTarget && !derivedShape }),
        h(TimeOffset, { value: query.offsetSeconds, onChange: (offsetSeconds) => onPatch({ offsetSeconds }) }),
        h("div", { style: STYLES.field },
          h(Dropdown, {
            id: "bayou-version",
            label: "Version",
            stacked: true,
            options: versionOptions,
            value: versionValue,
            disabled: !catalogKindMatches,
            loading: derivedVersionSelection?.loading,
            width: 30,
            onChange: (option) => changeVersion(option.value),
          }),
          derivedVersionSelection?.loading ? h("p", { role: "status", style: STYLES.muted }, "Loading selected saved equation version…") : null,
          derivedVersionSelection?.error && derivedVersionSelection.error !== dependencyError ? h("p", { role: "alert", style: STYLES.warning }, derivedVersionSelection.error) : null,
          h("p", { style: STYLES.muted }, "Uses the current version by default. Pin a version only when you need a fixed definition.")))),
    explorer.open ? h(MetricCatalog, {
      definitions: catalog,
      namespaceName: namespace?.name ?? "",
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

function rankingLimit(percentiles: number[]): number {
  return Math.floor(MAX_QUERY_SERIES / Math.max(1, percentiles.length));
}

function rankingLabel(ranking: SeriesRanking, timeMode?: "series" | "range"): string {
  const basis = timeMode === "range" || ranking.by === "range" ? "entire range" : ranking.by === "peak" ? "peak" : "latest";
  return `${ranking.direction === "top" ? "Top" : "Bottom"} ${ranking.limit} by ${ranking.percentile ? `p${ranking.percentile * 100} · ` : ""}${basis}`;
}

/** Visible beside grouping/results, never buried in Advanced. Custom counts
 * commit on blur/Enter, so half-typed numbers cannot run a query. */
function RankingEditor({ id, ranking, grouped, timeMode, percentiles = [], disabled, onChange }: {
  id: string; ranking?: SeriesRanking; grouped: boolean; timeMode?: "series" | "range";
  percentiles?: number[]; disabled?: boolean; onChange(ranking: SeriesRanking | undefined): void;
}) {
  const [error, setError] = React.useState<string | undefined>(undefined);
  const [count, setCount] = React.useState(String(ranking?.limit ?? 10));
  React.useEffect(() => { setCount(String(ranking?.limit ?? 10)); setError(undefined); }, [ranking?.limit]);
  if (!grouped && !ranking) return null;
  const maximum = rankingLimit(percentiles);
  const commitCount = (text: string) => {
    const value = Number(text);
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(value) || value < 1 || value > maximum) {
      setError(`Enter a whole group count from 1 to ${maximum}.`); return;
    }
    setError(undefined);
    if (ranking && value !== ranking.limit) onChange({ ...ranking, limit: value });
  };
  return h("div", { style: { ...STYLES.section, borderTop: `1px solid ${BORDER}`, paddingTop: 9 }, role: "group", "aria-label": "Group ranking" },
    h("div", { style: STYLES.row },
      h(Dropdown, { id: `${id}-show`, label: "Limit groups", stacked: true, width: 16,
        options: selectedFirst([{ value: "all", label: "All groups" }, { value: "top", label: "Top" }, { value: "bottom", label: "Bottom" }], ranking?.direction ?? "all"),
        value: ranking?.direction ?? "all", disabled,
        onChange: (option) => { setError(undefined); onChange(option.value === "all" ? undefined : {
          direction: option.value as "top" | "bottom", limit: ranking?.limit ?? 10, by: ranking?.by ?? "range",
          ...(percentiles.length ? { percentile: ranking?.percentile ?? percentiles.at(-1)! } : {}),
        }); } }),
      ranking ? h("div", { style: STYLES.field },
        h("label", { htmlFor: `${id}-count`, style: STYLES.fieldLabel }, "Groups"),
        h("input", { id: `${id}-count`, type: "number", min: 1, max: maximum, step: 1,
          value: count, disabled, style: { ...STYLES.input, width: 96, boxSizing: "border-box" },
          title: `Enter a whole number from 1 to ${maximum}. Press Enter or leave the field to apply.`,
          "aria-invalid": !!error, "aria-describedby": error ? `${id}-error` : undefined,
          onChange: (event: InputEvent) => { setCount(event.target.value); setError(undefined); },
          onBlur: (event: InputEvent) => commitCount(event.target.value),
          onKeyDown: (event: { key: string; currentTarget: { value: string }; preventDefault(): void }) => {
            if (event.key === "Enter") { event.preventDefault(); commitCount(event.currentTarget.value); }
          } })) : null,
      ranking && timeMode !== "range" ? h(Dropdown, { id: `${id}-by`, label: "Rank by", stacked: true, width: 24,
        value: ranking.by, disabled,
        options: selectedFirst([{ value: "range", label: "Entire range", description: "Aggregate over the full range" },
          { value: "peak", label: "Peak", description: "Highest chart value" },
          { value: "latest", label: "Latest", description: "Last present chart value" }], ranking.by),
        onChange: (option) => onChange({ ...ranking, by: option.value as SeriesRanking["by"] }) }) : null,
      ranking && percentiles.length > 1 ? h(Dropdown, { id: `${id}-percentile`, label: "Rank percentile", stacked: true, width: 18,
        value: String(ranking.percentile), disabled,
        options: selectedFirst(percentiles.map(p => ({ value: String(p), label: `p${p * 100}` })), String(ranking.percentile)),
        onChange: (option) => onChange({ ...ranking, percentile: Number(option.value) }) }) : null),
    error ? h("p", { id: `${id}-error`, role: "alert", style: STYLES.warning }, error) : null,
    h("p", { style: STYLES.muted }, !ranking ? "Limit busy charts to the groups you want to see."
      : timeMode === "range" ? "Ranks each group's entire-range value."
      : `Keeps the same groups across this time range.${percentiles.length > 1 ? " All selected percentiles stay together." : ""}${ranking.by === "latest" ? " Missing values are not zero." : ""}`));
}

function TimeOffset({ value, label = "Time offset", disabled, onChange }: { value?: number | string; label?: string; disabled?: boolean; onChange(value: string | undefined): void }) {
  const selected = typeof value === "number" ? formatOffset(value) : value ?? "";
  const presets = [{ value: "", label: "None" }, { value: "1h", label: "1 hour ago" }, { value: "1d", label: "1 day ago" }, { value: "1w", label: "1 week ago" }];
  // Grafana 12.4 seeds the keyboard highlight from the selected option's index,
  // even after filtering. Keep it at zero so Enter selects a lone custom value.
  const options = [presets.find((option) => option.value === selected) ?? { value: selected, label: selected },
    ...presets.filter((option) => option.value !== selected)];
  return h("div", { style: STYLES.field },
    h(Dropdown, { id: `offset-${label.replaceAll(" ", "-")}`, label, stacked: true, width: 30, createCustomValue: true,
      value: selected, options, disabled,
      onChange: (option) => onChange(option.value || undefined) }),
    h("p", { style: STYLES.muted }, "Earlier data, aligned to this period (1d = 24h)"));
}

function AnalysisOptions({ analysis, timeMode, onPatch }: { analysis: BayouAnalysis; timeMode?: "series" | "range"; onPatch(changes: Partial<BayouQuery>, run?: boolean): void }) {
  const op = analysis.operation;
  const patch = (operation: AnalysisOperation) => onPatch({ analysis: { ...analysis, operation } }, false);
  const modes: { value: AnalysisOperation["kind"]; label: string; operation: AnalysisOperation }[] = [
    { value: "trend", label: "Trend", operation: { kind: "trend", output: "slope" } },
    { value: "correlation", label: "Correlation", operation: { kind: "correlation" } },
    { value: "slo", label: "SLO", operation: { kind: "slo", output: "compliance", objective: 0.99 } },
    { value: "set", label: "Set comparison", operation: { kind: "set", output: "intersection" } },
  ];
  const outputs = op.kind === "trend" ? ["slope", "line", "time_to_threshold"] : op.kind === "slo" ? ["compliance", "burn_rate", "budget_remaining"] : op.kind === "set" ? ["union", "intersection", "difference", "jaccard", "intersection_ratio"] : [];
  return h("div", { style: STYLES.section },
    h("div", { style: STYLES.row },
      h(Dropdown, { id: "analysis-kind", label: "Analysis", stacked: true, value: op.kind, options: selectedFirst(modes, op.kind), width: 24,
        onChange: option => {
          const operation = modes.find(mode => mode.value === option.value)!.operation;
          const inputs = Array.from({ length: operation.kind === "trend" ? 1 : 2 }, (_, slot): BayouEquationInput => ({
            ...analysis.inputs[slot], slot, filters: analysis.inputs[slot]?.filters ?? [], groupBy: analysis.inputs[0]?.groupBy ?? [],
            aggregation: { kind: operation.kind === "set" ? "approx_distinct" : operation.kind === "slo" ? "count" : "avg" },
          }));
          onPatch({ timeMode: ["trend", "correlation"].includes(operation.kind) ? "series" : timeMode, analysis: { ...analysis, operation, inputs } }, false);
        } }),
      outputs.length ? h(Dropdown, { id: "analysis-output", label: "Output", stacked: true, value: op.kind === "correlation" ? "" : op.output,
        options: selectedFirst(outputs.map(value => ({ value, label: value === "intersection_ratio" ? "Intersection / B" : value.replaceAll("_", " ") })), op.kind === "correlation" ? "" : op.output), width: 24,
        onChange: option => {
          if (op.kind === "trend") patch({ kind: "trend", output: option.value as "slope" | "line" | "time_to_threshold", ...(option.value === "time_to_threshold" ? { threshold: op.threshold ?? 100 } : {}) });
          else if (op.kind === "slo") patch({ ...op, output: option.value as "compliance" | "burn_rate" | "budget_remaining" });
          else if (op.kind === "set") patch({ ...op, output: option.value as "union" | "intersection" | "difference" | "jaccard" | "intersection_ratio" });
        } }) : null,
      op.kind === "trend" && op.output === "time_to_threshold" ? h("label", { style: STYLES.field }, "Upper threshold",
        h("input", { type: "number", step: "any", style: STYLES.input, value: op.threshold ?? "", onChange: (event: InputEvent) => patch({ ...op, threshold: event.target.value === "" ? undefined : Number(event.target.value) }) })) : null,
      op.kind === "slo" ? h("label", { style: STYLES.field }, "Objective (0–1)",
        h("input", { type: "number", min: 0, max: 1, step: 0.001, style: STYLES.input, value: op.objective, onChange: (event: InputEvent) => patch({ ...op, objective: Number(event.target.value) }) })) : null),
    h("p", { style: STYLES.equationHint }, op.kind === "slo" ? "A = good observations; B = total observations. Use counts or summed counters. Budget remaining is the unused fraction of the allowed error rate for this window."
      : op.kind === "set" ? "Both metrics must use the same identifiers, such as player IDs in both. Results are approximate; difference means A minus B. Intersection / B is the fraction of B also present in A. Missing counterparts leave gaps."
      : op.kind === "correlation" ? "Pearson correlation of at least three paired buckets. Missing or constant series produce no value."
      : "Linear fit over at least three buckets. Slope is change per second; time to an upper threshold is estimated from the latest fitted point."));
}

function formulaRunKey(query: BayouQuery, resolved: BayouQuery): string {
  const active = ({ refId, sourceKind, namespaceId, timeMode, offsetSeconds, ranking, sampling, equation, analysis }: BayouQuery): BayouQuery =>
    sourceKind === "analysis" ? { refId, sourceKind, namespaceId, timeMode, analysis }
      : { refId, sourceKind, namespaceId, timeMode, offsetSeconds, ranking, sampling, equation };
  return JSON.stringify([codeDraftTargetKey(active(query)), codeDraftTargetKey(active(resolved))]);
}

function currentFormulaRunKey(query: BayouQuery, datasource: QueryEditorProps["datasource"]): string {
  try { return formulaRunKey(query, datasource.applyTemplateVariables(query)); }
  catch { return formulaRunKey(query, query); }
}

function inputFunctionOptions(valueType: BayouMetricVersionMetadata["valueType"], operation?: AnalysisOperation["kind"]) {
  return metricFunctionOptions(valueType).filter(({ value }) => value !== "top_values"
    && (operation === "set" ? value === "approx_distinct" : operation === "slo" ? ["count", "sum"].includes(value)
      : operation !== undefined || valueType !== "string" || value !== "count"));
}

function pinInput(version: BayouMetricVersionMetadata, operation?: AnalysisOperation["kind"]): Pick<BayouEquationInput, "version" | "aggregation"> {
  return { version: version.version, aggregation: { kind: operation === "slo" ? "count" : version.valueType === "string" ? "approx_distinct" : "sum" } };
}

function selectInputMetric(definition: BayouMetricDefinitionMetadata, previous: InputPin, operation?: AnalysisOperation["kind"]): Partial<BayouEquationInput> | undefined {
  if (definition.definitionId === previous.definitionId && previous.version !== undefined) return { version: previous.version };
  const current = definition.versions.find(version => version.version === definition.currentVersion);
  return current && { ...pinInput(current, operation), filters: [] };
}

function chartProblem(query: BayouQuery, versions: (BayouMetricVersionMetadata | undefined)[]) {
  try { validateChartTarget(query, versions); }
  catch (error) {
    if (!(error instanceof TargetValidationError)) throw error;
    const { field, inputIndex } = error.location;
    const inputs = (query.sourceKind === "analysis" ? query.analysis : query.equation)?.inputs;
    const letter = inputIndex === undefined ? "" : `${inputLetter(inputs![inputIndex]!.slot)}: `;
    const { aggregate, label, granularity } = error.detail;
    const message = (() => {
      switch (field) {
        case "aggregate": return `${aggregate}() is incompatible with the selected metric version. Choose a supported aggregate.`;
        case "group": case "filter": return `${field === "group" ? "split" : "filter"} label ${label} is not declared by the selected metric version. Remove it or choose a matching metric.`;
        case "selector": return "choose string metrics for sets and numeric metrics for trends or correlation.";
        case "version": return `${error.message.charAt(0).toLowerCase()}${error.message.slice(1)}.`;
        case "interval": return granularity === undefined ? error.message : "Choose Auto or an interval compatible with every input.";
        case "offset": return granularity === undefined ? error.message : `time offset must be a multiple of ${granularity}s.`;
        default: return error.message;
      }
    })();
    return { message: letter + message, field };
  }
}

/** A deliberately small, panel-local authoring surface. No alignment wizard. */
export function ChartEquationEditor({ query, resolvedQuery = query, templateError, templateOptions = [], resolveTemplate = (value) => value, definitions, loading, disabled, onPatch, pendingInputs, autoRun, isAutoRunCurrent, labelValues, loadingLabels, labelErrors, onLoadLabelValues }: {
  templateError?: string;
  query: BayouQuery; resolvedQuery?: BayouQuery; templateOptions?: Option[]; resolveTemplate?: (value: string) => string; definitions: BayouDefinitionMetadata[]; loading: boolean; disabled: boolean;
  labelValues: ReadonlyMap<string, string[]>; loadingLabels: ReadonlySet<string>; labelErrors: ReadonlyMap<string, string>;
  onLoadLabelValues(label: string, slot?: number): void;
  onPatch(changes: Partial<BayouQuery>, run?: boolean, options?: BuilderPatchOptions): void;
  pendingInputs?: ReadonlyMap<number, PendingInputSelection>;
  autoRun: FormulaAutoRun;
  isAutoRunCurrent(key: string): boolean;
}) {
  const analysis = query.sourceKind === "analysis" ? query.analysis : undefined;
  const resolvedAnalysis = resolvedQuery.sourceKind === "analysis" ? resolvedQuery.analysis : undefined;
  const equation = analysis ? { ...analysis, expression: "A" } : query.equation ?? { expression: "", inputs: [] };
  const resolvedEquation = resolvedAnalysis ? { ...resolvedAnalysis, expression: "A" } : resolvedQuery.equation ?? equation;
  const commit = (changes: Partial<BayouQuery>, run = false, options?: BuilderPatchOptions) => {
    if (!analysis) { onPatch(changes, run, options); return; }
    const { equation: next, ...rest } = changes;
    onPatch({ ...rest, ...(next ? { analysis: { ...analysis, inputs: next.inputs, name: next.name, bucketSeconds: next.bucketSeconds } } : {}) }, run, options);
  };
  const catalog = definitions.filter((item): item is BayouMetricDefinitionMetadata => item.kind === "metric");
  const versions = resolvedEquation.inputs.map(input => equationInputMetadata(input, catalog));
  const minimum = chartGranularity(versions);
  const operation = analysis?.operation.kind;
  const problem = chartProblem(resolvedQuery, versions);
  const pending = equation.inputs.find(input => pendingInputs?.has(input.slot));
  const problemMessage = pending ? `${inputLetter(pending.slot)}: waiting for the selected metric's version.` : problem?.message;
  const baseInput = equation.inputs[0];
  const patchEquation = (changes: Partial<BayouChartEquation>, options?: BuilderPatchOptions) => commit({ equation: { ...equation, ...changes } }, false, options);
  const patchInput = (slot: number, changes: Partial<BayouEquationInput>, options?: BuilderPatchOptions) => patchEquation({ inputs: equation.inputs.map((input) => input.slot === slot ? { ...input, ...changes } : analysis && changes.groupBy ? { ...input, groupBy: changes.groupBy } : input) }, options);
  const ready = !problemMessage && !disabled && !loading && !templateError;
  const refreshKey = formulaRunKey(query, resolvedQuery);
  React.useEffect(() => {
    autoRun.update(refreshKey, ready, () => onPatch({}, true), () => isAutoRunCurrent(refreshKey));
  }, [autoRun, refreshKey, ready]);
  const runNow = () => { if (ready) autoRun.runNow(refreshKey, () => onPatch({}, true)); };
  return h("div", { style: { ...STYLES.root, gap: 12 } },
    analysis ? h(AnalysisOptions, { analysis, timeMode: query.timeMode, onPatch }) : null,
    h("div", { style: STYLES.section },
      ...equation.inputs.map((input) => {
        const letter = inputLetter(input.slot);
        const definition = catalog.find((item) => item.definitionId === resolveTemplate(input.definitionId ?? ""));
        const metadata = equationInputMetadata({ ...input, definitionId: input.definitionId && resolveTemplate(input.definitionId) }, catalog);
        const functions = inputFunctionOptions(metadata?.valueType ?? "numeric", operation).flatMap(option => option.value === "percentiles"
          ? PERCENTILES.map((value) => ({ value: `p:${value}`, label: `p${value * 100}`, description: "One percentile value per bucket" })) : [option]);
        const selected = input.aggregation.kind === "percentiles" ? `p:${input.aggregation.values[0]}` : input.aggregation.kind;
        if (!functions.some((option) => option.value === selected)) functions.push({ value: selected, label: selected, description: "Selected aggregate" });
        const filters = input.filters;
        const isBase = input === baseInput;
        const splitLabels = metadata?.labels.map(({ name }) => name).filter((name) => analysis || isBase || baseInput!.groupBy.includes(name)) ?? [];
        const rolledUp = baseInput!.groupBy.filter((name) => !input.groupBy.includes(name));
        const changeFilter = (index: number, changes: Partial<BayouFilter>) => patchInput(input.slot, { filters: filters.map((filter, at) => at === index ? { ...filter, ...changes } : filter) });
        return h("div", { key: input.slot, style: { ...STYLES.section, gap: 12, padding: "8px 0" }, role: "group", "aria-label": `Input ${letter}` },
          h("div", { style: STYLES.row },
            h("strong", { style: { fontFamily: "monospace", fontSize: 13, color: ACCENT, width: 22, flexShrink: 0 } }, letter),
            h(Dropdown, { id: `equation-${query.refId}-${letter}-metric`, label: `${letter} metric`, prefixIcon: definition ? "chart-line" : undefined, title: "Metric",
              options: [...catalog.map((item) => ({ value: item.definitionId, label: item.name, description: describeDefinition(item) })),
                ...templateOptions,
                ...input.definitionId && !definition && !hasTemplate(input.definitionId) ? [{ value: input.definitionId, label: "Selected metric unavailable" }] : []],
              value: input.definitionId ?? null, createCustomValue: true, placeholder: loading ? "Loading metrics…" : "Choose a metric", loading, disabled, width: 30,
              onChange: (option) => {
                if (option.value === input.definitionId) return;
                const next = catalog.find((item) => item.definitionId === resolveTemplate(option.value));
                const previous = pendingInputs?.get(input.slot)?.previous
                  ?? { definitionId: resolveTemplate(input.definitionId ?? ""), version: input.version };
                const selection = next && selectInputMetric(next, previous, operation);
                if (selection) {
                  patchInput(input.slot, { definitionId: option.value, ...selection });
                } else if (hasTemplate(option.value)) {
                  patchInput(input.slot, { definitionId: option.value, version: undefined },
                    { pendingInput: { slot: input.slot, selector: option.value, previous } });
                }
              } }),
            h(Dropdown, { id: `equation-${query.refId}-${letter}-function`, label: `${letter} aggregate`, options: functions,
              value: selected, disabled: disabled || !metadata, width: 20,
              onChange: (option) => patchInput(input.slot, { aggregation: option.value.startsWith("p:")
                ? { kind: "percentiles", values: [Number(option.value.slice(2))] } : { kind: option.value as Exclude<BayouFunction["kind"], "percentiles" | "top_values"> } }) }),
            h("button", { type: "button", style: { ...STYLES.textAction, opacity: disabled || !metadata?.labels.length ? 0.4 : 0.8, padding: "3px 6px" },
              "aria-label": `+ Filter ${letter}`, title: `Filter input ${letter}`, disabled: disabled || !metadata?.labels.length,
              onClick: () => patchInput(input.slot, { filters: [...filters, { label: metadata!.labels[0]!.name, op: "in", values: [] }] }) }, "+ Filter"),
            input.offsetSeconds === undefined ? h("button", { type: "button", style: { ...STYLES.textAction, opacity: disabled ? 0.4 : 0.8, padding: "3px 6px" },
              "aria-label": `Add time offset to ${letter}`, title: `Compare input ${letter} with earlier data`, disabled,
              onClick: () => patchInput(input.slot, { offsetSeconds: "" }) }, "+ Time offset") : null,
            analysis ? null : h("button", { type: "button", style: { ...STYLES.textAction, width: 22, textAlign: "center", opacity: equation.inputs.length === 1 ? 0.3 : 0.65 }, "aria-label": `Remove input ${letter}`, title: `Remove input ${letter}`, disabled: equation.inputs.length === 1,
              onClick: () => patchEquation({ inputs: equation.inputs.filter((item) => item.slot !== input.slot) }) }, "×"),
          ),
          h("div", { style: { ...STYLES.row, marginLeft: 32, gap: 6 }, role: "group", "aria-label": `${letter} split by` },
            h("span", { style: STYLES.equationHint }, "Split by"),
            h("button", { type: "button", style: input.groupBy.length ? STYLES.tagOff : STYLES.tagOn,
              "aria-label": `${letter} total`, "aria-pressed": input.groupBy.length === 0, disabled,
              onClick: () => patchInput(input.slot, { groupBy: [] }) }, "None · total"),
            ...[...new Set([...splitLabels, ...input.groupBy])].map((label) => {
              const selected = input.groupBy.includes(label);
              return h("button", { key: label, type: "button", style: selected ? STYLES.tagOn : STYLES.tagOff,
                "aria-label": `${selected ? "Ungroup" : "Group"} ${letter} by ${label}`, "aria-pressed": selected, disabled,
                onClick: () => patchInput(input.slot, { groupBy: selected ? input.groupBy.filter((name) => name !== label) : [...input.groupBy, label] }) }, label);
            }),
            templateOptions.length || input.groupBy.some(hasTemplate) ? h(FilterValues, { id: `equation-${query.refId}-${letter}-group-variable`, label: `${letter} grouping variable`,
              values: input.groupBy.filter(hasTemplate), discovered: [], loading: false, templateOptions,
              onChange: (variables) => patchInput(input.slot, { groupBy: [...input.groupBy.filter((key) => !hasTemplate(key)), ...variables] }), onRetry: () => {} }) : null,
            h("span", { style: STYLES.equationHint }, analysis && equation.inputs.length > 1 ? "Both inputs use the same groups" : isBase ? "Defines the chart groups"
              : input.groupBy.length === 0 ? query.timeMode === "range" ? "One range total, shared across chart groups" : "One total per bucket, shared across chart groups"
              : rolledUp.length ? `Shared across ${rolledUp.join(", ")} within each ${input.groupBy.join(", ")}` : "Matches chart groups")),
          input.offsetSeconds !== undefined ? h("div", { style: { ...STYLES.row, alignItems: "flex-start", marginLeft: 32 } },
            h(TimeOffset, { label: `${letter} time offset`, value: input.offsetSeconds, disabled, onChange: (offsetSeconds) => patchInput(input.slot, { offsetSeconds }) }),
            h("button", { type: "button", style: { ...STYLES.textAction, marginTop: 22 }, "aria-label": `Remove time offset from ${letter}`, title: "Remove time offset", disabled,
              onClick: () => patchInput(input.slot, { offsetSeconds: undefined }) }, "×")) : null,
          ...filters.map((filter, index) => {
            const key = labelDiscoveryKey(query, filter.label, input.slot);
            return h("div", { key: `${index}:${filter.label}`, style: { ...STYLES.row, marginLeft: 28, paddingLeft: 12, borderLeft: `2px solid ${BORDER}` } },
              h(Dropdown, { id: `equation-${query.refId}-${letter}-filter-${index}`, label: `${letter} filter label`, width: 16,
                options: [...(metadata?.labels.map(({ name }) => ({ value: name, label: name })) ?? []), ...templateOptions], value: filter.label, createCustomValue: true,
                onChange: (option) => changeFilter(index, { label: option.value, values: [] }) }),
              h(Dropdown, { id: `equation-${query.refId}-${letter}-operator-${index}`, label: `${letter} filter operator`, options: FILTER_OPERATORS, value: filter.op, width: 10,
                onChange: (option) => changeFilter(index, { op: option.value as BayouFilter["op"] }) }),
              h(FilterValues, { id: `equation-${query.refId}-${letter}-value-${index}`, label: `${letter} filter value`, values: filter.values,
                templateOptions, discovered: labelValues.get(key) ?? [], loading: loadingLabels.has(key), error: labelErrors.get(key), disabled: disabled || !metadata,
                onChange: (values) => changeFilter(index, { values }), onRetry: () => onLoadLabelValues(filter.label, input.slot) }),
              h("button", { type: "button", style: STYLES.textAction, "aria-label": `Remove ${letter} filter ${index + 1}`, title: "Remove filter",
                onClick: () => patchInput(input.slot, { filters: filters.filter((_, at) => at !== index) }) }, "×"),
              filter.values.length === 0 ? h("span", { style: STYLES.muted }, "Choose a value to apply") : null,
            );
          }),
        );
      }),
      analysis ? null : h("button", { type: "button", style: { ...STYLES.textAction, marginLeft: 28, justifySelf: "start", opacity: equation.inputs.length >= 4 || disabled ? 0.4 : 0.8 }, disabled: equation.inputs.length >= 4 || disabled,
        onClick: () => {
          const slot = [0, 1, 2, 3].find((slot) => !equation.inputs.some((input) => input.slot === slot))!;
          patchEquation({ inputs: [...equation.inputs, { slot, aggregation: { kind: "sum" }, filters: [], groupBy: [] }] });
        } }, "+ Add input"),
    ),
    analysis ? h("div", { style: STYLES.section },
      problemMessage ? h("p", { role: "status", style: STYLES.warning }, problemMessage) : null,
      h("button", { type: "button", style: STYLES.textAction, "aria-label": "Run analysis", disabled: !ready, onClick: runNow }, "Run analysis")) : h("div", { style: { ...STYLES.section, gap: 10, maxWidth: 640, width: "100%", boxSizing: "border-box" } },
      h("div", { style: { ...STYLES.row, justifyContent: "space-between" } },
        h("label", { htmlFor: `equation-${query.refId}-expression`, style: STYLES.fieldLabel }, "Formula"),
        h("div", { style: STYLES.row },
          h("span", { style: STYLES.equationHint }, ready ? "Updates automatically" : "Auto-update paused"),
          h("button", { type: "button", "aria-label": "Run equation", title: "Run now (Ctrl/Cmd+Enter)",
            style: { ...STYLES.textAction, fontSize: 11, opacity: ready ? 0.8 : 0.4 }, disabled: !ready, onClick: runNow }, "Run now"))),
      h("textarea", { id: `equation-${query.refId}-expression`, style: { ...STYLES.input, boxSizing: "border-box", fontFamily: "monospace", fontSize: 14, lineHeight: 1.6, height: 82, minHeight: 82, maxHeight: 240, resize: "vertical", padding: "10px 12px" },
        value: equation.expression, rows: 2, spellCheck: false, placeholder: "A / B * 100", maxLength: 2048,
        "aria-invalid": problem?.field === "request", "aria-describedby": `equation-${query.refId}-help`,
        onChange: (event: InputEvent) => patchEquation({ expression: event.target.value }),
        onKeyDown: (event: { key: string; ctrlKey?: boolean; metaKey?: boolean; preventDefault(): void }) => {
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); runNow(); }
        } }),
      h("div", { style: { ...STYLES.row, gap: 12 } }, h("span", { style: STYLES.equationHint }, "Examples"),
        ...[{ name: "Percentage", text: "A / B * 100" }, { name: "Ratio", text: "A / B" }, { name: "Difference", text: "A - B" }, { name: "Sum", text: "A + B" }].map((example) =>
          h("button", { key: example.name, type: "button", style: { ...STYLES.textAction, fontSize: 11, textDecoration: "underline", textUnderlineOffset: 3, opacity: 0.85 }, title: example.text, onClick: () => {
            const inputs = [...equation.inputs];
            for (const slot of [0, 1]) if (!inputs.some((input) => input.slot === slot)) inputs.push({ slot, aggregation: { kind: "sum" }, filters: [], groupBy: [] });
            patchEquation({ expression: example.text, inputs });
          } }, example.name))),
      h("p", { id: `equation-${query.refId}-help`, style: STYLES.equationHint }, "Use input letters, numbers, numeric $variables, + − * / and parentheses."),
      problemMessage ? h("p", { role: "status", style: STYLES.warning }, problemMessage) : null),
    h("div", { style: STYLES.row },
      h(Dropdown, { id: `equation-${query.refId}-interval`, label: "Interval", inline: true, width: 20,
        options: [...(analysis && ["trend", "correlation"].includes(analysis.operation.kind) ? [] : [{ value: "range", label: "Entire range (stat)" }]), { value: "", label: minimum ? `Auto · ${formatDuration(minimum)}` : "Auto" }, ...(minimum ? rollupOptions(minimum) : []), ...templateOptions],
        createCustomValue: true, title: "Choose an interval or a variable containing seconds or a duration such as 5m.",
        value: query.timeMode === "range" ? "range" : equation.bucketSeconds === undefined ? "" : String(equation.bucketSeconds), disabled: disabled || !minimum,
        onChange: (option) => commit({ timeMode: option.value === "range" ? "range" : "series", equation: { ...equation, bucketSeconds: selectedInterval(option.value) } }, false) }),
      h("label", { style: { ...STYLES.row, marginLeft: 8, flex: 1 } }, "Legend", h("input", { style: { ...STYLES.input, width: 220 }, value: equation.name ?? "", placeholder: analysis ? "Analysis (default)" : "Formula (default)", maxLength: analysis ? MAX_ANALYSIS_LEGEND_LENGTH : MAX_FORMULA_LEGEND_LENGTH,
        onChange: (event: InputEvent) => patchEquation({ name: event.target.value }) }))),
    analysis && ["slo", "set"].includes(analysis.operation.kind) ? h("p", { style: STYLES.equationHint }, "Entire range (stat) merges each input’s full window before calculating one stat per group. Use input offsets to compare different windows.") : null,
    analysis ? null : h(RankingEditor, { id: `ranking-${query.refId}`, ranking: query.ranking, timeMode: query.timeMode,
      grouped: (baseInput?.groupBy.length ?? 0) > 0, disabled,
      onChange: (ranking) => onPatch({ ranking }, false) }),
    h("details", { key: "equation-advanced", "data-testid": "bayou-equation-advanced" },
      h("summary", { style: STYLES.advancedSummary, title: "Advanced equation options" }, "Advanced",
        ...equation.inputs.flatMap((input) => {
          const definition = catalog.find((item) => item.definitionId === resolveTemplate(input.definitionId ?? ""));
          return definition && input.version && input.version !== definition.currentVersion ? [` · ${inputLetter(input.slot)} pinned to v${input.version}`] : [];
        })),
      h("div", { style: { ...STYLES.section, boxSizing: "border-box", gap: 10, paddingTop: 12 } },
        analysis ? null : h(SamplingOptions, { query, onPatch: commit }),
        analysis ? null : h(TimeOffset, { value: query.offsetSeconds, onChange: (offsetSeconds) => onPatch({ offsetSeconds }, false) }),
        h("p", { style: STYLES.muted }, "Inputs keep the version selected when added. Change a version only when you need a different definition."),
        h("div", { style: STYLES.row }, ...equation.inputs.map((input) => {
          const letter = inputLetter(input.slot);
          const definition = catalog.find((item) => item.definitionId === resolveTemplate(input.definitionId ?? ""));
          return h(Dropdown, { key: input.slot, id: `equation-${query.refId}-${letter}-version`, label: `${letter} version`, inline: true,
            options: definition?.versions.map((version) => ({ value: String(version.version), label: `v${version.version}${version.version === definition.currentVersion ? " · latest" : ""}` })) ?? [],
            value: input.version ? String(input.version) : null, placeholder: "Version", disabled: disabled || !definition, width: 18, title: "Pinned version — later metric changes do not update this input",
            onChange: (option) => {
              const version = definition!.versions.find((item) => item.version === Number(option.value))!;
              patchInput(input.slot, { ...pinInput(version, operation), filters: [] });
            } });
        })))),
    h("p", { style: STYLES.equationHint }, "Missing inputs or division by zero leave gaps."),
  );
}

export function QueryEditor({ query, datasource, range, onChange, onRunQuery }: QueryEditorProps) {
  const [snapshot, setSnapshot] = React.useState({ datasource, state: INITIAL_SESSION_STATE });
  const state = snapshot.datasource === datasource ? snapshot.state : INITIAL_SESSION_STATE;
  // Grafana delivers query props asynchronously after `onChange`; the session
  // owns the current target between those deliveries while this holder exposes
  // the latest prop identity for synchronization.
  const live = React.useRef({ query, datasource, range, onChange, onRunQuery });
  live.current = { query, datasource, range, onChange, onRunQuery };
  function editorRange() {
    const to = live.current.range?.to.toDate() ?? new Date();
    return { from: live.current.range?.from.toDate() ?? new Date(to.getTime() - 60 * 60_000), to };
  }
  // Builder can unmount when Code opens; its validated debounce belongs to the target editor.
  const [autoRun] = React.useState(() => new FormulaAutoRun(currentFormulaRunKey(query, datasource)));
  React.useLayoutEffect(() => {
    autoRun.markRun(currentFormulaRunKey(live.current.query, datasource));
    return () => autoRun.cancel();
  }, [autoRun, datasource]);
  const [session] = React.useState(() => new EditorSession({
    get datasource() { return live.current.datasource; },
    query: () => live.current.query,
    range: editorRange,
    commit: (next, run) => {
      if (run) autoRun.markRun(currentFormulaRunKey(next, live.current.datasource));
      live.current.onChange(next);
      if (run) live.current.onRunQuery();
    },
    changed: state => setSnapshot({ datasource: live.current.datasource, state }),
  }));

  session.synchronizeQuery(query);
  const target = session.query();

  const templateOptions = datasource.templateOptions();
  const resolveTemplate = (value: string) => {
    try { return canonicalSelectorId(datasource.resolveTemplate(value)); } catch { return value; }
  };
  let resolvedQuery = target;
  let templateError = "";
  try { resolvedQuery = datasource.applyTemplateVariables(target); }
  catch (cause) { templateError = cause instanceof Error ? cause.message : "Variable interpolation failed"; }
  const scopeContext = resolveTemplate(target.namespaceId ?? "");
  const codeActive = React.useRef(false);
  const [authoringMode, setAuthoringMode] = React.useState<"builder" | "code">("builder");
  React.useEffect(() => { void session.start(); }, [datasource, session]);
  React.useEffect(() => { session.refreshScope(); }, [target, scopeContext, session]);

  const resolveDefinition = (query: BayouQuery, definitions = session.snapshot().definitions) => {
    const namespaceId = resolveTemplate(query.namespaceId ?? "");
    const definitionId = resolveTemplate(query.definitionId ?? "");
    return definitions.find(item => item.namespaceId === namespaceId && item.definitionId === definitionId);
  };
  const definition = resolveDefinition(target, state.definitions);
  const derived = target.sourceKind === "derived_metric" && definition?.kind === "derived_metric" ? definition : undefined;
  const derivedId = derived?.definitionId ?? "";
  const pinnedVersion = target.version?.mode === "number" ? target.version.number : undefined;
  const historyKey = derived && pinnedVersion !== undefined && pinnedVersion !== derived.currentVersion
    ? `${scopeContext}/${derivedId}/${pinnedVersion}` : "";
  type HistoricalVersion = { datasource: QueryEditorProps["datasource"]; key: string; version?: BayouDerivedVersionMetadata; error?: string };
  const [{ revision: historyRevision, result: history }, setHistory] = React.useState<{ revision: number; result?: HistoricalVersion }>({ revision: 0 });
  const targetKey = codeDraftTargetKey(target);
  const versionSelectionKey = JSON.stringify([targetKey, scopeContext, derivedId]);
  const [versionSelection, setVersionSelection] = React.useState<{ datasource: QueryEditorProps["datasource"]; key: string; loading: boolean; error?: string } | null>(null);
  const versionRequest = React.useRef(0);
  React.useLayoutEffect(() => {
    setVersionSelection(previous => previous?.datasource === datasource && previous.key === versionSelectionKey ? previous : null);
    return () => { ++versionRequest.current; };
  }, [datasource, versionSelectionKey]);
  React.useEffect(() => {
    if (!historyKey || (history?.datasource === datasource && history.key === historyKey && history.version)) return;
    let cancelled = false;
    const publish = (result: HistoricalVersion) => {
      if (!cancelled) setHistory(previous => previous.revision === historyRevision ? { ...previous, result } : previous);
    };
    void datasource.getDerivedVersions(scopeContext, derivedId).then(versions => {
      const version = versions.find(item => item.version === pinnedVersion);
      publish(version ? { datasource, key: historyKey, version } : { datasource, key: historyKey, error: "Saved equation version is unavailable." });
    }, () => publish({ datasource, key: historyKey, error: "Could not load saved equation version metadata." }));
    return () => { cancelled = true; };
  }, [datasource, historyKey, scopeContext, derivedId, pinnedVersion, historyRevision]);

  const historicalDerived = historyKey
    ? history?.datasource === datasource && history.key === historyKey
      ? { loading: false, version: history.version, error: history.error }
      : { loading: true }
    : undefined;
  const discoveryShape = target.version?.mode === "all" ? undefined : historicalDerived ? historicalDerived.version : derived;
  const derivedLabelDiscovery: CatalogLabelDiscovery | undefined = discoveryShape && !unavailableDependencyError(discoveryShape) ? {
    version: "version" in discoveryShape ? discoveryShape.version : discoveryShape.currentVersion,
    timeMode: discoveryShape.analysis?.timeMode ?? "range",
  } : undefined;
  const catalogError = !templateError && target.definitionId && target.sourceKind !== "inline_equation" && target.sourceKind !== "analysis"
    && !state.namespacesLoading && !state.definitionsLoading && !state.definitionsError && !historicalDerived?.loading && !historicalDerived?.error
    && state.namespaces.some(({ id }) => id === scopeContext)
    ? catalogProblem(resolvedQuery, definition, discoveryShape) : undefined;
  // Saved rows and time-range changes discover values without requiring focus.
  const discoveryContext = session.labelDiscoveryContext(derivedLabelDiscovery);
  React.useEffect(() => {
    session.refreshLabelValues(derivedLabelDiscovery);
  }, [discoveryContext, range?.from.toDate().getTime(), range?.to.toDate().getTime(), state.definitions]);

  // Only explicit Builder selections can reconcile. Each retained draft owns
  // its selections within the same target, datasource and resolved namespace.
  const pendingSelections = React.useRef<PendingBuilderSelections | undefined>(undefined);
  function ownedSelections(query: BayouQuery) {
    const pending = pendingSelections.current;
    return pending?.datasource === datasource && pending.key === codeDraftTargetKey(query)
      && pending.scope === resolveTemplate(query.namespaceId ?? "") ? pending : undefined;
  }
  React.useLayoutEffect(() => {
    if (!ownedSelections(session.query())) pendingSelections.current = undefined;
  }, [datasource, session, targetKey, scopeContext]);
  const pending = ownedSelections(target);
  const pendingInputs = target.sourceKind === "analysis" ? pending?.analysis
    : target.sourceKind === "inline_equation" ? pending?.equation : undefined;
  const inputSelectorContext = JSON.stringify(Array.from(pendingInputs?.values() ?? [], ({ selector }) => resolveTemplate(selector)));
  React.useEffect(() => {
    if (codeActive.current || live.current.datasource !== datasource || session.query() !== target) return;
    const pending = ownedSelections(target);
    if (!pending) return;
    if (target.sourceKind !== "inline_equation" && target.sourceKind !== "analysis" && pending.definition && target.definitionId) {
      if (!definition || resolveDefinition(target) !== definition) return;
      const { previous } = pending.definition;
      pending.definition = undefined;
      if (sameCatalogIdentity(previous, definition)) return;
      const changes = reconcileDefinition(target, target.definitionId, definition);
      if (changes && codeDraftTargetKey({ ...target, ...changes }) !== pending.key) patch(changes, false);
      return;
    }
    const analysis = target.sourceKind === "analysis" ? target.analysis : undefined;
    const equation = target.sourceKind === "inline_equation" ? target.equation : undefined;
    const chart = analysis ?? equation;
    const selections = analysis ? pending.analysis : pending.equation;
    if (!chart || !selections.size) return;
    const { namespaces, definitions, definitionsLoading, definitionsError } = session.snapshot();
    if (definitionsLoading || definitionsError || !namespaces.some(item => item.id === scopeContext)
      || resolveTemplate(target.namespaceId ?? "") !== scopeContext) return;
    let changed = false;
    const inputs = chart.inputs.map(input => {
      const selection = selections.get(input.slot);
      if (!selection) return input;
      const definitionId = resolveTemplate(selection.selector);
      const metric = definitions.find((item): item is BayouMetricDefinitionMetadata =>
        item.kind === "metric" && item.namespaceId === scopeContext && item.definitionId === definitionId);
      const pin = metric && selectInputMetric(metric, selection.previous, analysis?.operation.kind);
      if (!pin) return input;
      changed = true;
      return { ...input, ...pin };
    });
    if (changed) patch(analysis ? { analysis: { ...analysis, inputs } } : { equation: { ...equation!, inputs } }, false);
  }, [authoringMode, target, definition, datasource, session, scopeContext, state.namespaces, state.definitions, state.definitionsLoading, state.definitionsError, inputSelectorContext]);

  function reconcileDefinition(target: BayouQuery, selector: string, definition: BayouDefinitionMetadata): Partial<BayouQuery> | undefined {
    const resolve = (value: string) => datasource.resolveTemplate(value);
    const interpolate = (target: BayouQuery) => datasource.applyTemplateVariables(target);
    // A deferred edit to a base metric keeps compatible functions the author
    // may have edited while waiting, rather than seeding the default function.
    if (definition.kind === "metric" && target.sourceKind !== "derived_metric") {
      const current = { mode: "current" } as const;
      let version = target.version ?? current;
      let versions = selectedVersions(definition, version);
      if (!versions.length || !versionsAreCompatible(versions) || versions.length > MAX_QUERY_VERSIONS) {
        version = current;
        versions = selectedVersions(definition, version);
      }
      if (!versions.length) return;
      const widths = versions.map(item => item.granularitySeconds);
      const bucket = target.bucketSeconds;
      return { sourceKind: "metric", version, ...reconcileMetricVersion(target, versions, resolve),
        bucketSeconds: bucket !== undefined && durationFits(bucket, bucketSeconds, widths, resolve) ? bucket
          : new Set(widths).size > 1 ? compatibleGranularity(versions) : undefined };
    }
    return changeCatalogSource(target, selector, definition, resolve, interpolate);
  }

  function patch(changes: Partial<BayouQuery>, run = true, options?: BuilderPatchOptions & { shape?: BayouDerivedDefinitionMetadata | BayouDerivedVersionMetadata }) {
    // A validated Formula debounce may still request a run while Code is open.
    if (live.current.datasource !== datasource || (codeActive.current && Object.keys(changes).length > 0)) return;
    const current = session.query();
    const next = { ...current, ...changes };
    const pending = ownedSelections(current);
    const catalog = next.sourceKind !== "inline_equation" && next.sourceKind !== "analysis";
    if ("definitionId" in changes || "version" in changes) {
      // Label discovery invalidates on effective keys, not authored selector changes.
      session.setEditingFunctionIndex(null);
      setVersionSelection(null);
      ++versionRequest.current;
    }
    const pendingDefinition = options?.pendingDefinition
      ?? (!("definitionId" in changes) && !("version" in changes) ? pending?.definition : undefined);
    const retainInputs = (draft: "equation" | "analysis", active: boolean) => {
      const added = active ? options?.pendingInput : undefined;
      const inputs = new Map<number, PendingInputSelection>();
      for (const input of next[draft]?.inputs ?? []) {
        const selection = added?.slot === input.slot ? added : pending?.[draft].get(input.slot);
        if (selection && input.version === undefined && input.definitionId === selection.selector) inputs.set(input.slot, selection);
      }
      return inputs;
    };
    const equation = retainInputs("equation", next.sourceKind === "inline_equation");
    const analysis = retainInputs("analysis", next.sourceKind === "analysis");
    pendingSelections.current = pendingDefinition || equation.size || analysis.size
      ? { datasource, key: codeDraftTargetKey(next), scope: resolveTemplate(next.namespaceId ?? ""), definition: pendingDefinition, equation, analysis }
      : undefined;
    if (run) {
      try {
        const resolved = datasource.applyTemplateVariables(next);
        const { definitions, definitionsLoading, definitionsError, namespaces } = session.snapshot();
        const scoped = definitions.filter(item => item.namespaceId === resolved.namespaceId);
        run = (!catalog || !pendingDefinition) && !definitionsLoading && !definitionsError && namespaces.some(item => item.id === resolved.namespaceId);
        if (run && catalog) {
          const source = scoped.find(item => item.definitionId === resolved.definitionId);
          let shape = options?.shape;
          if (source?.kind === "derived_metric" && !shape && next.version?.mode !== "all") {
            const number = next.version?.mode === "number" ? next.version.number : source.currentVersion;
            const key = `${source.namespaceId}/${source.definitionId}/${number}`;
            shape = number === source.currentVersion ? source
              : history?.datasource === datasource && history.key === key ? history.version : undefined;
          }
          run = !catalogProblem(resolved, source, shape);
        } else if (run) {
          const chart = resolved.sourceKind === "analysis" ? resolved.analysis : resolved.equation;
          validateChartTarget(resolved, chart?.inputs.map(input => equationInputMetadata(input, scoped)) ?? []);
        }
      } catch { run = false; }
    }
    // Entering Formula or Analysis from the catalog is a mount, not an edit.
    if (!run && changes.sourceKind && current.sourceKind !== "inline_equation" && current.sourceKind !== "analysis") {
      autoRun.markRun(currentFormulaRunKey(next, datasource));
    }
    session.patchTarget(changes, run);
  }

  function selectNamespace(namespaceId: string) {
    const current = session.query();
    const pending = ownedSelections(current);
    const scope = resolveTemplate(namespaceId);
    pendingSelections.current = pending && isSelectorUuid(scope) && scope === pending.scope
      ? { ...pending, key: codeDraftTargetKey({ ...current, namespaceId }) }
      : undefined;
    session.selectNamespace(namespaceId);
  }

  async function selectDerivedVersion(definition: BayouDerivedDefinitionMetadata, version: BayouDerivedVersion) {
    const origin = session.query();
    const matchesSelection = () => !codeActive.current && live.current.datasource === datasource && codeDraftTargetKey(session.query()) === targetKey
      && resolveTemplate(origin.namespaceId ?? "") === scopeContext && resolveTemplate(origin.definitionId ?? "") === definition.definitionId;
    if (!matchesSelection()) return;
    const request = ++versionRequest.current;
    const stillSelected = () => versionRequest.current === request && matchesSelection();
    const number = version.mode === "number" ? version.number : definition.currentVersion;
    const selection = { datasource, key: versionSelectionKey };
    let shape: BayouDerivedDefinitionMetadata | BayouDerivedVersionMetadata = definition;
    let nextHistory: HistoricalVersion | undefined;
    if (number !== definition.currentVersion) {
      const key = `${scopeContext}/${definition.definitionId}/${number}`;
      let historical = history?.datasource === datasource && history.key === key ? history.version : undefined;
      if (!historical) {
        setVersionSelection({ ...selection, loading: true });
        try {
          historical = (await datasource.getDerivedVersions(scopeContext, definition.definitionId)).find(item => item.version === number);
        } catch {
          if (stillSelected()) setVersionSelection({ ...selection, loading: false, error: "Could not load saved equation version metadata." });
          return;
        }
        if (!stillSelected()) return;
        if (!historical) {
          setVersionSelection({ ...selection, loading: false, error: "Saved equation version is unavailable." });
          return;
        }
      }
      nextHistory = { datasource, key, version: historical };
      shape = historical;
    }
    const error = unavailableDependencyError(shape);
    if (error) {
      setVersionSelection({ ...selection, loading: false, error });
      return;
    }
    if (nextHistory) setHistory(previous => ({ ...previous, result: nextHistory }));
    patch({ version, ...reconcileDerivedShape(origin, shape, value => datasource.resolveTemplate(value), target => datasource.applyTemplateVariables(target)) }, true, { shape });
  }

  return h("div", null, templateError ? h("p", { role: "alert", style: STYLES.warning }, templateError) : null, h(BayouQLEditor, {
    target, datasource, variables: templateOptions, templateContext: JSON.stringify([codeDraftTargetKey(resolvedQuery), templateError]),
    catalog: { namespaces: state.namespaces, definitions: state.definitions },
    range: range && { from: range.from.toDate(), to: range.to.toDate() },
    onModeChange: mode => {
      codeActive.current = mode === "code";
      setAuthoringMode(mode);
      session.setCatalogDiscoveryMode(codeActive.current ? "metadata-only" : "builder");
      if (codeActive.current) {
        ++versionRequest.current;
        setVersionSelection(null);
      }
    },
    apply: (next, catalog, originKey) => {
      const applied = session.applyCodeTarget(next, catalog, originKey, datasource);
      if (applied) {
        pendingSelections.current = undefined;
        ++versionRequest.current;
        setVersionSelection(null);
        // Explicit Apply refreshed discovery, even if the pin did not change.
        setHistory(previous => ({ revision: previous.revision + 1 }));
      }
      return applied;
    },
    builder: () => h(QueryEditorForm, {
      query: target,
      templateOptions, resolveTemplate: (value: string) => datasource.resolveTemplate(value),
      applyTemplateVariables: (target: BayouQuery) => datasource.applyTemplateVariables(target), resolvedQuery, templateError, catalogError,
      namespaces: state.namespaces,
      namespacesLoading: state.namespacesLoading,
      namespacesError: state.namespacesError,
      definitions: state.definitions,
      historicalDerived,
      catalogLabelDiscovery: session.catalogLabelDiscovery(derivedLabelDiscovery),
      derivedVersionSelection: versionSelection?.datasource === datasource && versionSelection.key === versionSelectionKey ? versionSelection : undefined,
      loading: state.definitionsLoading,
      definitionsError: state.definitionsError,
      labelValues: state.labelValues,
      loadingLabels: state.loadingLabels,
      labelErrors: state.labelErrors,
      explorer: state.explorer,
      editingFunctionIndex: state.editingFunctionIndex,
      onPatch: patch,
      pendingDefinition: pending?.definition,
      pendingInputs,
      onDerivedVersion: selectDerivedVersion,
      autoRun,
      isAutoRunCurrent: (key: string) => datasource === live.current.datasource && key === currentFormulaRunKey(session.query(), datasource),
      onNamespace: selectNamespace,
      onRetryNamespaces: () => session.retryNamespaces(),
      onRetryDefinitions: () => session.retryDefinitions(),
      onLoadLabelValues: (label: string, slot?: number) => session.loadLabelValues(label, slot, derivedLabelDiscovery),
      onEditingFunction: (index: number | null) => session.setEditingFunctionIndex(index),
      onExplorer: (changes: Partial<ExplorerState>) => session.setExplorer(changes),
    }),
  }));
}

export function ConfigEditor({ options, onOptionsChange }: ConfigEditorProps) {
  return h("div", { style: STYLES.config },
    h("p", null, "Grafana uses HTTP for discovery. Set a gRPC origin for dashboard and alert queries, or leave it blank to query over HTTP."),
    h("label", { style: STYLES.field },
      h("span", { style: STYLES.fieldLabel }, "BayouDB API origin"),
      h("input", {
        style: STYLES.input,
        type: "url",
        value: options.jsonData.apiUrl ?? "",
        placeholder: "https://bayou.example.com",
        required: true,
        onChange: (event: InputEvent) => onOptionsChange({
          ...options,
          jsonData: { ...options.jsonData, apiUrl: event.target.value },
        }),
      }),
    ),
    h("label", { style: STYLES.field },
      h("span", { style: STYLES.fieldLabel }, "Query gRPC origin (optional)"),
      h("input", {
        style: STYLES.input,
        type: "url",
        value: options.jsonData.grpcUrl ?? "",
        placeholder: "https://query.example.com",
        onChange: (event: InputEvent) => onOptionsChange({
          ...options,
          jsonData: { ...options.jsonData, grpcUrl: event.target.value.trim() },
        }),
      }),
    ),
    h("label", { style: STYLES.field },
      h("span", { style: STYLES.fieldLabel }, options.secureJsonFields?.queryKey ? "Query key (configured; enter to replace)" : "Query key"),
      h("input", {
        style: STYLES.input,
        type: "password",
        value: options.secureJsonData?.queryKey ?? "",
        placeholder: "byq_…",
        onChange: (event: InputEvent) => onOptionsChange({
          ...options,
          secureJsonData: { ...options.secureJsonData, queryKey: event.target.value },
          secureJsonFields: { ...options.secureJsonFields, queryKey: false },
        }),
      }),
    ),
    h("label", { style: { ...STYLES.field, alignItems: "center", display: "flex", gap: 8 } },
      h("input", {
        type: "checkbox",
        checked: options.jsonData.excludeInProgress ?? false,
        style: { accentColor: ACCENT, cursor: "pointer", height: 16, width: 16 },
        onChange: (event: { target: { checked: boolean } }) => onOptionsChange({ ...options, jsonData: { ...options.jsonData, excludeInProgress: event.target.checked } }),
      }),
      h("span", { style: STYLES.fieldLabel }, "Exclude in-progress buckets"),
      h("span", { style: STYLES.muted }, "Hold back the still-filling current bucket on live dashboards so a half-empty interval does not read as a trough. Explicitly historical ranges are unaffected."),
    ),
  );
}
