import { expect, mock, test } from "bun:test";

import type { BayouDefinitionMetadata, BayouQuery } from "../src/types";

type ElementNode = { type: unknown; props: Record<string, unknown>; children: unknown[] };
mock.module("react", () => ({
  default: {
    createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): unknown => {
      const flattened = children.flat(Number.POSITIVE_INFINITY);
      if (typeof type === "function") return type({ ...(props ?? {}), children: flattened });
      return { type, props: props ?? {}, children: flattened } satisfies ElementNode;
    },
  },
}));

function elements(node: unknown, type?: string): ElementNode[] {
  if (!node || typeof node !== "object" || !("children" in node)) return [];
  const element = node as ElementNode;
  const descendants = element.children.flatMap((child) => elements(child, type));
  return typeof element.type === "string" && (!type || element.type === type) ? [element, ...descendants] : descendants;
}

function text(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object" || !("children" in node)) return "";
  return (node as ElementNode).children.map(text).join(" ");
}

const labels = [{ name: "region", path: "context.region" }, { name: "platform", path: "context.platform" }];
const definitions: BayouDefinitionMetadata[] = [{
  definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0987a",
  name: "Login latency",
  description: "Observed login duration",
  currentVersion: 3,
  versions: [
    { definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0987a", metricId: "018f47a8-20cf-7af7-8f14-4fe57df0987b", version: 1, valueType: "numeric", granularitySeconds: 30, labels },
    { definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0987a", metricId: "018f47a8-20cf-7af7-8f14-4fe57df0987c", version: 3, valueType: "numeric", granularitySeconds: 60, labels },
  ],
}, {
  definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0aaaa",
  name: "Checkout revenue",
  description: "Order totals per checkout",
  currentVersion: 1,
  versions: [
    { definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0aaaa", metricId: "018f47a8-20cf-7af7-8f14-4fe57df0aaab", version: 1, valueType: "numeric", granularitySeconds: 60, labels: [] },
  ],
}];

type FormProps = Parameters<typeof import("../src/editors").QueryEditorForm>[0];
type Harness = { tree: unknown; patches: Array<Partial<BayouQuery>>; requested: string[]; explorer: unknown[]; editing: Array<string | null> };

// Bun must install the React element mock before the editor module is loaded.
async function render(overrides: Partial<FormProps> & { query: BayouQuery }): Promise<Harness> {
  const { QueryEditorForm } = await import("../src/editors");
  const patches: Array<Partial<BayouQuery>> = [];
  const requested: string[] = [];
  const explorer: unknown[] = [];
  const editing: Array<string | null> = [];
  const tree = QueryEditorForm({
    definitions,
    loading: false,
    error: null,
    labelValues: new Map(),
    loadingLabels: new Set(),
    explorer: { open: false, search: "" },
    editing: null,
    onPatch: (patch) => patches.push(patch),
    onLoadLabelValues: (label) => requested.push(label),
    onExplorer: (changes) => explorer.push(changes),
    onEditing: (kind) => editing.push(kind),
    ...overrides,
  });
  return { tree, patches, requested, explorer, editing };
}

const baseQuery: BayouQuery = {
  refId: "A",
  definitionId: definitions[0]!.definitionId,
  version: { mode: "current" },
  aggregations: [{ kind: "sum" }],
  filters: [],
};

test("query builder exposes discovery-backed controls without manual query fields", async () => {
  const { tree } = await render({ query: baseQuery });

  expect(elements(tree, "input")).toHaveLength(0);
  expect(elements(tree, "textarea")).toHaveLength(0);
  const rendered = text(tree);
  expect(rendered).toContain("Login latency");
  expect(rendered).toContain("Current · v3");
  expect(rendered).toContain("Version 1");
  expect(rendered).toContain("All compatible history");
  expect(rendered).toContain("sum()");
  expect(rendered).toContain("Stored resolution");
  expect(rendered).not.toContain("UUID");
  expect(rendered).not.toContain("comma-separated");
  expect(rendered).not.toContain("JSON array");
  expect(rendered).toContain('sum() "Login latency" v3 every 1m');

  // Grouping belongs to each function, so the target has no group-by row of its own.
  expect(elements(tree, "select").find((element) => element.props["aria-label"] === "Add group-by label")).toBeUndefined();
  expect(rendered).not.toContain("Group by");
});

test("functions are added from a picker pinned left of the growing selection", async () => {
  const picker = (tree: unknown) => elements(tree, "select").find((element) => element.props["aria-label"] === "Add function");
  const control = (tree: unknown, ariaLabel: string) => elements(tree, "button").find((element) => element.props["aria-label"] === ariaLabel);
  const add = (tree: unknown, kind: string) =>
    (picker(tree)!.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: kind } });

  const single = await render({ query: baseQuery });
  const rendered = text(single.tree);
  expect(rendered).toContain("+ function");
  // The picker never moves: it sits between the row label and the first chip.
  expect(rendered.indexOf("Functions")).toBeLessThan(rendered.indexOf("+ function"));
  expect(rendered.indexOf("+ function")).toBeLessThan(rendered.indexOf("sum()"));
  // The only selected function has no remove affordance and cannot be dropped.
  expect(control(single.tree, "Remove sum")).toBeUndefined();
  expect(control(single.tree, "Edit sum")).toBeDefined();
  expect(text(picker(single.tree))).not.toContain("sum()");
  add(single.tree, "max");
  expect(single.patches.at(-1)).toEqual({ aggregations: [{ kind: "sum" }, { kind: "max" }] });

  // Menu order, not click order, keeps legends stable across edits.
  const many = await render({ query: { ...baseQuery, aggregations: [{ kind: "count" }, { kind: "max" }] } });
  add(many.tree, "avg");
  expect(many.patches.at(-1)).toEqual({ aggregations: [{ kind: "avg" }, { kind: "max" }, { kind: "count" }] });
  (control(many.tree, "Remove count")!.props.onClick as () => void)();
  expect(many.patches.at(-1)).toEqual({ aggregations: [{ kind: "max" }] });
  expect(many.editing.at(-1)).toBe(null);

  // Exhausting the menu disables the picker in place rather than removing it.
  // Every numeric function must appear here; a new one added to the menu and
  // not to this list leaves the picker enabled and fails the assertion.
  const all = await render({
    query: {
      ...baseQuery,
      aggregations: [
        { kind: "sum" },
        { kind: "avg" },
        { kind: "min" },
        { kind: "max" },
        { kind: "count" },
        { kind: "last" },
        { kind: "first" },
        { kind: "stddev" },
        { kind: "variance" },
        { kind: "percentiles", values: [0.5] },
      ],
    },
  });
  expect(picker(all.tree)!.props.disabled).toBe(true);
  expect(text(picker(all.tree))).toContain("+ function");
});

test("each function label authors its own percentiles and grouping keys", async () => {
  const control = (tree: unknown, ariaLabel: string) => elements(tree, "button").find((element) => element.props["aria-label"] === ariaLabel);

  // Closed, a function is just its expression: the presets live behind the label.
  const closed = await render({ query: { ...baseQuery, aggregations: [{ kind: "percentiles", values: [0.5] }] } });
  expect(text(closed.tree)).toContain("percentiles(0.5)");
  expect(text(closed.tree)).not.toContain("p99.9");
  expect(control(closed.tree, "Edit percentiles")!.props["aria-expanded"]).toBe(false);
  (control(closed.tree, "Edit percentiles")!.props.onClick as () => void)();
  expect(closed.editing.at(-1)).toBe("percentiles");

  const open = await render({
    query: { ...baseQuery, aggregations: [{ kind: "percentiles", values: [0.5], groupBy: ["region"] }] },
    editing: "percentiles",
  });
  expect(text(open.tree)).toContain("percentiles(0.5; region)");
  expect(control(open.tree, "Remove percentile 0.5")!.props.disabled).toBe(true);
  (control(open.tree, "Add percentile 0.75")!.props.onClick as () => void)();
  expect(open.patches.at(-1)).toEqual({ aggregations: [{ kind: "percentiles", values: [0.5, 0.75], groupBy: ["region"] }] });
  // Keys follow declared-label order, not click order, and the last one removed leaves no empty projection.
  (control(open.tree, "Group percentiles by platform")!.props.onClick as () => void)();
  expect(open.patches.at(-1)).toEqual({ aggregations: [{ kind: "percentiles", values: [0.5], groupBy: ["region", "platform"] }] });
  (control(open.tree, "Ungroup percentiles by region")!.props.onClick as () => void)();
  expect(open.patches.at(-1)).toEqual({ aggregations: [{ kind: "percentiles", values: [0.5] }] });

  // A scalar function takes grouping keys alone, and only its own.
  const scalar = await render({
    query: { ...baseQuery, aggregations: [{ kind: "max", groupBy: ["region", "platform"] }, { kind: "percentiles", values: [0.99] }] },
    editing: "max",
  });
  expect(text(scalar.tree)).toContain("max(region, platform)");
  expect(text(scalar.tree)).not.toContain("Percentiles");
  expect(text(scalar.tree)).toContain('max(region, platform), percentiles(0.99) "Login latency" v3 every 1m');
  (control(scalar.tree, "Ungroup max by region")!.props.onClick as () => void)();
  expect(scalar.patches.at(-1)).toEqual({ aggregations: [{ kind: "max", groupBy: ["platform"] }, { kind: "percentiles", values: [0.99] }] });

  const unlabelled = await render({ query: { ...baseQuery, definitionId: definitions[1]!.definitionId }, editing: "sum" });
  expect(text(unlabelled.tree)).toContain("Metric declares no labels");
});

test("discovered filter values render as a removable set for the selected function", async () => {
  const { tree, patches, requested } = await render({
    query: {
      ...baseQuery,
      version: { mode: "number", number: 3 },
      aggregations: [{ kind: "percentiles", values: [0.5, 0.99], groupBy: ["region"] }],
      filters: [{ label: "platform", op: "in", values: ["web"] }],
    },
    labelValues: new Map([["platform", ["android", "ios", "web"]]]),
  });

  const rendered = text(tree);
  expect(rendered).toContain('percentiles(0.5, 0.99; region) "Login latency" v3 {platform in ("web")}');
  expect(elements(tree, "input")).toHaveLength(0);
  expect(requested).toEqual([]);

  // A chosen value is a removable chip; the picker offers only what is left.
  const chip = elements(tree, "button").find((element) => text(element) === "web ×");
  expect(chip).toBeDefined();
  (chip!.props.onClick as () => void)();
  expect(patches.at(-1)).toEqual({ filters: [{ label: "platform", op: "in", values: [] }] });

  const valuePicker = elements(tree, "select").find((element) => element.props["aria-label"] === "Add filter value");
  expect(valuePicker!.props.disabled).toBe(false);
  expect(text(valuePicker)).toContain("android");
  expect(text(valuePicker)).toContain("ios");
  expect(text(valuePicker)).not.toContain("web ");
  (valuePicker!.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: "ios" } });
  expect(patches.at(-1)).toEqual({ filters: [{ label: "platform", op: "in", values: ["ios", "web"] }] });

  const operator = elements(tree, "select").find((element) => element.props["aria-label"] === "Filter operator");
  expect(text(operator)).toBe("in not in");
  (operator!.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: "not_in" } });
  expect(patches.at(-1)).toEqual({ filters: [{ label: "platform", op: "not_in", values: ["web"] }] });
});

