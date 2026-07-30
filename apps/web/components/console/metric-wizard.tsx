"use client";

import { useRouter } from "next/navigation";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";

import { isKeySelector } from "@/lib/db/metadata-types";
import {
  definitionPayload,
  GRANULARITY_PRESETS,
  isBreakingDefinitionEdit,
  keyBindingFromSelection,
  keyBindingLines,
  moveItem,
  selectionFromKeyBinding,
  validateDefinitionDraft,
  type DefinitionDraftModel,
} from "@/lib/ui/authoring-model";
import { payloadPaths, valueAtPath } from "@/lib/ui/payload-paths";
import { RequestSequence } from "@/lib/ui/request-sequence";
import { previewSourceKey } from "@/lib/ui/sampling-model";
import { definitionDraftFromSuggestion, type SuggestionView } from "@/lib/ui/suggestion-model";

import {
  api,
  catalogBase,
  decodePayload,
  keyValueText,
  type CatalogEntry,
  type CatalogFacet,
  type CatalogPage,
  type CatalogPayload,
  type Definition,
  type Descriptor,
  type ZenDiagnostic,
  type ZenEvaluateResult,
} from "./api";
import { PathField, type ExpressionReadout } from "./path-field";
import { PayloadView } from "./payload-view";
import { Badge, Disclosure, Field, Notice, Segmented, Split, Pane, Surface, Toolbar, ViewHeader } from "./primitives";
import { Wizard, WizardStepBody, type WizardStep } from "./wizard";

type PreviewResult = {
  diagnostics: ZenDiagnostic[];
  filter: { outcome: "passed" | "skipped" | "error"; message?: string };
  extraction?: {
    value: { type: "numeric" | "string"; value: string };
    labels: Array<{ name: string; value: string }>;
    timestamp: {
      resolvedUnixSeconds: number;
      bucketUnixSeconds: number;
      granularitySeconds: number;
      source: "wallClock" | "field" | "wallClockFallback";
    };
  };
  failure?: { code: string; section: string; message: string };
};

type CatalogPayloadResponse = Omit<CatalogPayload, "oversized"> | { oversized: { keyHash: string; encodedBytes: number } };
type StepId = "event" | "extraction" | "review";

const blankDraft = (): DefinitionDraftModel => ({
  name: "",
  description: "",
  enabled: true,
  descriptors: [],
  valueExpression: "",
  filterExpression: "",
  valueType: "numeric",
  granularitySeconds: "30",
  labels: [],
  timestampSource: { kind: "wallClock" },
});

/** A saved definition reopened as an editable draft, bindings and all. */
export function fromDefinition(definition: Definition): DefinitionDraftModel {
  const encoding = definition.timestampEncoding === "epoch_seconds"
    ? "epochSeconds"
    : definition.timestampEncoding === "epoch_millis"
      ? "epochMillis"
      : "iso8601";
  const onFailure = definition.timestampFailurePolicy === "reject_output" ? "rejectOutput" : "wallClockFallback";
  return {
    name: definition.name,
    description: definition.description ?? "",
    enabled: definition.enabled,
    descriptors: definition.descriptors.map(({ id, keyBinding }) => ({
      descriptorId: id,
      // Reopening a bound definition must not silently widen it back to every
      // value; the binding is part of the draft, not a view preference.
      ...(keyBinding?.length ? { keyBinding: structuredClone(keyBinding) } : {}),
    })),
    valueExpression: definition.valueExpression,
    filterExpression: definition.filterExpression ?? "",
    valueType: definition.valueType,
    granularitySeconds: String(definition.granularitySeconds),
    labels: structuredClone(definition.labels),
    timestampSource: definition.timestampSource === "field"
      ? { kind: "field", path: definition.timestampPath ?? "", encoding, onFailure }
      : { kind: "wallClock" },
  };
}

/**
 * The part of a draft an extraction preview actually depends on.
 *
 * A preview runs the definition against one concrete payload. An index binding
 * decides which events reach the definition *at all*, by index lookup before
 * any expression runs, so narrowing or widening it cannot change a result
 * already produced from that payload. Keying the preview cache on the binding
 * would therefore discard a good preview and re-block save every time a chip
 * is clicked. Descriptor identity is kept because the wizard's grounding
 * payload comes from that descriptor's catalog; everything else is verbatim,
 * so every real extraction edit still invalidates.
 */
export function previewDraftOf(draft: DefinitionDraftModel) {
  return { ...definitionPayload(draft), descriptors: draft.descriptors.map(({ descriptorId }) => descriptorId) };
}

/**
 * The scalar type the extraction step actually observed for the value
 * expression, or `null` when the grounding payload cannot say yet.
 *
 * Reads the same two sources the extraction readout renders from: a plain
 * dotted path resolves locally through `valueAtPath`, anything else comes back
 * from the server-side Zen evaluation. Only `number` and `string` map onto a
 * metric value type — booleans and containers are not extractable values, so
 * they infer nothing rather than guessing.
 */
export function observedValueType(
  eventJson: string,
  expression: string,
  readout: ExpressionReadout | null,
): DefinitionDraftModel["valueType"] | null {
  const local = eventJson && expression.trim() ? valueAtPath(eventJson, expression) : null;
  const kind = local?.found ? local.kind : readout?.state === "value" ? readout.kind : null;
  if (kind === "number") return "numeric";
  return kind === "string" ? "string" : null;
}

function readoutOf(result: ZenEvaluateResult): ExpressionReadout {
  switch (result.outcome) {
    case "value":
      return { state: "value", kind: result.kind, text: result.text };
    case "missing":
      return { state: "missing" };
    case "invalid":
      return { state: "invalid", start: result.diagnostic.start, end: result.diagnostic.end, message: result.diagnostic.message };
    default:
      return { state: "error", message: result.message };
  }
}

/**
 * Live evaluation of one expression field against the grounding payload.
 *
 * Plain dotted paths resolve locally in PathField (exact numbers, no
 * round-trip), so the endpoint is only called for content that is a Zen
 * expression proper. While the expression has parser diagnostics the wizard
 * already renders them, and evaluation would only restate them, so it stays
 * off. Debounced like the validation call; stale responses are discarded.
 */
