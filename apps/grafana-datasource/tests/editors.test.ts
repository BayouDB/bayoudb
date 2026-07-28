import { expect, mock, test } from "bun:test";

type ElementNode = { type: unknown; props: Record<string, unknown>; children: unknown[] };
mock.module("react", () => ({
  default: { createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): ElementNode => ({ type, props: props ?? {}, children }) },
}));

function labels(node: unknown): string[] {
  if (!node || typeof node !== "object" || !("children" in node)) return [];
  const element = node as ElementNode;
  const own = element.type === "label" && typeof element.children[0] === "string" ? [element.children[0]] : [];
  return [...own, ...element.children.flatMap(labels)];
}

test("query editor exposes current, explicit-number, and all-history version controls", async () => {
  const { QueryEditor } = await import("../src/editors");
  const changes: unknown[] = [];
  const common = { refId: "A", definitionId: "definition", aggregation: { kind: "sum" as const } };
  const current = QueryEditor({ query: { ...common, version: { mode: "current" } }, onChange: (query) => changes.push(query), onRunQuery: () => {} });
  expect(labels(current)).toContain("Version");
  expect(labels(current)).not.toContain("Version number");

  const numbered = QueryEditor({ query: { ...common, version: { mode: "number", number: 3 } }, onChange: (query) => changes.push(query), onRunQuery: () => {} });
  expect(labels(numbered)).toContain("Version number");

  const all = QueryEditor({ query: { ...common, version: { mode: "all" } }, onChange: (query) => changes.push(query), onRunQuery: () => {} });
  expect(labels(all)).not.toContain("Version number");
});
