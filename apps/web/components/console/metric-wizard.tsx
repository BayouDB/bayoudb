"use client";

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";

import {
  definitionPayload,
  GRANULARITY_PRESETS,
  isBreakingDefinitionEdit,
  moveItem,
  validateDefinitionDraft,
  type DefinitionDraftModel,
} from "@/lib/ui/authoring-model";
import { payloadPaths } from "@/lib/ui/payload-paths";
import { RequestSequence } from "@/lib/ui/request-sequence";
import { previewSourceKey } from "@/lib/ui/sampling-model";
import { definitionDraftFromSuggestion, type SuggestionView } from "@/lib/ui/suggestion-model";

import {
  api,
  catalogBase,
  decodePayload,
  type CatalogEntry,
  type CatalogPage,
  type CatalogPayload,
  type Definition,
  type Descriptor,
  type ZenDiagnostic,
} from "./api";
import { KeyCombinationPicker } from "./key-combination-picker";
import { PathField } from "./path-field";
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
type StepId = "event" | "instance" | "extraction" | "review";

const blankDraft = (): DefinitionDraftModel => ({
  name: "",
  description: "",
  enabled: false,
  descriptorIds: [],
  valueExpression: "",
  filterExpression: "",
  valueType: "numeric",
  granularitySeconds: "30",
  labels: [],
  timestampSource: { kind: "wallClock" },
});

