import { expect, mock, test } from "bun:test";
import { CompletionContext, type CompletionSource } from "@codemirror/autocomplete";
import { EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { MAX_LABEL_FILTERS, MAX_QUERY_SERIES } from "../../web/lib/query/contract";
import { MAX_ANALYSIS_LEGEND_LENGTH, MAX_FORMULA_LEGEND_LENGTH, TOP_VALUES_CATEGORY_LABEL } from "../src/alert-contract";
import { FormulaAutoRun } from "../src/auto-run";
import type { LabelDiscoveryTarget } from "../src/datasource";
import { labelDiscoveryKey } from "../src/session";
import { BayouTemplating } from "../src/templating";
import { templateService } from "./template-service";

import type { BayouDefinitionMetadata, BayouDerivedDefinitionMetadata, BayouDerivedVersionMetadata, BayouQuery } from "../src/types";

type ElementNode = { type: unknown; props: Record<string, unknown>; children: unknown[] };
// Hook state is separate across the authoring-mode boundaries. CodeMirror and
// Grafana remain inert nodes; an unmounted editor runs its effect cleanups.
class EditorHooks {
  private slots: unknown[] = [];
  private effects = new Map<number, { deps: readonly unknown[]; cleanup?: () => void }>();
  private next = 0;
  private renderAgain = false;
  private queued: Array<() => void> = [];
  state(initial: unknown) {
    const index = this.next++;
    if (!(index in this.slots)) this.slots[index] = typeof initial === "function" ? initial() : initial;
    return [this.slots[index], (value: unknown) => {
      this.slots[index] = typeof value === "function" ? value(this.slots[index]) : value;
      this.renderAgain = true;
    }];
  }
  ref(current: unknown) {
    const index = this.next++;
    return this.slots[index] ??= { current };
  }
  effect(effect: () => void | (() => void), deps: readonly unknown[]) {
    const index = this.next++;
    const previous = this.effects.get(index);
    if (!previous || deps.some((dep, i) => dep !== previous.deps[i])) this.queued.push(() => {
      previous?.cleanup?.();
      this.effects.set(index, { deps, cleanup: effect() || undefined });
    });
  }
  render(component: () => unknown) {
    let result: unknown;
    do {
      this.next = 0;
      this.renderAgain = false;
      this.queued = [];
      activeHooks = this;
      try { result = component(); } finally { activeHooks = undefined; }
    } while (this.renderAgain);
    for (const effect of this.queued) effect();
    return result;
  }
  unmount() { for (const { cleanup } of this.effects.values()) cleanup?.(); }
}
let activeHooks: EditorHooks | undefined;
const editorEffect = (effect: () => void | (() => void), deps: readonly unknown[]) => activeHooks?.effect(effect, deps);

mock.module("react", () => ({
  default: {
    useState: (initial: unknown) => activeHooks?.state(initial) ?? [typeof initial === "function" ? initial() : initial, () => {}],
    useRef: (current: unknown) => activeHooks?.ref(current) ?? { current },
    useEffect: editorEffect,
    useLayoutEffect: editorEffect,
    createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): unknown => {
      const flattened = children.flat(Number.POSITIVE_INFINITY);
      if (typeof type === "function" && !(activeHooks && ["BayouQLEditor", "ChartEquationEditor", "CodeDraft", "BayouCodeInput"].includes(type.name))) return type({ ...(props ?? {}), children: flattened });
      return { type, props: props ?? {}, children: flattened } satisfies ElementNode;
    },
  },
}));
// Grafana supplies the dropdowns and the drawer at runtime, so its components
// become inert nodes here. A Combobox's children are what the control offers —
// the placeholder, then every option label and description — so a menu stays as
// assertable as the `<option>` list it replaced.
mock.module("@grafana/ui", () => ({
  Combobox: (props: Record<string, unknown>): unknown => ({
    type: "combobox",
    props,
    children: [
      ...typeof props.placeholder === "string" ? [props.placeholder] : [],
      ...(props.options as Array<{ value: string; label?: string; description?: string; group?: string }>)
        .flatMap((option) => [option.label ?? option.value, ...option.description ? [option.description] : []]),
    ],
  } satisfies ElementNode),
  InlineField: ({ children, ...props }: Record<string, unknown>): unknown =>
    ({ type: "inlinefield", props, children: (children ?? []) as unknown[] } satisfies ElementNode),
  Drawer: ({ children, ...props }: Record<string, unknown>): unknown =>
    ({ type: "drawer", props, children: [props.title, props.subtitle, ...(children ?? []) as unknown[]] } satisfies ElementNode),
  FilterInput: (props: Record<string, unknown>): unknown =>
    ({ type: "filterinput", props, children: [props.placeholder] } satisfies ElementNode),
  Icon: (props: Record<string, unknown>): unknown =>
    ({ type: "icon", props, children: [] } satisfies ElementNode),
  IconButton: (props: Record<string, unknown>): unknown =>
    ({ type: "iconbutton", props, children: [] } satisfies ElementNode),
  Tooltip: ({ children, ...props }: Record<string, unknown>): unknown =>
    ({ type: "tooltip", props, children: (children ?? []) as unknown[] } satisfies ElementNode),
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
  kind: "metric",
  namespaceId: "018f47a8-20cf-7af7-8f14-4fe57df0f001",
  definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0987a",
  name: "login_latency",
  description: "Observed login duration",
  currentVersion: 3,
  versions: [
    { definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0987a", sourceVersionId: "018f47a8-20cf-7af7-8f14-4fe57df0987b", version: 1, valueType: "numeric", granularitySeconds: 30, labels },
    { definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0987a", sourceVersionId: "018f47a8-20cf-7af7-8f14-4fe57df0987c", version: 3, valueType: "numeric", granularitySeconds: 60, labels },
  ],
}, {
  kind: "metric",
  namespaceId: "018f47a8-20cf-7af7-8f14-4fe57df0f001",
  definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0aaaa",
  name: "checkout_revenue",
  description: "Order totals per checkout",
  currentVersion: 1,
  versions: [
    { definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0aaaa", sourceVersionId: "018f47a8-20cf-7af7-8f14-4fe57df0aaab", version: 1, valueType: "numeric", granularitySeconds: 60, labels: [] },
  ],
}];

/** A published derived source: two canonical dimensions, no dependency issues. */
const derivedDefinition: BayouDerivedDefinitionMetadata = {
  kind: "derived_metric",
  namespaceId: "018f47a8-20cf-7af7-8f14-4fe57df0f001",
  definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0cccc",
  name: "checkout_error_share",
  description: "Share of checkouts that failed",
  currentVersion: 2,
  status: "current",
  minimumGranularitySeconds: 60,
  dimensions: [{ id: "018f47a8-20cf-7af7-8f14-4fe57df0e001", name: "region" }, { id: "018f47a8-20cf-7af7-8f14-4fe57df0e002", name: "platform" }],
  outputUnit: "%",
  formulaSummary: "100 * errors / (successes + errors)",
  dependencyIssues: [],
};
const mixedDefinitions: BayouDefinitionMetadata[] = [...definitions, derivedDefinition];
const derivedQuery: BayouQuery = {
  refId: "A",
  namespaceId: "018f47a8-20cf-7af7-8f14-4fe57df0f001",
  sourceKind: "derived_metric",
  definitionId: derivedDefinition.definitionId,
  version: { mode: "current" },
  filters: [],
};

type FormProps = Parameters<typeof import("../src/editors").QueryEditorForm>[0];
type Harness = { tree: unknown; patches: Array<Partial<BayouQuery>>; requested: string[]; explorer: unknown[]; editing: Array<number | null> };
type Dropdown = ElementNode & { props: { id: string; options: Array<{ value: string; label?: string; description?: string; group?: string }>; onChange(option: { value: string }): void } };

/** Each dropdown is addressed by the id its label points at. */
function dropdown(node: unknown, id: string): Dropdown {
  const found = elements(node, "combobox").find((element) => element.props.id === id);
  if (!found) throw new Error(`no dropdown ${id} in ${elements(node, "combobox").map((element) => element.props.id).join(", ")}`);
  return found as Dropdown;
}

function choose(target: Dropdown, value: string): void {
  target.props.onChange({ value });
}

function control(node: unknown, label: string): ElementNode | undefined {
  return elements(node, "button").find((element) => element.props["aria-label"] === label);
}

// Bun must install the React element mock before the editor module is loaded.
async function render(overrides: Partial<FormProps> & { query: BayouQuery; discoveredValues?: Record<string, string[]> }): Promise<Harness> {
  const { QueryEditorForm } = await import("../src/editors");
  const { BayouQLEditor } = await import("../src/code-editor");
  const patches: Array<Partial<BayouQuery>> = [];
  const requested: string[] = [];
  const explorer: unknown[] = [];
  const editing: Array<number | null> = [];
  const form: FormProps = {
    namespaces: [{ id: "018f47a8-20cf-7af7-8f14-4fe57df0f001", name: "default", isDefault: true }],
    namespacesLoading: false,
    namespacesError: null,
    definitions,
    loading: false,
    definitionsError: null,
    loadingLabels: new Set(),
    labelErrors: new Map(),
    explorer: { open: false, search: "" },
    editingFunctionIndex: null,
    onPatch: (patch) => patches.push(patch),
    onDerivedVersion: (_definition, version) => patches.push({ version }),
    autoRun: new FormulaAutoRun(""),
    isAutoRunCurrent: () => true,
    onNamespace: () => {},
    onRetryNamespaces: () => {},
    onRetryDefinitions: () => {},
    onLoadLabelValues: (label) => requested.push(label),
    onEditingFunction: (index) => editing.push(index),
    onExplorer: (changes) => explorer.push(changes),
    ...overrides,
    labelValues: overrides.labelValues ?? new Map(Object.entries(overrides.discoveredValues ?? {}).map(([label, values]) =>
      [labelDiscoveryKey(overrides.query, label), values])),
  };
  const tree = BayouQLEditor({ target: form.query, catalog: { namespaces: form.namespaces, definitions: form.definitions },
    datasource: { getNamespaces: async () => form.namespaces, getQueryDefinitions: async () => form.definitions,
      getDerivedVersions: async () => [], getLabelValues: async () => [], applyTemplateVariables: query => query },
    range: { from: new Date(0), to: new Date(1) }, variables: form.templateOptions ?? [], templateContext: "",
    onModeChange: () => {}, apply: () => undefined, builder: () => QueryEditorForm(form),
  });
  return { tree, patches, requested, explorer, editing };
}

const baseQuery: BayouQuery = {
  refId: "A",
  namespaceId: "018f47a8-20cf-7af7-8f14-4fe57df0f001",
  definitionId: definitions[0]!.definitionId,
  version: { mode: "current" },
  aggregations: [{ kind: "sum" }],
  filters: [],
};

async function codeEditor() {
  const { BayouQLEditor } = await import("../src/code-editor");
  const namespace = { id: baseQuery.namespaceId!, name: "Production", isDefault: true };
  const alternate = { id: "018f47a8-20cf-7af7-8f14-4fe57df0ffff", name: "Staging", isDefault: false };
  const [definition] = definitions;
  const other = { ...definition!, name: "Staging metric", namespaceId: alternate.id };
  let available = [definition!, other];
  const applied: BayouQuery[] = [];
  const props: Parameters<typeof BayouQLEditor>[0] = {
    target: baseQuery, catalog: { namespaces: [namespace, alternate], definitions: [definition!] },
    datasource: { getNamespaces: async () => [namespace, alternate], getQueryDefinitions: async id => available.filter(item => item.namespaceId === id),
      getDerivedVersions: async () => [], getLabelValues: async () => [], applyTemplateVariables: query => query },
    range: { from: new Date(0), to: new Date(1) }, variables: [], templateContext: "",
    onModeChange: () => {},
    apply: target => {
      props.target = { ...target, refId: props.target.refId };
      applied.push(props.target);
      return props.target;
    },
    builder: () => null,
  };
  const root = new EditorHooks();
  let child: { hooks: EditorHooks; key: unknown } | undefined;
  let tree: unknown;
  let code: unknown;
  function redraw() {
    tree = root.render(() => BayouQLEditor(props));
    const node = (tree as ElementNode).children.find(item => item && typeof (item as ElementNode).type === "function") as ElementNode | undefined;
    if (!node || child?.key !== node.props.key) {
      child?.hooks.unmount();
      child = node && { hooks: new EditorHooks(), key: node.props.key };
    }
    code = child && node && child.hooks.render(() => (node.type as (props: unknown) => unknown)(node.props));
  }
  function click(label: string) {
    const button = [...elements(tree, "button"), ...elements(code, "button")].find(node => text(node) === label);
    expect(button).toBeDefined();
    expect(button?.props.disabled).not.toBe(true);
    (button!.props.onClick as () => void)();
    redraw();
  }
  function input() {
    return (code as ElementNode).children.find(item => item && typeof (item as ElementNode).type === "function") as ElementNode;
  }
  redraw();
  return { props, applied, alternate, other, redraw, click, input, edit: (source: string) => {
    (input().props.onEdit as (source: string) => void)(source);
    redraw();
  }, text: () => `${text(tree)} ${text(code)}`, replaceCatalog: (next: BayouDefinitionMetadata[]) => { available = next; },
  close: () => { child?.hooks.unmount(); root.unmount(); } };
}

test("Code blocks a dirty draft and in-flight Apply when Grafana replaces its target", async () => {
  const editor = await codeEditor();
  try {
    editor.click("Code");
    const validDraft = 'namespace "Production" metric login_latency select avg()';
    editor.edit(validDraft);
    const delayed = Promise.withResolvers<BayouDefinitionMetadata[]>();
    editor.props.datasource.getQueryDefinitions = () => delayed.promise;
    editor.click("Apply & Run");
    // Same refId, different query. A different refId is not required to conflict.
    editor.props.target = { ...baseQuery, aggregations: [{ kind: "max" }] };
    editor.redraw();
    delayed.resolve(definitions);
    await Bun.sleep(0);
    expect(editor.applied).toEqual([]);
    expect(editor.text()).toContain("cannot be applied here");
    expect(editor.text()).toContain(validDraft);
    editor.click("Discard Draft & Load Current Target");
    expect(editor.input().props.source).toContain("select max()");
  } finally { editor.close(); }
});

test("Code resets a clean draft on host or datasource replacement and never reuses the old completion context", async () => {
  const editor = await codeEditor();
  try {
    editor.click("Code");
    const previousContext = editor.input().props.completionContext;
    editor.props.target = { ...baseQuery, refId: "B", aggregations: [{ kind: "count" }] };
    editor.redraw();
    expect(editor.input().props.source).toContain("select count()");
    expect(editor.input().props.completionContext).not.toBe(previousContext);
    const replacementContext = editor.input().props.completionContext;
    editor.props.datasource = { ...editor.props.datasource };
    editor.redraw();
    expect(editor.input().props.completionContext).not.toBe(replacementContext);
    editor.edit('namespace "Production" metric login_latency select last()');
    editor.props.datasource = { ...editor.props.datasource };
    editor.redraw();
    expect(editor.text()).toContain("cannot be applied here");
  } finally { editor.close(); }
});

test("Code invalidates outstanding completion on draft-only selector and range changes, not prefix edits", async () => {
  const editor = await codeEditor();
  try {
    const selection = { platform: ["desktop"] };
    const { BayouTemplating } = await import("../src/templating");
    const { templateService } = await import("./template-service");
    const templating = new BayouTemplating(templateService(selection));
    editor.props.datasource.applyTemplateVariables = query => templating.query(query);
    editor.props.datasource.resolveTemplate = value => templating.scalar(value);
    editor.props.range = undefined;
    const requests: { result: ReturnType<typeof Promise.withResolvers<string[]>>; from: number; to: number }[] = [];
    editor.props.datasource.getLabelValues = (_query, _label, _type, from, to) => {
      const result = Promise.withResolvers<string[]>();
      requests.push({ result, from: from.getTime(), to: to.getTime() });
      return result.promise;
    };
    editor.click("Code");
    const prefix = 'namespace Production metric login_latency {platform in ($platform), region in ("';
    const context = () => editor.input().props.completionContext;
    const start = (value: string) => {
      const source = `${prefix}${value})} select avg()`;
      editor.edit(source);
      return (editor.input().props.complete as CompletionSource)(new CompletionContext(EditorState.create({ doc: source }), prefix.length + value.length, true));
    };
    const initial = start("a");
    const oldContext = context();
    await Bun.sleep(0);
    const prefixEdit = start("an");
    expect(context()).toBe(oldContext);
    await Bun.sleep(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.to - requests[0]!.from).toBe(3_600_000);
    selection.platform = ["mobile"];
    editor.redraw();
    const newContext = context();
    expect(newContext).not.toBe(oldContext);
    requests[0]!.result.resolve(["android-old"]);
    expect(await initial).toBeNull();
    expect(await prefixEdit).toBeNull();

    const beforeRangeChange = start("an");
    await Bun.sleep(0);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.from).toBe(requests[0]!.from);
    editor.props.range = { from: new Date(100), to: new Date(200) };
    editor.redraw();
    const changedRangeContext = context();
    expect(changedRangeContext).not.toBe(newContext);
    requests[1]!.result.resolve(["android-before-range-change"]);
    expect(await beforeRangeChange).toBeNull();

    editor.props.range = { from: new Date(100), to: new Date(200) };
    const current = start("and");
    expect(context()).toBe(changedRangeContext);
    await Bun.sleep(0);
    expect(requests).toHaveLength(3);
    expect(requests[2]).toMatchObject({ from: 100, to: 200 });
    requests[2]!.result.resolve(["android-current"]);
    expect((await current)?.options.map(option => option.label)).toEqual(["android-current"]);
  } finally { editor.close(); }
});

test("Format retains the newly authored namespace's names and preserves @current until Apply", async () => {
  const editor = await codeEditor();
  try {
    editor.click("Code");
    editor.edit('namespace "Staging" let A = metric "Staging metric" @current select sum() formula A');
    editor.click("Format");
    await Bun.sleep(0);
    editor.redraw();
    expect(editor.input().props.source).toContain('@current select sum()');
    const reassigned = { ...editor.other, definitionId: definitions[1]!.definitionId };
    editor.replaceCatalog([{ ...editor.other, name: "Renamed" }, reassigned]);
    editor.click("Apply & Run");
    await Bun.sleep(0);
    editor.redraw();
    expect(editor.applied).toEqual([]);
    expect(editor.text()).toContain("now identifies a different source");
    const updated = { ...editor.other, kind: "metric" as const, currentVersion: 4,
      versions: [{ definitionId: editor.other.definitionId, sourceVersionId: editor.other.definitionId, version: 4, granularitySeconds: 60, labels, valueType: "numeric" as const }] };
    editor.replaceCatalog([updated]);
    const staleDiscovery = editor.input().props.completionContext;
    editor.click("Apply & Run");
    await Bun.sleep(0);
    editor.redraw();
    expect(editor.applied[0]?.equation?.inputs[0]?.version).toBe(4);
    expect(editor.input().props.source).toContain('@4 select sum()');
    expect(editor.input().props.completionContext).not.toBe(staleDiscovery);
  } finally { editor.close(); }
});

test("accepting a named catalog completion guards its definition identity on Apply", async () => {
  const editor = await codeEditor();
  try {
    editor.click("Code");
    const prefix = 'namespace "Staging" metric ';
    let state = EditorState.create({ doc: `${prefix}Stag select sum()`, selection: { anchor: prefix.length + 4 } });
    editor.edit(state.doc.toString());
    const complete = editor.input().props.complete as CompletionSource;
    const result = await complete(new CompletionContext(state, state.selection.main.head, true));
    const choice = result?.options.find(option => option.label === editor.other.name);
    if (!choice || typeof choice.apply !== "function") throw new Error("Expected a named catalog completion");
    const view = { get state() { return state; }, dispatch(update: TransactionSpec) {
      state = state.update(update).state;
      (editor.input().props.onEdit as (value: string) => void)(state.doc.toString());
    } } as unknown as EditorView;
    choice.apply(view, choice, result!.from, result!.to!);
    editor.redraw();
    expect(editor.input().props.source).toBe(`${prefix}"Staging metric" select sum()`);
    editor.replaceCatalog([{ ...editor.other, definitionId: definitions[1]!.definitionId }]);
    editor.click("Apply & Run");
    await Bun.sleep(0);
    editor.redraw();
    expect(editor.applied).toEqual([]);
    expect(editor.text()).toContain("now identifies a different source");
  } finally { editor.close(); }
});

test("Apply replaces cached lint and completion metadata with the newly published version", async () => {
  const editor = await codeEditor();
  try {
    editor.click("Code");
    const prefix = 'namespace "Staging" metric "Staging metric" @';
    const versionChoices = async () => {
      const complete = editor.input().props.complete as CompletionSource;
      const result = await complete(new CompletionContext(EditorState.create({ doc: prefix }), prefix.length, true));
      return result?.options.map(option => option.label);
    };
    editor.edit(`${prefix}4 select sum()`);
    expect(await versionChoices()).not.toContain("4");
    await Bun.sleep(320);
    editor.redraw();
    expect(editor.text()).toContain("Selected metric version is unavailable");
    editor.replaceCatalog([{ ...editor.other, kind: "metric", currentVersion: 4,
      versions: [{ definitionId: editor.other.definitionId, sourceVersionId: editor.other.definitionId, version: 4, granularitySeconds: 60, labels, valueType: "numeric" }] }]);
    editor.click("Apply & Run");
    await Bun.sleep(0);
    editor.redraw();
    expect(editor.applied[0]?.version).toEqual({ mode: "number", number: 4 });
    expect(await versionChoices()).toContain("4");
    await Bun.sleep(320);
    editor.redraw();
    expect(editor.text()).not.toContain("Selected metric version is unavailable");
    expect(editor.input().props.diagnostics).toEqual([]);
  } finally { editor.close(); }
});

test("Code drops Apply and Format errors after the same draft validates against refreshed discovery", async () => {
  for (const action of ["Apply & Run", "Format"]) {
    const editor = await codeEditor();
    try {
      editor.click("Code");
      editor.replaceCatalog(definitions.slice(0, 1));
      const source = 'namespace Production metric checkout_revenue select sum()';
      editor.edit(source);
      editor.click(action);
      await Bun.sleep(0);
      editor.redraw();
      expect(editor.text()).toContain('Unavailable metric: "checkout_revenue"');
      expect(editor.input().props.diagnostics).toHaveLength(1);

      editor.replaceCatalog(definitions);
      editor.props.catalog = { ...editor.props.catalog, definitions };
      editor.redraw();
      await Bun.sleep(320);
      editor.redraw();
      expect(editor.input().props.source).toBe(source);
      expect(editor.input().props.diagnostics).toEqual([]);
      expect(editor.text()).toContain("BayouQL draft is valid.");
      expect(editor.text()).not.toContain("Unavailable metric");
      expect(editor.applied).toEqual([]);
    } finally { editor.close(); }
  }
});

test("Builder disables pinned copy only for active selector templates", async () => {
  const equation = { expression: "A", inputs: [{ slot: 0, definitionId: 'prefix-$metric', version: 1, aggregation: { kind: "sum" as const }, filters: [], groupBy: [] }] };
  for (const query of [{ ...baseQuery, namespaceId: "$namespace" }, { ...baseQuery, definitionId: "$metric" }, { ...baseQuery, sourceKind: "inline_equation" as const, equation }]) {
    const { tree } = await render({ query });
    expect(elements(tree, "button").find(node => text(node) === "Copy Pinned IDs")?.props.disabled).toBe(true);
    expect(elements(tree, "button").find(node => text(node) === "Show Pinned IDs")).toBeUndefined();
    expect(text(tree)).toContain("Replace selector variables to copy pinned IDs");
  }
  const { tree } = await render({ query: { ...baseQuery, equation, filters: [{ label: "region", op: "in", values: ["$region"] }] } });
  expect(elements(tree, "button").find(node => text(node) === "Copy Pinned IDs")?.props.disabled).toBe(false);
});

test("Builder independently edits and removes repeated functions and keeps them when adding one", async () => {
  const aggregations = [{ kind: "sum" as const, groupBy: ["region"] }, { kind: "sum" as const, groupBy: ["platform"] }];
  const { tree, editing, patches } = await render({ query: { ...baseQuery, aggregations }, editingFunctionIndex: 1 });
  const edit = elements(tree, "button").filter(node => node.props["aria-label"] === "Edit sum");
  expect(edit.map(node => node.props["aria-expanded"])).toEqual([false, true]);
  (edit[0]!.props.onClick as () => void)();
  expect(editing.at(-1)).toBe(0);
  (control(tree, "Group sum by region")!.props.onClick as () => void)();
  expect(patches.at(-1)?.aggregations).toEqual([aggregations[0], { kind: "sum", groupBy: ["platform", "region"] }]);
  (elements(tree, "button").filter(node => node.props["aria-label"] === "Remove sum")[1]!.props.onClick as () => void)();
  expect(patches.at(-1)?.aggregations).toEqual([aggregations[0]]);
  choose(dropdown(tree, "bayou-add-function"), "max");
  expect(patches.at(-1)?.aggregations?.filter(fn => fn.kind === "sum")).toEqual(aggregations);
  const full = await render({ query: { ...baseQuery, aggregations: Array.from({ length: 11 }, () => aggregations[0]!) } });
  expect(dropdown(full.tree, "bayou-add-function").props.disabled).toBe(true);
});

test("catalog granularity switches between entire-range stats and time series", async () => {
  for (const query of [baseQuery, derivedQuery]) {
    const initial = await render({ query: { ...query, bucketSeconds: 300 }, definitions: mixedDefinitions });
    choose(dropdown(initial.tree, "bayou-rollup"), "range");
    expect(initial.patches.at(-1)).toEqual({ timeMode: "range", bucketSeconds: undefined });
    const range = await render({ query: { ...query, timeMode: "range" }, definitions: mixedDefinitions });
    expect(dropdown(range.tree, "bayou-rollup").props.value).toBe("range");
    expect(text(elements(range.tree, "pre")[0])).toEndWith("\nrange");
    choose(dropdown(range.tree, "bayou-rollup"), "300");
    expect(range.patches.at(-1)).toEqual({ timeMode: "series", bucketSeconds: 300 });
  }
});

test("formula interval offers range stats and removes incompatible bucket settings", async () => {
  const query: BayouQuery = { ...baseQuery, sourceKind: "inline_equation", equation: { expression: "A * 2", bucketSeconds: 7, inputs: [{ slot: 0, definitionId: baseQuery.definitionId, version: 3, aggregation: { kind: "sum" }, filters: [], groupBy: [] }] } };
  const initial = await render({ query });
  choose(dropdown(initial.tree, "equation-A-interval"), "range");
  expect(initial.patches.at(-1)).toMatchObject({ timeMode: "range", equation: { bucketSeconds: undefined } });
  const range = await render({ query: { ...query, ...initial.patches.at(-1) } });
  expect(control(range.tree, "Run equation")!.props.disabled).toBe(false);
  expect(dropdown(range.tree, "equation-A-interval").props.value).toBe("range");
  choose(dropdown(range.tree, "equation-A-interval"), "");
  expect(range.patches.at(-1)).toMatchObject({ timeMode: "series", equation: { bucketSeconds: undefined } });
});

test("query builder exposes discovery-backed controls without manual query fields", async () => {
  const { tree } = await render({ query: baseQuery });

  // Nothing is typed into this form: the only text a user enters is a dropdown's
  // own type-ahead filter, which Grafana owns.
  expect(elements(tree, "input")).toHaveLength(0);
  expect(elements(tree, "textarea")).toHaveLength(0);
  const rendered = text(tree);
  expect(rendered).toContain("login_latency");
  expect(rendered).toContain("Current · v3");
  expect(rendered).toContain("Version 1");
  expect(rendered).toContain("All compatible history");
  expect(rendered).toContain("sum(*)");
  expect(rendered).toContain("Stored resolution · 1m");
  expect(rendered).not.toContain("UUID");
  expect(rendered).not.toContain("comma-separated");
  expect(rendered).not.toContain("JSON array");
  expect(text(elements(tree, "pre")[0])).toBe('namespace "default"\nmetric "login_latency" @current\nselect sum()\nevery auto');

  // Every control is discovery-backed. A function chip contains its complete
  // grouping projection, including `*` for a global rollup.
  expect(elements(tree, "combobox").map((element) => element.props.id))
    .toEqual(["bayou-namespace", "bayou-metric", "bayou-rollup", "bayou-add-function", "bayou-A-sampling", "offset-Time-offset", "bayou-version"]);
  expect(rendered).toContain("sum(*)");
  expect(rendered).not.toContain("Group by none");
});

test("functions are added from a pinned picker and selected on the row beneath it", async () => {
  const picker = (tree: unknown) => dropdown(tree, "bayou-add-function");
  const control = (tree: unknown, ariaLabel: string) => elements(tree, "button").find((element) => element.props["aria-label"] === ariaLabel);
  const add = (tree: unknown, kind: string) => choose(picker(tree), kind);

  const single = await render({ query: baseQuery });
  const rendered = text(single.tree);
  expect(rendered).toContain("+ function");
  // The picker never moves: it owns the row under the label, and the selection
  // reads after it, on the row beneath.
  expect(rendered.indexOf("+ function")).toBeLessThan(rendered.indexOf("sum(*)"));
  // Every option glosses what the function computes on its own second line, the
  // way the metric dropdown reads.
  expect(picker(single.tree).props.options).toContainEqual({ value: "max", label: "max()", description: "Largest value in the bucket" });
  expect(picker(single.tree).props.options.every((option) => (option.description?.length ?? 0) > 0)).toBe(true);
  // A Combobox never measures descriptions — the menu is no wider than this
  // control — so the control carries a fixed width and the glosses stay inside
  // it. 35 characters is the longest that measured un-ellipsized in the real
  // component at width 30 (240px control, 216px of text). A longer gloss must
  // widen the control here rather than silently truncate in Grafana.
  expect(picker(single.tree).props.width).toBe(30);
  expect(Math.max(...picker(single.tree).props.options.map((option) => option.description?.length ?? 0))).toBeLessThanOrEqual(35);
  // Even a lone function is removable — emptying the selection is a state, not
  // a refused click.
  expect(control(single.tree, "Remove sum")).toBeDefined();
  expect(control(single.tree, "Edit sum")).toBeDefined();
  expect(text(picker(single.tree))).not.toContain("sum()");
  add(single.tree, "max");
  expect(single.patches.at(-1)).toEqual({ aggregations: [{ kind: "sum" }, { kind: "max" }] });
  (control(single.tree, "Remove sum")!.props.onClick as () => void)();
  expect(single.patches.at(-1)).toEqual({ aggregations: [] });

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
  expect(picker(all.tree).props.disabled).toBe(true);
  expect(text(picker(all.tree))).toContain("+ function");
});

test("an emptied function selection charts nothing and says so where the functions are", async () => {
  const empty = await render({ query: { ...baseQuery, aggregations: [] } });
  const rendered = text(empty.tree);
  expect(rendered).toContain("No function selected — this panel charts nothing until one is applied");
  // No chip survives, and the expression names the hole rather than reading as
  // a query that would run.
  expect(elements(empty.tree, "button").filter((element) => String(element.props["aria-label"] ?? "").startsWith("Edit "))).toHaveLength(0);
  expect(rendered).toContain("Choose at least one metric function before formatting");
  expect(elements(empty.tree, "pre")).toHaveLength(0);
  // The picker still offers every function, so the state is one click deep.
  expect(dropdown(empty.tree, "bayou-add-function").props.disabled).toBe(false);
  expect(dropdown(empty.tree, "bayou-add-function").props.options).toHaveLength(10);
  choose(dropdown(empty.tree, "bayou-add-function"), "avg");
  expect(empty.patches.at(-1)).toEqual({ aggregations: [{ kind: "avg" }] });
});

test("switching version keeps the functions the new version supports and resurrects none", async () => {
  // One definition whose value type changes across versions: a numeric v1 and a
  // string v2, so switching between them makes each other's functions illegal.
  const shifting: BayouDefinitionMetadata[] = [{
    kind: "metric",
    namespaceId: "018f47a8-20cf-7af7-8f14-4fe57df0f001",
    definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0bbbb",
    name: "checkout_outcome",
    description: "Whether a checkout completed",
    currentVersion: 2,
    versions: [
      { definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0bbbb", sourceVersionId: "018f47a8-20cf-7af7-8f14-4fe57df0bbb1", version: 1, valueType: "numeric", granularitySeconds: 60, labels },
      { definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0bbbb", sourceVersionId: "018f47a8-20cf-7af7-8f14-4fe57df0bbb2", version: 2, valueType: "string", granularitySeconds: 60, labels },
    ],
  }];
  const query: BayouQuery = {
    refId: "A",
    namespaceId: shifting[0]!.namespaceId,
    definitionId: shifting[0]!.definitionId,
    version: { mode: "number", number: 1 },
    aggregations: [{ kind: "max", groupBy: ["region"] }, { kind: "approx_distinct" }],
    filters: [],
  };

  // The supported function survives with its grouping; the unsupported one is
  // dropped and nothing takes its place.
  const toString = await render({ definitions: shifting, query });
  choose(dropdown(toString.tree, "bayou-version"), "v:2");
  expect(toString.patches.at(-1)?.aggregations).toEqual([{ kind: "approx_distinct" }]);

  // Dropping every function empties the selection rather than seeding a default.
  const emptied = await render({
    definitions: shifting,
    query: { ...query, aggregations: [{ kind: "max", groupBy: ["region"] }] },
  });
  choose(dropdown(emptied.tree, "bayou-version"), "v:2");
  expect(emptied.patches.at(-1)?.aggregations).toEqual([]);

  // A string metric's one function is glossed and width-bounded like the rest.
  const stringOnly = await render({
    definitions: shifting,
    query: { ...query, version: { mode: "number", number: 2 }, aggregations: [] },
  });
  const options = dropdown(stringOnly.tree, "bayou-add-function").props.options;
  expect(options.map(option => option.value)).toEqual(["top_values", "count", "approx_distinct"]);
});

test("each function label authors its own percentiles and grouping keys", async () => {
  const control = (tree: unknown, ariaLabel: string) => elements(tree, "button").find((element) => element.props["aria-label"] === ariaLabel);

  // Closed, a function is just its expression: the presets live behind the label.
  const closed = await render({ query: { ...baseQuery, aggregations: [{ kind: "percentiles", values: [0.5] }] } });
  expect(text(closed.tree)).toContain("percentiles(0.5)");
  expect(text(closed.tree)).not.toContain("p99.9");
  expect(control(closed.tree, "Edit percentiles")!.props["aria-expanded"]).toBe(false);
  (control(closed.tree, "Edit percentiles")!.props.onClick as () => void)();
  expect(closed.editing.at(-1)).toBe(0);

  const open = await render({
    query: { ...baseQuery, aggregations: [{ kind: "percentiles", values: [0.5], groupBy: ["region"] }] },
    editingFunctionIndex: 0,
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
    editingFunctionIndex: 0,
  });
  expect(text(scalar.tree)).toContain("max(region, platform)");
  expect(text(scalar.tree)).not.toContain("Group by region, platform");
  expect(text(scalar.tree)).not.toContain("Percentiles");
  expect(text(elements(scalar.tree, "pre")[0])).toContain('select max() by ("region", "platform"), percentiles(0.99)');
  (control(scalar.tree, "Ungroup max by region")!.props.onClick as () => void)();
  expect(scalar.patches.at(-1)).toEqual({ aggregations: [{ kind: "max", groupBy: ["platform"] }, { kind: "percentiles", values: [0.99] }] });

  const unlabelled = await render({ query: { ...baseQuery, definitionId: definitions[1]!.definitionId }, editingFunctionIndex: 0 });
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
    discoveredValues: { platform: ["android", "ios", "web"] },
  });

  expect(text(elements(tree, "pre")[0])).toContain('metric "login_latency" @3 {"platform" in ("web")}\nselect percentiles(0.5, 0.99) by ("region")');
  expect(elements(tree, "input")).toHaveLength(0);
  expect(requested).toEqual([]);

  // A chosen value is a removable chip; the picker offers only what is left.
  const chip = elements(tree, "button").find((element) => text(element) === "web ×");
  expect(chip).toBeDefined();
  (chip!.props.onClick as () => void)();
  expect(patches.at(-1)).toEqual({ filters: [{ label: "platform", op: "in", values: [] }] });

  const valuePicker = dropdown(tree, "bayou-filter-0-value");
  expect(valuePicker.props.disabled).toBe(false);
  expect(text(valuePicker)).toContain("android");
  expect(text(valuePicker)).toContain("ios");
  expect(text(valuePicker)).not.toContain("web ");
  choose(valuePicker, "ios");
  expect(patches.at(-1)).toEqual({ filters: [{ label: "platform", op: "in", values: ["ios", "web"] }] });

  const operator = dropdown(tree, "bayou-filter-0-operator");
  expect(text(operator)).toBe("in not in");
  choose(operator, "not_in");
  expect(patches.at(-1)).toEqual({ filters: [{ label: "platform", op: "not_in", values: ["web"] }] });

  // Switching the label starts a fresh value set and discovers its values.
  choose(dropdown(tree, "bayou-filter-0-label"), "region");
  expect(patches.at(-1)).toEqual({ filters: [{ label: "region", op: "in", values: [] }] });
  expect(requested).toEqual([]);
});

test("a filter row is disabled for a metric without labels and never charts an empty value set", async () => {
  const withLabels = await render({ query: baseQuery });
  const addWithLabels = elements(withLabels.tree, "button").find((element) => text(element) === "+ filter");
  expect(addWithLabels!.props.disabled).toBe(false);
  (addWithLabels!.props.onClick as () => void)();
  expect(withLabels.patches.at(-1)).toEqual({ filters: [{ label: "region", op: "in", values: [] }] });
  expect(withLabels.requested).toEqual([]);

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
  const valuePicker = dropdown(unfinished.tree, "bayou-filter-0-value");
  expect(text(valuePicker)).toContain("Value or $variable");
  expect(valuePicker.props.disabled).toBe(false);

  const exhausted = await render({
    query: { ...baseQuery, filters: [{ label: "region", op: "in", values: ["eu", "us"] }] },
    discoveredValues: { region: ["eu", "us"] },
  });
  const exhaustedPicker = dropdown(exhausted.tree, "bayou-filter-0-value");
  expect(text(exhaustedPicker)).toContain("Value or $variable");
  expect(exhaustedPicker.props.disabled).toBe(false);
});

test("the metric dropdown keeps plain names with source icons and grouped options", async () => {
  const { tree, patches } = await render({ query: baseQuery });
  const metric = dropdown(tree, "bayou-metric");

  // Names stay searchable without type suffixes; an icon and menu groups carry the kind.
  expect(metric.props.options).toEqual([
    { value: definitions[1]!.definitionId, label: "checkout_revenue", group: "Metrics", description: "numeric · 1m · no labels — Order totals per checkout" },
    { value: definitions[0]!.definitionId, label: "login_latency", group: "Metrics", description: "numeric · 1m · region platform — Observed login duration" },
  ]);
  expect(metric.props.value).toBe(definitions[0]!.definitionId);
  expect(metric.props.prefixIcon).toBe("chart-line");

  const renamed = await render({
    query: baseQuery,
    definitions: [{ ...definitions[0]!, name: "request_latency" }, definitions[1]!],
  });
  const renamedMetric = dropdown(renamed.tree, "bayou-metric");
  expect(renamedMetric.props.value).toBe(baseQuery.definitionId);
  expect(renamedMetric.props.options[1]).toMatchObject({
    value: baseQuery.definitionId,
    label: "request_latency", group: "Metrics",
  });
  expect(renamed.patches).toEqual([]);

  choose(metric, definitions[1]!.definitionId);
  expect(patches.at(-1)).toEqual({
    definitionId: definitions[1]!.definitionId,
    version: { mode: "current" },
    sourceKind: "metric",
    aggregations: [{ kind: "sum" }],
    groupBy: undefined,
    bucketSeconds: undefined,
    filters: [],
  });

  // A target restored from a dashboard whose definition is gone says so through an
  // option of its own, so the value still resolves against the menu instead of
  // rendering a raw UUID.
  const deleted = await render({ query: { ...baseQuery, definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0dead" } });
  const missing = dropdown(deleted.tree, "bayou-metric");
  expect(missing.props.value).toBe("018f47a8-20cf-7af7-8f14-4fe57df0dead");
  expect(missing.props.options.at(-1)).toEqual({
    value: "018f47a8-20cf-7af7-8f14-4fe57df0dead",
    label: "Saved definition is unavailable",
    description: "This definition was deleted, or this credential cannot see it.",
  });

  // Discovery in flight never claims a saved definition is gone, and never shows
  // its UUID: the dropdown is its own placeholder until the catalog arrives.
  const discovering = await render({ query: baseQuery, definitions: [], loading: true });
  const pending = dropdown(discovering.tree, "bayou-metric");
  expect(pending.props.options).toEqual([]);
  expect(pending.props.value).toBe(null);
  expect(pending.props.placeholder).toBe("Discovering definitions…");
  expect(pending.props.loading).toBe(true);
  expect(dropdown(discovering.tree, "bayou-version").props.value).toBe(null);
});

test("the catalog previews descriptions while keeping the full text readable and searchable", async () => {
  // The dropdown is not the only way in: a button beside it opens the drawer,
  // and nothing is patched by opening one.
  const closed = await render({ query: baseQuery });
  const browse = elements(closed.tree, "iconbutton").find((element) => element.props.name === "search");
  expect(browse!.props.tooltip).toBe("Browse the catalog with full descriptions");
  (browse!.props.onClick as () => void)();
  expect(closed.explorer.at(-1)).toEqual({ open: true, search: "" });
  expect(closed.patches).toHaveLength(0);
  expect(elements(closed.tree, "drawer")).toHaveLength(0);

  const longDescription = "Order totals per checkout. Includes purchases across all regions and platforms, excluding refunds, cancelled orders, and test traffic. Use this metric to compare conversion value during seasonal promotions.";
  const catalogDefinitions = definitions.map((definition, index) => index === 1 ? { ...definition, description: longDescription } : definition);
  // The preview and tooltip keep the original text; only CSS clips the preview.
  const open = await render({ query: baseQuery, definitions: catalogDefinitions, explorer: { open: true, search: "" } });
  const drawer = elements(open.tree, "drawer")[0]!;
  expect(drawer.props.size).toBe("md");
  const openText = text(drawer);
  expect(openText).toContain("Metric catalog");
  expect(openText).toContain("2 of 2 definitions in default");
  expect(openText).toContain("Observed login duration");
  expect(openText).toContain("Order totals per checkout");
  expect(openText).toContain("v3 · numeric · 1m · region platform");
  expect(elements(drawer, "icon")[0]!.props).toMatchObject({ name: "chart-line", title: "Metric" });
  expect(elements(drawer, "tooltip").map((tooltip) => tooltip.props.content)).toContain(longDescription);

  // Search covers name and description, and the needle must arrive unescaped.
  expect(elements(open.tree, "filterinput")[0]!.props.escapeRegex).toBe(false);
  const searched = await render({ query: baseQuery, definitions: catalogDefinitions, explorer: { open: true, search: "seasonal promotions" } });
  const searchedText = text(elements(searched.tree, "drawer")[0]);
  expect(searchedText).toContain("1 of 2 definitions in default");
  expect(searchedText).not.toContain("Observed login duration");
  const match = elements(searched.tree, "button").find((element) => text(element).includes("checkout_revenue"));
  (match!.props.onClick as () => void)();
  expect(searched.patches.at(-1)).toEqual({
    definitionId: definitions[1]!.definitionId,
    version: { mode: "current" },
    sourceKind: "metric",
    aggregations: [{ kind: "sum" }],
    groupBy: undefined,
    bucketSeconds: undefined,
    filters: [],
  });
  expect(searched.explorer.at(-1)).toEqual({ open: false, search: "" });

  const missing = await render({ query: baseQuery, explorer: { open: true, search: "nothing matches this" } });
  expect(text(missing.tree)).toContain("No definition matches this search.");

  // The list is bounded and says so rather than rendering a whole large catalog.
  const many = Array.from({ length: 260 }, (_, index) => ({
    ...definitions[0]!,
    definitionId: `018f47a8-20cf-7af7-8f14-${String(index).padStart(12, "0")}`,
    name: `metric_${index}`,
  }));
  const bounded = await render({ query: baseQuery, definitions: many, explorer: { open: true, search: "" } });
  const boundedDrawer = elements(bounded.tree, "drawer")[0];
  expect(text(boundedDrawer)).toContain("260 of 260 definitions in default");
  expect(text(boundedDrawer)).toContain("Showing the first 200 matches — search to narrow the remaining 60.");
  expect(elements(boundedDrawer, "button")).toHaveLength(200);
});

test("a derived selection reads its own shape and offers no aggregation to choose", async () => {
  const { tree } = await render({ definitions: mixedDefinitions, query: derivedQuery });
  const rendered = text(tree);

  // The saved equation uses a calculator icon; shape and prose stay on the second line.
  expect(dropdown(tree, "bayou-metric").props.options.find((option) => option.value === derivedDefinition.definitionId)).toEqual({
    value: derivedDefinition.definitionId,
    label: "checkout_error_share",
    group: "Saved equations",
    description: "1m · % · region platform — Share of checkouts that failed",
  });

  expect(dropdown(tree, "bayou-metric").props.prefixIcon).toBe("calculator-alt");

  // Nothing offers an aggregation: the published version owns them, and the API
  // rejects a caller that sends one.
  expect(elements(tree, "combobox").map((element) => element.props.id))
    .toEqual(["bayou-namespace", "bayou-metric", "bayou-rollup", "bayou-A-sampling", "offset-Time-offset", "bayou-version"]);
  expect(rendered).not.toContain("+ function");
  expect(rendered).not.toContain("Functions");
  expect(rendered).not.toContain("Percentiles");
  expect(elements(tree, "button").filter((element) => String(element.props["aria-label"] ?? "").startsWith("Edit "))).toHaveLength(0);

  // What it computes reads where the functions would have been.
  expect(rendered).toContain("100 * errors / (successes + errors)");
  expect(rendered).toContain("current");
  expect(rendered).toContain("minimum granularity 1m · unit %");
  expect(elements(tree, "span").find((element) => element.props["aria-label"] === "Derived metric status")).toBeDefined();
  expect(text(elements(tree, "pre")[0])).toContain('derived "checkout_error_share" @current\nevery auto');

  // A derived version can change formula and dimensions outright, so charting a
  // history together is never offered — only current or one specific version.
  expect(dropdown(tree, "bayou-version").props.options).toEqual([
    { value: "current", label: "Current · v2" },
    { value: "v:1", label: "Version 1" },
    { value: "v:2", label: "Version 2" },
  ]);
  expect(rendered).not.toContain("All compatible history");
  expect(dropdown(tree, "bayou-version").props.value).toBe("current");

  // The rollup menu is built from the derived minimum bucket, not a stored one.
  expect(dropdown(tree, "bayou-rollup").props.disabled).toBe(false);
  expect(dropdown(tree, "bayou-rollup").props.options.map(({ value }) => value)).toContain("60");
  expect(dropdown(tree, "bayou-rollup").props.options.map(({ value }) => value)).not.toContain("30");
});

test("a needs-review derived source names every pin that wants attention", async () => {
  const flagged: BayouDerivedDefinitionMetadata = {
    ...derivedDefinition,
    status: "needs_review",
    outputUnit: null,
    dependencyIssues: [
      { slot: 1, alias: "errors", issue: "superseded" },
      { slot: 6, alias: "successes", issue: "unavailable", unavailableReason: "missing_version" },
    ],
  };
  const { tree } = await render({ definitions: [flagged], query: derivedQuery });
  const rendered = text(tree);
  expect(rendered).toContain("needs review");
  expect(rendered).toContain("errors has a newer version");
  expect(rendered).toContain("successes is unavailable (missing_version)");
  // A definition with no output unit says nothing about one rather than "null".
  expect(rendered).toContain("minimum granularity 1m");
  expect(rendered).not.toContain("unit");
  expect(dropdown(tree, "bayou-metric").props.options[0]!.description)
    .toBe("1m · region platform — Share of checkouts that failed");
});

test("derived grouping and filtering are driven by canonical dimension names", async () => {
  const grouped = await render({ definitions: mixedDefinitions, query: { ...derivedQuery, groupBy: ["region"] } });
  const tag = (harness: Harness, ariaLabel: string) =>
    elements(harness.tree, "button").find((element) => element.props["aria-label"] === ariaLabel);

  expect(text(grouped.tree)).toContain("Group by");
  expect(tag(grouped, "Ungroup by region")!.props["aria-pressed"]).toBe(true);
  expect(tag(grouped, "Group by platform")!.props["aria-pressed"]).toBe(false);
  expect(text(elements(grouped.tree, "pre")[0])).toContain('derived "checkout_error_share" @current by ("region")\nevery auto');

  // Grouping is target-wide for a derived source, so it patches `groupBy` and
  // never a per-function projection. Dimension order, not click order.
  (tag(grouped, "Group by platform")!.props.onClick as () => void)();
  expect(grouped.patches.at(-1)).toEqual({ groupBy: ["region", "platform"] });
  (tag(grouped, "Ungroup by region")!.props.onClick as () => void)();
  expect(grouped.patches.at(-1)).toEqual({ groupBy: undefined });

  const ungrouped = await render({ definitions: mixedDefinitions, query: derivedQuery });
  expect(text(ungrouped.tree)).toContain("Charts one line across every series");

  // Filters read the same as a metric's, over dimension names.
  const add = elements(ungrouped.tree, "button").find((element) => text(element) === "+ filter");
  expect(add!.props.disabled).toBe(false);
  expect(add!.props.title).toBe("Filter on a canonical dimension");
  (add!.props.onClick as () => void)();
  expect(ungrouped.patches.at(-1)).toEqual({ filters: [{ label: "region", op: "in", values: [] }] });
  expect(ungrouped.requested).toEqual([]);

  const filtered = await render({
    definitions: mixedDefinitions,
    query: { ...derivedQuery, filters: [{ label: "platform", op: "in", values: ["web"] }] },
    discoveredValues: { platform: ["android", "web"] },
  });
  expect(dropdown(filtered.tree, "bayou-filter-0-label").props.options)
    .toEqual([{ value: "region", label: "region" }, { value: "platform", label: "platform" }]);
  expect(text(elements(filtered.tree, "pre")[0])).toContain('derived "checkout_error_share" @current {"platform" in ("web")}\nevery auto');

  const dimensionless = await render({
    definitions: [{ ...derivedDefinition, dimensions: [] }],
    query: derivedQuery,
  });
  expect(text(dimensionless.tree)).toContain("This derived metric declares no dimensions");
  const blocked = elements(dimensionless.tree, "button").find((element) => text(element) === "+ filter");
  expect(blocked!.props.disabled).toBe(true);
  expect(blocked!.props.title).toBe("This derived metric declares no dimensions to filter on");
});

test("switching a target between kinds fixes its source kind and keeps only what still resolves", async () => {
  // Metric to derived: the function selection cannot carry over, but a filter
  // the new dimension set still names does.
  const toDerived = await render({
    definitions: mixedDefinitions,
    query: { ...baseQuery, filters: [{ label: "region", op: "in", values: ["eu"] }, { label: "platform", op: "in", values: ["web"] }] },
  });
  choose(dropdown(toDerived.tree, "bayou-metric"), derivedDefinition.definitionId);
  expect(toDerived.patches.at(-1)).toEqual({
    definitionId: derivedDefinition.definitionId,
    sourceKind: "derived_metric",
    version: { mode: "current" },
    aggregations: undefined,
    groupBy: undefined,
    bucketSeconds: undefined,
    filters: [{ label: "region", op: "in", values: ["eu"] }, { label: "platform", op: "in", values: ["web"] }],
  });

  // Derived to metric: target-wide grouping has no meaning on a base metric,
  // and the default function for the new version takes over.
  const toMetric = await render({
    definitions: mixedDefinitions,
    query: { ...derivedQuery, groupBy: ["region"], filters: [{ label: "region", op: "in", values: ["eu"] }] },
  });
  choose(dropdown(toMetric.tree, "bayou-metric"), definitions[0]!.definitionId);
  expect(toMetric.patches.at(-1)).toEqual({
    definitionId: definitions[0]!.definitionId,
    sourceKind: "metric",
    version: { mode: "current" },
    aggregations: [{ kind: "sum" }],
    groupBy: undefined,
    bucketSeconds: undefined,
    filters: [],
  });

  // Derived to derived: whatever the new dimension set no longer names is
  // dropped from both the grouping and the filters.
  const narrower: BayouDerivedDefinitionMetadata = {
    ...derivedDefinition,
    definitionId: "018f47a8-20cf-7af7-8f14-4fe57df0dddd",
    name: "checkout_latency_ratio",
    dimensions: [{ id: "018f47a8-20cf-7af7-8f14-4fe57df0e002", name: "platform" }],
  };
  const narrowed = await render({
    definitions: [derivedDefinition, narrower],
    query: { ...derivedQuery, groupBy: ["region", "platform"], filters: [{ label: "region", op: "in", values: ["eu"] }, { label: "platform", op: "in", values: ["web"] }] },
  });
  choose(dropdown(narrowed.tree, "bayou-metric"), narrower.definitionId);
  expect(narrowed.patches.at(-1)).toMatchObject({
    sourceKind: "derived_metric",
    groupBy: ["platform"],
    filters: [{ label: "platform", op: "in", values: ["web"] }],
  });

  // A specific derived version is selectable and patches nothing else; `all` is
  // not offered and a stray one is refused rather than sent.
  const versioned = await render({ definitions: mixedDefinitions, query: derivedQuery });
  choose(dropdown(versioned.tree, "bayou-version"), "v:1");
  expect(versioned.patches.at(-1)).toEqual({ version: { mode: "number", number: 1 } });
  choose(dropdown(versioned.tree, "bayou-version"), "all");
  expect(versioned.patches).toHaveLength(1);
});

test("datasource settings expose an editable API origin without disturbing credentials", async () => {
  // React and Grafana UI mocks must be installed before loading the editor module.
  const { ConfigEditor } = await import("../src/editors");
  const changes: unknown[] = [];
  const tree = ConfigEditor({
    options: {
      jsonData: { apiUrl: "http://host.docker.internal:3100", excludeInProgress: true },
      secureJsonData: { queryKey: "unchanged" },
      secureJsonFields: { queryKey: true },
    },
    onOptionsChange: (next) => changes.push(next),
  });

  expect(text(tree)).toContain("BayouDB API origin");
  expect(elements(tree, "input").find(element => element.props.type === "password")?.props.value).toBe("unchanged");
  const origin = elements(tree, "input").find((element) => element.props.type === "url");
  expect(origin?.props.value).toBe("http://host.docker.internal:3100");
  (origin?.props.onChange as (event: { target: { value: string } }) => void)({
    target: { value: "https://bayou.example.com" },
  });
  expect(changes).toEqual([{
    jsonData: { apiUrl: "https://bayou.example.com", excludeInProgress: true },
    secureJsonData: { queryKey: "unchanged" },
    secureJsonFields: { queryKey: true },
  }]);
});

test("chart equations use lettered metric inputs, per-input splits, and a multiline automatic editor", async () => {
  const query: BayouQuery = { ...baseQuery, sourceKind: "inline_equation", equation: {
    expression: "A / B * 100", inputs: [0, 1].map((slot) => ({ slot, definitionId: definitions[0]!.definitionId, version: 3, aggregation: { kind: "sum" }, filters: [], groupBy: ["region"] })),
  } };
  const commits: Array<{ patch: Partial<BayouQuery>; run: boolean | undefined }> = [];
  const { tree } = await render({ query, definitions: mixedDefinitions, onPatch: (patch, run) => commits.push({ patch, run }) });
  expect(text(tree)).toContain("Saved with this panel");
  expect(text(tree)).toContain("Missing inputs or division by zero leave gaps");
  expect(text(tree)).toContain("Updates automatically");
  expect(dropdown(tree, "equation-A-A-metric").props.options.some((option: { value: string }) => option.value === derivedDefinition.definitionId)).toBe(false);
  const formula = elements(tree, "textarea").find((element) => element.props.value === "A / B * 100")!;
  let prevented = false;
  (formula.props.onKeyDown as (event: unknown) => void)({ key: "Enter", preventDefault: () => { prevented = true; } });
  expect(prevented).toBe(false);
  expect(commits).toHaveLength(0);
  (formula.props.onChange as (event: unknown) => void)({ target: { value: "A /" } });
  expect(commits[0]!.run).toBe(false);
  expect(commits[0]!.patch.equation!.expression).toBe("A /");
  const apply = elements(tree, "button").find((element) => element.props["aria-label"] === "Run equation")!;
  (apply.props.onClick as () => void)();
  expect(commits.at(-1)).toEqual({ patch: {}, run: true });
  const invalid = await render({ query: { ...query, equation: { ...query.equation!, expression: "A /" } } });
  expect(elements(invalid.tree, "button").find((element) => element.props["aria-label"] === "Run equation")!.props.disabled).toBe(true);
  const remove = elements(tree, "button").find((element) => element.props["aria-label"] === "Remove input A")!;
  (remove.props.onClick as () => void)();
  expect(commits.at(-1)!.patch.equation!.inputs.map((input) => input.slot)).toEqual([1]);
});

test("changing equation inputs never silently drops a split or accepts an incompatible interval", async () => {
  const query: BayouQuery = { ...baseQuery, sourceKind: "inline_equation", equation: {
    expression: "A + B", bucketSeconds: 31,
    inputs: definitions.map((definition, slot) => ({ slot, definitionId: definition.definitionId, version: definition.currentVersion, aggregation: { kind: "sum" }, filters: [], groupBy: ["region"] })),
  } };
  const { tree } = await render({ query });
  expect(text(tree)).toContain("B: split label region is not declared");
  expect(elements(tree, "button").find((element) => text(element) === "region")!.props["aria-pressed"]).toBe(true);
  const unsplit = await render({ query: { ...query, equation: { ...query.equation!, inputs: query.equation!.inputs.map((input) => ({ ...input, groupBy: [] })) } } });
  expect(text(unsplit.tree)).toContain("Choose Auto or an interval compatible");
  expect(elements(unsplit.tree, "button").find((element) => element.props["aria-label"] === "Run equation")!.props.disabled).toBe(true);
});

test("equation filters offer input-scoped autocomplete, selected chips, and discovery retries", async () => {
  const query: BayouQuery = { ...baseQuery, sourceKind: "inline_equation", equation: { expression: "A / B", inputs: [
    { slot: 0, definitionId: definitions[0]!.definitionId, version: 1, aggregation: { kind: "sum" }, groupBy: [], filters: [{ label: "region", op: "in", values: ["us"] }] },
    { slot: 1, definitionId: definitions[0]!.definitionId, version: 3, aggregation: { kind: "sum" }, groupBy: [], filters: [{ label: "region", op: "in", values: [] }] },
  ] } };
  const aKey = labelDiscoveryKey(query, "region", 0);
  const bKey = labelDiscoveryKey(query, "region", 1);
  const commits: Array<{ patch: Partial<BayouQuery>; run?: boolean }> = [];
  const { tree } = await render({ query, labelValues: new Map([[aKey, ["eu", "us"]], [bKey, ["ap"]]]),
    onPatch: (patch, run) => commits.push({ patch, run }) });
  const a = dropdown(tree, "equation-A-A-value-0");
  expect(a.props.options.map(({ value }) => value)).toEqual(["eu"]);
  expect(dropdown(tree, "equation-A-B-value-0").props.options.map(({ value }) => value)).toEqual(["ap"]);
  choose(a, "eu");
  expect(commits.at(-1)!.run).toBe(false);
  expect(commits.at(-1)!.patch.equation!.inputs[0]!.filters[0]!.values).toEqual(["eu", "us"]);
  expect(commits.at(-1)!.patch.equation!.inputs[1]).toEqual(query.equation!.inputs[1]);
  const remove = elements(tree, "button").find((item) => item.props["aria-label"] === "Remove A filter value us")!;
  (remove.props.onClick as () => void)();
  expect(commits.at(-1)!.patch.equation!.inputs[0]!.filters[0]!.values).toEqual([]);

  const retry: unknown[] = [];
  const failed = await render({ query, loadingLabels: new Set([aKey]), labelErrors: new Map([[bKey, "Discovery failed"]]),
    onLoadLabelValues: (label, slot) => retry.push([label, slot]) });
  expect(dropdown(failed.tree, "equation-A-A-value-0").props.loading).toBe(true);
  expect(dropdown(failed.tree, "equation-A-B-value-0").props.disabled).toBe(false);
  const retryButton = elements(failed.tree, "button").find((item) => item.props["aria-label"] === "Retry B filter value")!;
  (retryButton.props.onClick as () => void)();
  expect(retry).toEqual([["region", 1]]);
});

test("equation grouping offers per-input totals and only dimensions selected on the base", async () => {
  const query: BayouQuery = { ...baseQuery, sourceKind: "inline_equation", equation: {
    expression: "A / B * 100", inputs: [0, 1].map((slot) => ({ slot, definitionId: definitions[0]!.definitionId,
      version: 3, aggregation: { kind: "sum" }, filters: [], groupBy: slot === 0 ? ["region", "platform"] : ["region"] })),
  } };
  const partial = await render({ query });
  expect(text(partial.tree)).toContain("Shared across platform within each region");
  expect(control(partial.tree, "Run equation")!.props.disabled).toBe(false);
  (control(partial.tree, "B total")!.props.onClick as () => void)();
  const total = partial.patches.at(-1)!.equation!;
  expect(total.inputs[0]).toEqual(query.equation!.inputs[0]);
  expect(total.inputs[1]!.groupBy).toEqual([]);
  const global = await render({ query: { ...query, equation: total } });
  expect(text(global.tree)).toContain("One total per bucket, shared across chart groups");
  expect(control(global.tree, "B total")!.props["aria-pressed"]).toBe(true);

  const narrowed = await render({ query: { ...query, equation: { ...total, inputs: total.inputs.map((input) =>
    input.slot === 0 ? { ...input, groupBy: ["region"] } : input) } } });
  expect(control(narrowed.tree, "Group A by platform")).toBeDefined();
  expect(control(narrowed.tree, "Group B by platform")).toBeUndefined();
  // A label-less source is a valid global denominator.
  choose(dropdown(global.tree, "equation-A-B-metric"), definitions[1]!.definitionId);
  const labelLess = await render({ query: { ...query, equation: global.patches.at(-1)!.equation! } });
  expect(control(labelLess.tree, "Run equation")!.props.disabled).toBe(false);
});

test("changing the base grouping or removing the base preserves invalid selections for repair", async () => {
  const query: BayouQuery = { ...baseQuery, sourceKind: "inline_equation", equation: {
    expression: "A + B + C", inputs: [0, 1, 2].map((slot) => ({ slot, definitionId: definitions[0]!.definitionId,
      version: 3, aggregation: { kind: "sum" }, filters: [], groupBy: slot === 1 ? [] : ["region"] })),
  } };
  const before = await render({ query });
  (control(before.tree, "A total")!.props.onClick as () => void)();
  const changed = before.patches.at(-1)!.equation!;
  expect(changed.inputs[2]!.groupBy).toEqual(["region"]);
  const invalid = await render({ query: { ...query, equation: changed } });
  expect(text(invalid.tree)).toContain("must also be selected on A");
  expect(control(invalid.tree, "Run equation")!.props.disabled).toBe(true);
  (control(invalid.tree, "Ungroup C by region")!.props.onClick as () => void)();
  const repaired = await render({ query: { ...query, equation: invalid.patches.at(-1)!.equation! } });
  expect(control(repaired.tree, "Run equation")!.props.disabled).toBe(false);

  (control(before.tree, "Remove input A")!.props.onClick as () => void)();
  const removed = before.patches.at(-1)!.equation!;
  const afterRemoval = await render({ query: { ...query, equation: { ...removed, expression: "B + C" } } });
  expect(text(afterRemoval.tree)).toContain("must also be selected on B");
  expect(control(afterRemoval.tree, "Run equation")!.props.disabled).toBe(true);
});

test("Builder offers only representable discovered filter values while keeping authored variables editable", async () => {
  const query: BayouQuery = { ...baseQuery, filters: [{ label: "region", op: "in", values: ["$region"] }] };
  const { tree, patches } = await render({ query, discoveredValues: { region: ["us", "host-$region", "${region:raw}", "[[region]]"] },
    templateOptions: [{ value: "$host", label: "$host", group: "Dashboard variables" }] });
  const picker = dropdown(tree, "bayou-filter-0-value");
  expect(picker.props.options.map(({ value }) => value)).toEqual(["us", "$host"]);
  expect(control(tree, "Remove Add filter value $region")).toBeDefined();
  expect(picker.props.createCustomValue).toBe(true);
  choose(picker, "$host");
  expect(patches.at(-1)?.filters?.[0]?.values).toEqual(["$host", "$region"]);
});

test("templates stay editable in namespace, metric, and filter choices without being replaced by resolved IDs", async () => {
  const templateOptions = ["namespace", "metric", "region"].map((name) => ({ value: `$${name}`, label: `$${name}`, group: "Dashboard variables" }));
  const query: BayouQuery = { ...baseQuery, namespaceId: "$namespace", definitionId: "$metric", filters: [{ label: "region", op: "in", values: ["$region"] }] };
  const resolveTemplate = (value: string) => value === "$namespace" ? baseQuery.namespaceId! : value === "$metric" ? baseQuery.definitionId! : value;
  const result = await render({ query, templateOptions, resolveTemplate });
  expect(dropdown(result.tree, "bayou-namespace").props.value).toBe("$namespace");
  expect(dropdown(result.tree, "bayou-metric").props.value).toBe("$metric");
  expect(text(result.tree)).not.toContain("Saved namespace is unavailable");
  expect(text(result.tree)).not.toContain("Saved definition is unavailable");
  const filter = dropdown(result.tree, "bayou-filter-0-value");
  expect(filter.props.createCustomValue).toBe(true);
  choose(filter, "prefix-${region}");
  expect(result.patches.at(-1)!.filters![0]!.values).toEqual(["$region", "prefix-${region}"]);
  choose(dropdown(result.tree, "bayou-metric"), "$metric");
  expect(result.patches).toHaveLength(1);
});

test("switching from a templated metric initializes Formula and Analysis with the authored selector and numbered pin", async () => {
  const resolveTemplate = (value: string) => value === "$metric" ? baseQuery.definitionId! : value;
  const query: BayouQuery = { ...baseQuery, definitionId: "$metric", version: { mode: "number", number: 1 },
    aggregations: [{ kind: "avg", groupBy: ["region"] }], filters: [{ label: "region", op: "in", values: ["EU"] }] };
  const view = await render({ query, resolveTemplate });
  for (const mode of ["Formula", "Analysis"]) {
    (elements(view.tree, "button").find(node => text(node) === mode)!.props.onClick as () => void)();
    const patch = view.patches.at(-1)!;
    const input = (mode === "Formula" ? patch.equation : patch.analysis)?.inputs[0];
    expect(input).toMatchObject({ definitionId: "$metric", version: 1, aggregation: { kind: "avg" } });
    if (mode === "Formula") expect(input).toMatchObject({ filters: query.filters!, groupBy: ["region"] });
  }
  const [metric] = definitions;
  if (metric?.kind !== "metric") throw new Error("Expected a metric fixture");
  const stringMetric: BayouDefinitionMetadata = { ...metric, versions: [{ ...metric.versions[1]!, valueType: "string" }] };
  const groupBy = ["region", "$split"];
  const stringView = await render({ query: { ...query, version: { mode: "current" }, aggregations: [{ kind: "count", groupBy }] },
    resolveTemplate, definitions: [stringMetric] });
  (elements(stringView.tree, "button").find(node => text(node) === "Formula")!.props.onClick as () => void)();
  expect(stringView.patches.at(-1)?.equation?.inputs[0]).toMatchObject({ definitionId: "$metric", version: 3, aggregation: { kind: "approx_distinct" }, groupBy });
});

test("Formula and Analysis preserve input options when only the metric selector spelling changes", async () => {
  const templates = new BayouTemplating(templateService({ metric: baseQuery.definitionId! }));
  const input = { slot: 0, definitionId: "$metric", version: 1, aggregation: { kind: "avg" as const },
    filters: [{ label: "region", op: "in" as const, values: ["EU"] }], groupBy: ["region"], offsetSeconds: 30 };
  for (const query of [
    { ...baseQuery, sourceKind: "inline_equation", equation: { expression: "A", inputs: [input] } },
    { ...baseQuery, sourceKind: "analysis", analysis: { operation: { kind: "trend", output: "slope" }, inputs: [input] } },
  ] satisfies BayouQuery[]) {
    const view = await render({ query, resolveTemplate: value => templates.scalar(value), resolvedQuery: templates.query(query) });
    const select = dropdown(view.tree, "equation-A-A-metric");
    const changedInput = () => (view.patches.at(-1)?.equation ?? view.patches.at(-1)?.analysis)?.inputs[0];
    choose(select, baseQuery.definitionId!);
    expect(changedInput()).toEqual({ ...input, definitionId: baseQuery.definitionId! });
    choose(select, definitions[1]!.definitionId);
    expect(changedInput()).toEqual({ ...input, definitionId: definitions[1]!.definitionId, version: 1, aggregation: { kind: "sum" }, filters: [] });
  }
});

test("metric and saved-equation rollups preserve selected variables and duration text", async () => {
  for (const query of [baseQuery, derivedQuery]) {
    const view = await render({ query: { ...query, bucketSeconds: "$granularity" }, definitions: mixedDefinitions,
      templateOptions: [{ value: "$granularity", label: "$granularity", group: "Dashboard variables" }] });
    const rollup = dropdown(view.tree, "bayou-rollup");
    expect(rollup.props.value).toBe("$granularity");
    expect(rollup.props.options.some((option) => option.value === "$granularity")).toBe(true);
    expect(text(view.tree)).toContain("every $granularity");
    choose(rollup, "${granularity}");
    expect(view.patches.at(-1)).toEqual({ timeMode: "series", bucketSeconds: "${granularity}" });
    choose(rollup, "5m");
    expect(view.patches.at(-1)).toEqual({ timeMode: "series", bucketSeconds: "5m" });
  }
});

test("formula intervals validate the resolved width while preserving the saved variable", async () => {
  const query: BayouQuery = { ...baseQuery, sourceKind: "inline_equation", equation: { expression: "A", bucketSeconds: "$granularity",
    inputs: [{ slot: 0, definitionId: baseQuery.definitionId, version: 3, aggregation: { kind: "avg" }, filters: [], groupBy: [] }] } };
  const view = await render({ query, resolvedQuery: { ...query, equation: { ...query.equation!, bucketSeconds: 300 } },
    templateOptions: [{ value: "$granularity", label: "$granularity", group: "Dashboard variables" }] });
  const interval = dropdown(view.tree, "equation-A-interval");
  expect(interval.props.value).toBe("$granularity");
  expect(control(view.tree, "Run equation")?.props.disabled).toBe(false);
  choose(interval, "${granularity}");
  expect(view.patches.at(-1)?.equation?.bucketSeconds).toBe("${granularity}");
  const incompatible = await render({ query, resolvedQuery: { ...query, equation: { ...query.equation!, bucketSeconds: 90 } } });
  expect(control(incompatible.tree, "Run equation")?.props.disabled).toBe(true);
});

test("time offset controls persist per-input choices and pause updates for invalid offsets", async () => {
  const catalog = await render({ query: baseQuery });
  choose(dropdown(catalog.tree, "offset-Time-offset"), "1d");
  expect(catalog.patches.at(-1)).toEqual({ offsetSeconds: "1d" });
  const query: BayouQuery = { ...baseQuery, sourceKind: "inline_equation", equation: { expression: "A - B", inputs: [0, 1].map((slot) => ({
    slot, definitionId: definitions[0]!.definitionId, version: 1, aggregation: { kind: "sum" }, groupBy: [], filters: [],
  })) } };
  const rendered = await render({ query });
  expect(elements(rendered.tree, "combobox").some((element) => element.props.id === "offset-B-time-offset")).toBe(false);
  (control(rendered.tree, "Add time offset to B")!.props.onClick as () => void)();
  const editing = await render({ query: { ...query, ...rendered.patches.at(-1) } });
  choose(dropdown(editing.tree, "offset-B-time-offset"), "1w");
  expect(editing.patches.at(-1)!.equation!.inputs.map(({ offsetSeconds }) => offsetSeconds)).toEqual([undefined, "1w"]);
  const configured = await render({ query: { ...query, ...editing.patches.at(-1) } });
  expect(dropdown(configured.tree, "offset-B-time-offset").props.value).toBe("1w");
  (control(configured.tree, "Remove time offset from B")!.props.onClick as () => void)();
  const removed = await render({ query: { ...query, ...configured.patches.at(-1) } });
  expect(control(removed.tree, "Add time offset to B")).toBeDefined();
  expect(elements(removed.tree, "combobox").some((element) => element.props.id === "offset-B-time-offset")).toBe(false);
  for (const offsetSeconds of ["1s", "-1d", "367d", "invalid"]) {
    const invalid = await render({ query: { ...query, equation: { ...query.equation!, inputs: query.equation!.inputs.map((input) => ({ ...input, offsetSeconds })) } } });
    expect(control(invalid.tree, "Run equation")!.props.disabled).toBe(true);
  }
  const history = await render({ query: { ...query, equation: { ...query.equation!, inputs: query.equation!.inputs.map((input) => ({ ...input, offsetSeconds: "1d" })) } } });
  expect(control(history.tree, "Run equation")!.props.disabled).toBe(false);
});

test("sampling is an advanced per-query Auto/Off choice and disabled for range stats", async () => {
  const equation: BayouQuery = { ...baseQuery, sourceKind: "inline_equation", equation: {
    expression: "A", inputs: [{ slot: 0, definitionId: baseQuery.definitionId, version: 3, aggregation: { kind: "sum" }, filters: [], groupBy: [] }],
  } };
  for (const query of [baseQuery, derivedQuery, equation]) {
    const initial = await render({ query, definitions: mixedDefinitions });
    expect(dropdown(initial.tree, "bayou-A-sampling").props.value).toBe("auto");
    choose(dropdown(initial.tree, "bayou-A-sampling"), "off");
    expect(initial.patches.at(-1)).toEqual({ sampling: "off" });
    const restored = await render({ query: JSON.parse(JSON.stringify({ ...query, sampling: "off" })), definitions: mixedDefinitions });
    expect(dropdown(restored.tree, "bayou-A-sampling").props.value).toBe("off");
    const range = await render({ query: { ...query, timeMode: "range" }, definitions: mixedDefinitions });
    expect(dropdown(range.tree, "bayou-A-sampling").props.disabled).toBe(true);
  }
});


test("function ranking is visible, bounded, and survives grouping/percentile edits", async () => {
  const query: BayouQuery = { ...baseQuery, aggregations: [{ kind: "percentiles", values: [0.5, 0.99], groupBy: ["region"] }] };
  const all = await render({ query, editingFunctionIndex: 0 });
  dropdown(all.tree, "ranking-A-0-percentiles-show").props.onChange({ value: "top" });
  expect(all.patches.at(-1)?.aggregations?.[0]?.ranking).toEqual({ direction: "top", limit: 10, by: "range", percentile: 0.99 });
  const ranked = await render({ query: { ...query, ...all.patches.at(-1) }, editingFunctionIndex: 0 });
  expect(text(ranked.tree)).toContain("Top 10 by p99 · entire range");
  expect(text(ranked.tree)).toContain("All selected percentiles stay together.");
  const count = elements(ranked.tree, "input").find(node => node.props.id === "ranking-A-0-percentiles-count")!;
  (count.props.onBlur as (event: { target: { value: string } }) => void)({ target: { value: "501" } });
  expect(ranked.patches).toHaveLength(0);
  (count.props.onBlur as (event: { target: { value: string } }) => void)({ target: { value: "7" } });
  expect(ranked.patches.at(-1)?.aggregations?.[0]?.ranking?.limit).toBe(7);
  dropdown(ranked.tree, "ranking-A-0-percentiles-percentile").props.onChange({ value: "0.5" });
  expect(ranked.patches.at(-1)?.aggregations?.[0]?.ranking?.percentile).toBe(0.5);
  (elements(ranked.tree, "button").find(node => node.props["aria-label"] === "Group percentiles by platform")!.props.onClick as () => void)();
  expect(ranked.patches.at(-1)?.aggregations?.[0]?.ranking?.limit).toBe(10);
  (elements(ranked.tree, "button").find(node => node.props["aria-label"] === "Remove percentile 0.99")!.props.onClick as () => void)();
  expect(ranked.patches.at(-1)?.aggregations?.[0]?.ranking?.percentile).toBe(0.5);
  dropdown(ranked.tree, "ranking-A-0-percentiles-show").props.onChange({ value: "all" });
  expect(ranked.patches.at(-1)?.aggregations?.[0]?.ranking).toBeUndefined();
});

test("saved equation ranking sits next to grouping and range stats hide bucket reducers", async () => {
  const ranking = { direction: "bottom" as const, limit: 5, by: "latest" as const };
  const rendered = await render({ query: { ...derivedQuery, groupBy: ["region"], ranking, timeMode: "range" }, definitions: mixedDefinitions });
  expect(dropdown(rendered.tree, "ranking-A-show").props.value).toBe("bottom");
  expect(elements(rendered.tree, "combobox").some(node => node.props.id === "ranking-A-by")).toBe(false);
  expect(text(rendered.tree)).toContain("Ranks each group's entire-range value.");
});

test("Analysis offers fixed inputs, shared grouping, operation controls and no sampling", async () => {
  const query: BayouQuery = { ...baseQuery, sourceKind: "analysis", analysis: { operation: { kind: "trend", output: "slope" }, inputs: [{ slot: 0, definitionId: definitions[0]!.definitionId, version: 3, aggregation: { kind: "avg" }, groupBy: [], filters: [] }] } };
  const form = await render({ query });
  expect(control(form.tree, "Run analysis")?.props.disabled).toBe(false);
  expect(text(form.tree)).not.toContain("+ Add input");
  expect(elements(form.tree, "combobox").some(node => String(node.props.id).includes("sampling"))).toBe(false);
  expect(dropdown(form.tree, "equation-A-interval").props.options.some(option => option.value === "range")).toBe(false);
  choose(dropdown(form.tree, "analysis-kind"), "slo");
  const changed = { ...query, ...form.patches.at(-1) };
  expect(changed.analysis!.inputs).toHaveLength(2);
  const slo = await render({ query: changed });
  expect(text(slo.tree)).toContain("A = good observations");
  (control(slo.tree, "Group A by region")!.props.onClick as () => void)();
  expect(slo.patches.at(-1)!.analysis!.inputs.map(input => input.groupBy)).toEqual([["region"], ["region"]]);
  choose(dropdown(slo.tree, "analysis-kind"), "set");
  const sets = await render({ query: { ...changed, ...slo.patches.at(-1) } });
  expect(text(sets.tree)).not.toContain("Identity alias");
  expect(text(sets.tree)).toContain("Legend");
  expect(control(sets.tree, "Run analysis")!.props.disabled).toBe(true);
});

test("analysis and TopK dropdowns keep selected values first for Grafana keyboard filtering", async () => {
  const query: BayouQuery = { ...baseQuery, sourceKind: "analysis", analysis: { operation: { kind: "trend", output: "line" }, inputs: [{ slot: 0, definitionId: definitions[0]!.definitionId, version: 3, aggregation: { kind: "avg" }, groupBy: [], filters: [] }] } };
  const form = await render({ query });
  expect(dropdown(form.tree, "analysis-output").props.options[0]!.value).toBe("line");
  choose(dropdown(form.tree, "analysis-kind"), "set");
  const sets = await render({ query: { ...query, ...form.patches.at(-1) } });
  expect(dropdown(sets.tree, "analysis-kind").props.options[0]!.value).toBe("set");
});

test("set outputs preserve whole-range stats and explain the ratio denominator", async () => {
  const query: BayouQuery = { ...baseQuery, sourceKind: "analysis", timeMode: "range", analysis: { operation: { kind: "set", output: "intersection" },
    inputs: [0, 1].map(slot => ({ slot, definitionId: definitions[0]!.definitionId, version: 3, aggregation: { kind: "approx_distinct" }, groupBy: [], filters: [], offsetSeconds: slot ? "1d" : "0s" })) } };
  const form = await render({ query });
  expect(dropdown(form.tree, "equation-A-interval").props.value).toBe("range");
  expect(text(form.tree)).toContain("Intersection / B is the fraction of B also present in A");
  choose(dropdown(form.tree, "analysis-output"), "intersection_ratio");
  expect(form.patches.at(-1)!.analysis!.operation).toEqual({ kind: "set", output: "intersection_ratio" });
  expect(form.patches.at(-1)!.analysis!.inputs).toEqual(query.analysis!.inputs);
  choose(dropdown(form.tree, "analysis-kind"), "slo");
  expect(form.patches.at(-1)!.timeMode).toBe("range");
  choose(dropdown(form.tree, "analysis-kind"), "trend");
  expect(form.patches.at(-1)!.timeMode).toBe("series");
  const metrics = await render({ query: { ...query, sourceKind: "metric" } });
  (elements(metrics.tree, "button").find(node => text(node) === "Analysis")!.props.onClick as () => void)();
  expect(metrics.patches.at(-1)!.timeMode).toBe("range");
});

test("selecting a saved analysis equation applies its shape and exposes its constraints", async () => {
  const definition: BayouDerivedDefinitionMetadata = { ...derivedDefinition, analysis: { timeMode: "range", notices: ["Approximate set cardinality"] } };
  const initial = await render({ query: { ...baseQuery, sampling: "auto", ranking: { direction: "top", limit: 5, by: "range" } }, definitions: [...definitions, definition] });
  choose(dropdown(initial.tree, "bayou-metric"), definition.definitionId);
  expect(initial.patches.at(-1)).toMatchObject({ sourceKind: "derived_metric", timeMode: "range", sampling: "off", ranking: undefined });
  const selected = await render({ query: { ...derivedQuery, ...initial.patches.at(-1) }, definitions: [definition] });
  expect(text(selected.tree)).toContain("Requires Entire range (stat)");
  expect(text(selected.tree)).toContain("Approximate set cardinality");
});

test("mode switches preserve all saved drafts and only constrain time mode for bucketed analysis", () =>
  hegel.testAsync(async tc => {
    const start = tc.draw(gs.sampledFrom(["metric", "derived_metric", "inline_equation", "analysis"] as const));
    const timeMode = tc.draw(gs.sampledFrom(["series", "range"] as const));
    const operation = tc.draw(gs.sampledFrom([
      { kind: "trend", output: "slope" }, { kind: "correlation" }, { kind: "slo", output: "compliance", objective: .99 },
      { kind: "set", output: "intersection" },
    ] as const));
    const values = tc.draw(gs.arrays(gs.text({ maxSize: 12 }), { maxSize: 4 }));
    const destinations = tc.draw(gs.arrays(gs.sampledFrom(["Metrics", "Formula", "Analysis"] as const), { minSize: 1, maxSize: 5 }));
    const selected = start === "derived_metric" ? derivedQuery : baseQuery;
    const input = { slot: 0, version: 3, definitionId: baseQuery.definitionId, aggregation: { kind: "sum" as const }, groupBy: ["region"],
      filters: [{ label: "region", op: "in" as const, values }] };
    const draft: BayouQuery = { ...selected, sourceKind: start, timeMode, bucketSeconds: "$interval", filters: input.filters,
      equation: { expression: "A + $constant", bucketSeconds: "$minutes", inputs: [input] },
      analysis: { operation, bucketSeconds: "$grain", inputs: operation.kind === "trend" ? [input] : [input, { ...input, slot: 1 }] } };
    const original = structuredClone(draft);
    let query = draft;
    for (const destination of destinations) {
      const view = await render({ query, definitions: mixedDefinitions });
      const button = elements(view.tree, "button").find(node => node.children.join("") === destination)!;
      (button.props.onClick as () => void)();
      const next = destination === "Metrics" ? (start === "derived_metric" ? "derived_metric" : "metric") : destination === "Formula" ? "inline_equation" : "analysis";
      const nextTime = next === "analysis" && query.sourceKind !== next && (operation.kind === "trend" || operation.kind === "correlation") ? "series" : query.timeMode;
      query = { ...query, ...view.patches.at(-1) };
      expect(query).toEqual({ ...original, sourceKind: next, timeMode: nextTime });
    }
    expect(draft).toEqual(original);
  }), 30_000); // The extended Hegel profile renders several editor trees per case.

test("Builder renders a BayouQL-applied historical derived version with its pinned dimensions", async () => {
  const version = { version: 1, sourceVersionId: derivedDefinition.definitionId, status: "current" as const,
    minimumGranularitySeconds: 300, dimensions: [{ id: "continent", name: "continent" }],
    outputUnit: null, formulaSummary: "Historical share", dependencyIssues: [] };
  const { tree } = await render({ definitions: mixedDefinitions, historicalDerived: { loading: false, version },
    query: { ...derivedQuery, version: { mode: "number", number: 1 }, groupBy: ["continent"], filters: [{ label: "continent", op: "in", values: ["Europe"] }] } });
  expect(control(tree, "Ungroup by continent")?.props["aria-pressed"]).toBe(true);
  expect(control(tree, "Group by region")).toBeUndefined();
  expect(dropdown(tree, "bayou-filter-0-label").props.options.map(item => item.value)).toEqual(["continent"]);
  expect(text(elements(tree, "pre")[0])).toContain('derived "checkout_error_share" @1 {"continent" in ("Europe")} by ("continent")');
  expect(text(tree)).toContain("Historical share");
});

async function targetEditor(query: BayouQuery, overrides: Partial<Parameters<typeof import("../src/editors").QueryEditor>[0]["datasource"]> = {}) {
  const { QueryEditor, ChartEquationEditor } = await import("../src/editors");
  const { BayouQLEditor } = await import("../src/code-editor");
  const root = new EditorHooks();
  const author = new EditorHooks();
  let formula: EditorHooks | undefined;
  let draft: { hooks: EditorHooks; key: unknown } | undefined;
  const commits: BayouQuery[] = [];
  const runs: BayouQuery[] = [];
  const props: Parameters<typeof QueryEditor>[0] = { query, datasource: {
    getNamespaces: async () => [{ id: baseQuery.namespaceId!, name: "Production", isDefault: true }],
    getQueryDefinitions: async () => mixedDefinitions,
    getDerivedVersions: async () => [], getLabelValues: async () => [],
    templateOptions: () => [], resolveTemplate: value => value, applyTemplateVariables: target => target,
    ...overrides,
  }, onChange(next) { commits.push(next); props.query = next; }, onRunQuery() { runs.push(props.query); } };
  function boundary(node: unknown, component: unknown): ElementNode | undefined {
    if (!node || typeof node !== "object" || !("children" in node)) return;
    const element = node as ElementNode;
    return element.type === component ? element : element.children.map(child => boundary(child, component)).find(Boolean);
  }
  function redraw() {
    const shell = root.render(() => QueryEditor(props));
    const authorNode = boundary(shell, BayouQLEditor)!;
    const tree = author.render(() => BayouQLEditor(authorNode.props as Parameters<typeof BayouQLEditor>[0]));
    const equationNode = boundary(tree, ChartEquationEditor);
    if (!equationNode) { formula?.unmount(); formula = undefined; }
    const equation = equationNode ? (formula ??= new EditorHooks()).render(() => ChartEquationEditor(equationNode.props as Parameters<typeof ChartEquationEditor>[0])) : null;
    const draftNode = (tree as ElementNode | undefined)?.children.find(item => typeof (item as ElementNode | undefined)?.type === "function") as ElementNode | undefined;
    if (!draftNode || draft?.key !== draftNode.props.key) {
      draft?.hooks.unmount();
      draft = draftNode && { hooks: new EditorHooks(), key: draftNode.props.key };
    }
    const code = draftNode && draft?.hooks.render(() => (draftNode.type as (props: unknown) => unknown)(draftNode.props));
    return { shell, tree, equation, code };
  }
  redraw();
  await Bun.sleep(0);
  return { props, commits, runs, redraw, close: () => { draft?.hooks.unmount(); formula?.unmount(); author.unmount(); root.unmount(); } };
}

test("Builder discovers filter values using the selected derived version, not the saved chart mode", async () => {
  const pending = Promise.withResolvers<BayouDerivedVersionMetadata[]>();
  const current: BayouDerivedDefinitionMetadata = { ...derivedDefinition, analysis: { timeMode: "range", notices: [] } };
  const historical: BayouDerivedVersionMetadata = { ...current, version: 1, sourceVersionId: current.definitionId,
    analysis: { timeMode: "series", notices: [] } };
  const pinned: BayouQuery = { ...derivedQuery, timeMode: "range", version: { mode: "number", number: 1 },
    filters: [{ label: "region", op: "in", values: [] }] };
  const getLabelValues = mock(async (target: LabelDiscoveryTarget) => [target.discoveryTimeMode === "series" ? "historical" : "current"]);
  const editor = await targetEditor(pinned, {
    getQueryDefinitions: async () => [...definitions, current],
    getDerivedVersions: () => pending.promise,
    getLabelValues,
  });
  const options = () => dropdown(editor.redraw().tree, "bayou-filter-0-value");
  try {
    editor.props.range = { from: { toDate: () => new Date(0) }, to: { toDate: () => new Date(60_000) } };
    options();
    expect(getLabelValues).not.toHaveBeenCalled();
    pending.resolve([historical]);
    await Bun.sleep(0);
    options();
    expect(getLabelValues.mock.calls[0]?.[0]).toEqual({ ...pinned, discoveryTimeMode: "series" });
    await Bun.sleep(0);
    const discovered = options();
    expect(discovered.props.options.map(({ value }) => value)).toEqual(["historical"]);
    choose(discovered, "historical");
    expect(editor.commits).toEqual([{ ...pinned, filters: [{ label: "region", op: "in", values: ["historical"] }] }]);

    editor.props.query = { ...pinned, timeMode: "series", version: { mode: "current" } };
    expect(options().props.options).toEqual([]);
    expect(getLabelValues.mock.calls[1]?.[0]).toEqual({ ...editor.props.query,
      version: { mode: "number", number: current.currentVersion }, discoveryTimeMode: "range" });
    await Bun.sleep(0);
    expect(options().props.options.map(({ value }) => value)).toEqual(["current"]);
    expect(getLabelValues).toHaveBeenCalledTimes(2);
  } finally { editor.close(); }
});

test("Builder keeps filter suggestions when Current and a pin select the same derived version", async () => {
  const query: BayouQuery = { ...derivedQuery, filters: [{ label: "region", op: "in", values: [] }] };
  const getLabelValues = mock(async () => ["EU"]);
  const editor = await targetEditor(query, { getLabelValues });
  const options = () => dropdown(editor.redraw().tree, "bayou-filter-0-value").props.options.map(({ value }) => value);
  try {
    options();
    await Bun.sleep(0);
    expect(options()).toEqual(["EU"]);
    const version = `v:${derivedDefinition.currentVersion}`;
    for (const choice of [version, "current"]) {
      choose(dropdown(editor.redraw().tree, "bayou-version"), choice);
      expect(options()).toEqual(["EU"]);
      expect(getLabelValues).toHaveBeenCalledTimes(1);
    }
    expect(editor.commits.map(target => target.version)).toEqual([
      { mode: "number", number: derivedDefinition.currentVersion }, { mode: "current" },
    ]);
  } finally { editor.close(); }
});

test("Builder preserves pinned query options when only the definition selector spelling changes", async () => {
  const historical: BayouDerivedVersionMetadata = { ...derivedDefinition, version: 1, sourceVersionId: derivedDefinition.definitionId };
  for (const query of [
    { ...baseQuery, aggregations: [{ kind: "avg" as const, groupBy: ["region"] }] },
    { ...derivedQuery, groupBy: ["region"] },
  ]) {
    const pinned: BayouQuery = { ...query, version: { mode: "number", number: 1 }, bucketSeconds: 300, offsetSeconds: 600,
      filters: [{ label: "region", op: "in", values: ["EU"] }] };
    const templates = new BayouTemplating(templateService({ source: pinned.definitionId! }));
    const editor = await targetEditor(pinned, { getDerivedVersions: async () => [historical],
      resolveTemplate: value => templates.scalar(value), applyTemplateVariables: target => templates.query(target) });
    try {
      editor.redraw();
      await Bun.sleep(0);
      choose(dropdown(editor.redraw().tree, "bayou-metric"), "$source");
      choose(dropdown(editor.redraw().tree, "bayou-metric"), pinned.definitionId!);
      expect(editor.commits).toEqual([{ ...pinned, definitionId: "$source" }, pinned]);
      expect(editor.runs).toEqual(editor.commits);
    } finally { editor.close(); }
  }
});

test("Builder restores a literal metric from an unresolved selection without reinitializing it", async () => {
  const values: Record<string, string> = {};
  const templates = new BayouTemplating(templateService(values));
  const pinned: BayouQuery = { ...baseQuery, sourceKind: "metric", version: { mode: "number", number: 1 },
    aggregations: [{ kind: "avg", groupBy: ["region"] }], filters: [{ label: "platform", op: "in", values: ["web"] }] };
  const editor = await targetEditor(pinned, {
    resolveTemplate: value => templates.scalar(value), applyTemplateVariables: target => templates.query(target),
  });
  try {
    choose(dropdown(editor.redraw().tree, "bayou-metric"), "$source");
    expect(editor.runs).toEqual([]);
    choose(dropdown(editor.redraw().tree, "bayou-metric"), pinned.definitionId!);
    expect(editor.commits).toEqual([{ ...pinned, definitionId: "$source" }, pinned]);
    expect(editor.runs).toEqual([pinned]);
    values.source = derivedDefinition.definitionId;
    editor.redraw();
    expect(editor.commits).toHaveLength(2);
  } finally { editor.close(); }
});

test.each([false, true])("Builder keeps a saved equation's historical shape when a deferred selector resolves to it (catalog outage: %s)", async outage => {
  const values: Record<string, string> = {};
  const templates = new BayouTemplating(templateService(values));
  const historical: BayouDerivedVersionMetadata = { ...derivedDefinition, version: 1, sourceVersionId: derivedDefinition.definitionId,
    dimensions: [{ id: "continent", name: "continent" }], minimumGranularitySeconds: 300 };
  const pinned: BayouQuery = { ...derivedQuery, version: { mode: "number", number: 1 }, bucketSeconds: 300,
    groupBy: ["continent"], filters: [{ label: "continent", op: "in", values: ["Europe"] }] };
  let catalogAvailable = !outage;
  const editor = await targetEditor(pinned, { getDerivedVersions: async () => [historical],
    getQueryDefinitions: async () => {
      if (!catalogAvailable) throw new Error("Catalog discovery failed");
      return mixedDefinitions;
    },
    resolveTemplate: value => templates.scalar(value), applyTemplateVariables: target => templates.query(target) });
  try {
    if (outage) {
      expect(text(editor.redraw().tree)).toContain("Catalog discovery failed");
      values.source = derivedDefinition.definitionId;
    }
    choose(dropdown(editor.redraw().tree, "bayou-metric"), "$source");
    if (!outage) {
      expect(text(editor.redraw().shell)).toContain("Unresolved dashboard variable $source");
      values.source = derivedDefinition.definitionId;
    }
    if (outage) {
      catalogAvailable = true;
      const retry = control(editor.redraw().tree, "Retry definition discovery")!;
      (retry.props.onClick as () => void)();
      await Bun.sleep(0);
    }
    editor.redraw();
    await Bun.sleep(0);
    const { tree } = editor.redraw();
    expect(dropdown(tree, "bayou-version").props.value).toBe("v:1");
    expect(control(tree, "Ungroup by continent")?.props["aria-pressed"]).toBe(true);
    expect(dropdown(tree, "bayou-filter-0-label").props.options.map(item => item.value)).toEqual(["continent"]);
    expect(editor.commits).toEqual([{ ...pinned, definitionId: "$source" }]);
    expect(editor.runs).toEqual([]);
  } finally { editor.close(); }
});

test("Builder grouping-variable edits preserve historical literals before metadata arrives and after discovery fails", async () => {
  const pending = Promise.withResolvers<BayouDerivedVersionMetadata[]>();
  const pinned: BayouQuery = { ...derivedQuery, version: { mode: "number", number: 1 }, groupBy: ["continent", "$split"] };
  const editor = await targetEditor(pinned, { getDerivedVersions: () => pending.promise,
    templateOptions: () => [{ value: "$split", label: "$split", group: "Dashboard variables" }] });
  try {
    const pendingTree = editor.redraw().tree;
    expect(text(pendingTree)).toContain("Loading saved equation version…");
    (control(pendingTree, "Remove Grouping variable $split")!.props.onClick as () => void)();
    pending.reject(new Error("Discovery failed"));
    await Bun.sleep(0);
    const failedTree = editor.redraw().tree;
    expect(text(failedTree)).toContain("Could not load saved equation version metadata.");
    choose(dropdown(failedTree, "bayou-derived-group-variable"), "$split");
    expect(editor.commits).toEqual([{ ...pinned, groupBy: ["continent"] }, pinned]);
    expect(editor.runs).toEqual([]);
  } finally { editor.close(); }
});

test("Builder reconciles a derived version's projection, rollup and analysis before committing or running", async () => {
  const historical = Promise.withResolvers<BayouDerivedVersionMetadata[]>();
  const { currentVersion: _, ...shape } = derivedDefinition;
  const version = { ...shape, version: 1, sourceVersionId: derivedDefinition.definitionId, minimumGranularitySeconds: 300,
    dimensions: [...shape.dimensions.slice(0, 1), { id: "continent", name: "continent" }], analysis: { timeMode: "range" as const, notices: [] } };
  const editor = await targetEditor({ ...derivedQuery, groupBy: ["region", "platform"], bucketSeconds: "2m", offsetSeconds: "1m", sampling: "auto",
    ranking: { direction: "top", limit: 3, by: "peak" }, filters: [
      { label: "region", op: "in", values: ["EU"] }, { label: "platform", op: "in", values: ["web"] },
    ] }, { getDerivedVersions: () => historical.promise });
  try {
    choose(dropdown(editor.redraw().tree, "bayou-version"), "v:1");
    expect(text(editor.redraw().tree)).toContain("Loading selected saved equation version…");
    expect(editor.commits).toEqual([]);
    expect(editor.runs).toEqual([]);
    historical.resolve([version]);
    await Bun.sleep(0);
    expect(editor.runs).toEqual([{ ...derivedQuery, version: { mode: "number", number: 1 }, groupBy: ["region"], bucketSeconds: undefined,
      offsetSeconds: undefined, filters: [{ label: "region", op: "in", values: ["EU"] }], ranking: undefined, sampling: "off", timeMode: "range" }]);
    expect(control(editor.redraw().tree, "Group by continent")).toBeDefined();
    editor.props.query = { ...editor.props.query, groupBy: ["continent", "region"], bucketSeconds: "5m",
      filters: [{ label: "continent", op: "in", values: ["Europe"] }, ...editor.props.query.filters!] };
    choose(dropdown(editor.redraw().tree, "bayou-version"), "current");
    expect(editor.runs.at(-1)).toMatchObject({ version: { mode: "current" }, groupBy: ["region"], bucketSeconds: "5m", filters: [{ label: "region", op: "in", values: ["EU"] }] });
    expect(editor.runs).toHaveLength(2);
  } finally { editor.close(); }
});

test("Builder preserves unresolved derived filters, grouping, rollup and offset when selecting a version without running", async () => {
  const version = { ...derivedDefinition, version: 1, sourceVersionId: derivedDefinition.definitionId,
    dimensions: derivedDefinition.dimensions.slice(0, 1) };
  const filters: BayouQuery["filters"] = [{ label: "$dimension", op: "in", values: ["EU"] }];
  const cases: Array<[Record<string, string | string[]>, string]> = [
    [{ group: "region", bucket: "5m", offset: "1h" }, "Unresolved dashboard variable $dimension"],
    [{ dimension: "", group: "region", bucket: "5m", offset: "1h" }, "Filter label $dimension must not be empty"],
    [{ dimension: ["region", "platform"], group: "region", bucket: "5m", offset: "1h" }, "Template expands to more than 1 values"],
    [{ dimension: "region", bucket: "5m", offset: "1h" }, "Unresolved dashboard variable $group"],
    [{ dimension: "region", group: "region", offset: "1h" }, "Unresolved dashboard variable $bucket"],
    [{ dimension: "region", group: "region", bucket: "5m" }, "Unresolved dashboard variable $offset"],
  ];
  for (const [variables, error] of cases) {
    const templates = new BayouTemplating(templateService(variables));
    const editor = await targetEditor({ ...derivedQuery, filters: [...filters, { label: "platform", op: "in", values: ["web"] }],
      groupBy: ["$group", "platform"], bucketSeconds: "$bucket", offsetSeconds: "$offset" }, {
      getDerivedVersions: async () => [version],
      resolveTemplate: value => templates.scalar(value), applyTemplateVariables: target => templates.query(target),
    });
    try {
      choose(dropdown(editor.redraw().tree, "bayou-version"), "v:1");
      await Bun.sleep(0);
      expect(editor.commits).toEqual([{ ...derivedQuery, version: { mode: "number", number: 1 }, filters,
        groupBy: ["$group"], bucketSeconds: "$bucket", offsetSeconds: "$offset" }]);
      expect(editor.runs).toEqual([]);
      expect(elements(editor.redraw().shell, "p").find(node => node.props.role === "alert")?.children).toEqual([error]);
      Object.assign(variables, { dimension: "region", group: "region", bucket: "5m", offset: "1h" });
      choose(dropdown(editor.redraw().tree, "bayou-version"), "current");
      expect(editor.runs).toEqual([{ ...editor.commits[0]!, version: { mode: "current" } }]);
    } finally { editor.close(); }
  }
});

test("Builder refreshes filter suggestions when only the global or input offset changes", async () => {
  const values = { delay: "1h" };
  const templates = new BayouTemplating(templateService(values));
  const requests: Array<{ offset: number | string | undefined; resolve(values: string[]): void }> = [];
  const editor = await targetEditor({ ...baseQuery, sourceKind: "inline_equation", offsetSeconds: "$delay", equation: {
    expression: "A", inputs: [{ slot: 0, definitionId: baseQuery.definitionId, version: 3, aggregation: { kind: "avg" },
      groupBy: [], filters: [{ label: "region", op: "in", values: [] }] }],
  } }, {
    resolveTemplate: value => templates.scalar(value), applyTemplateVariables: target => templates.query(target),
    getLabelValues: target => new Promise(resolve => requests.push({ offset: target.offsetSeconds, resolve })),
  });
  try {
    const options = () => dropdown(editor.redraw().equation, "equation-A-A-value-0").props.options.map(({ value }) => value);
    options();
    expect(requests.map(({ offset }) => offset)).toEqual([3600]);
    requests[0]!.resolve(["old"]);
    await Bun.sleep(0);
    expect(options()).toContain("old");
    values.delay = "2h";
    options();
    expect(requests.map(({ offset }) => offset)).toEqual([3600, 7200]);
    expect(options()).not.toContain("old");
    editor.props.query = { ...editor.props.query, equation: { ...editor.props.query.equation!,
      inputs: [{ ...editor.props.query.equation!.inputs[0]!, offsetSeconds: "1d" }] } };
    options();
    expect(requests.map(({ offset }) => offset)).toEqual([3600, 7200, 93600]);
    requests[1]!.resolve(["stale"]);
    requests[2]!.resolve(["shifted"]);
    await Bun.sleep(0);
    expect(options()).toEqual(["shifted"]);
  } finally { editor.close(); }
});

test("Builder supersedes a pending historical selection and never runs an unavailable version", async () => {
  const slow = Promise.withResolvers<[]>();
  let request = 0;
  const editor = await targetEditor(derivedQuery, { getDerivedVersions: () => request++ === 0 ? slow.promise : Promise.resolve([]) });
  try {
    choose(dropdown(editor.redraw().tree, "bayou-version"), "v:1");
    choose(dropdown(editor.redraw().tree, "bayou-version"), "v:2");
    slow.resolve([]);
    await Bun.sleep(0);
    expect(editor.runs.map(target => target.version)).toEqual([{ mode: "number", number: 2 }]);
    expect(text(editor.redraw().tree)).not.toContain("Saved equation version is unavailable.");
    choose(dropdown(editor.redraw().tree, "bayou-version"), "v:1");
    await Bun.sleep(0);
    expect(text(editor.redraw().tree)).toContain("Saved equation version is unavailable.");
    expect(editor.runs).toHaveLength(1);
  } finally { editor.close(); }
});

test("Builder historical selection belongs to the resolved definition and datasource", async () => {
  const other: BayouDerivedDefinitionMetadata = { ...derivedDefinition, definitionId: "other", name: "other" };
  const requests = [Promise.withResolvers<BayouDerivedVersionMetadata[]>(), Promise.withResolvers<BayouDerivedVersionMetadata[]>()];
  let request = 0;
  let selected = derivedDefinition.definitionId;
  const editor = await targetEditor({ ...derivedQuery, definitionId: "$source" }, {
    getQueryDefinitions: async () => [derivedDefinition, other],
    getDerivedVersions: () => requests[request++]!.promise,
    resolveTemplate: value => value === "$source" ? selected : value,
  });
  const loading = "Loading selected saved equation version…";
  try {
    choose(dropdown(editor.redraw().tree, "bayou-version"), "v:1");
    expect(text(editor.redraw().tree)).toContain(loading);
    selected = other.definitionId;
    expect(text(editor.redraw().tree)).not.toContain(loading);
    choose(dropdown(editor.redraw().tree, "bayou-version"), "v:1");
    requests[0]!.reject(new Error("Old definition failed"));
    await Bun.sleep(0);
    expect(text(editor.redraw().tree)).toContain(loading);
    editor.props.datasource = { ...editor.props.datasource };
    editor.redraw();
    await Bun.sleep(0);
    expect(text(editor.redraw().tree)).not.toContain(loading);
    requests[1]!.resolve([{ ...other, version: 1, sourceVersionId: other.definitionId }]);
    await Bun.sleep(0);
    expect(text(editor.redraw().tree)).not.toContain(loading);
    expect(editor.commits).toEqual([]);
    expect(editor.runs).toEqual([]);
  } finally { editor.close(); }
});

test("Builder makes custom percentile levels removable at the eight-level limit without invalidating ranking", async () => {
  const values = [.1, .2, .3, .4, .6, .7, .8, .97];
  const query: BayouQuery = { ...baseQuery, aggregations: [{ kind: "percentiles", values, groupBy: ["region"],
    ranking: { direction: "top", limit: 125, by: "peak", percentile: .97 } }] };
  const full = await render({ query, editingFunctionIndex: 0 });
  expect(values.map(value => control(full.tree, `Remove percentile ${value}`)?.props.disabled)).toEqual(Array(8).fill(false));
  const addPreset = control(full.tree, "Add percentile 0.5")!;
  expect(addPreset.props.disabled).toBe(true);
  (addPreset.props.onClick as () => void)();
  expect(full.patches).toHaveLength(0);
  (control(full.tree, "Remove percentile 0.97")!.props.onClick as () => void)();
  expect(full.patches.at(-1)?.aggregations?.[0]?.ranking?.percentile).toBe(.8);
  const room = await render({ query: { ...query, ...full.patches.at(-1) }, editingFunctionIndex: 0 });
  expect(control(room.tree, "Add percentile 0.5")?.props.disabled).toBe(false);
  (control(room.tree, "Add percentile 0.5")!.props.onClick as () => void)();
  expect(room.patches.at(-1)?.aggregations?.[0]).toMatchObject({ values: [.1, .2, .3, .4, .5, .6, .7, .8], ranking: { percentile: .8 } });
});

test("Builder edits ranking of percentiles across versions without label grouping", async () => {
  const ranking = { direction: "top" as const, limit: MAX_QUERY_SERIES / 2, by: "range" as const, percentile: 0.99 };
  const query: BayouQuery = { ...baseQuery, timeMode: "range", version: { mode: "all" },
    aggregations: [{ kind: "percentiles", values: [0.5, 0.99], ranking }] };
  const initial = await render({ query, editingFunctionIndex: 0 });
  const rank = dropdown(initial.tree, "ranking-A-0-percentiles-show");
  expect(rank.props.value).toBe("top");
  choose(rank, "bottom");
  expect(initial.patches.at(-1)?.aggregations?.[0]?.ranking).toEqual({ ...ranking, direction: "bottom" });
  (control(initial.tree, "Add percentile 0.95")!.props.onClick as () => void)();
  const enlarged = { ...query, ...initial.patches.at(-1) };
  const capped = { ...ranking, limit: Math.floor(MAX_QUERY_SERIES / 3) };
  expect(enlarged.aggregations?.[0]).toEqual({ kind: "percentiles", values: [0.5, 0.95, 0.99], ranking: capped });
  const edited = await render({ query: enlarged, editingFunctionIndex: 0 });
  (control(edited.tree, "Remove percentile 0.99")!.props.onClick as () => void)();
  expect(edited.patches.at(-1)?.aggregations?.[0]?.ranking).toEqual({ ...capped, percentile: 0.95 });
  choose(dropdown(edited.tree, "bayou-version"), "v:3");
  expect(edited.patches.at(-1)?.aggregations?.[0]?.ranking).toBeUndefined();
});

test("Builder reconciles offsets against every selected base version before running", async () => {
  const cases = [
    { value: 30, next: "v:3", expected: undefined },
    { value: "30s", next: "all", expected: undefined },
    { value: "1m", next: "all", expected: "1m" },
    { value: "$aligned", next: "all", expected: "$aligned" },
    { value: "$misaligned", next: "all", expected: undefined },
    { value: "$invalid", next: "all", expected: undefined },
    { value: "$missing", next: "all", expected: "$missing", error: "Unresolved dashboard variable $missing" },
  ] as const;
  const templates = new BayouTemplating(templateService({ aligned: "60s", misaligned: "30s", invalid: "no duration" }));
  for (const { value, next, expected, ...problem } of cases) {
    const editor = await targetEditor({ ...baseQuery, sourceKind: "metric", version: { mode: "number", number: 1 }, offsetSeconds: value }, {
      resolveTemplate: value => templates.scalar(value), applyTemplateVariables: target => templates.query(target),
    });
    try {
      choose(dropdown(editor.redraw().tree, "bayou-version"), next);
      expect(editor.commits).toHaveLength(1);
      expect(editor.commits[0]).toMatchObject({ version: next === "all" ? { mode: "all" } : { mode: "number", number: 3 } });
      expect(editor.commits[0]?.offsetSeconds).toBe(expected);
      if ("error" in problem) {
        expect(editor.runs).toEqual([]);
        expect(text(editor.redraw().shell)).toContain(problem.error);
      } else expect(editor.runs).toEqual(editor.commits);
    } finally { editor.close(); }
  }
});

test("Builder reconciles a resolved analysis variable as a definition selection and preserves unresolved expressions", async () => {
  const savedAnalysis: BayouDerivedDefinitionMetadata = { ...derivedDefinition, dimensions: derivedDefinition.dimensions.slice(0, 1),
    minimumGranularitySeconds: 300, analysis: { timeMode: "range", notices: [] } };
  const templates = new BayouTemplating(templateService({ source: savedAnalysis.definitionId, regionLabel: "region", platformLabel: "platform" }));
  const origin: BayouQuery = { ...baseQuery, timeMode: "series", sampling: "auto", bucketSeconds: "1m", offsetSeconds: "1m", filters: [
    { label: "$regionLabel", op: "in", values: ["EU"] }, { label: "$platformLabel", op: "in", values: ["web"] },
  ] };
  for (const missing of [undefined, "$unresolvedLabel", "$unresolvedSource"]) {
    const query: BayouQuery = missing === "$unresolvedLabel" ? { ...origin, filters: [...origin.filters!, { label: missing, op: "in", values: ["EU"] }] } : origin;
    const editor = await targetEditor(query, { getQueryDefinitions: async () => [...definitions, savedAnalysis],
      resolveTemplate: value => templates.scalar(value), applyTemplateVariables: target => templates.query(target) });
    try {
      const selector = missing === "$unresolvedSource" ? missing : "$source";
      choose(dropdown(editor.redraw().tree, "bayou-metric"), selector);
      expect(editor.commits).toHaveLength(1);
      if (selector === "$unresolvedSource") {
        expect(editor.commits[0]).toEqual({ ...query, definitionId: selector, sourceKind: "metric" });
      } else {
        expect(editor.commits[0]).toEqual({ ...query, definitionId: selector, sourceKind: "derived_metric", version: { mode: "current" },
          filters: [origin.filters![0]!, ...(missing ? [query.filters!.at(-1)!] : [])], aggregations: undefined, groupBy: undefined,
          timeMode: "range", sampling: "off", offsetSeconds: undefined, bucketSeconds: undefined });
      }
      if (missing) {
        expect(editor.runs).toEqual([]);
        expect(text(editor.redraw().shell)).toContain(`Unresolved dashboard variable ${missing}`);
      } else expect(editor.runs).toEqual(editor.commits);
    } finally { editor.close(); }
  }
});

test("Builder repairs a late-resolving definition selection after switching to an equivalent namespace variable", async () => {
  const variables: Record<string, string> = { namespace: baseQuery.namespaceId! };
  const templates = new BayouTemplating(templateService(variables));
  const editor = await targetEditor({ ...baseQuery, sourceKind: "metric" }, {
    resolveTemplate: value => templates.scalar(value), applyTemplateVariables: target => templates.query(target),
  });
  try {
    choose(dropdown(editor.redraw().tree, "bayou-metric"), "$source");
    choose(dropdown(editor.redraw().tree, "bayou-namespace"), "$namespace");
    expect(editor.commits).toHaveLength(2);
    expect(editor.runs).toEqual([]);
    variables.source = derivedDefinition.definitionId;
    editor.redraw();
    expect(editor.commits).toHaveLength(3);
    expect(editor.commits.at(-1)).toMatchObject({ namespaceId: "$namespace", definitionId: "$source", sourceKind: "derived_metric", version: { mode: "current" } });
    expect(editor.runs).toEqual([]);
  } finally { editor.close(); }
});

test("Builder repairs a late-resolving definition variable without running under the old source kind", async () => {
  const variables: Record<string, string> = {};
  const templates = new BayouTemplating(templateService(variables));
  const editor = await targetEditor({ ...baseQuery, sourceKind: "metric" }, {
    resolveTemplate: value => templates.scalar(value), applyTemplateVariables: target => templates.query(target),
  });
  try {
    choose(dropdown(editor.redraw().tree, "bayou-metric"), "$source");
    const beforeResolution = editor.redraw().tree;
    expect(text(editor.redraw().shell)).toContain("Unresolved dashboard variable $source");
    variables.source = derivedDefinition.definitionId;
    // An existing Builder control can still fire before the next render.
    choose(dropdown(beforeResolution, "bayou-rollup"), "300");
    expect(editor.runs).toEqual([]);
    editor.redraw();
    const repaired = editor.redraw().tree;
    expect(editor.commits.at(-1)).toMatchObject({ definitionId: "$source", sourceKind: "derived_metric", version: { mode: "current" }, bucketSeconds: 300 });
    expect(editor.runs).toEqual([]);
    choose(dropdown(repaired, "bayou-rollup"), "600");
    expect(editor.runs).toEqual([editor.commits.at(-1)!]);
    expect(editor.runs[0]).toMatchObject({ definitionId: "$source", sourceKind: "derived_metric", bucketSeconds: 600 });
  } finally { editor.close(); }
});

test("Builder reselecting the same definition variable repairs an incompatible source kind", async () => {
  const { tree, patches } = await render({ query: { ...baseQuery, sourceKind: "metric", definitionId: "$source" },
    definitions: mixedDefinitions, resolveTemplate: value => value === "$source" ? derivedDefinition.definitionId : value });
  choose(dropdown(tree, "bayou-metric"), "$source");
  expect(patches).toHaveLength(1);
  expect(patches[0]).toMatchObject({ definitionId: "$source", sourceKind: "derived_metric", version: { mode: "current" } });
});

test("Builder can select a saved equation with an unavailable current dependency without running it", async () => {
  const current: BayouDerivedDefinitionMetadata = { ...derivedDefinition,
    dependencyIssues: [{ slot: 0, alias: "current_input", issue: "unavailable", unavailableReason: "missing_version" }] };
  const historical: BayouDerivedVersionMetadata = { ...derivedDefinition, version: 1, sourceVersionId: derivedDefinition.definitionId };
  const editor = await targetEditor(baseQuery, { getQueryDefinitions: async () => [...definitions, current], getDerivedVersions: async () => [historical] });
  try {
    choose(dropdown(editor.redraw().tree, "bayou-metric"), current.definitionId);
    expect(editor.commits.at(-1)).toMatchObject({ definitionId: current.definitionId, sourceKind: "derived_metric", version: { mode: "current" } });
    expect(editor.runs).toEqual([]);
    const blocked = editor.redraw().tree;
    expect(elements(blocked, "p").filter(node => node.props.role === "alert").map(text))
      .toContain("Input current_input cannot be queried: its pinned source is unavailable (missing_version).");
    choose(dropdown(blocked, "bayou-rollup"), "300");
    expect(editor.runs).toEqual([]);
    choose(dropdown(editor.redraw().tree, "bayou-version"), "v:1");
    await Bun.sleep(0);
    expect(editor.runs).toEqual([editor.commits.at(-1)!]);
    expect(editor.runs[0]).toMatchObject({ definitionId: current.definitionId, version: { mode: "number", number: 1 } });
    expect(text(editor.redraw().tree)).not.toContain("its pinned source is unavailable");
  } finally { editor.close(); }
});

test("Builder rejects unavailable historical dependencies but allows intact historical pins", async () => {
  const version: BayouDerivedVersionMetadata = { ...derivedDefinition, version: 1, sourceVersionId: derivedDefinition.definitionId };
  let issues: BayouDerivedVersionMetadata["dependencyIssues"] = [{ slot: 0, alias: "old", issue: "unavailable", unavailableReason: "missing_version" }];
  const editor = await targetEditor(derivedQuery, { getDerivedVersions: async () => [{ ...version, dependencyIssues: issues }] });
  try {
    const select = () => choose(dropdown(editor.redraw().tree, "bayou-version"), "v:1");
    select();
    await Bun.sleep(0);
    expect(editor.commits).toEqual([]);
    expect(editor.runs).toEqual([]);
    const saved = editor.redraw().tree;
    expect(dropdown(saved, "bayou-version").props.value).toBe("current");
    expect(text(saved)).toContain("Input old cannot be queried: its pinned source is unavailable (missing_version).");
    issues = (["deleted", "disabled", "superseded"] as const).map((issue, slot) => ({ slot, alias: `input${slot}`, issue }));
    select();
    await Bun.sleep(0);
    expect(editor.runs).toEqual([{ ...derivedQuery, version: { mode: "number", number: 1 } }]);
    expect(text(editor.redraw().tree)).not.toContain("its pinned source is unavailable");
  } finally { editor.close(); }
});

test("Code Apply retries Builder metadata for the same historical pin", async () => {
  const version: BayouDerivedVersionMetadata = { ...derivedDefinition, version: 1, sourceVersionId: derivedDefinition.definitionId,
    dimensions: [{ id: "continent", name: "continent" }], minimumGranularitySeconds: 300 };
  let requests = 0;
  const editor = await targetEditor({ ...derivedQuery, version: { mode: "number", number: 1 } }, {
    getDerivedVersions: async () => {
      if (++requests === 1) throw new Error("Discovery failed");
      return [version];
    },
  });
  const click = (node: unknown, label: string) => (elements(node, "button").find(button => text(button) === label)!.props.onClick as () => void)();
  try {
    editor.redraw();
    await Bun.sleep(0);
    expect(text(editor.redraw().tree)).toContain("Could not load saved equation version metadata.");
    click(editor.redraw().tree, "Code");
    click(editor.redraw().code, "Apply & Run");
    await Bun.sleep(0);
    expect(editor.runs[0]?.version).toEqual({ mode: "number", number: 1 });
    click(editor.redraw().tree, "Builder");
    editor.redraw();
    await Bun.sleep(0);
    const builder = editor.redraw().tree;
    expect(text(builder)).not.toContain("Could not load saved equation version metadata.");
    expect(control(builder, "Group by continent")).toBeDefined();
    expect(dropdown(builder, "bayou-rollup").props.options.some(option => option.label === "Stored resolution · 5m")).toBe(true);
  } finally { editor.close(); }
});

test("Builder uses the query contract's distinct formula and analysis legend limits", async () => {
  const name = "L".repeat(MAX_ANALYSIS_LEGEND_LENGTH + 1);
  const input = { slot: 0, definitionId: baseQuery.definitionId, version: 3, aggregation: { kind: "avg" as const }, filters: [], groupBy: [] };
  const formula = await render({ query: { ...baseQuery, sourceKind: "inline_equation", equation: { expression: "A", name, inputs: [input] } } });
  const analysis = await render({ query: { ...baseQuery, sourceKind: "analysis", analysis: { name: name.slice(1), operation: { kind: "trend", output: "slope" }, inputs: [input] } } });
  const legend = (tree: unknown, placeholder: string) => elements(tree, "input").find(node => node.props.placeholder === placeholder)!;
  const formulaLegend = legend(formula.tree, "Formula (default)");
  expect(formulaLegend.props).toMatchObject({ value: name, maxLength: MAX_FORMULA_LEGEND_LENGTH });
  (formulaLegend.props.onChange as (event: unknown) => void)({ target: { value: `${name}!` } });
  expect(formula.patches.at(-1)?.equation?.name).toBe(`${name}!`);
  expect(legend(analysis.tree, "Analysis (default)").props).toMatchObject({ value: name.slice(1), maxLength: MAX_ANALYSIS_LEGEND_LENGTH });
});

test("Builder switching from all-history to a templated saved equation selects current", async () => {
  const view = await render({ query: { ...baseQuery, sourceKind: "metric", version: { mode: "all" } }, definitions: mixedDefinitions,
    templateOptions: [{ value: "$source", label: "$source" }], resolveTemplate: value => value === "$source" ? derivedDefinition.definitionId : value });
  choose(dropdown(view.tree, "bayou-metric"), "$source");
  expect(view.patches.at(-1)).toMatchObject({ definitionId: "$source", sourceKind: "derived_metric", version: { mode: "current" } });
});

test("Builder formula and analysis edits run once across the switch to Code and back", async () => {
  const input = { slot: 0, definitionId: baseQuery.definitionId, version: 3, aggregation: { kind: "avg" as const }, filters: [], groupBy: [] };
  for (const query of [
    { ...baseQuery, sourceKind: "inline_equation" as const, equation: { expression: "A", inputs: [input] } },
    { ...baseQuery, sourceKind: "analysis" as const, analysis: { operation: { kind: "trend" as const, output: "slope" as const }, inputs: [input] } },
  ]) {
    const editor = await targetEditor(query);
    try {
      let { tree, equation } = editor.redraw();
      if (query.sourceKind === "analysis") choose(dropdown(equation, "analysis-output"), "line");
      else (elements(equation, "textarea")[0]!.props.onChange as (event: unknown) => void)({ target: { value: "A * 2" } });
      ({ tree } = editor.redraw());
      expect(editor.runs).toEqual([]);
      (elements(tree, "button").find(button => text(button) === "Code")!.props.onClick as () => void)();
      ({ tree, equation } = editor.redraw());
      expect(equation).toBeNull();
      await Bun.sleep(450);
      expect(editor.runs).toEqual([editor.props.query]);
      (elements(tree, "button").find(button => text(button) === "Builder")!.props.onClick as () => void)();
      ({ equation } = editor.redraw());
      expect(equation).not.toBeNull();
      await Bun.sleep(450);
      expect(editor.runs).toHaveLength(1);
    } finally { editor.close(); }
  }
});

test("Builder leaves a saved variable target intact when its resolved source kind changes", async () => {
  const values = { source: derivedDefinition.definitionId };
  const templates = new BayouTemplating(templateService(values));
  const query: BayouQuery = { ...derivedQuery, definitionId: "$source", version: { mode: "number", number: 2 },
    groupBy: ["region"], filters: [{ label: "region", op: "in", values: ["EU"] }], bucketSeconds: 300 };
  const editor = await targetEditor(query, {
    resolveTemplate: value => templates.scalar(value), applyTemplateVariables: target => templates.query(target),
  });
  try {
    const staleOffset = dropdown(editor.redraw().tree, "offset-Time-offset");
    values.source = baseQuery.definitionId!;
    choose(staleOffset, "1h");
    expect(editor.commits).toEqual([{ ...query, offsetSeconds: "1h" }]);
    expect(editor.runs).toEqual([]);
    expect(text(editor.redraw().tree)).toContain("The selector now resolves to a metric. Reselect it");
    expect(editor.commits).toHaveLength(1);
    values.source = derivedDefinition.definitionId;
    choose(dropdown(editor.redraw().tree, "bayou-rollup"), "600");
    expect(editor.runs).toEqual([{ ...query, offsetSeconds: "1h", bucketSeconds: 600, timeMode: "series" }]);
  } finally { editor.close(); }
});

test("Builder reconciles a pending metric variable choice without restoring removed functions", async () => {
  const stringMetric: BayouDefinitionMetadata = { ...definitions[0]!, kind: "metric", definitionId: definitions[1]!.definitionId,
    currentVersion: 1, versions: [{ definitionId: definitions[1]!.definitionId, sourceVersionId: definitions[1]!.definitionId,
      version: 1, valueType: "string", granularitySeconds: 60, labels }] };
  for (const aggregations of [[{ kind: "sum" }, { kind: "count", groupBy: ["region"] }], []] satisfies BayouQuery["aggregations"][]) {
    const values: Record<string, string> = {};
    const templates = new BayouTemplating(templateService(values));
    const editor = await targetEditor({ ...baseQuery, version: { mode: "number", number: 3 }, aggregations }, {
      getQueryDefinitions: async () => [definitions[0]!, stringMetric],
      resolveTemplate: value => templates.scalar(value), applyTemplateVariables: target => templates.query(target),
    });
    try {
      const tree = editor.redraw().tree;
      choose(dropdown(tree, "bayou-metric"), "$source");
      values.source = stringMetric.definitionId;
      choose(dropdown(tree, "bayou-rollup"), "300");
      expect(editor.runs).toEqual([]);
      editor.redraw();
      const repaired = editor.redraw().tree;
      expect(editor.commits.at(-1)).toMatchObject({ definitionId: "$source", version: { mode: "current" },
        aggregations: aggregations.filter(fn => fn.kind === "count"), bucketSeconds: 300 });
      expect(editor.runs).toEqual([]);
      choose(dropdown(repaired, "bayou-rollup"), "600");
      expect(editor.runs).toEqual([editor.commits.at(-1)!]);
    } finally { editor.close(); }
  }

  const values = { source: baseQuery.definitionId! };
  const templates = new BayouTemplating(templateService(values));
  const saved = { ...baseQuery, definitionId: "$source" };
  const editor = await targetEditor(saved, {
    getQueryDefinitions: async () => [definitions[0]!, stringMetric],
    resolveTemplate: value => templates.scalar(value), applyTemplateVariables: target => templates.query(target),
  });
  try {
    values.source = stringMetric.definitionId;
    const tree = editor.redraw().tree;
    expect(editor.commits).toEqual([]);
    expect(text(tree)).toContain("does not support sum()");
    choose(dropdown(tree, "bayou-rollup"), "600");
    expect(editor.commits).toEqual([{ ...saved, timeMode: "series", bucketSeconds: 600 }]);
    expect(editor.runs).toEqual([]);
  } finally { editor.close(); }
});

test("Builder guards saved-analysis runs using effective sampling and the selected version", async () => {
  const range: BayouDerivedDefinitionMetadata = { ...derivedDefinition, analysis: { timeMode: "range", notices: [] } };
  const series: BayouDerivedVersionMetadata = { ...derivedDefinition, version: 1, sourceVersionId: derivedDefinition.definitionId,
    analysis: { timeMode: "series", notices: [] } };
  const ranking = { direction: "top", limit: 5, by: "range" } as const;
  const current = await targetEditor({ ...derivedQuery, timeMode: "series", sampling: "auto" }, { getQueryDefinitions: async () => [range] });
  try {
    let { tree } = current.redraw();
    expect(text(tree)).toContain("requires Entire range (stat)");
    const rollup = dropdown(tree, "bayou-rollup");
    expect(rollup.props.options.map(option => option.value)).toEqual(["range"]);
    choose(rollup, "");
    choose(dropdown(tree, "offset-Time-offset"), "1h");
    expect(current.runs).toEqual([]);
    choose(dropdown(current.redraw().tree, "bayou-rollup"), "range");
    expect(current.runs).toEqual([current.commits.at(-1)!]);
    expect(current.runs[0]).toMatchObject({ timeMode: "range", sampling: "auto" });
    tree = current.redraw().tree;
    expect(dropdown(tree, "bayou-A-sampling").props.disabled).toBe(true);
  } finally { current.close(); }

  const pinned = await targetEditor({ ...derivedQuery, version: { mode: "number", number: 1 }, groupBy: ["region"], ranking }, {
    getQueryDefinitions: async () => [range], getDerivedVersions: async () => [series],
  });
  try {
    pinned.redraw();
    await Bun.sleep(0);
    let { tree } = pinned.redraw();
    expect(text(tree)).toContain("requires sampling to be off");
    expect(dropdown(tree, "bayou-rollup").props.options.map(option => option.value)).not.toContain("range");
    choose(dropdown(tree, "bayou-rollup"), "300");
    expect(pinned.runs).toEqual([]);
    const sampling = dropdown(pinned.redraw().tree, "bayou-A-sampling");
    expect(sampling.props.options.map(option => option.value)).toEqual(["off"]);
    choose(sampling, "off");
    expect(pinned.runs).toEqual([]);
    ({ tree } = pinned.redraw());
    expect(text(tree)).toContain("does not support ranking");
    expect(elements(tree, "combobox").some(node => node.props.id === "ranking-A-show")).toBe(false);
    (elements(tree, "button").find(node => text(node) === "Remove group ranking")!.props.onClick as () => void)();
    expect(pinned.runs).toEqual([pinned.commits.at(-1)!]);
    expect(pinned.runs[0]).toMatchObject({ version: { mode: "number", number: 1 }, sampling: "off", bucketSeconds: 300 });
  } finally { pinned.close(); }
});

test("Builder blocks incompatible buckets and offsets after a metric variable changes stored resolution", async () => {
  const [metric] = definitions;
  if (metric?.kind !== "metric") throw new Error("Expected a metric fixture");
  const other: BayouDefinitionMetadata = { ...metric, definitionId: definitions[1]!.definitionId, versions: [{ ...metric.versions[1]!, version: 1 }] };
  const values = { source: metric.definitionId, bucket: "30s", offset: "30s" };
  const templates = new BayouTemplating(templateService(values));
  const query: BayouQuery = { ...baseQuery, definitionId: "$source", version: { mode: "number", number: 1 },
    bucketSeconds: "$bucket", offsetSeconds: "$offset" };
  const editor = await targetEditor(query, { getQueryDefinitions: async () => [metric, other],
    resolveTemplate: value => templates.scalar(value), applyTemplateVariables: target => templates.query(target) });
  const redraw = () => editor.redraw().tree;
  const editGrouping = () => {
    (control(redraw(), "Edit sum")!.props.onClick as () => void)();
    (control(redraw(), "Group sum by region")!.props.onClick as () => void)();
  };
  try {
    expect(text(redraw())).not.toContain("must be a multiple of stored resolution");
    values.source = other.definitionId;
    expect(text(redraw())).toContain("The bucket must be a multiple of stored resolution 1m.");
    expect(editor.commits).toEqual([]);
    editGrouping();
    expect(editor.commits).toEqual([{ ...query, aggregations: [{ kind: "sum", groupBy: ["region"] }] }]);
    expect(editor.runs).toEqual([]);
    values.bucket = "60s";
    expect(text(redraw())).toContain("The time offset must be a multiple of stored resolution 1m.");
    choose(dropdown(redraw(), "bayou-rollup"), "range");
    expect(editor.runs).toEqual([]);
    expect(text(redraw())).toContain("The time offset must be a multiple of stored resolution 1m.");
    choose(dropdown(redraw(), "offset-Time-offset"), "1m");
    expect(editor.runs).toEqual([editor.commits.at(-1)!]);
  } finally { editor.close(); }
});

test("Builder validates every historical resolution and the pinned derived minimum before running", async () => {
  const historical: BayouDerivedVersionMetadata = { ...derivedDefinition, version: 1, sourceVersionId: derivedDefinition.definitionId, minimumGranularitySeconds: 120 };
  const cases = [
    { query: { ...baseQuery, version: { mode: "all" as const } }, message: "Choose an explicit bucket for history with different stored resolutions.", wrong: "30" },
    { query: { ...derivedQuery, version: { mode: "number" as const, number: 1 }, bucketSeconds: 60 }, message: "The bucket must be a multiple of stored resolution 2m.", wrong: "180" },
  ];
  for (const { query, message, wrong } of cases) {
    const editor = await targetEditor(query, { getDerivedVersions: async () => [historical] });
    const redraw = () => editor.redraw().tree;
    try {
      redraw();
      await Bun.sleep(0);
      expect(text(redraw())).toContain(message);
      choose(dropdown(redraw(), "bayou-rollup"), wrong);
      expect(editor.runs).toEqual([]);
      choose(dropdown(redraw(), "bayou-rollup"), "120");
      expect(editor.runs).toEqual([editor.commits.at(-1)!]);
    } finally { editor.close(); }
  }
});

test("Builder keeps stale literal function grouping removable without dropping other keys or percentile settings", async () => {
  const [metric, other] = definitions;
  if (metric?.kind !== "metric" || other?.kind !== "metric") throw new Error("Expected metric fixtures");
  const platformOnly = { ...other, versions: other.versions.map(version => ({ ...version, labels: labels.slice(1) })) };
  for (const replacement of [other, platformOnly]) {
    const values = { source: metric.definitionId };
    const templates = new BayouTemplating(templateService(values));
    const ranking = { direction: "top", by: "range", limit: 5, percentile: 0.95 } as const;
    const fn = { kind: "percentiles" as const, values: [0.5, 0.95], groupBy: ["region", "platform"], ranking };
    const query: BayouQuery = { ...baseQuery, definitionId: "$source", aggregations: [fn] };
    const editor = await targetEditor(query, { getQueryDefinitions: async () => [metric, replacement],
      resolveTemplate: value => templates.scalar(value), applyTemplateVariables: target => templates.query(target) });
    const redraw = () => editor.redraw().tree;
    const click = (label: string) => (control(redraw(), label)!.props.onClick as () => void)();
    try {
      values.source = replacement.definitionId;
      expect(text(redraw())).toContain("does not declare “region”");
      click("Edit percentiles");
      expect(control(redraw(), "Ungroup percentiles by region")?.props["aria-pressed"]).toBe(true);
      click("Ungroup percentiles by platform");
      expect(editor.commits.at(-1)?.aggregations).toEqual([{ ...fn, groupBy: ["region"] }]);
      expect(editor.runs).toEqual([]);
      if (replacement === platformOnly) {
        click("Group percentiles by platform");
        expect(editor.commits.at(-1)?.aggregations).toEqual([fn]);
        expect(editor.runs).toEqual([]);
      }
      click("Ungroup percentiles by region");
      expect(editor.commits.at(-1)?.aggregations).toEqual(replacement === platformOnly ? [{ ...fn, groupBy: ["platform"] }] : [
        { kind: "percentiles", values: fn.values, ranking: undefined },
      ]);
      expect(editor.runs).toEqual([editor.commits.at(-1)!]);
    } finally { editor.close(); }
  }
});

test("Builder shows undeclared derived grouping after variable discovery and runs only after removal", async () => {
  const other: BayouDerivedDefinitionMetadata = { ...derivedDefinition, definitionId: definitions[1]!.definitionId,
    dimensions: derivedDefinition.dimensions.filter(({ name }) => name === "platform") };
  const values = { source: derivedDefinition.definitionId, split: "platform" };
  const templates = new BayouTemplating(templateService(values));
  const query = { ...derivedQuery, definitionId: "$source", groupBy: ["region"] };
  const editor = await targetEditor(query, {
    getQueryDefinitions: async () => [derivedDefinition, other], templateOptions: () => [{ value: "$split", label: "$split", group: "Variables" }],
    resolveTemplate: value => templates.scalar(value), applyTemplateVariables: target => templates.query(target),
  });
  try {
    editor.redraw();
    values.source = other.definitionId;
    const changed = editor.redraw().tree;
    expect(editor.commits).toEqual([]);
    expect(text(changed)).toContain("does not declare “region”");
    choose(dropdown(changed, "bayou-derived-group-variable"), "$split");
    expect(editor.commits).toEqual([{ ...query, groupBy: ["region", "$split"] }]);
    expect(editor.runs).toEqual([]);
    (control(editor.redraw().tree, "Remove undeclared grouping region")!.props.onClick as () => void)();
    expect(editor.runs).toEqual([{ ...query, groupBy: ["$split"] }]);
  } finally { editor.close(); }
});

test("Builder defers returning to a retained literal equation until the catalog can classify it", async () => {
  for (const sourceKind of ["inline_equation", "analysis"] as const) {
    const pending = Promise.withResolvers<BayouDefinitionMetadata[]>();
    const historical: BayouDerivedVersionMetadata = { ...derivedDefinition, version: 1, sourceVersionId: derivedDefinition.definitionId };
    const getDerivedVersions = mock(async () => [historical]);
    const retained: BayouQuery = { ...derivedQuery, version: { mode: "number", number: 1 }, groupBy: ["region"],
      filters: [{ label: "platform", op: "in", values: ["web"] }] };
    const editor = await targetEditor({ ...retained, sourceKind }, { getQueryDefinitions: () => pending.promise, getDerivedVersions });
    const metrics = () => elements(editor.redraw().tree, "button").find(node => text(node) === "Metrics")!;
    try {
      expect(metrics().props.disabled).toBe(true);
      (metrics().props.onClick as () => void)();
      expect(editor.commits).toEqual([]);
      pending.resolve([derivedDefinition]);
      await Bun.sleep(0);
      expect(metrics().props.disabled).toBe(false);
      (metrics().props.onClick as () => void)();
      expect(editor.commits).toEqual([retained]);
      editor.redraw();
      await Bun.sleep(0);
      expect(getDerivedVersions).toHaveBeenCalledWith(retained.namespaceId!, retained.definitionId!);
      choose(dropdown(editor.redraw().tree, "bayou-rollup"), "300");
      expect(editor.runs).toEqual([{ ...retained, timeMode: "series", bucketSeconds: 300 }]);
    } finally { editor.close(); }
  }
});

test("Code Apply and Format survive normalized Grafana acknowledgements during discovery", async () => {
  for (const action of ["Apply & Run", "Format"]) {
    const editor = await targetEditor(baseQuery);
    const click = (node: unknown, label: string) => (elements(node, "button").find(button => text(button) === label)!.props.onClick as () => void)();
    try {
      // Delay delivery of the Builder edit until the Code action is waiting.
      const accept = editor.props.onChange;
      let delivery = baseQuery;
      editor.props.onChange = next => { delivery = next; editor.commits.push(next); };
      choose(dropdown(editor.redraw().tree, "offset-Time-offset"), "1h");
      expect(editor.commits).toHaveLength(1);
      expect(editor.props.query).toBe(baseQuery);
      click(editor.redraw().tree, "Code");
      const pending = Promise.withResolvers<BayouDefinitionMetadata[]>();
      editor.props.datasource.getQueryDefinitions = () => pending.promise;
      click(editor.redraw().code, action);
      editor.redraw();
      const normalized = { sampling: "auto", hide: false, timeMode: "series", sourceKind: "metric", ...delivery,
        datasource: { type: "bayoudb-datasource", uid: "normalized" } } satisfies BayouQuery & { datasource: unknown };
      editor.props.query = normalized;
      editor.props.onChange = accept;
      editor.redraw();
      pending.resolve(definitions);
      await Bun.sleep(0);
      expect(text(editor.redraw().code)).toContain(action === "Format" ? "Formatted." : "Applied and sent to Grafana to run.");
      expect(editor.runs).toHaveLength(action === "Format" ? 1 : 2);
    } finally { editor.close(); }
  }
});

test("Builder discovers restored filter values only for queryable derived versions", async () => {
  const unavailable = [{ slot: 0, alias: "pin", issue: "unavailable", unavailableReason: "missing_version" }] as const;
  for (const currentUnavailable of [true, false]) {
    const current: BayouDerivedDefinitionMetadata = { ...derivedDefinition, dependencyIssues: currentUnavailable ? [...unavailable] : [] };
    const historical: BayouDerivedVersionMetadata = { ...derivedDefinition, version: 1, sourceVersionId: derivedDefinition.definitionId,
      dependencyIssues: currentUnavailable ? [{ slot: 0, alias: "pin", issue: "disabled" }, { slot: 1, alias: "older", issue: "superseded" }] : [...unavailable] };
    const getLabelValues = mock(async () => ["EU"]);
    const query: BayouQuery = { ...derivedQuery, version: currentUnavailable ? { mode: "current" } : { mode: "number", number: 1 },
      filters: [{ label: "region", op: "in", values: ["US"] }] };
    const editor = await targetEditor(query, { getQueryDefinitions: async () => [current], getDerivedVersions: async () => [historical], getLabelValues });
    try {
      editor.redraw();
      await Bun.sleep(0);
      const blocked = editor.redraw().tree;
      expect(text(blocked)).toContain("its pinned source is unavailable");
      expect(getLabelValues).not.toHaveBeenCalled();
      choose(dropdown(blocked, "bayou-version"), currentUnavailable ? "v:1" : "current");
      await Bun.sleep(0);
      editor.redraw();
      expect(getLabelValues).toHaveBeenCalledTimes(1);
      expect(editor.runs).toHaveLength(1);
    } finally { editor.close(); }
  }
});

test("Builder does not reconcile a pending selector after Grafana replaces its target", async () => {
  const values: Record<string, string> = {};
  const templates = new BayouTemplating(templateService(values));
  const editor = await targetEditor(baseQuery, {
    resolveTemplate: value => templates.scalar(value), applyTemplateVariables: target => templates.query(target),
  });
  try {
    choose(dropdown(editor.redraw().tree, "bayou-metric"), "$source");
    editor.redraw();
    editor.props.query = { ...editor.props.query, filters: [{ label: "region", op: "in", values: ["EU"] }] };
    editor.redraw();
    values.source = derivedDefinition.definitionId;
    expect(text(editor.redraw().tree)).toContain("The selector now resolves to a saved equation");
    expect(editor.commits).toHaveLength(1);
    expect(editor.runs).toEqual([]);
  } finally { editor.close(); }
});

test.each(["apply", "discard", "replace"] as const)("Code suspends deferred Builder source selection until %s", async action => {
  const values: Record<string, string> = {};
  const templates = new BayouTemplating(templateService(values));
  const editor = await targetEditor(baseQuery, {
    resolveTemplate: value => templates.scalar(value), applyTemplateVariables: target => templates.query(target),
  });
  const click = (tree: unknown, label: string) => (elements(tree, "button").find(node => text(node) === label)!.props.onClick as () => void)();
  try {
    choose(dropdown(editor.redraw().tree, "bayou-metric"), "$source");
    click(editor.redraw().tree, "Code");
    const input = (editor.redraw().code as ElementNode).children.find(item => typeof (item as ElementNode | undefined)?.type === "function") as ElementNode;
    (input.props.onEdit as (source: string) => void)(`namespace Production metric "${definitions[0]!.name}" select avg()`);
    values.source = derivedDefinition.definitionId;
    editor.redraw();
    const { tree, code } = editor.redraw();
    expect(text(tree)).not.toContain("Grafana changed this target or datasource");
    expect(editor.commits).toHaveLength(1);
    expect(editor.runs).toEqual([]);
    if (action === "apply") {
      click(code, "Apply & Run");
      await Bun.sleep(0);
      expect(text(editor.redraw().code)).toContain("Applied and sent to Grafana to run.");
      click(editor.redraw().tree, "Builder");
      editor.redraw();
      expect(editor.commits).toHaveLength(2);
      expect(editor.runs).toEqual([editor.commits[1]!]);
      expect(editor.runs[0]).toMatchObject({ definitionId: baseQuery.definitionId, aggregations: [{ kind: "avg" }] });
    } else {
      if (action === "replace") {
        editor.props.query = { ...editor.props.query, filters: [{ label: "region", op: "in", values: ["EU"] }] };
        expect(text(editor.redraw().tree)).toContain("Grafana changed this target or datasource");
      }
      click(editor.redraw().tree, "Builder");
      click(editor.redraw().tree, "Discard & Return to Builder");
      editor.redraw();
      if (action === "discard") {
        expect(editor.commits).toHaveLength(2);
        expect(editor.commits[1]).toMatchObject({ definitionId: "$source", sourceKind: "derived_metric", version: { mode: "current" } });
      } else {
        expect(editor.commits).toHaveLength(1);
        expect(text(editor.redraw().tree)).toContain("The selector now resolves to a saved equation");
      }
      expect(editor.runs).toEqual([]);
    }
  } finally { editor.close(); }
});

test("Code still cancels an outstanding Apply when the saved target's resolved template changes", async () => {
  const values = { region: "EU" };
  const templates = new BayouTemplating(templateService(values));
  const editor = await targetEditor({ ...baseQuery, filters: [{ label: "region", op: "in", values: ["$region"] }] }, {
    resolveTemplate: value => templates.scalar(value), applyTemplateVariables: target => templates.query(target),
  });
  const click = (node: unknown, label: string) => (elements(node, "button").find(button => text(button) === label)!.props.onClick as () => void)();
  try {
    click(editor.redraw().tree, "Code");
    const pending = Promise.withResolvers<BayouDefinitionMetadata[]>();
    editor.props.datasource.getQueryDefinitions = () => pending.promise;
    click(editor.redraw().code, "Apply & Run");
    editor.redraw();
    values.region = "US";
    editor.redraw();
    pending.resolve(definitions);
    await Bun.sleep(0);
    expect(editor.commits).toEqual([]);
    expect(editor.runs).toEqual([]);
  } finally { editor.close(); }
});

test.each(["namespaces", "definitions"] as const)("opening Code on an empty target revokes seeding during pending %s", async stage => {
  const namespace = { id: baseQuery.namespaceId!, name: "Production", isDefault: true };
  const namespaces = Promise.withResolvers<typeof namespace[]>();
  const catalog = Promise.withResolvers<BayouDefinitionMetadata[]>();
  const editor = await targetEditor({ refId: "A" }, {
    getNamespaces: () => namespaces.promise, getQueryDefinitions: () => catalog.promise,
  });
  try {
    if (stage === "definitions") {
      namespaces.resolve([namespace]);
      await Bun.sleep(0);
      expect(editor.commits).toEqual([{ refId: "A", namespaceId: namespace.id }]);
    }
    const click = (tree: unknown, label: string) => {
      const button = elements(tree, "button").find(node => text(node) === label)!;
      expect(button.props.disabled).not.toBe(true);
      (button.props.onClick as () => void)();
    };
    click(editor.redraw().tree, "Code");
    const input = (editor.redraw().code as ElementNode).children.find(item => typeof (item as ElementNode | undefined)?.type === "function") as ElementNode;
    (input.props.onEdit as (source: string) => void)(`namespace Production metric "${definitions[0]!.name}" select avg()`);
    namespaces.resolve([namespace]);
    catalog.resolve(definitions);
    await Bun.sleep(0);
    expect(editor.commits).toHaveLength(stage === "definitions" ? 1 : 0);
    expect(editor.runs).toEqual([]);
    const { code, tree } = editor.redraw();
    expect(text(tree)).not.toContain("Grafana changed this target or datasource");
    click(code, "Apply & Run");
    await Bun.sleep(0);
    expect(editor.runs).toMatchObject([{ namespaceId: namespace.id, definitionId: definitions[0]!.definitionId, aggregations: [{ kind: "avg" }] }]);
  } finally { editor.close(); }
});

test.each(["inline_equation", "analysis"] as const)("Builder pins a pending %s input to the current version when its variable resolves", async sourceKind => {
  const values: Record<string, string> = {};
  const templates = new BayouTemplating(templateService(values));
  const input = { slot: 0, aggregation: { kind: "sum" as const }, filters: [], groupBy: [] };
  const query: BayouQuery = sourceKind === "analysis"
    ? { ...baseQuery, sourceKind, analysis: { operation: { kind: "trend", output: "slope" }, inputs: [input] } }
    : { ...baseQuery, sourceKind, equation: { expression: "A", inputs: [input] } };
  const editor = await targetEditor(query, { resolveTemplate: value => templates.scalar(value), applyTemplateVariables: target => templates.query(target) });
  const selectedInput = () => (editor.props.query.analysis ?? editor.props.query.equation)?.inputs[0];
  const run = () => control(editor.redraw().equation, sourceKind === "analysis" ? "Run analysis" : "Run equation")!;
  try {
    choose(dropdown(editor.redraw().equation, "equation-A-A-metric"), "$metric");
    expect(selectedInput()).toEqual({ ...input, definitionId: "$metric" });
    expect(run().props.disabled).toBe(true);
    expect(editor.runs).toEqual([]);
    values.metric = definitions[0]!.definitionId;
    // The first resolved render is still unrunnable; it commits the actual pin.
    expect(run().props.disabled).toBe(true);
    expect(selectedInput()).toEqual({ ...input, definitionId: "$metric", version: 3 });
    expect(run().props.disabled).toBe(false);
    (run().props.onClick as () => void)();
    expect(editor.runs).toEqual([editor.props.query]);
    choose(dropdown(editor.redraw().equation, "equation-A-A-version"), "1");
    values.metric = definitions[1]!.definitionId;
    expect(run().props.disabled).toBe(false);
    expect(selectedInput()).toMatchObject({ definitionId: "$metric", version: 1 });
  } finally { editor.close(); }
});

test.each(["Formula", "Analysis"] as const)("Builder waits for discovery before creating the %s draft but opens a retained draft", async mode => {
  const metadata = Promise.withResolvers<BayouDefinitionMetadata[]>();
  const values = { metric: baseQuery.definitionId! };
  const templates = new BayouTemplating(templateService(values));
  const filters = [{ label: "region", op: "in" as const, values: ["EU"] }];
  const retainedInput = { slot: 0, aggregation: { kind: "avg" as const }, filters: [], groupBy: [] };
  const query: BayouQuery = { ...baseQuery, definitionId: "$metric", version: { mode: "number", number: 1 }, filters,
    ...(mode === "Formula" ? { analysis: { operation: { kind: "trend", output: "line" }, inputs: [retainedInput] } } :
      { equation: { expression: "A * 2", inputs: [retainedInput] } }) };
  const editor = await targetEditor(query, { getQueryDefinitions: () => metadata.promise,
    resolveTemplate: value => templates.scalar(value), applyTemplateVariables: target => templates.query(target) });
  const button = (label: string) => elements(editor.redraw().tree, "button").find(node => text(node) === label)!;
  try {
    expect(button(mode).props.disabled).toBe(true);
    (button(mode).props.onClick as () => void)();
    expect(editor.commits).toEqual([]);
    const retainedMode = mode === "Formula" ? "Analysis" : "Formula";
    expect(button(retainedMode).props.disabled).toBe(false);
    (button(retainedMode).props.onClick as () => void)();
    expect(editor.props.query).toMatchObject(mode === "Formula" ? { analysis: query.analysis! } : { equation: query.equation! });
    expect(button(mode).props.disabled).toBe(true);
    metadata.resolve(definitions);
    await Bun.sleep(0);
    expect(button(mode).props.disabled).toBe(false);
    (button(mode).props.onClick as () => void)();
    const input = (mode === "Analysis" ? editor.props.query.analysis : editor.props.query.equation)?.inputs[0];
    expect(input).toMatchObject({ definitionId: "$metric", version: 1, ...(mode === "Formula" ? { filters } : {}) });
    expect(editor.runs).toEqual([]);
  } finally { editor.close(); }
});

test("Builder keeps a reserved top_values group removable and blocks variable expansion to it", async () => {
  const [metric] = definitions;
  if (metric?.kind !== "metric") throw new Error("Expected a metric fixture");
  const stringMetric: BayouDefinitionMetadata = { ...metric, versions: metric.versions.map(version => ({ ...version, valueType: "string",
    labels: [...labels, { name: TOP_VALUES_CATEGORY_LABEL, path: "context.category" }] })) };
  const templates = new BayouTemplating(templateService({ split: TOP_VALUES_CATEGORY_LABEL }));
  const count = { kind: "count" as const, groupBy: [TOP_VALUES_CATEGORY_LABEL] };
  const query: BayouQuery = { ...baseQuery, aggregations: [{ kind: "top_values", limit: 5 }, count] };
  const editor = await targetEditor(query, { getQueryDefinitions: async () => [stringMetric],
    templateOptions: () => [{ value: "$split", label: "$split", group: "Variables" }], resolveTemplate: value => templates.scalar(value),
    applyTemplateVariables: target => templates.query(target) });
  const tree = () => editor.redraw().tree;
  const click = (label: string) => (control(tree(), label)!.props.onClick as () => void)();
  try {
    click("Edit count");
    expect(control(tree(), `Ungroup count by ${TOP_VALUES_CATEGORY_LABEL}`)).toBeDefined();
    click("Edit top_values");
    expect(control(tree(), `Group top_values by ${TOP_VALUES_CATEGORY_LABEL}`)).toBeUndefined();
    choose(dropdown(tree(), "bayou-A-0-top_values-group-variable"), "$split");
    expect(text(tree())).toContain(`top_values reserves ${TOP_VALUES_CATEGORY_LABEL}`);
    expect(editor.runs).toEqual([]);
    click("Remove top_values grouping variable $split");
    expect(editor.runs).toHaveLength(1);
    editor.props.query = { ...query, aggregations: [{ kind: "top_values", limit: 5, groupBy: [TOP_VALUES_CATEGORY_LABEL] }, count] };
    expect(text(tree())).toContain(`top_values reserves ${TOP_VALUES_CATEGORY_LABEL}`);
    click(`Ungroup top_values by ${TOP_VALUES_CATEGORY_LABEL}`);
    expect(editor.runs).toHaveLength(2);
    expect(editor.runs.at(-1)?.aggregations).toEqual([{ kind: "top_values", limit: 5, ranking: undefined }, count]);
  } finally { editor.close(); }
});

test.each(["formula aggregate", "formula filter", "analysis filter"] as const)("Builder pauses manual and automatic runs for an incompatible %s", async scenario => {
  const [metric, other] = definitions;
  if (metric?.kind !== "metric" || other?.kind !== "metric") throw new Error("Expected metric fixtures");
  const invalidAggregate = scenario === "formula aggregate";
  const isAnalysis = scenario === "analysis filter";
  const replacement: BayouDefinitionMetadata = invalidAggregate
    ? { ...other, versions: other.versions.map(version => ({ ...version, valueType: "string" })) } : other;
  const variables = { metric: metric.definitionId, dimension: "region" };
  const templates = new BayouTemplating(templateService(variables));
  const input = { slot: 0, definitionId: "$metric", version: 1, aggregation: { kind: "sum" as const }, groupBy: [],
    filters: invalidAggregate ? [] : [{ label: "$dimension", op: "in" as const, values: ["EU"] }] };
  const query: BayouQuery = isAnalysis
    ? { ...baseQuery, sourceKind: "analysis", analysis: { operation: { kind: "trend", output: "slope" }, inputs: [input] } }
    : { ...baseQuery, sourceKind: "inline_equation", equation: { expression: "A", inputs: [input] } };
  const editor = await targetEditor(query, { getQueryDefinitions: async () => [metric, replacement],
    resolveTemplate: value => templates.scalar(value), applyTemplateVariables: target => templates.query(target) });
  const run = (tree: unknown) => control(tree, isAnalysis ? "Run analysis" : "Run equation")!;
  try {
    expect(run(editor.redraw().equation).props.disabled).toBe(false);
    variables.metric = replacement.definitionId;
    const { equation } = editor.redraw();
    expect(run(equation).props.disabled).toBe(true);
    expect(text(equation)).toContain(invalidAggregate ? "sum() is incompatible" : "filter label region is not declared");
    expect(editor.commits).toEqual([]);
    (run(equation).props.onClick as () => void)();
    await Bun.sleep(450);
    expect(editor.runs).toEqual([]);
    if (invalidAggregate) choose(dropdown(equation, "equation-A-A-function"), "approx_distinct");
    else (control(equation, "Remove A filter value EU")!.props.onClick as () => void)();
    expect(run(editor.redraw().equation).props.disabled).toBe(false);
    // An unfinished row must remain ignored even if its label is not declared.
    if (!invalidAggregate) expect((editor.props.query.analysis ?? editor.props.query.equation)?.inputs[0]?.filters[0]?.values).toEqual([]);
    await Bun.sleep(450);
    expect(editor.runs).toEqual([editor.props.query]);
  } finally { editor.close(); }
});

test("Builder sampling edits wait for Formula readiness and debounce", async () => {
  const query: BayouQuery = { ...baseQuery, sourceKind: "inline_equation", equation: { expression: "A /", inputs: [
    { slot: 0, definitionId: baseQuery.definitionId, version: 3, aggregation: { kind: "sum" }, filters: [], groupBy: [] },
  ] } };
  const editor = await targetEditor(query);
  try {
    let { equation } = editor.redraw();
    expect(control(equation, "Run equation")?.props.disabled).toBe(true);
    choose(dropdown(equation, "bayou-A-sampling"), "off");
    ({ equation } = editor.redraw());
    expect(editor.props.query.sampling).toBe("off");
    expect(editor.runs).toEqual([]);
    await Bun.sleep(450);
    expect(editor.runs).toEqual([]);
    (elements(equation, "textarea")[0]!.props.onChange as (event: unknown) => void)({ target: { value: "A" } });
    ({ equation } = editor.redraw());
    expect(control(equation, "Run equation")?.props.disabled).toBe(false);
    choose(dropdown(equation, "bayou-A-sampling"), "auto");
    editor.redraw();
    expect(editor.runs).toEqual([]);
    await Bun.sleep(450);
    expect(editor.runs).toEqual([editor.props.query]);
  } finally { editor.close(); }
});

test.each(["metric", "derived_metric"] as const)("Builder blocks %s queries above the populated filter limit", async sourceKind => {
  const query = { ...(sourceKind === "metric" ? baseQuery : derivedQuery),
    filters: Array.from({ length: MAX_LABEL_FILTERS }, (_, index) => ({ label: "region", op: "in" as const, values: [String(index)] })) };
  const editor = await targetEditor(query);
  const tree = () => editor.redraw().tree;
  try {
    const add = elements(tree(), "button").find(node => text(node) === "+ filter")!;
    (add.props.onClick as () => void)();
    expect(editor.runs.at(-1)?.filters).toHaveLength(MAX_LABEL_FILTERS + 1);
    expect(text(tree())).toContain("1 filter without a value is ignored");
    expect(text(tree())).not.toContain(`Use at most ${MAX_LABEL_FILTERS} filters`);
    choose(dropdown(tree(), `bayou-filter-${MAX_LABEL_FILTERS}-value`), "EU");
    expect(editor.props.query.filters?.at(-1)?.values).toEqual(["EU"]);
    expect(editor.runs).toHaveLength(1);
    expect(text(tree())).toContain(`Use at most ${MAX_LABEL_FILTERS} filters. Remove a populated filter`);
    (control(tree(), "Remove Add filter value EU")!.props.onClick as () => void)();
    expect(editor.runs).toHaveLength(2);
    expect(editor.runs.at(-1)?.filters?.at(-1)?.values).toEqual([]);
  } finally { editor.close(); }
});

test.each(["metric", "derived_metric", "inline_equation", "analysis"] as const)("Builder %s checks active request shape before running", async sourceKind => {
  const input = { slot: 0, definitionId: baseQuery.definitionId, version: 3, aggregation: { kind: "avg" as const }, filters: [], groupBy: ["region"] };
  const ranking = { direction: "top", limit: MAX_QUERY_SERIES + 1, by: "range" } as const;
  const query: BayouQuery = sourceKind === "metric" ? { ...baseQuery, aggregations: [{ kind: "sum", groupBy: ["region"], ranking }] }
    : sourceKind === "derived_metric" ? { ...derivedQuery, groupBy: ["region"], ranking }
    : sourceKind === "inline_equation" ? { ...baseQuery, sourceKind, equation: { expression: "A", inputs: [input] }, ranking }
    : { ...baseQuery, sourceKind, timeMode: "range", analysis: { operation: { kind: "trend", output: "slope" }, inputs: [input] } };
  const editor = await targetEditor(query);
  const view = () => {
    const { tree, equation } = editor.redraw();
    return equation ?? tree;
  };
  const chart = sourceKind === "inline_equation" || sourceKind === "analysis";
  try {
    expect(text(view())).toContain(sourceKind === "analysis" ? "bucketed" : "whole group count");
    expect(editor.commits).toEqual([]);
    if (sourceKind === "analysis") choose(dropdown(view(), "analysis-output"), "line");
    else choose(dropdown(view(), chart ? "equation-A-interval" : "bayou-rollup"), "300");
    expect(editor.commits).toHaveLength(1);
    expect(editor.props.query).toMatchObject(sourceKind === "metric" ? { aggregations: query.aggregations }
      : sourceKind === "analysis" ? { timeMode: "range" } : { ranking });
    if (chart) {
      const run = sourceKind === "analysis" ? "Run analysis" : "Run equation";
      expect(control(view(), run)?.props.disabled).toBe(true);
      await Bun.sleep(450);
    }
    expect(editor.runs).toEqual([]);
    if (sourceKind === "metric") (control(view(), "Edit sum")!.props.onClick as () => void)();
    if (sourceKind === "analysis") choose(dropdown(view(), "equation-A-interval"), "300");
    else choose(dropdown(view(), sourceKind === "metric" ? "ranking-A-0-sum-show" : "ranking-A-show"), "all");
    if (chart) {
      view();
      await Bun.sleep(450);
    }
    expect(editor.runs).toEqual([editor.props.query]);
  } finally { editor.close(); }
});

test.each([null, baseQuery.namespaceId!] as const)("Code keeps ownership of an empty target across a datasource replacement (namespace %s)", async namespaceId => {
  const namespace = { id: baseQuery.namespaceId!, name: "Production", isDefault: true };
  const original = Promise.withResolvers<typeof namespace[]>();
  const replacement = Promise.withResolvers<typeof namespace[]>();
  const editor = await targetEditor({ refId: "A", namespaceId: namespaceId ?? undefined }, { getNamespaces: () => original.promise });
  const click = (tree: unknown, label: string) => (elements(tree, "button").find(node => text(node) === label)!.props.onClick as () => void)();
  try {
    click(editor.redraw().tree, "Code");
    editor.redraw();
    editor.props.datasource = { ...editor.props.datasource, getNamespaces: () => replacement.promise };
    editor.redraw();
    const input = (editor.redraw().code as ElementNode).children.find(item => typeof (item as ElementNode | undefined)?.type === "function") as ElementNode;
    (input.props.onEdit as (source: string) => void)(`namespace Production metric "${definitions[0]!.name}" select avg()`);
    replacement.resolve([namespace]);
    original.resolve([namespace]);
    await Bun.sleep(0);
    const { tree, code } = editor.redraw();
    expect(text(tree)).not.toContain("Grafana changed this target or datasource");
    expect(editor.commits).toEqual([]);
    expect(editor.runs).toEqual([]);
    click(code, "Apply & Run");
    await Bun.sleep(0);
    expect(editor.runs).toMatchObject([{ namespaceId: namespace.id, definitionId: definitions[0]!.definitionId, aggregations: [{ kind: "avg" }] }]);
  } finally { editor.close(); }
});

test("Code cancels a pending Builder historical version selection", async () => {
  const pending = Promise.withResolvers<BayouDerivedVersionMetadata[]>();
  const editor = await targetEditor(derivedQuery, { getDerivedVersions: () => pending.promise });
  const click = (tree: unknown, label: string) => (elements(tree, "button").find(node => text(node) === label)!.props.onClick as () => void)();
  try {
    choose(dropdown(editor.redraw().tree, "bayou-version"), "v:1");
    const loading = editor.redraw().tree;
    expect(text(loading)).toContain("Loading selected saved equation version…");
    click(loading, "Code");
    const input = (editor.redraw().code as ElementNode).children.find(item => typeof (item as ElementNode | undefined)?.type === "function") as ElementNode;
    (input.props.onEdit as (source: string) => void)(`${input.props.source} `);
    pending.resolve([{ ...derivedDefinition, version: 1, sourceVersionId: derivedDefinition.definitionId }]);
    await Bun.sleep(0);
    const { tree, code } = editor.redraw();
    expect(text(tree)).not.toContain("Grafana changed this target or datasource");
    expect(code).toBeDefined();
    expect(editor.commits).toEqual([]);
    expect(editor.runs).toEqual([]);
    click(tree, "Builder");
    click(editor.redraw().tree, "Discard & Return to Builder");
    const builder = editor.redraw().tree;
    expect(text(builder)).not.toContain("Loading selected saved equation version…");
    expect(dropdown(builder, "bayou-version").props.value).toBe("current");
  } finally { editor.close(); }
});

test.each(["inline_equation", "analysis"] as const)("Builder reconciles an explicit unresolved %s input but preserves an equivalent pin", async sourceKind => {
  const values: Record<string, string> = {};
  const templates = new BayouTemplating(templateService(values));
  const input = { slot: 0, definitionId: definitions[1]!.definitionId, version: 1, aggregation: { kind: "avg" as const }, groupBy: [],
    filters: [{ label: "region", op: "in" as const, values: ["EU"] }] };
  const previous = definitions[1]!;
  if (previous.kind !== "metric") throw new Error("expected metric fixture");
  const firstVersion = { ...previous.versions[0]!, labels };
  const editor = await targetEditor(sourceKind === "analysis"
    ? { ...baseQuery, sourceKind, analysis: { operation: { kind: "trend", output: "slope" }, inputs: [input] } }
    : { ...baseQuery, sourceKind, equation: { expression: "A", inputs: [input] } }, {
    getQueryDefinitions: async () => [definitions[0]!, { ...previous, currentVersion: 2, versions: [firstVersion, { ...firstVersion, version: 2 }] }],
    resolveTemplate: value => templates.scalar(value), applyTemplateVariables: target => templates.query(target),
  });
  const select = (selector: string) => choose(dropdown(editor.redraw().equation, "equation-A-A-metric"), selector);
  const selected = () => (editor.props.query.analysis ?? editor.props.query.equation)?.inputs[0];
  const run = () => control(editor.redraw().equation, sourceKind === "analysis" ? "Run analysis" : "Run equation")!;
  try {
    select("$equivalent");
    expect(run().props.disabled).toBe(true);
    const clickMode = (label: string) => (elements(editor.redraw().tree, "button").find(node => text(node) === label)!.props.onClick as () => void)();
    clickMode("Code");
    expect(editor.redraw().equation).toBeNull();
    values.equivalent = previous.definitionId;
    editor.redraw();
    expect(editor.commits).toHaveLength(1);
    expect(editor.runs).toEqual([]);
    clickMode("Builder");
    expect(run().props.disabled).toBe(true);
    expect(selected()).toEqual({ ...input, definitionId: "$equivalent" });
    expect(run().props.disabled).toBe(false);
    select("$replacement");
    expect(run().props.disabled).toBe(true);
    values.replacement = definitions[0]!.definitionId;
    expect(run().props.disabled).toBe(true);
    expect(selected()).toEqual({ ...input, definitionId: "$replacement", version: 3, aggregation: { kind: "sum" }, filters: [] });
    expect(run().props.disabled).toBe(false);
    (run().props.onClick as () => void)();
    expect(editor.runs).toEqual([editor.props.query]);
  } finally { editor.close(); }
});

test("Builder reconciles Formula and Analysis selections only when their retained draft is active", async () => {
  const values: Record<string, string> = {};
  const templates = new BayouTemplating(templateService(values));
  const input = { slot: 0, definitionId: baseQuery.definitionId, version: 1, aggregation: { kind: "avg" as const }, filters: [], groupBy: [] };
  const editor = await targetEditor({ ...baseQuery, sourceKind: "inline_equation", equation: { expression: "A", inputs: [input] },
    analysis: { operation: { kind: "trend", output: "slope" }, inputs: [input] } }, {
    resolveTemplate: value => templates.scalar(value), applyTemplateVariables: target => templates.query(target),
  });
  const select = (selector: string) => choose(dropdown(editor.redraw().equation, "equation-A-A-metric"), selector);
  const mode = (label: string) => (elements(editor.redraw().tree, "button").find(node => text(node) === label)!.props.onClick as () => void)();
  try {
    select("$formulaMetric");
    mode("Analysis");
    select("$analysisMetric");
    mode("Metrics");
    values.formulaMetric = input.definitionId!;
    values.analysisMetric = definitions[1]!.definitionId;
    editor.redraw();
    expect(editor.props.query.equation?.inputs[0]?.version).toBeUndefined();
    expect(editor.props.query.analysis?.inputs[0]?.version).toBeUndefined();
    mode("Formula");
    editor.redraw();
    expect(editor.props.query.equation?.inputs[0]).toEqual({ ...input, definitionId: "$formulaMetric" });
    expect(editor.props.query.analysis?.inputs[0]?.version).toBeUndefined();
    mode("Analysis");
    editor.redraw();
    expect(editor.props.query.analysis?.inputs[0]).toEqual({ ...input, definitionId: "$analysisMetric", aggregation: { kind: "sum" } });
  } finally { editor.close(); }
});

test.each(["local", "host"] as const)("Builder transfers a deferred Formula pin across equivalent namespace selectors only for a %s edit", async owner => {
  const values: Record<string, string> = { namespace: baseQuery.namespaceId! };
  const templates = new BayouTemplating(templateService(values));
  const input = { slot: 0, definitionId: baseQuery.definitionId, version: 1, aggregation: { kind: "avg" as const }, filters: [], groupBy: [] };
  const editor = await targetEditor({ ...baseQuery, sourceKind: "inline_equation", equation: { expression: "A", inputs: [input] } }, {
    resolveTemplate: value => templates.scalar(value), applyTemplateVariables: target => templates.query(target),
  });
  try {
    choose(dropdown(editor.redraw().equation, "equation-A-A-metric"), "$metric");
    const { tree } = editor.redraw();
    if (owner === "local") choose(dropdown(tree, "bayou-namespace"), "$namespace");
    else editor.props.query = { ...editor.props.query, namespaceId: "$namespace" };
    editor.redraw();
    values.metric = input.definitionId!;
    editor.redraw();
    expect(editor.props.query.namespaceId).toBe("$namespace");
    expect(editor.props.query.equation?.inputs[0]).toEqual({ ...input, definitionId: "$metric", version: owner === "local" ? 1 : undefined });
    expect(editor.commits).toHaveLength(owner === "local" ? 3 : 1);
    expect(editor.runs).toEqual([]);
  } finally { editor.close(); }
});

test.each(["slot removed", "target replaced"] as const)("Builder drops a deferred Formula pin when the %s", async replacement => {
  const values: Record<string, string> = {};
  const templates = new BayouTemplating(templateService(values));
  const input = { slot: 0, definitionId: baseQuery.definitionId!, version: 1,
    aggregation: { kind: "avg" as const }, filters: [], groupBy: [] };
  const editor = await targetEditor({ ...baseQuery, sourceKind: "inline_equation", equation: { expression: "A", inputs: [input, { ...input, slot: 1 }] } }, {
    resolveTemplate: value => templates.scalar(value), applyTemplateVariables: target => templates.query(target),
  });
  const select = () => choose(dropdown(editor.redraw().equation, "equation-A-A-metric"), "$metric");
  try {
    select();
    if (replacement === "slot removed") {
      (control(editor.redraw().equation, "Remove input A")!.props.onClick as () => void)();
      const addInput = elements(editor.redraw().equation, "button").find(node => text(node) === "+ Add input")!;
      (addInput.props.onClick as () => void)();
      select();
      values.metric = input.definitionId;
      editor.redraw();
      expect(editor.commits.at(-1)?.equation?.inputs.find(item => item.slot === 0)).toMatchObject({
        definitionId: "$metric", version: 3, aggregation: { kind: "sum" },
      });
    } else {
      editor.redraw();
      editor.props.query = { ...editor.props.query, equation: { ...editor.props.query.equation!, expression: "A + B" } };
      values.metric = input.definitionId;
      editor.redraw();
      expect(editor.commits).toHaveLength(1);
      expect(editor.props.query.equation?.inputs[0]?.version).toBeUndefined();
    }
    expect(editor.runs).toEqual([]);
  } finally { editor.close(); }
});

test("Builder exposes existing ungrouped derived and Formula rankings so they can be removed", async () => {
  const input = { slot: 0, definitionId: definitions[1]!.definitionId, version: 1, aggregation: { kind: "sum" as const }, filters: [], groupBy: [] };
  const ranking = { direction: "top", limit: 5, by: "range" } as const;
  for (const query of [{ ...derivedQuery, ranking }, { ...baseQuery, sourceKind: "inline_equation" as const, equation: { expression: "A", inputs: [input] }, ranking }]) {
    const catalog = [...definitions, { ...derivedDefinition, dimensions: [] }];
    const ranked = await render({ query, definitions: catalog });
    expect(dropdown(ranked.tree, "ranking-A-show").props.value).toBe("top");
    choose(dropdown(ranked.tree, "ranking-A-show"), "all");
    expect(ranked.patches).toEqual([{ ranking: undefined }]);
    const unranked = await render({ query: { ...query, ranking: undefined }, definitions: catalog });
    expect(elements(unranked.tree, "combobox").some(node => node.props.id === "ranking-A-show")).toBe(false);
  }
});