test("a filter row is disabled for a metric without labels and never charts an empty value set", async () => {
  const withLabels = await render({ query: baseQuery });
  const addWithLabels = elements(withLabels.tree, "button").find((element) => text(element) === "+ filter");
  expect(addWithLabels!.props.disabled).toBe(false);
  (addWithLabels!.props.onClick as () => void)();
  expect(withLabels.patches.at(-1)).toEqual({ filters: [{ label: "region", op: "in", values: [] }] });
  expect(withLabels.requested).toEqual(["region"]);

  const unlabelled = await render({ query: { ...baseQuery, definitionId: definitions[1]!.definitionId } });
  const addWithout = elements(unlabelled.tree, "button").find((element) => text(element) === "+ filter");
  expect(addWithout!.props.disabled).toBe(true);
  expect(addWithout!.props.title).toBe("This metric declares no labels to filter on");
  expect(text(unlabelled.tree)).not.toContain("+ label");

  // An unfinished row must be announced as ignored rather than silently blanking the chart.
  const unfinished = await render({ query: { ...baseQuery, filters: [{ label: "region", op: "in", values: [] }] } });
  const rendered = text(unfinished.tree);
  expect(rendered).toContain("1 filter without a value is ignored");
  expect(rendered).not.toContain("region in ()");
  const valuePicker = elements(unfinished.tree, "select").find((element) => element.props["aria-label"] === "Add filter value");
  expect(text(valuePicker)).toContain("No values in range");
  expect(valuePicker!.props.disabled).toBe(true);

  const exhausted = await render({
    query: { ...baseQuery, filters: [{ label: "region", op: "in", values: ["eu", "us"] }] },
    labelValues: new Map([["region", ["eu", "us"]]]),
  });
  const exhaustedPicker = elements(exhausted.tree, "select").find((element) => element.props["aria-label"] === "Add filter value");
  expect(text(exhaustedPicker)).toContain("All values selected");
  expect(exhaustedPicker!.props.disabled).toBe(true);
});