function fromDefinition(definition: Definition): DefinitionDraftModel {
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
    descriptorIds: definition.descriptors.map(({ id }) => id),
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

function diagnosticText(items: readonly ZenDiagnostic[]): string | null {
  return items.length ? items.map(({ message }) => message).join(" ") : null;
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
  const [draft, setDraft] = useState<DefinitionDraftModel>(() => definition ? fromDefinition(definition) : blankDraft());
  const [current, setCurrent] = useState<StepId>("event");
  const [sampleDescriptorId, setSampleDescriptorId] = useState(definition?.descriptors.find(({ enabled }) => enabled)?.id ?? definition?.descriptors[0]?.id ?? "");
  const [catalog, setCatalog] = useState<CatalogPage>({ entries: [], facets: [], limit: 200, truncated: false });
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogLoaded, setCatalogLoaded] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [catalogFilters, setCatalogFilters] = useState<Record<string, string[]>>({});
  const [selectedKeyHash, setSelectedKeyHash] = useState<string | null>(null);
  const [source, setSource] = useState<"stored" | "pasted">("stored");
  const [eventJson, setEventJson] = useState("");
  const [payloadLoading, setPayloadLoading] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [validatedDiagnostics, setValidatedDiagnostics] = useState<ZenDiagnostic[]>([]);
  const [validatedZenState, setValidatedZenState] = useState<"valid" | "invalid">("invalid");
  const [validatedInput, setValidatedInput] = useState("");
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [previewInput, setPreviewInput] = useState("");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(initialSuggestionId ? "Opening suggestion as an editable draft…" : null);
  const [suggestionId, setSuggestionId] = useState<string | null>(initialSuggestionId ?? null);
  const validationSequence = useRef(new RequestSequence());
  const previewSequence = useRef(new RequestSequence());
  const catalogSequence = useRef(new RequestSequence());

  const parsedPayload = useMemo(() => payloadPaths(eventJson), [eventJson]);
  const structuralErrors = useMemo(() => validateDefinitionDraft(draft), [draft]);
  const validationInput = `${draft.valueExpression}\u0000${draft.filterExpression}`;
  const validationCurrent = validatedInput === validationInput;
  const diagnostics = validationCurrent ? validatedDiagnostics : [];
  const zenState = !draft.valueExpression.trim()
    ? "invalid"
    : validationCurrent
      ? validatedZenState
      : "checking";
  const valueDiagnostics = diagnostics.filter(({ section }) => section === "value");
  const filterDiagnostics = diagnostics.filter(({ section }) => section === "filter");
  const sourceKey = previewSourceKey(definitionPayload(draft), source, eventJson, selectedKeyHash);
  const shownPreview = previewInput === sourceKey ? preview : null;

  useEffect(() => {
    if (!initialSuggestionId || definition) return;
    const controller = new AbortController();
    void api<{ suggestions: SuggestionView[] }>("/api/control/suggestions", { signal: controller.signal })
      .then(({ suggestions }) => {
        if (controller.signal.aborted) return;
        const suggestion = suggestions.find(({ id }) => id === initialSuggestionId);
        const suggested = suggestion ? definitionDraftFromSuggestion(suggestion) : null;
        if (!suggested) throw new Error("That metric suggestion is no longer available as an editable draft.");
        setDraft(suggested.draft);
        setSampleDescriptorId(suggested.draft.descriptorIds[0] ?? "");
        setSuggestionId(suggested.suggestionId);
        setMessage("Suggestion opened as an editable draft. Nothing has been applied.");
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setMessage(cause instanceof Error ? cause.message : "Could not open suggestion.");
      });
    return () => controller.abort();
  }, [definition, initialSuggestionId]);

  useEffect(() => {
    previewSequence.current.begin();
  }, [draft, eventJson, selectedKeyHash, source]);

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
      setCatalogFilters({});
      setSelectedKeyHash(null);
      setEventJson("");
      setCatalogError(null);
      setCatalogLoaded(false);
      if (!sampleDescriptorId || !canReadSamples) {
        setSource("pasted");
        setCatalogLoaded(true);
        return;
      }

      setCatalogLoading(true);
      const base = catalogBase({ kind: "descriptor", descriptorId: sampleDescriptorId });
      void api<CatalogPage>(`${base}?limit=200`, { signal: controller.signal })
        .then(async (page) => {
          if (controller.signal.aborted || !catalogSequence.current.isLatest(sequence)) return;
          setCatalog(page);
          setCatalogLoaded(true);
          const first = page.entries[0];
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
            setCatalogLoaded(true);
          }
        });
    }, 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [canReadSamples, sampleDescriptorId]);

  function chooseSampleDescriptor(id: string) {
    setSampleDescriptorId(id);
    if (id && !draft.descriptorIds.includes(id)) {
      setDraft((currentDraft) => ({ ...currentDraft, descriptorIds: [...currentDraft.descriptorIds, id] }));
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
    ? "Choose the descriptor whose retained traffic will ground this definition."
    : structuralErrors.name
      ? structuralErrors.name
      : structuralErrors.descriptorIds ?? null;
  const instanceBlocked = catalogLoading || payloadLoading
    ? "Wait for the retained event instance to load."
    : !eventJson
      ? "Choose a retained key combination or paste a fallback event."
      : parsedPayload.error;
  const extractionBlocked = Object.keys(structuralErrors).length
    ? "Resolve the highlighted definition fields."
    : zenState === "checking"
      ? "Zen expressions are still being checked."
      : zenState !== "valid" || diagnostics.length
        ? "Resolve the Zen expression errors."
        : null;
  const reviewBlocked = !shownPreview
    ? "Run extraction preview before saving."
    : shownPreview.failure || shownPreview.filter.outcome === "error"
      ? "Resolve the preview failure before saving."
      : null;
  const steps: WizardStep[] = [
    { id: "event", label: "Event", blocked: eventBlocked },
    { id: "instance", label: "Instance", blocked: instanceBlocked },
    { id: "extraction", label: "Extraction", blocked: extractionBlocked },
    { id: "review", label: "Review", blocked: reviewBlocked },
  ];
  const stepIndex = steps.findIndex(({ id }) => id === current);

  function goNext() {
    const next = steps[stepIndex + 1];
    if (!next || steps[stepIndex]?.blocked) return;
    setCurrent(next.id as StepId);
    if (next.id === "review") void runPreview();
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
            <WizardStepBody lede="Start with the descriptor the engine will use to schedule this extraction.">
              <Field label="Sample descriptor" htmlFor="sample-descriptor" hint="The next step loads this descriptor's distinct retained key combinations." error={!sampleDescriptorId ? eventBlocked : null}>
                <select id="sample-descriptor" className="select" value={sampleDescriptorId} onChange={(event) => chooseSampleDescriptor(event.target.value)}>
                  <option value="">Choose a descriptor</option>
                  {descriptors.filter(({ enabled }) => enabled).map((descriptor) => <option key={descriptor.id} value={descriptor.id}>{descriptor.name}</option>)}
                </select>
              </Field>
              <div className="form-cols">
                <Field label="Metric name" htmlFor="metric-name" error={errors.name ?? null}>
                  <input id="metric-name" className="input" value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} aria-invalid={Boolean(errors.name)} />
                </Field>
                <Field label="Value type" htmlFor="metric-value-type">
                  <select id="metric-value-type" className="select" value={draft.valueType} onChange={(event) => setDraft({ ...draft, valueType: event.target.value as "numeric" | "string" })}>
                    <option value="numeric">Numeric</option>
                    <option value="string">String</option>
                  </select>
                </Field>
              </div>
              <Field label="Description" htmlFor="metric-description" optional>
                <textarea id="metric-description" className="textarea" rows={2} value={draft.description} onChange={(event) => setDraft({ ...draft, description: event.target.value })} />
              </Field>
              <Disclosure label="Advanced: scheduling across descriptors">
                <div className="form-rows">
                  {descriptors.map((descriptor) => (
                    <label key={descriptor.id} className={descriptor.enabled ? "" : "faint"}>
                      <input
                        type="checkbox"
                        disabled={!descriptor.enabled}
                        checked={draft.descriptorIds.includes(descriptor.id)}
                        onChange={(event) => setDraft({
                          ...draft,
                          descriptorIds: event.target.checked
                            ? [...draft.descriptorIds, descriptor.id]
                            : draft.descriptorIds.filter((id) => id !== descriptor.id),
                        })}
                      />{" "}{descriptor.name}{descriptor.enabled ? "" : " (disabled)"}
                    </label>
                  ))}
                  {errors.descriptorIds ? <span className="error">{errors.descriptorIds}</span> : null}
                  <label><input type="checkbox" checked={draft.enabled} onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })} /> Enable immediately</label>
                </div>
              </Disclosure>
            </WizardStepBody>
          ) : null}

          {current === "instance" ? (
            <WizardStepBody full lede="Choose one observed key combination; every extraction field is evaluated against its retained payload.">
              {catalogError ? <Notice tone="danger">{catalogError}</Notice> : null}
              {catalogLoading ? <Notice>Loading retained key combinations…</Notice> : null}
              {source === "stored" && catalog.entries.length ? (
                <Split weight="wide-left">
                  <Pane title="Key combinations" aside={<Badge tone="info">{catalog.entries.length}</Badge>}>
                    <KeyCombinationPicker
                      facets={catalog.facets}
                      entries={catalog.entries}
                      selectedKeyHash={selectedKeyHash}
                      onSelect={(entry) => void selectCombination(entry)}
                      filters={catalogFilters}
                      onFilters={setCatalogFilters}
                      truncated={catalog.truncated}
                    />
                  </Pane>
                  <Pane title="Selected payload">
                    <PayloadView json={eventJson} label="Selected retained payload" />
                  </Pane>
                </Split>
              ) : catalogLoaded ? (
                <div className="form-rows">
                  <Notice tone="warn">No retained combination is available for this descriptor. Paste fallback is enabled until one arrives.</Notice>
                  <Field label="Fallback JSON event" htmlFor="fallback-event" hint="Setup fallback only; retained real traffic remains the source of truth." error={parsedPayload.error}>
                    <textarea id="fallback-event" className="textarea" rows={12} value={eventJson} onChange={(event) => { setSource("pasted"); setSelectedKeyHash(null); setEventJson(event.target.value); }} spellCheck={false} aria-invalid={Boolean(parsedPayload.error)} />
                  </Field>
                </div>
              ) : null}
              <Disclosure label="Payload privacy">
                <p><strong>Unredacted payload.</strong> Viewing requires descriptor sample access. Payloads may contain sensitive fields.</p>
              </Disclosure>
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
                placeholder="payload.amount"
                error={errors.valueExpression ?? diagnosticText(valueDiagnostics)}
                invalid={Boolean(errors.valueExpression || valueDiagnostics.length)}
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
                    error={errors.valueExpression ?? diagnosticText(valueDiagnostics)}
                    invalid={Boolean(errors.valueExpression || valueDiagnostics.length)}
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
                    error={diagnosticText(filterDiagnostics)}
                    invalid={Boolean(filterDiagnostics.length)}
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
            <WizardStepBody full lede="Review the exact extraction result and the payload that produced it before committing.">
              {definition && isBreakingDefinitionEdit(definition, draft) ? <Notice tone="warn"><strong>New metric version required.</strong> Existing history remains on v{definition.version}.</Notice> : null}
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
                      <dt>Descriptors</dt><dd>{draft.descriptorIds.join(", ") || "none"}</dd>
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
