import React from "react";
import type { Diagnostic } from "@codemirror/lint";
import { BayouCodeInput } from "./code-input";
import { BAYOUQL_FUNCTIONS, bayouQLCompletion } from "./code-completion";
import { draftDiscovery, prepareBayouQL, type CodeAuthoringSources } from "./code-authoring";
import { formatBayouQL, parseBayouQL, type BayouQLCatalog, type BayouQLDiagnostic } from "./dsl";
import type { AppliedCodeCatalog } from "./session";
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
  range(): { from: Date; to: Date };
  apply(next: BayouQuery, catalog: AppliedCodeCatalog): void;
  builder(): unknown;
};
type Draft = { source: string; applied: string; priorCatalog: BayouQLCatalog };
type DraftDiagnostics = { source: string; items: BayouQLDiagnostic[] };

export function BayouQLEditor(props: Props) {
  const [draft, setDraft] = React.useState<Draft | null>(null);
  const [confirmLeave, setConfirmLeave] = React.useState(false);
  const [identity, showIdentity] = React.useState<"name" | "id">("name");
  const [notice, setNotice] = React.useState("");
  const preview = formatBayouQL(props.target, { catalog: props.catalog, identity });
  const freshDraft = (): Draft => {
    const readable = formatBayouQL(props.target, { catalog: props.catalog });
    const source = readable.ok ? readable.value : "";
    return { source, applied: source, priorCatalog: props.catalog };
  };
  const dirty = !!draft && draft.source !== draft.applied;
  const openCode = () => { if (!draft) { setDraft(freshDraft()); setNotice(""); } };
  const leave = () => { setDraft(null); setConfirmLeave(false); setNotice(""); };
  const copy = async (mode: "name" | "id") => {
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
    draft ? h(CodeDraft, { ...props, draft, setDraft, reset: () => { setDraft(freshDraft()); setConfirmLeave(false); }, onApplied: () => setConfirmLeave(false) }) :
      h("div", { style: layout }, props.builder(),
        h("section", { "aria-label": "BayouQL preview", style: layout },
          h("div", { style: row }, h("strong", null, "BayouQL"),
            button("Copy Names", () => { void copy("name"); }, { disabled: !preview.ok, title: "Copy names where unambiguous" }),
            button("Copy Pinned IDs", () => { void copy("id"); }, { disabled: !preview.ok, title: "Copy stable namespace and definition IDs; versions remain as selected" }),
            preview.ok ? button(identity === "name" ? "Show Pinned IDs" : "Show Names", () => showIdentity(identity === "name" ? "id" : "name")) : null),
          preview.ok ? h("pre", { style: previewStyle, tabIndex: 0 }, preview.value)
            : h("p", null, preview.diagnostics[0]?.message ?? "Complete the Builder query to preview BayouQL."),
          notice ? h("span", { role: "status" }, notice) : null)));
}

type DraftProps = Props & { draft: Draft; setDraft(next: Draft): void; reset(): void; onApplied(): void };

function CodeDraft({ draft, setDraft, reset, onApplied, datasource, variables, templateContext, range, apply }: DraftProps) {
  const [checked, setChecked] = React.useState<DraftDiagnostics | null>(null);
  const [actionErrors, setActionErrors] = React.useState<DraftDiagnostics | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [status, setStatus] = React.useState("");
  const [discovery] = React.useState(() => draftDiscovery(datasource));
  const revision = React.useRef(0);
  const pending = React.useRef(false);
  React.useEffect(() => () => { ++revision.current; }, []);
  React.useEffect(() => {
    if (!draft.source.trim()) return;
    const parsed = parseBayouQL(draft.source);
    if (!parsed.ok) { setChecked({ source: draft.source, items: parsed.diagnostics }); return; }
    let cancelled = false;
    const timer = setTimeout(() => {
      void prepareBayouQL(draft.source, datasource, draft.priorCatalog, discovery).then(result => {
        if (!cancelled) setChecked({ source: draft.source, items: result.ok ? [] : result.diagnostics });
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
    const result = await prepareBayouQL(draft.source, datasource, draft.priorCatalog);
    if (ticket !== revision.current) return;
    pending.current = false;
    setBusy(false);
    if (!result.ok) { setActionErrors({ source: draft.source, items: result.diagnostics }); return; }
    const { target, catalog, pinned } = result.value;
    const canonical = formatBayouQL(target, { catalog, identity: pinned ? "id" : "name" });
    if (!canonical.ok) { setActionErrors({ source: draft.source, items: canonical.diagnostics }); return; }
    if (action === "apply") {
      apply(target, catalog);
      setDraft({ applied: canonical.value, source: canonical.value, priorCatalog: catalog });
      setChecked(null);
      setStatus("Applied and sent to Grafana to run.");
      onApplied();
    } else {
      setDraft({ ...draft, source: canonical.value });
      setChecked(null);
      setStatus("Formatted. Apply & Run to save the changes.");
    }
  }

  const items = actionErrors?.source === draft.source ? actionErrors.items : checked?.source === draft.source ? checked.items : [];
  const diagnostics = items.length === 0 ? emptyDiagnostics : items.map(({ span, message }): Diagnostic => {
    const from = Math.min(span.start, draft.source.length);
    return { from, to: Math.min(Math.max(from, span.end), draft.source.length), severity: "error", message };
  });
  const complete = bayouQLCompletion({ ...discovery, variables,
    resolveTemplate: value => datasource.resolveTemplate?.(value) ?? value,
    labelValues: (target, label, valueType) => { const { from, to } = range(); return datasource.getLabelValues(target, label, valueType, from, to); },
  });
  return h("div", { style: layout },
    h(BayouCodeInput, { source: draft.source, diagnostics, complete, onApply: () => { void act("apply"); },
      onEdit: source => { cancelAction(); setDraft({ ...draft, source }); } }),
    items.length ? h("div", { role: "status" }, ...items.map(({ span, message }, index) =>
      h("p", { key: index, style: { margin: 0 } }, `Line ${draft.source.slice(0, span.start).split("\n").length}: ${message}`))) : null,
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