function useZenReadout({ expression, eventJson, payloadError, hasDiagnostics, section }: {
  expression: string;
  eventJson: string;
  payloadError: string | null;
  hasDiagnostics: boolean;
  section: "value" | "filter";
}): ExpressionReadout | null {
  const [evaluated, setEvaluated] = useState<{ input: string; readout: ExpressionReadout } | null>(null);
  const sequence = useRef(new RequestSequence());
  const locallyResolved = useMemo(
    () => (eventJson && expression.trim() ? valueAtPath(eventJson, expression).found : false),
    [eventJson, expression],
  );
  const enabled = Boolean(expression.trim() && eventJson) && !payloadError && !hasDiagnostics && !locallyResolved;
  useEffect(() => {
    // Disabled only invalidates any in-flight request; the stale result is
    // filtered out below rather than cleared with a cascading setState.
    if (!enabled) {
      sequence.current.begin();
      return;
    }
    const input = expression;
    const ticket = sequence.current.begin();
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const result = await api<ZenEvaluateResult>("/api/control/definitions/evaluate", {
          method: "POST",
          signal: controller.signal,
          body: JSON.stringify({ expression: input, eventJson, section }),
        });
        if (!sequence.current.isLatest(ticket)) return;
        setEvaluated({ input, readout: readoutOf(result) });
      } catch (cause) {
        if (controller.signal.aborted || !sequence.current.isLatest(ticket)) return;
        setEvaluated({ input, readout: { state: "error", message: cause instanceof Error ? cause.message : "Evaluation failed." } });
      }
    }, 300);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [enabled, expression, eventJson, section]);
  return enabled && evaluated && evaluated.input === expression ? evaluated.readout : null;
}

export function catalogEntryForSelection(
  entries: readonly CatalogEntry[],
  keyPaths: readonly string[],
  selection: Readonly<Record<string, readonly string[]>>,
): CatalogEntry | null {
  if (keyPaths.some((path) => !(selection[path]?.length))) return null;
  return entries.find((entry) => keyPaths.every((path) => selection[path]!.includes(entry.keyValues[path] ?? ""))) ?? null;
}

function expectedText(selector: Descriptor["selectors"][number]): string {
  if (!selector.expected) return "any scalar";
  if (selector.expected.type === "string") return JSON.stringify(selector.expected.value);
  if (selector.expected.type === "null") return "null";
  return String(selector.expected.value);
}

function IndexValueDialog({
  descriptor,
  facets,
  entries,
  keyPaths,
  selection,
  eventJson,
  loading,
  error,
  onSelection,
  onFallback,
  onClose,
}: {
  descriptor: Descriptor;
  facets: readonly CatalogFacet[];
  entries: readonly CatalogEntry[];
  keyPaths: readonly string[];
  selection: Record<string, string[]>;
  eventJson: string;
  loading: boolean;
  error: string | null;
  onSelection: (selection: Record<string, string[]>) => void;
  onFallback: (json: string) => void;
  onClose: () => void;
}) {
  const matches = descriptor.selectors.filter((selector) => !isKeySelector(selector));
  const concrete = keyPaths.length === 0 || keyPaths.every((path) => selection[path]?.length);
  const ready = Boolean(eventJson) && (entries.length === 0 || concrete);

  return (
    <div className="dialog-backdrop">
      <section className="index-dialog" role="dialog" aria-modal="true" aria-labelledby="index-dialog-title">
        <div className="dialog-head">
          <div>
            <h2 id="index-dialog-title">{descriptor.name}</h2>
            <p className="faint">Choose the indexed values this metric applies to. The matching retained payload loads automatically.</p>
          </div>
          <button className="btn sm" type="button" aria-label="Close index selection" onClick={onClose}>Close</button>
        </div>

        {matches.length ? (
          <dl className="kv">
            {matches.map((selector, index) => (
              <Fragment key={`${selector.path}-${index}`}>
                <dt>{selector.path}</dt>
                <dd className="mono">matches {expectedText(selector)}</dd>
              </Fragment>
            ))}
          </dl>
        ) : null}

        {keyPaths.length ? (
          <div className="form-cols">
            {keyPaths.map((path) => {
              const facet = facets.find((item) => item.path === path);
              const chosen = selection[path] ?? [];
              const current = chosen.length > 1 ? "__multiple__" : chosen[0] ?? "";
              const observed = new Set(facet?.values.map(({ value }) => value) ?? []);
              const values = [
                ...(facet?.values ?? []),
                ...chosen.filter((value) => !observed.has(value)).map((value) => ({ value, entries: 0 })),
              ];
              return (
                <Field key={path} label={path} htmlFor={`index-value-${path}`} hint="The saved index binding for this descriptor key.">
                  <select
                    id={`index-value-${path}`}
                    className="select mono"
                    aria-label={`Index value for ${path}`}
                    value={current}
                    onChange={(event) => onSelection({
                      ...selection,
                      [path]: event.target.value ? [event.target.value] : [],
                    })}
                  >
                    <option value="">Choose a value</option>
                    {chosen.length > 1 ? <option value="__multiple__" disabled>{chosen.length} values selected</option> : null}
                    {values.map(({ value, entries: count }) => (
                      <option key={value} value={value}>{keyValueText(value)} ({count})</option>
                    ))}
                  </select>
                </Field>
              );
            })}
          </div>
        ) : <Notice>This descriptor has no variable keys. Its exact matches identify one index.</Notice>}

        {keyPaths.length ? (
          <Disclosure label="Advanced: apply to multiple values">
            <div className="form-rows">
              {keyPaths.map((path) => {
                const facet = facets.find((item) => item.path === path);
                const chosen = selection[path] ?? [];
                return (
                  <Field key={path} label={path} hint={chosen.length ? `${chosen.length} selected` : "No values selected"}>
                    <div className="check-grid">
                      {(facet?.values ?? []).map(({ value, entries: count }) => (
                        <label key={value}>
                          <input
                            type="checkbox"
                            checked={chosen.includes(value)}
                            onChange={(event) => onSelection({
                              ...selection,
                              [path]: event.target.checked
                                ? [...chosen, value]
                                : chosen.filter((item) => item !== value),
                            })}
                          />{" "}
                          <span className="mono">{keyValueText(value)}</span> <span className="faint">({count})</span>
                        </label>
                      ))}
                    </div>
                  </Field>
                );
              })}
            </div>
          </Disclosure>
        ) : null}

        {error ? <Notice tone="danger">{error}</Notice> : null}
        {loading ? <Notice>Loading the matching retained payload…</Notice> : null}
        {!entries.length && !loading ? (
          <Field label="Fallback JSON event" htmlFor="fallback-event" hint="Available only because this descriptor has no retained index values.">
            <textarea id="fallback-event" className="textarea mono" rows={10} value={eventJson} onChange={(event) => onFallback(event.target.value)} spellCheck={false} />
          </Field>
        ) : eventJson ? <PayloadView json={eventJson} label="Automatically loaded grounding payload" /> : null}

        <div className="dialog-actions">
          <span className="faint">{ready ? "Grounding payload ready." : "Choose a value for every key."}</span>
          <button className="btn primary" type="button" disabled={!ready || loading} onClick={onClose}>Use this index</button>
        </div>
      </section>
    </div>
  );
}

