import { expect, mock, test } from "bun:test";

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

const definitions = [{
  definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0987a",
  name: "Login latency",
  description: "Observed login duration",
  currentVersion: 3,
  versions: [
    {
      definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0987a",
      metricId: "018f47a8-20cf-7af7-8f14-4fe57df0987b",
      version: 1,
      valueType: "numeric" as const,
      granularitySeconds: 30,
      labels: [{ name: "region", path: "context.region" }, { name: "platform", path: "context.platform" }],
    },
    {
      definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0987a",
      metricId: "018f47a8-20cf-7af7-8f14-4fe57df0987c",
      version: 3,
      valueType: "numeric" as const,
      granularitySeconds: 60,
      labels: [{ name: "region", path: "context.region" }, { name: "platform", path: "context.platform" }],
    },
  ],
}];

test("query builder exposes discovery-backed controls without manual query fields", async () => {
  // Bun must install the React element mock before loading the editor module.
  const { QueryEditorForm } = await import("../src/editors");
  const patches: unknown[] = [];
  const tree = QueryEditorForm({
    query: {
      refId: "A",
      definitionId: definitions[0]!.definitionId,
      version: { mode: "current" },
      aggregation: { kind: "sum" },
      groupBy: [],
      filters: [],
    },
    definitions,
    loading: false,
    error: null,
    labelValues: new Map(),
    loadingLabels: new Set(),
    onPatch: (patch) => patches.push(patch),
    onLoadLabelValues: () => {},
  });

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

  const groupSelect = elements(tree, "select").find((element) => element.props["aria-label"] === "Add group-by label");
  expect(groupSelect).toBeDefined();
  (groupSelect!.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: "region" } });
  expect(patches.at(-1)).toEqual({ groupBy: ["region"] });
});

test("query builder renders percentile presets and discovered filter values", async () => {
  // Bun must install the React element mock before loading the editor module.
  const { QueryEditorForm } = await import("../src/editors");
  const patches: unknown[] = [];
  const requested: string[] = [];
  const tree = QueryEditorForm({
    query: {
      refId: "A",
      definitionId: definitions[0]!.definitionId,
      version: { mode: "number", number: 3 },
      aggregation: { kind: "percentiles", values: [0.5, 0.99] },
      groupBy: ["region"],
      filters: [{ label: "platform", op: "equals", value: "web" }],
    },
    definitions,
    loading: false,
    error: null,
    labelValues: new Map([["platform", ["ios", "web"]]]),
    loadingLabels: new Set(),
    onPatch: (patch) => patches.push(patch),
    onLoadLabelValues: (label) => requested.push(label),
  });

  const rendered = text(tree);
  expect(rendered).toContain("p50");
  expect(rendered).toContain("p99");
  expect(rendered).toContain("ios");
  expect(rendered).toContain("web");
  expect(rendered).toContain("region ×");
  expect(elements(tree, "input")).toHaveLength(0);

  const valueSelect = elements(tree, "select").find((element) => text(element).includes("Choose a value") && text(element).includes("web"));
  expect(valueSelect).toBeDefined();
  (valueSelect!.props.onFocus as () => void)();
  expect(requested).toEqual(["platform"]);
});
