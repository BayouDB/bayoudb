import React from "react";
import type { Diagnostic } from "@codemirror/lint";
import { BayouCodeInput } from "./code-input";
import { BAYOUQL_FUNCTIONS, bayouQLCompletion } from "./code-completion";
import { draftDiscovery, draftTemplateContext, prepareBayouQL, rememberCatalogIdentities, type CodeAuthoringSources } from "./code-authoring";
import { formatBayouQL, MAX_BAYOUQL_LENGTH, parseBayouQL, type BayouQLCatalog, type BayouQLDiagnostic } from "./dsl";
import { codeDraftTargetKey, type AppliedCodeCatalog } from "./session";
import { hasTemplate } from "./templating";
import type { BayouQuery } from "./types";

const h = React.createElement;
const emptyDiagnostics: readonly Diagnostic[] = [];
const row = { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" };
const layout = { display: "grid", gap: 10, minWidth: 0 };
const buttonStyle = { background: "transparent", border: "1px solid rgba(170,170,190,.35)", borderRadius: 4, color: "inherit", padding: "4px 9px" };
const previewStyle = { whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: 0, padding: 8, borderRadius: 4,
  border: "1px solid rgba(170,170,190,.35)", fontFamily: "monospace" };
function button(label: string, onClick: () => void, props?: Record<string, unknown>) {
  return h("button", { type: "button", style: buttonStyle, onClick, ...props }, label);
}

type Props = {
  target: BayouQuery;
  catalog: BayouQLCatalog;
  datasource: CodeAuthoringSources;
  variables: readonly { value: string; label?: string }[];
  templateContext: string;
  range?: { from: Date; to: Date };
  onModeChange(mode: "builder" | "code"): void;
  apply(next: BayouQuery, catalog: AppliedCodeCatalog, originKey: string): BayouQuery | undefined;
  builder(): unknown;
};
type Draft = {
  source: string; applied: string; priorCatalog: BayouQLCatalog;
  originKey: string; datasource: CodeAuthoringSources; editorGeneration: number; conflict?: true;
};
type DraftDiagnostics = { source: string; templateContext: string; discovery: ReturnType<typeof draftDiscovery>; items: BayouQLDiagnostic[] };
type ActionDiagnostics = DraftDiagnostics & { revalidatable: boolean };

export function BayouQLEditor(props: Props) {
  const [draft, setDraft] = React.useState<Draft | null>(null);
  const [confirmLeave, setConfirmLeave] = React.useState(false);
  const [identity, showIdentity] = React.useState<"name" | "id">("name");
  const [notice, setNotice] = React.useState("");
  const targetKey = codeDraftTargetKey(props.target);
  const activeInputs = props.target.sourceKind === "analysis" ? props.target.analysis?.inputs
    : props.target.sourceKind === "inline_equation" ? props.target.equation?.inputs : undefined;
  const definitionIds = props.target.sourceKind === "analysis" || props.target.sourceKind === "inline_equation"
    ? activeInputs?.map(input => input.definitionId) ?? [] : [props.target.definitionId];
  const dynamicSelectors = [props.target.namespaceId, ...definitionIds].some(value => value !== undefined && hasTemplate(value));
  const pinExplanation = "Pinned IDs require a fixed namespace and fixed definitions. Replace selector variables to copy pinned IDs.";
  const previewIdentity = dynamicSelectors ? "name" : identity;
  const preview = formatBayouQL(props.target, { catalog: props.catalog, identity: previewIdentity });
  const freshDraft = (): Draft => {
    const readable = formatBayouQL(props.target, { catalog: props.catalog });
    const source = readable.ok ? readable.value : "";
    return { source, applied: source, priorCatalog: props.catalog, originKey: targetKey, datasource: props.datasource,
      editorGeneration: (draft?.editorGeneration ?? 0) + 1 };
  };
  const dirty = !!draft && draft.source !== draft.applied;
  if (draft && !draft.conflict && (draft.originKey !== targetKey || draft.datasource !== props.datasource)) {
    // React retries this render before rendering children, so old controls are
    // never attached to the newly observed target, even before effects run.
    setDraft(dirty ? { ...draft, conflict: true } : freshDraft());
    setConfirmLeave(false);
    return null;
  }
  const openCode = () => {
    if (draft) return;
    props.onModeChange("code");
    setDraft(freshDraft());
    setNotice("");
  };
  const leave = () => {
    if (!draft) return;
    props.onModeChange("builder");
    setDraft(null);
    setConfirmLeave(false);
    setNotice("");
  };
  const copy = async (mode: "name" | "id") => {
    if (mode === "id" && dynamicSelectors) return;
    const value = formatBayouQL(props.target, { catalog: props.catalog, identity: mode });
    if (!value.ok) return;
    try {
      await navigator.clipboard.writeText(value.value);
      setNotice(mode === "name" ? "Readable BayouQL copied." : "BayouQL with pinned IDs copied.");
    } catch {
      showIdentity(mode);
      setNotice("Clipboard unavailable. Select and copy the preview text.");
    }
  };
  return h("section", { "aria-label": "BayouQL editor", style: layout },
    h("div", { role: "group", "aria-label": "Query authoring mode", style: row },
      button("Builder", () => { if (dirty) setConfirmLeave(true); else leave(); }, { "aria-pressed": !draft }),
      button("Code", openCode, { "aria-pressed": !!draft })),
    confirmLeave ? h("div", { role: "status", style: row },
      "Unapplied changes would be lost.",
      button("Discard & Return to Builder", leave), button("Keep Editing", () => setConfirmLeave(false))) : null,
    draft?.conflict ? h("div", { style: layout },
      h("p", { role: "alert" }, "Grafana changed this target or datasource. These unapplied edits belong to the previous target and cannot be applied here."),
      h("pre", { style: previewStyle, tabIndex: 0 }, draft.source),
      h("div", { style: row }, button("Discard Draft & Load Current Target", () => { setDraft(freshDraft()); setConfirmLeave(false); }))) :
    draft ? h(CodeDraft, { ...props, key: draft.editorGeneration, draft, setDraft, reset: () => { setDraft(freshDraft()); setConfirmLeave(false); }, onApplied: () => setConfirmLeave(false) }) :
      h("div", { style: layout }, props.builder(),
        h("section", { "aria-label": "BayouQL preview", style: layout },
          h("div", { style: row }, h("strong", null, "BayouQL"),
            button("Copy Names", () => { void copy("name"); }, { disabled: !preview.ok, title: "Copy names where unambiguous" }),
            button("Copy Pinned IDs", () => { void copy("id"); }, { disabled: !preview.ok || dynamicSelectors, title: dynamicSelectors ? pinExplanation : "Copy stable namespace and definition IDs; versions remain as selected" }),
            preview.ok && !dynamicSelectors ? button(identity === "name" ? "Show Pinned IDs" : "Show Names", () => showIdentity(identity === "name" ? "id" : "name")) : null),
          dynamicSelectors ? h("p", { style: { margin: 0 } }, pinExplanation) : null,
          preview.ok ? h("pre", { style: previewStyle, tabIndex: 0 }, preview.value)
            : h("p", null, preview.diagnostics[0]?.message ?? "Complete the Builder query to preview BayouQL."),
          notice ? h("span", { role: "status" }, notice) : null)));
}

type DraftProps = Props & { draft: Draft; setDraft(next: Draft | ((current: Draft | null) => Draft | null)): void; reset(): void; onApplied(): void };

function CodeDraft({ draft, setDraft, reset, onApplied, catalog: editorCatalog, datasource, variables, templateContext: appliedTemplateContext, range, apply }: DraftProps) {
  const [checked, setChecked] = React.useState<DraftDiagnostics | null>(null);
  const [actionErrors, setActionErrors] = React.useState<ActionDiagnostics | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [status, setStatus] = React.useState("");
  const [cachedDiscovery, setDiscovery] = React.useState(() => ({ catalog: editorCatalog, value: draftDiscovery(datasource) }));
  let discovery = cachedDiscovery.value;
  if (cachedDiscovery.catalog.namespaces !== editorCatalog.namespaces || cachedDiscovery.catalog.definitions !== editorCatalog.definitions) {
    // Invalidate pending completions as soon as Builder observes a new catalog.
    discovery = draftDiscovery(datasource);
    setDiscovery({ catalog: editorCatalog, value: discovery });
  }
  const revision = React.useRef(0);
  const pending = React.useRef(false);
  const sourceIsOverLimit = draft.source.length > MAX_BAYOUQL_LENGTH;
  const parsed = parseBayouQL(draft.source);
  const draftContext = draftTemplateContext(parsed, datasource);
  const templateContext = JSON.stringify([appliedTemplateContext, draftContext]);
  // Without a Grafana range, keep the default window fixed for the draft so
  // typing does not invalidate otherwise identical discovery requests.
  const [fallbackRange] = React.useState(() => {
    const to = new Date();
    return { from: new Date(to.getTime() - 3_600_000), to };
  });
  const { from, to } = range ?? fallbackRange;
  const completionKey = JSON.stringify([appliedTemplateContext,
    parsed.ok || sourceIsOverLimit ? draftContext : draftTemplateContext(parsed, datasource, draft.source),
    variables.map(({ value, label }) => [value, label]), from.getTime(), to.getTime()]);
  const generation = React.useRef({ key: completionKey, discovery, datasource });
  if (generation.current.key !== completionKey || generation.current.discovery !== discovery || generation.current.datasource !== datasource) {
    generation.current = { key: completionKey, discovery, datasource };
  }
  const completionContext = generation.current;
  React.useLayoutEffect(() => () => { ++revision.current; }, []);
  React.useLayoutEffect(() => {
    if (pending.current) cancelAction();
    else setActionErrors(null);
  }, [templateContext]);
  React.useLayoutEffect(() => {
    if (!sourceIsOverLimit && !draft.source.trim()) return;
    if (!parsed.ok) { setChecked({ source: draft.source, items: parsed.diagnostics, discovery, templateContext }); return; }
    let cancelled = false;
    const timer = setTimeout(() => {
      void prepareBayouQL(draft.source, datasource, draft.priorCatalog, discovery).then(result => {
        if (!cancelled) setChecked({ source: draft.source, items: result.ok ? [] : result.diagnostics, discovery, templateContext });
      });
    }, 300);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [draft.source, draft.priorCatalog, discovery, datasource, templateContext]);

  function cancelAction() {
    ++revision.current;
    pending.current = false;
    setBusy(false);
    setStatus("");
    setActionErrors(null);
    setChecked(null);
  }

  async function act(action: "format" | "apply") {
    if (pending.current) return;
    const ticket = ++revision.current;
    pending.current = true;
    setBusy(true);
    setStatus("");
    setActionErrors(null);
    const freshDiscovery = draftDiscovery(datasource);
    const result = await prepareBayouQL(draft.source, datasource, draft.priorCatalog, freshDiscovery);
    if (ticket !== revision.current) return;
    pending.current = false;
    setBusy(false);
    setChecked(null);
    setDiscovery({ catalog: editorCatalog, value: freshDiscovery });
    const report = (items: BayouQLDiagnostic[], revalidatable = false) =>
      setActionErrors({ source: draft.source, templateContext, discovery: freshDiscovery, items, revalidatable });
    if (!result.ok) { report(result.diagnostics, true); return; }
    const { target, catalog, pinned, currentInputSlots } = result.value;
    const canonical = formatBayouQL(target, { catalog, identity: pinned ? "id" : "name",
      currentInputSlots: action === "format" ? currentInputSlots : undefined });
    if (!canonical.ok) { report(canonical.diagnostics); return; }
    const changed = result.value.checkScope();
    if (changed) { report([changed]); return; }
    const priorCatalog = rememberCatalogIdentities(draft.priorCatalog, catalog);
    if (action === "apply") {
      const applied = apply(target, catalog, draft.originKey);
      if (!applied) return;
      setDraft({ ...draft, applied: canonical.value, source: canonical.value, priorCatalog, originKey: codeDraftTargetKey(applied) });
      setStatus("Applied and sent to Grafana to run.");
      onApplied();
    } else {
      setDraft({ ...draft, source: canonical.value, priorCatalog });
      setStatus("Formatted. Apply & Run to save the changes.");
    }
  }

  const inContext = <T extends DraftDiagnostics>(diagnostics: T | null) =>
    diagnostics?.source === draft.source && diagnostics.discovery === discovery && diagnostics.templateContext === templateContext ? diagnostics : null;
  const currentCheck = inContext(checked);
  const currentAction = inContext(actionErrors);
  // The action installs fresh discovery before lint retries. Lint can confirm
  // the draft is valid, but cannot format it or send it to Grafana.
  const items = currentAction && !(currentAction.revalidatable && currentCheck?.items.length === 0)
    ? currentAction.items : currentCheck?.items ?? [];
  const diagnostics = items.length === 0 ? emptyDiagnostics : items.map(({ span, message }): Diagnostic => {
    const from = Math.min(span.start, draft.source.length);
    return { from, to: Math.min(Math.max(from, span.end), draft.source.length), severity: "error", message };
  });
  const suggest = bayouQLCompletion({ ...discovery, variables, priorCatalog: draft.priorCatalog,
    acceptCatalogName: (namespace, definition) => {
      const accepted = { namespaces: [namespace], definitions: definition === undefined ? [] : [definition] };
      if (rememberCatalogIdentities(draft.priorCatalog, accepted) === draft.priorCatalog) return;
      cancelAction();
      setDraft(current => {
        if (!current || current.editorGeneration !== draft.editorGeneration || current.conflict) return current;
        return { ...current, priorCatalog: rememberCatalogIdentities(current.priorCatalog, accepted) };
      });
    },
    resolveTemplate: value => datasource.resolveTemplate?.(value) ?? value,
    labelValues: (target, label, valueType) => discovery.labelValues(target, label, valueType, from, to),
  });
  return h("div", { style: layout },
    h(BayouCodeInput, { source: draft.source, diagnostics, completionContext,
      complete: async context => {
        const result = await suggest(context);
        return generation.current === completionContext ? result : null;
      }, onApply: () => { void act("apply"); },
      onEdit: source => {
        cancelAction();
        setDraft(current => current?.editorGeneration === draft.editorGeneration && !current.conflict ? { ...current, source } : current);
      } }),
    items.length ? h("div", { role: "status" }, ...items.map(({ span, message }, index) =>
      h("p", { key: index, style: { margin: 0 } }, `Line ${draft.source.slice(0, span.start).split("\n").length}: ${message}`)))
      : currentCheck && !busy ? h("span", { role: "status" }, "BayouQL draft is valid.") : null,
    h("div", { style: row },
      button("Apply & Run", () => { void act("apply"); }, { disabled: busy, title: "Ctrl+Enter or Cmd+Enter", "aria-keyshortcuts": "Control+Enter Meta+Enter" }),
      button("Format", () => { void act("format"); }, { disabled: busy || !draft.source.trim() }),
      button("Discard", () => { cancelAction(); reset(); }, { disabled: !busy && draft.source === draft.applied }),
      busy ? h("span", { role: "status" }, "Validating BayouQL…") : null,
      status ? h("span", { role: "status" }, status) : null),
    h("p", { style: { margin: 0 } }, draft.source === draft.applied
      ? "Apply & Run (Ctrl/Cmd+Enter). Use Ctrl+Space for completions."
      : "Unapplied changes. Grafana still runs and saves the last applied query."),
    h("details", null, h("summary", null, "Function help"),
      h("dl", null, ...BAYOUQL_FUNCTIONS.flatMap(fn => [h("dt", { key: fn.label }, fn.label), h("dd", { key: `${fn.label}-description` }, fn.info)]))));
}