export function MetricWizard({
  descriptors,
  definition,
  canReadSamples,
  suggestionId: initialSuggestionId,
}: {
  descriptors: Descriptor[];
  definition?: Definition | null;
  canReadSamples: boolean;
  suggestionId?: string | null;
}) {
  const router = useRouter();
  const [authoredDraft, setAuthoredDraft] = useState<DefinitionDraftModel>(() => definition ? fromDefinition(definition) : blankDraft());
  const [current, setCurrent] = useState<StepId>("event");
  const [sampleDescriptorId, setSampleDescriptorId] = useState(definition?.descriptors.find(({ enabled }) => enabled)?.id ?? definition?.descriptors[0]?.id ?? "");
  const [catalog, setCatalog] = useState<CatalogPage>({ entries: [], facets: [], limit: 200, truncated: false });
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [selectedKeyHash, setSelectedKeyHash] = useState<string | null>(null);
  const [source, setSource] = useState<"stored" | "pasted">("stored");
  const [eventJson, setEventJson] = useState("");
  const [payloadLoading, setPayloadLoading] = useState(false);
  const [instanceOpen, setInstanceOpen] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [validatedDiagnostics, setValidatedDiagnostics] = useState<ZenDiagnostic[]>([]);
  const [validatedZenState, setValidatedZenState] = useState<"valid" | "invalid">("invalid");
  const [validatedInput, setValidatedInput] = useState("");
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [previewInput, setPreviewInput] = useState("");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(initialSuggestionId ? "Opening suggestion as an editable draft…" : null);
  const [suggestionId, setSuggestionId] = useState<string | null>(initialSuggestionId ?? null);
  // A reopened definition and an accepted suggestion both carry a value type
  // that was already decided; only a fresh draft's type is still up for
  // inference from what extraction observes.
  const [valueTypeChosen, setValueTypeChosen] = useState(Boolean(definition));
  const validationSequence = useRef(new RequestSequence());
  const previewSequence = useRef(new RequestSequence());
  const catalogSequence = useRef(new RequestSequence());

  const parsedPayload = useMemo(() => payloadPaths(eventJson), [eventJson]);
  const validationInput = `${authoredDraft.valueExpression}\u0000${authoredDraft.filterExpression}`;
  const validationCurrent = validatedInput === validationInput;
  const diagnostics = validationCurrent ? validatedDiagnostics : [];
  const zenState = !authoredDraft.valueExpression.trim()
    ? "invalid"
    : validationCurrent
      ? validatedZenState
      : "checking";
  const valueDiagnostics = diagnostics.filter(({ section }) => section === "value");
  const filterDiagnostics = diagnostics.filter(({ section }) => section === "filter");
  const valueReadout = useZenReadout({
    expression: authoredDraft.valueExpression,
    eventJson,
    payloadError: parsedPayload.error,
    hasDiagnostics: valueDiagnostics.length > 0,
    section: "value",
  });
  const filterReadout = useZenReadout({
    expression: authoredDraft.filterExpression,
    eventJson,
    payloadError: parsedPayload.error,
    hasDiagnostics: filterDiagnostics.length > 0,
    section: "filter",
  });
  const observedType = observedValueType(eventJson, authoredDraft.valueExpression, valueReadout);
  /**
   * The draft as everything downstream sees it: rendering, validation, preview
   * and save. Value type is *derived* rather than stored, so an untouched
   * select keeps following what extraction observes; `chooseValueType` freezes
   * it the moment the operator picks one.
   */
  const draft = useMemo(
    () => valueTypeChosen || !observedType ? authoredDraft : { ...authoredDraft, valueType: observedType },
    [authoredDraft, observedType, valueTypeChosen],
  );

  /**
   * Edits spread the *derived* draft, which would bake an inferred value type
   * into authored state and silently freeze the inference on the next
   * unrelated field change. The authored type is put back on every edit;
   * `chooseValueType` is the only way to set it.
   */
  function setDraft(next: DefinitionDraftModel | ((current: DefinitionDraftModel) => DefinitionDraftModel)) {
    setAuthoredDraft((current) => {
      const updated = typeof next === "function" ? next(current) : next;
      return updated.valueType === current.valueType ? updated : { ...updated, valueType: current.valueType };
    });
  }

  function chooseValueType(valueType: DefinitionDraftModel["valueType"]) {
    setValueTypeChosen(true);
    setAuthoredDraft((current) => ({ ...current, valueType }));
  }

  const structuralErrors = useMemo(() => validateDefinitionDraft(draft), [draft]);
  const previewDraft = useMemo(() => previewDraftOf(draft), [draft]);
  const sourceKey = previewSourceKey(previewDraft, source, eventJson, selectedKeyHash);
  const shownPreview = previewInput === sourceKey ? preview : null;

  /** The key-selector paths of the descriptor being authored against. */
  const sampleKeyPaths = useMemo(
    () => descriptors.find(({ id }) => id === sampleDescriptorId)?.selectors.filter(isKeySelector).map(({ path }) => path) ?? [],
    [descriptors, sampleDescriptorId],
  );
  const selectedDescriptor = useMemo(
    () => descriptors.find(({ id }) => id === sampleDescriptorId) ?? null,
    [descriptors, sampleDescriptorId],
  );
  /**
   * The index-value selection is derived from the saved binding rather than
   * held beside it. The dialog therefore edits the scheduling contract itself;
   * it is not a disposable sample filter.
   */
  const bindingSelection = useMemo(
    () => selectionFromKeyBinding(draft.descriptors.find(({ descriptorId }) => descriptorId === sampleDescriptorId)?.keyBinding),
    [draft.descriptors, sampleDescriptorId],
  );
  // Catalog fetches depend only on descriptor identity. A ref lets the
  // completion callback ground an existing binding without refetching while
  // index values are edited.
  const bindingSelectionRef = useRef(bindingSelection);
  useEffect(() => {
    bindingSelectionRef.current = bindingSelection;
  }, [bindingSelection]);
  const bindableFacets = useMemo(
    () => draft.descriptors.some(({ descriptorId }) => descriptorId === sampleDescriptorId)
      ? catalog.facets.filter(({ path }) => sampleKeyPaths.includes(path))
      : [],
    [catalog.facets, draft.descriptors, sampleDescriptorId, sampleKeyPaths],
  );

  function bindValues(selection: Record<string, string[]>) {
    const keyBinding = keyBindingFromSelection(selection);
    setDraft((currentDraft) => ({
      ...currentDraft,
      descriptors: currentDraft.descriptors.map((association) => association.descriptorId === sampleDescriptorId
        ? { descriptorId: association.descriptorId, ...(keyBinding ? { keyBinding } : {}) }
        : association),
    }));
  }

  useEffect(() => {
    if (!initialSuggestionId || definition) return;
    const controller = new AbortController();
    void api<{ suggestions: SuggestionView[] }>("/api/control/suggestions", { signal: controller.signal })
      .then(({ suggestions }) => {
        if (controller.signal.aborted) return;
        const suggestion = suggestions.find(({ id }) => id === initialSuggestionId);
        const suggested = suggestion ? definitionDraftFromSuggestion(suggestion) : null;
        if (!suggested) throw new Error("That metric suggestion is no longer available as an editable draft.");
        // A suggestion proposes its own value type; it is applied verbatim and
        // counts as chosen, not inferred.
        setAuthoredDraft(suggested.draft);
        setValueTypeChosen(true);
        setSampleDescriptorId(suggested.draft.descriptors[0]?.descriptorId ?? "");
        setSuggestionId(suggested.suggestionId);
        setInstanceOpen(true);
        setMessage("Suggestion opened as an editable draft. Nothing has been applied.");
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setMessage(cause instanceof Error ? cause.message : "Could not open suggestion.");
      });
    return () => controller.abort();
  }, [definition, initialSuggestionId]);

  useEffect(() => {
    previewSequence.current.begin();
  }, [sourceKey]);

  useEffect(() => {
    if (!draft.valueExpression.trim()) {
      validationSequence.current.begin();
      return;
    }
    const input = validationInput;
    const sequence = validationSequence.current.begin();
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const result = await api<{ diagnostics: ZenDiagnostic[] }>("/api/control/definitions/validate", {
          method: "POST",
          signal: controller.signal,
          body: JSON.stringify({ valueExpression: draft.valueExpression, filterExpression: draft.filterExpression }),
        });
        if (!validationSequence.current.isLatest(sequence)) return;
        setValidatedDiagnostics(result.diagnostics);
        setValidatedZenState(result.diagnostics.length ? "invalid" : "valid");
        setValidatedInput(input);
      } catch (cause) {
        if (controller.signal.aborted || !validationSequence.current.isLatest(sequence)) return;
        setValidatedDiagnostics([]);
        setValidatedZenState("invalid");
        setValidatedInput(input);
        setMessage(cause instanceof Error ? cause.message : "Zen validation failed.");
      }
    }, 300);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [draft.filterExpression, draft.valueExpression, validationInput]);

  useEffect(() => {
    const sequence = catalogSequence.current.begin();
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      if (controller.signal.aborted || !catalogSequence.current.isLatest(sequence)) return;
      setCatalogLoading(false);
      setPayloadLoading(false);
      setCatalog({ entries: [], facets: [], limit: 200, truncated: false });
      setSelectedKeyHash(null);
      setEventJson("");
      setCatalogError(null);
      if (!sampleDescriptorId || !canReadSamples) {
        setSource("pasted");
        return;
      }

      setCatalogLoading(true);
      const base = catalogBase({ kind: "descriptor", descriptorId: sampleDescriptorId });
      void api<CatalogPage>(`${base}?limit=200`, { signal: controller.signal })
        .then(async (page) => {
          if (controller.signal.aborted || !catalogSequence.current.isLatest(sequence)) return;
          setCatalog(page);
          const bound = Object.entries(bindingSelectionRef.current).filter(([, values]) => values.length);
          // A new keyed definition must choose its index values before a
          // payload is selected. Existing bindings, including partial ones,
          // reopen on the first payload they already admit. All-match
          // descriptors have one logical instance and need no value dialog.
          if (sampleKeyPaths.length > 0 && bound.length === 0) return;
          const first = page.entries.find((entry) =>
            bound.every(([path, values]) => values.includes(entry.keyValues[path] ?? ""))) ?? page.entries[0];
          if (!first) {
            setSource("pasted");
            return;
          }
          setSource("stored");
          setSelectedKeyHash(first.keyHash);
          setPayloadLoading(true);
          const payload = await api<CatalogPayloadResponse>(`${base}/${first.keyHash}`, { signal: controller.signal });
          if (controller.signal.aborted || !catalogSequence.current.isLatest(sequence)) return;
          if ("oversized" in payload) {
            setCatalogError(`Catalog payload ${payload.oversized.keyHash} is too large to display (${payload.oversized.encodedBytes} encoded bytes).`);
            return;
          }
          setEventJson(decodePayload(payload));
        })
        .catch((cause) => {
          if (!controller.signal.aborted && catalogSequence.current.isLatest(sequence)) setCatalogError(cause instanceof Error ? cause.message : "Could not load the event catalog.");
        })
        .finally(() => {
          if (!controller.signal.aborted && catalogSequence.current.isLatest(sequence)) {
            setCatalogLoading(false);
            setPayloadLoading(false);
          }
        });
    }, 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [canReadSamples, sampleDescriptorId, sampleKeyPaths]);

  function chooseSampleDescriptor(id: string) {
    setSampleDescriptorId(id);
    setInstanceOpen(Boolean(id));
    if (id && !draft.descriptors.some(({ descriptorId }) => descriptorId === id)) {
      setDraft((currentDraft) => ({ ...currentDraft, descriptors: [...currentDraft.descriptors, { descriptorId: id }] }));
    }
  }

  async function selectCombination(entry: CatalogEntry) {
    const sequence = catalogSequence.current.begin();
    setSelectedKeyHash(entry.keyHash);
    setPayloadLoading(true);
    setCatalogError(null);
    try {
      const base = catalogBase({ kind: "descriptor", descriptorId: sampleDescriptorId });
      const payload = await api<CatalogPayloadResponse>(`${base}/${entry.keyHash}`);
      if (!catalogSequence.current.isLatest(sequence)) return;
      if ("oversized" in payload) {
        setEventJson("");
        setCatalogError(`Catalog payload ${payload.oversized.keyHash} is too large to display (${payload.oversized.encodedBytes} encoded bytes).`);
        return;
      }
      setEventJson(decodePayload(payload));
      setSource("stored");
    } catch (cause) {
      if (catalogSequence.current.isLatest(sequence)) {
        setEventJson("");
        setCatalogError(cause instanceof Error ? cause.message : "Could not load this payload.");
      }
    } finally {
      if (catalogSequence.current.isLatest(sequence)) setPayloadLoading(false);
    }
  }

  function selectIndexValues(selection: Record<string, string[]>) {
    bindValues(selection);
    const entry = catalogEntryForSelection(catalog.entries, sampleKeyPaths, selection);
    if (entry) {
      void selectCombination(entry);
    } else {
      setSelectedKeyHash(null);
      setEventJson("");
    }
  }

  function setFallbackEvent(json: string) {
    setSource("pasted");
    setSelectedKeyHash(null);
    setEventJson(json);
  }

  async function runPreview(): Promise<boolean> {
    const nextErrors = validateDefinitionDraft(draft);
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length || zenState !== "valid" || diagnostics.length) {
      setMessage("Resolve structural and Zen expression errors before previewing.");
      return false;
    }
    if (!eventJson || parsedPayload.error) {
      setMessage(parsedPayload.error ?? "Select a retained event instance before previewing.");
      return false;
    }
    setPending(true);
    setMessage(null);
    const sequence = previewSequence.current.begin();
    const input = sourceKey;
    try {
      const result = await api<PreviewResult>("/api/control/definitions/preview", {
        method: "POST",
        body: JSON.stringify({ draft: definitionPayload(draft), eventJson }),
      });
      if (!previewSequence.current.isLatest(sequence)) return false;
      setPreview(result);
      setPreviewInput(input);
      return !result.failure && result.filter.outcome !== "error";
    } catch (cause) {
      if (previewSequence.current.isLatest(sequence)) setMessage(cause instanceof Error ? cause.message : "Preview failed.");
      return false;
    } finally {
      setPending(false);
    }
  }

  async function save() {
    const nextErrors = validateDefinitionDraft(draft);
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length || zenState !== "valid" || diagnostics.length) {
      setMessage("Resolve structural and Zen expression errors before saving.");
      return;
    }
    if (!shownPreview || shownPreview.failure || shownPreview.filter.outcome === "error") {
      setMessage("Run a successful extraction preview against the selected event before saving.");
      return;
    }
    const breaking = definition ? isBreakingDefinitionEdit(definition, draft) : false;
    if (breaking && !window.confirm("This edit changes metric identity. Save it as a new metric version and preserve the old history?")) return;

    setPending(true);
    setMessage(null);
    try {
      const result = definition
        ? await api<{ value: { breaking: boolean; version: number; metricId: string } }>(`/api/control/definitions/${definition.id}`, {
            method: "PATCH",
            body: JSON.stringify({ ...definitionPayload(draft), revision: definition.revision }),
          })
        : await api<{ value: { breaking: boolean; version: number; metricId: string }; suggestionTransition?: "accepted" | "unchanged" }>("/api/control/definitions", {
            method: "POST",
            body: JSON.stringify({ ...definitionPayload(draft), ...(suggestionId ? { suggestionId } : {}) }),
          });
      const notice = result.value.breaking
        ? `Saved as metric version v${result.value.version} (${result.value.metricId}). Historical identity was preserved.`
        : suggestionId && "suggestionTransition" in result && result.suggestionTransition === "accepted"
          ? `Definition saved as v${result.value.version}; suggestion accepted.`
          : suggestionId
            ? `Definition saved as v${result.value.version}, but the suggestion status was unchanged.`
            : `Definition saved as v${result.value.version}.`;
      router.push(`/metrics?notice=${encodeURIComponent(notice)}`);
      router.refresh();
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : "Could not save definition.");
    } finally {
      setPending(false);
    }
  }

  const eventBlocked = !sampleDescriptorId
    ? "Choose the descriptor/index this metric applies to."
    : catalogLoading || payloadLoading
      ? "Wait for the selected index payload to load."
      : !eventJson
        ? "Choose index values and load their retained payload."
        : parsedPayload.error;
  const extractionStructuralError = Object.entries(structuralErrors)
    .find(([field]) => field !== "name")?.[1] ?? null;
  const extractionBlocked = extractionStructuralError
    ? "Resolve the highlighted extraction fields."
    : zenState === "checking"
      ? "Zen expressions are still being checked."
      : zenState !== "valid" || diagnostics.length
        ? "Resolve the Zen expression errors."
        : null;
  const reviewBlocked = structuralErrors.name
    ?? structuralErrors.descriptors
    ?? (!shownPreview
      ? "Run extraction preview before saving."
      : shownPreview.failure || shownPreview.filter.outcome === "error"
        ? "Resolve the preview failure before saving."
        : null);
  const steps: WizardStep[] = [
    { id: "event", label: "Event", blocked: eventBlocked },
    { id: "extraction", label: "Extraction", blocked: extractionBlocked },
    { id: "review", label: "Review & save", blocked: reviewBlocked },
  ];
  const stepIndex = steps.findIndex(({ id }) => id === current);

  function goNext() {
    const next = steps[stepIndex + 1];
    if (!next || steps[stepIndex]?.blocked) return;
    setCurrent(next.id as StepId);
  }

  return (
    <main className="view">
      <ViewHeader
        title={definition ? `Edit ${definition.name}` : "New metric"}
        caption={definition ? `current v${definition.version} · ${definition.metricId}` : "Author over a retained real event"}
      />
      <Toolbar>
        <Badge tone={zenState === "valid" ? "ok" : zenState === "checking" ? "info" : "warn"}>Zen {zenState}</Badge>
        {definition && isBreakingDefinitionEdit(definition, draft) ? <Badge tone="warn">New version required</Badge> : null}
        {suggestionId ? <Badge tone="info">Suggestion draft</Badge> : null}
        <span className="spacer" />
        {message ? <span role="status">{message}</span> : <span className="faint">Preview and commit use the same server-side Zen evaluator.</span>}
      </Toolbar>
      {instanceOpen && selectedDescriptor ? (
        <IndexValueDialog
          descriptor={selectedDescriptor}
          facets={bindableFacets}
          entries={catalog.entries}
          keyPaths={sampleKeyPaths}
          selection={bindingSelection}
          eventJson={eventJson}
          loading={catalogLoading || payloadLoading}
          error={catalogError ?? parsedPayload.error}
          onSelection={selectIndexValues}
          onFallback={setFallbackEvent}
          onClose={() => setInstanceOpen(false)}
        />
      ) : null}
      <Surface label="Metric authoring wizard">
        <Wizard
          steps={steps}
          current={current}
          onStep={(id) => setCurrent(id as StepId)}
          status={steps[stepIndex]?.blocked ?? (current === "review" ? "A successful preview will save this definition." : "Ready to continue.")}
          back={stepIndex > 0 ? <button className="btn" type="button" onClick={() => setCurrent(steps[stepIndex - 1]!.id as StepId)}>Back</button> : undefined}
          next={stepIndex < steps.length - 1 ? <button className="btn primary" type="button" disabled={Boolean(steps[stepIndex]?.blocked)} onClick={goNext}>Continue</button> : undefined}
          commit={current === "review" ? <button className="btn primary" type="button" disabled={pending || Boolean(reviewBlocked)} onClick={() => void save()}>{pending ? "Saving…" : definition ? "Save definition" : "Create definition"}</button> : undefined}
        >
          {current === "event" ? (
            <WizardStepBody lede="Choose the descriptor and indexed values before looking at extraction fields.">
              <Field label="Descriptor / index" htmlFor="sample-descriptor" hint="Selecting a descriptor opens its key-value dialog and loads the matching retained payload." error={!sampleDescriptorId ? eventBlocked : null}>
                <select id="sample-descriptor" className="select" value={sampleDescriptorId} onChange={(event) => chooseSampleDescriptor(event.target.value)}>
                  <option value="">Choose a descriptor</option>
                  {descriptors.filter(({ enabled }) => enabled).map((descriptor) => <option key={descriptor.id} value={descriptor.id}>{descriptor.name}</option>)}
                </select>
              </Field>
              {selectedDescriptor ? (
                <div className="form-rows">
                  <Field label="Selected index">
                    <dl className="kv">
                      <dt>Descriptor</dt><dd>{selectedDescriptor.name}</dd>
                      {selectedDescriptor.selectors.filter((selector) => !isKeySelector(selector)).map((selector, index) => (
                        <Fragment key={`${selector.path}-${index}`}>
                          <dt>{selector.path}</dt><dd className="mono">matches {expectedText(selector)}</dd>
                        </Fragment>
                      ))}
                      {sampleKeyPaths.map((path) => (
                        <Fragment key={path}>
                          <dt>{path}</dt>
                          <dd className="mono">{bindingSelection[path]?.length
                            ? bindingSelection[path]!.map(keyValueText).join(" | ")
                            : "not selected"}</dd>
                        </Fragment>
                      ))}
                      <dt>Grounding payload</dt>
                      <dd>{eventJson ? "Loaded automatically" : catalogLoading || payloadLoading ? "Loading…" : "Not loaded"}</dd>
                    </dl>
                  </Field>
                  <button className="btn" type="button" onClick={() => setInstanceOpen(true)}>Change index values</button>
                  <Disclosure label="Payload privacy">
                    <p><strong>Unredacted payload.</strong> Viewing requires descriptor sample access. Payloads may contain sensitive fields.</p>
                  </Disclosure>
                </div>
              ) : null}
            </WizardStepBody>
          ) : null}

          {current === "extraction" ? (
            <WizardStepBody lede="Type paths from the selected payload; completion and live values keep extraction grounded.">
              <PathField
                id="value-path"
                label="Value path"
                value={draft.valueExpression}
                onChange={(value) => setDraft({ ...draft, valueExpression: value })}
                paths={parsedPayload.paths}
                payload={eventJson}
                mode="expression"
                placeholder="payload.amount"
                error={errors.valueExpression ?? null}
                invalid={Boolean(errors.valueExpression || valueDiagnostics.length)}
                evaluation={valueReadout}
                diagnostics={valueDiagnostics}
              />
              <Disclosure label="Advanced: Zen value and filter expressions">
                <div className="form-rows">
                  <PathField
                    id="value-expression"
                    label="Value expression"
                    value={draft.valueExpression}
                    onChange={(value) => setDraft({ ...draft, valueExpression: value })}
                    paths={parsedPayload.paths}
                    payload={eventJson}
                    mode="expression"
                    placeholder="payload.amount / 100"
                    error={errors.valueExpression ?? null}
                    invalid={Boolean(errors.valueExpression || valueDiagnostics.length)}
                    evaluation={valueReadout}
                    diagnostics={valueDiagnostics}
                  />
                  <PathField
                    id="filter-expression"
                    label="Filter expression"
                    value={draft.filterExpression}
                    onChange={(value) => setDraft({ ...draft, filterExpression: value })}
                    paths={parsedPayload.paths}
                    payload={eventJson}
                    mode="expression"
                    placeholder="eventName == 'checkout'"
                    optional
                    invalid={Boolean(filterDiagnostics.length)}
                    evaluation={filterReadout}
                    diagnostics={filterDiagnostics}
                  />
                </div>
              </Disclosure>
              <Segmented
                label="Stored granularity"
                value={GRANULARITY_PRESETS.some(({ seconds }) => String(seconds) === draft.granularitySeconds) ? draft.granularitySeconds : "custom"}
                options={[...GRANULARITY_PRESETS.map(({ name, seconds }) => ({ value: String(seconds), label: `${name} · ${seconds}s` })), { value: "custom", label: "Custom" }]}
                onChange={(value) => { if (value !== "custom") setDraft({ ...draft, granularitySeconds: value }); }}
              />
              <Field label="Custom bucket seconds" htmlFor="granularity-seconds" error={errors.granularitySeconds ?? null}>
                <input id="granularity-seconds" className="input mono" inputMode="numeric" value={draft.granularitySeconds} onChange={(event) => setDraft({ ...draft, granularitySeconds: event.target.value })} aria-invalid={Boolean(errors.granularitySeconds)} />
              </Field>
              <Field label="Ordered breakdown labels" hint="Output names are unique; order is part of metric identity.">
                <div className="form-rows">
                  {draft.labels.map((label, index) => (
                    <div className="form-cols" key={index}>
                      <Field label={`Label ${index + 1} output name`} error={errors[`labels.${index}.name`] ?? null}>
                        <input className="input mono" aria-label={`Label ${index + 1} output name`} placeholder="region" value={label.name} onChange={(event) => setDraft({ ...draft, labels: draft.labels.map((item, position) => position === index ? { ...item, name: event.target.value } : item) })} />
                      </Field>
                      <PathField
                        label={`Label ${index + 1} event path`}
                        value={label.path}
                        onChange={(value) => setDraft({ ...draft, labels: draft.labels.map((item, position) => position === index ? { ...item, path: value } : item) })}
                        paths={parsedPayload.paths}
                        payload={eventJson}
                        placeholder="context.region"
                        error={errors[`labels.${index}.path`] ?? null}
                        invalid={Boolean(errors[`labels.${index}.path`])}
                      />
                      <div>
                        <button className="btn sm" type="button" aria-label={`Move label ${index + 1} up`} disabled={index === 0} onClick={() => setDraft({ ...draft, labels: moveItem(draft.labels, index, index - 1) })}>↑</button>{" "}
                        <button className="btn sm" type="button" aria-label={`Move label ${index + 1} down`} disabled={index === draft.labels.length - 1} onClick={() => setDraft({ ...draft, labels: moveItem(draft.labels, index, index + 1) })}>↓</button>{" "}
                        <button className="btn danger sm" type="button" aria-label={`Remove label ${index + 1}`} onClick={() => setDraft({ ...draft, labels: draft.labels.filter((_, position) => position !== index) })}>Remove</button>
                      </div>
                    </div>
                  ))}
                  <button className="btn" type="button" onClick={() => setDraft({ ...draft, labels: [...draft.labels, { name: "", path: "" }] })}>Add label</button>
                </div>
              </Field>
              <Segmented
                label="Timestamp source"
                value={draft.timestampSource.kind}
                options={[{ value: "wallClock", label: "Arrival time" }, { value: "field", label: "Event field" }]}
                onChange={(value) => setDraft({ ...draft, timestampSource: value === "wallClock" ? { kind: "wallClock" } : { kind: "field", path: "", encoding: "iso8601", onFailure: "wallClockFallback" } })}
              />
              {draft.timestampSource.kind === "field" ? (
                <div className="form-cols">
                  <PathField
                    id="timestamp-path"
                    label="Timestamp event path"
                    value={draft.timestampSource.path}
                    onChange={(value) => setDraft({ ...draft, timestampSource: draft.timestampSource.kind === "field" ? { ...draft.timestampSource, path: value } : draft.timestampSource })}
                    paths={parsedPayload.paths}
                    payload={eventJson}
                    placeholder="timestamp"
                    error={errors["timestampSource.path"] ?? null}
                    invalid={Boolean(errors["timestampSource.path"])}
                  />
                  <Field label="Timestamp encoding" htmlFor="timestamp-encoding">
                    <select id="timestamp-encoding" className="select" value={draft.timestampSource.encoding} onChange={(event) => setDraft({ ...draft, timestampSource: draft.timestampSource.kind === "field" ? { ...draft.timestampSource, encoding: event.target.value as "epochSeconds" | "epochMillis" | "iso8601" } : draft.timestampSource })}>
                      <option value="iso8601">ISO 8601</option>
                      <option value="epochSeconds">Epoch seconds</option>
                      <option value="epochMillis">Epoch milliseconds</option>
                    </select>
                  </Field>
                  <Field label="On parse failure" htmlFor="timestamp-failure">
                    <select id="timestamp-failure" className="select" value={draft.timestampSource.onFailure} onChange={(event) => setDraft({ ...draft, timestampSource: draft.timestampSource.kind === "field" ? { ...draft.timestampSource, onFailure: event.target.value as "wallClockFallback" | "rejectOutput" } : draft.timestampSource })}>
                      <option value="wallClockFallback">Use arrival time</option>
                      <option value="rejectOutput">Reject output</option>
                    </select>
                  </Field>
                </div>
              ) : null}
            </WizardStepBody>
          ) : null}

          {current === "review" ? (
            <WizardStepBody full lede="Now that the extraction is understood, name the metric, confirm its type, preview, and save.">
              {definition && isBreakingDefinitionEdit(definition, draft) ? <Notice tone="warn"><strong>New metric version required.</strong> Existing history remains on v{definition.version}.</Notice> : null}
              <div className="form-cols">
                <Field label="Metric name" htmlFor="metric-name" error={errors.name ?? structuralErrors.name ?? null}>
                  <input id="metric-name" className="input" value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} aria-invalid={Boolean(errors.name || structuralErrors.name)} />
                </Field>
                <Field
                  label="Value type"
                  htmlFor="metric-value-type"
                  hint={!valueTypeChosen && observedType
                    ? `Defaulted to the ${observedType} value extraction observed. Change it to override.`
                    : "Confirm the type you observed during extraction."}
                >
                  <select
                    id="metric-value-type"
                    className="select"
                    value={draft.valueType}
                    onChange={(event) => chooseValueType(event.target.value as "numeric" | "string")}
                  >
                    <option value="numeric">Numeric</option>
                    <option value="string">String</option>
                  </select>
                </Field>
              </div>
              <Field label="Description" htmlFor="metric-description" optional>
                <textarea id="metric-description" className="textarea" rows={2} value={draft.description} onChange={(event) => setDraft({ ...draft, description: event.target.value })} />
              </Field>
              <label><input aria-label="Enabled" type="checkbox" checked={draft.enabled} onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })} /> Enabled — uncheck to save it disabled</label>
              <Disclosure label="Advanced: scheduling across descriptors">
                <div className="form-rows">
                  {descriptors.map((descriptor) => (
                    <label key={descriptor.id} className={descriptor.enabled ? "" : "faint"}>
                      <input
                        type="checkbox"
                        disabled={!descriptor.enabled}
                        checked={draft.descriptors.some(({ descriptorId }) => descriptorId === descriptor.id)}
                        onChange={(event) => setDraft({
                          ...draft,
                          descriptors: event.target.checked
                            ? [...draft.descriptors, { descriptorId: descriptor.id }]
                            : draft.descriptors.filter(({ descriptorId }) => descriptorId !== descriptor.id),
                        })}
                      />{" "}{descriptor.name}{descriptor.enabled ? "" : " (disabled)"}
                    </label>
                  ))}
                  {errors.descriptors ? <span className="error">{errors.descriptors}</span> : null}
                </div>
              </Disclosure>
              <Field label="Scheduled for">
                <dl className="kv">
                  {draft.descriptors.length ? draft.descriptors.map(({ descriptorId, keyBinding }) => (
                    <Fragment key={descriptorId}>
                      <dt>{descriptors.find(({ id }) => id === descriptorId)?.name ?? descriptorId}</dt>
                      <dd>
                        {keyBinding?.length
                          ? <span className="mono">{keyBindingLines(keyBinding).join(" · ")}</span>
                          : "every value on this index"}
                      </dd>
                    </Fragment>
                  )) : <><dt>Descriptors</dt><dd>none — this definition will not be evaluated</dd></>}
                </dl>
              </Field>
              <Split weight="wide-left">
                <Pane title="Extraction preview" aside={<button className="btn sm" type="button" disabled={pending} onClick={() => void runPreview()}>{pending ? "Previewing…" : "Run preview"}</button>} pad>
                  {shownPreview ? (
                    <div className="form-rows" role="status">
                      <dl className="kv">
                        <dt>Filter</dt><dd>{shownPreview.filter.outcome}</dd>
                        <dt>Value</dt><dd>{shownPreview.extraction ? `${shownPreview.extraction.value.value} (${shownPreview.extraction.value.type})` : "—"}</dd>
                        <dt>Labels</dt><dd>{shownPreview.extraction?.labels.length ? shownPreview.extraction.labels.map(({ name, value }) => `${name}=${value}`).join(", ") : "none"}</dd>
                        <dt>Timestamp</dt><dd>{shownPreview.extraction ? `${shownPreview.extraction.timestamp.resolvedUnixSeconds} via ${shownPreview.extraction.timestamp.source}` : "—"}</dd>
                        <dt>Bucket</dt><dd>{shownPreview.extraction ? `${shownPreview.extraction.timestamp.bucketUnixSeconds} (${shownPreview.extraction.timestamp.granularitySeconds}s)` : "—"}</dd>
                      </dl>
                      {shownPreview.failure ? <Notice tone="danger"><strong>{shownPreview.failure.code}:</strong> {shownPreview.failure.message}</Notice> : null}
                    </div>
                  ) : <Notice tone="warn">Run extraction preview to unlock save.</Notice>}
                  <Disclosure label="Definition wire contract">
                    <dl className="kv">
                      <dt>Name</dt><dd>{draft.name}</dd>
                      <dt>Value</dt><dd>{draft.valueExpression}</dd>
                      <dt>Filter</dt><dd>{draft.filterExpression || "none"}</dd>
                      <dt>Descriptors</dt><dd>{draft.descriptors.map(({ descriptorId }) => descriptorId).join(", ") || "none"}</dd>
                      <dt>Bucket</dt><dd>{draft.granularitySeconds}s</dd>
                    </dl>
                  </Disclosure>
                </Pane>
                <Pane title="Grounding payload">
                  <PayloadView json={eventJson} label="Grounding event payload" />
                </Pane>
              </Split>
            </WizardStepBody>
          ) : null}
        </Wizard>
      </Surface>
    </main>
  );
}