test("the metric dropdown opens an explorer that searches names and descriptions", async () => {
  const closed = await render({ query: baseQuery });
  const metricSelect = elements(closed.tree, "select").find((element) => element.props["aria-label"] === "Metric");
  const explorerOption = elements(metricSelect, "option").find((option) => text(option).includes("Metric explorer"));
  expect(explorerOption).toBeDefined();
  (metricSelect!.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: String(explorerOption!.props.value) } });
  expect(closed.explorer.at(-1)).toEqual({ open: true, search: "" });
  expect(closed.patches).toHaveLength(0);

  const open = await render({ query: baseQuery, explorer: { open: true, search: "" } });
  const openText = text(open.tree);
  expect(openText).toContain("Metric explorer");
  expect(openText).toContain("Observed login duration");
  expect(openText).toContain("Order totals per checkout");
  expect(openText).toContain("2 of 2 metrics");
  expect(elements(open.tree, "input")).toHaveLength(1);

  const searched = await render({ query: baseQuery, explorer: { open: true, search: "order totals" } });
  const searchedText = text(searched.tree);
  expect(searchedText).toContain("1 of 2 metrics");
  expect(searchedText).not.toContain("Observed login duration");
  const match = elements(searched.tree, "button").find((element) => text(element).includes("Checkout revenue"));
  (match!.props.onClick as () => void)();
  expect(searched.patches.at(-1)).toEqual({
    definitionId: definitions[1]!.definitionId,
    version: { mode: "current" },
    aggregations: [{ kind: "sum" }],
    bucketSeconds: undefined,
    filters: [],
  });
  expect(searched.explorer.at(-1)).toEqual({ open: false, search: "" });

  const missing = await render({ query: baseQuery, explorer: { open: true, search: "nothing matches this" } });
  expect(text(missing.tree)).toContain("No metric matches this search.");
});
