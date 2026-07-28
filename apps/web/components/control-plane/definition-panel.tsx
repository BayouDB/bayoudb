"use client";

import { FormEvent, useEffect, useRef, useState } from "react";

import { definitionPayload, GRANULARITY_PRESETS, granularityPreset, isBreakingDefinitionEdit, moveItem, validateDefinitionDraft, type DefinitionDraftModel } from "@/lib/ui/authoring-model";
import { RequestSequence } from "@/lib/ui/request-sequence";
import { previewSourceKey } from "@/lib/ui/sampling-model";
import type { DefinitionSuggestionDraft } from "@/lib/ui/suggestion-model";
import { api, samplePayload, type Definition, type DefinitionActivity, type Descriptor, type EventSample, type PreviewResult, type SamplePage, type ZenDiagnostic } from "./types";

const ACTIVITY_POLL_MS = 1_000;

function CollectionActivity({ metricId }: { metricId: string }) {
  const [activity, setActivity] = useState<DefinitionActivity | null>(null);

  useEffect(() => {
    let active = true;
    let timer: number | undefined;

    const poll = async () => {
      if (!active || document.visibilityState !== "visible") return;
      try {
        const result = await api<DefinitionActivity>(`/api/control/definitions/${metricId}/activity`);
        if (active) setActivity(result);
      } catch {
        // Keep the last visible state; the shared refresh notice owns session errors.
      }
      if (active && document.visibilityState === "visible") {
        timer = window.setTimeout(() => void poll(), ACTIVITY_POLL_MS);
      }
    };
    const visibilityChanged = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      timer = undefined;
      if (document.visibilityState === "visible") void poll();
    };

    document.addEventListener("visibilitychange", visibilityChanged);
    if (document.visibilityState === "visible") void poll();
    return () => {
      active = false;
      if (timer !== undefined) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", visibilityChanged);
    };
  }, [metricId]);

  const received = activity?.hasRows === true;
  return <p
    className={`collection-activity status ${received ? "active" : "inactive"}`}
    aria-live="polite"
    title={activity?.latestBucket ? `Latest bucket ${activity.latestBucket}; ${activity.rowCount} stored rows` : undefined}
  >{received ? "Data received" : "Awaiting data"}</p>;
}

const blankDraft = (): DefinitionDraftModel => ({
  name: "", description: "", enabled: false, descriptorIds: [], valueExpression: "", filterExpression: "",
  valueType: "numeric", granularitySeconds: "30", labels: [], timestampSource: { kind: "wallClock" },
});

function fromDefinition(definition: Definition): DefinitionDraftModel {
  const encoding = definition.timestampEncoding === "epoch_seconds" ? "epochSeconds" : definition.timestampEncoding === "epoch_millis" ? "epochMillis" : "iso8601";
  const onFailure = definition.timestampFailurePolicy === "reject_output" ? "rejectOutput" : "wallClockFallback";
  return {
    name: definition.name, description: definition.description ?? "", enabled: definition.enabled,
    descriptorIds: definition.descriptors.map(({ id }) => id), valueExpression: definition.valueExpression,
    filterExpression: definition.filterExpression ?? "", valueType: definition.valueType,
    granularitySeconds: String(definition.granularitySeconds), labels: structuredClone(definition.labels),
    timestampSource: definition.timestampSource === "field" ? { kind: "field", path: definition.timestampPath ?? "", encoding, onFailure } : { kind: "wallClock" },
  };
}

function Diagnostic({ item, source }: { item: ZenDiagnostic; source: string }) {
  const excerpt = source.slice(item.start, Math.max(item.end, item.start + 1));
  return <small className="field-error zen-diagnostic"><strong>{item.message}</strong><span>{excerpt ? <> at <mark>{excerpt}</mark></> : null} · characters {item.start}–{item.end}</span></small>;
}

export function DefinitionPanel({ definitions, descriptors, canReadSamples, suggestionDraft, onChanged, onSuggestionChanged }: { definitions: Definition[]; descriptors: Descriptor[]; canReadSamples: boolean; suggestionDraft: DefinitionSuggestionDraft | null; onChanged: () => Promise<boolean>; onSuggestionChanged: () => void }) {
  const [selected, setSelected] = useState<Definition | null>(null);
  const [draft, setDraft] = useState<DefinitionDraftModel>(() => suggestionDraft ? structuredClone(suggestionDraft.draft) : blankDraft());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [diagnostics, setDiagnostics] = useState<ZenDiagnostic[]>([]);
  const [zenState, setZenState] = useState<"checking" | "valid" | "invalid">(suggestionDraft ? "checking" : "invalid");
  const [eventJson, setEventJson] = useState("{\n  \"payload\": { \"amount\": 42.5 }\n}");
  const [previewSource, setPreviewSource] = useState<"stored" | "pasted">("stored");
  const [sampleDescriptorId, setSampleDescriptorId] = useState(suggestionDraft?.draft.descriptorIds[0] ?? "");
  const [samples, setSamples] = useState<EventSample[]>([]);
  const [selectedSampleId, setSelectedSampleId] = useState<string | null>(null);
  const [sampleCursor, setSampleCursor] = useState<string | null>(null);
  const [sampleLoading, setSampleLoading] = useState(false);
  const [sampleReload, setSampleReload] = useState(0);
  const [sampleError, setSampleError] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [previewInput, setPreviewInput] = useState("");
  const [message, setMessage] = useState<string | null>(suggestionDraft ? "Suggestion opened as an editable draft. Nothing has been applied." : null);
  const [pending, setPending] = useState(false);
  const [suggestionId, setSuggestionId] = useState<string | null>(suggestionDraft?.suggestionId ?? null);
  const validationSequence = useRef(new RequestSequence());
  const previewSequence = useRef(new RequestSequence());
  const activeSampleDescriptorId = sampleDescriptorId || descriptors[0]?.id || "";

  useEffect(() => {
    previewSequence.current.begin();
  }, [draft, eventJson, previewSource, selectedSampleId]);

  useEffect(() => {
    if (!canReadSamples || previewSource !== "stored" || !activeSampleDescriptorId) return;
    const controller = new AbortController();
    void api<SamplePage>(`/api/control/descriptors/${activeSampleDescriptorId}/samples`, { signal: controller.signal })
      .then((page) => {
        if (controller.signal.aborted) return;
        setSamples(page.samples); setSampleCursor(page.nextCursor);
        setSampleError(page.oversizedSample ? `Sample ${page.oversizedSample.sampleId} is too large to display (${page.oversizedSample.encodedBytes} encoded bytes). Pagination cannot pass it; reduce the retained sample size at the producer.` : null);
        const first = page.samples[0];
        setSelectedSampleId(first?.sampleId ?? null);
        if (first) setEventJson(samplePayload(first));
      })
      .catch((error) => { if (!controller.signal.aborted) setSampleError(error instanceof Error ? error.message : "Could not load samples."); })
      .finally(() => { if (!controller.signal.aborted) setSampleLoading(false); });
    return () => controller.abort();
  }, [activeSampleDescriptorId, canReadSamples, previewSource, sampleReload]);

  useEffect(() => {
    const sequence = validationSequence.current.begin();
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const result = await api<{ diagnostics: ZenDiagnostic[] }>("/api/control/definitions/validate", {
          method: "POST", signal: controller.signal,
          body: JSON.stringify({ valueExpression: draft.valueExpression, filterExpression: draft.filterExpression }),
        });
        if (!validationSequence.current.isLatest(sequence)) return;
        setDiagnostics(result.diagnostics); setZenState(result.diagnostics.length ? "invalid" : "valid");
      } catch (error) {
        if (controller.signal.aborted || !validationSequence.current.isLatest(sequence)) return;
        setDiagnostics([]); setZenState("invalid"); setMessage(error instanceof Error ? error.message : "Zen validation failed.");
      }
    }, 300);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [draft.valueExpression, draft.filterExpression]);

  function edit(definition: Definition) { validationSequence.current.begin(); setSuggestionId(null); setSelected(definition); setDraft(fromDefinition(definition)); setErrors({}); setPreview(null); setZenState("checking"); setMessage(null); }
  function newDraft() { validationSequence.current.begin(); setSuggestionId(null); setSelected(null); setDraft(blankDraft()); setErrors({}); setPreview(null); setZenState("invalid"); setMessage(null); }

  async function save(event: FormEvent) {
    event.preventDefault();
    const next = validateDefinitionDraft(draft); setErrors(next);
    if (Object.keys(next).length || zenState !== "valid" || diagnostics.length) { setMessage("Resolve structural and Zen expression errors before saving."); return; }
    const breaking = selected ? isBreakingDefinitionEdit(selected, draft) : false;
    if (breaking && !window.confirm("This edit changes metric identity. Save it as a new metric version and preserve the old history?")) return;
    setPending(true); setMessage(null);
    try {
      const result = selected
        ? await api<{ value: { breaking: boolean; version: number; metricId: string }; suggestionTransition?: "accepted" | "unchanged" }>(`/api/control/definitions/${selected.id}`, { method: "PATCH", body: JSON.stringify({ ...definitionPayload(draft), revision: selected.revision }) })
        : await api<{ value: { breaking: boolean; version: number; metricId: string }; suggestionTransition?: "accepted" | "unchanged" }>("/api/control/definitions", { method: "POST", body: JSON.stringify({ ...definitionPayload(draft), ...(suggestionId ? { suggestionId } : {}) }) });
      setMessage(result.value.breaking ? `Saved as metric version v${result.value.version} (${result.value.metricId}). Historical identity was preserved.` : suggestionId && result.suggestionTransition === "accepted" ? `Definition saved as v${result.value.version}; suggestion accepted.` : suggestionId ? `Definition saved as v${result.value.version}, but the suggestion status was unchanged.` : `Definition saved as v${result.value.version}.`);
      setSuggestionId(null); setSelected(null); setDraft(blankDraft()); setPreview(null); await onChanged(); onSuggestionChanged();
    } catch (error) { setMessage(error instanceof Error ? error.message : "Could not save definition."); }
    finally { setPending(false); }
  }

  async function runPreview() {
    const next = validateDefinitionDraft(draft); setErrors(next);
    if (Object.keys(next).length || zenState !== "valid") { setMessage("Resolve draft errors before previewing."); return; }
    if (previewSource === "stored" && !selectedSampleId) { setMessage("Select a retained sample before previewing."); return; }
    setPending(true); setMessage(null);
    const sequence = previewSequence.current.begin();
    const body = JSON.stringify({ draft: definitionPayload(draft), eventJson });
    const input = previewSourceKey(definitionPayload(draft), previewSource, eventJson, selectedSampleId);
    try {
      const result = await api<PreviewResult>("/api/control/definitions/preview", { method: "POST", body });
      if (previewSequence.current.isLatest(sequence)) { setPreview(result); setPreviewInput(input); }
    }
    catch (error) { setMessage(error instanceof Error ? error.message : "Preview failed."); }
    finally { setPending(false); }
  }

  async function toggle(definition: Definition) {
    setPending(true); setMessage(null);
    try { await api(`/api/control/definitions/${definition.id}/enabled`, { method: "PATCH", body: JSON.stringify({ enabled: !definition.enabled, revision: definition.revision }) }); setMessage(`Definition ${definition.enabled ? "disabled" : "enabled"}.`); await onChanged(); }
    catch (error) { setMessage(error instanceof Error ? error.message : "Could not update definition."); }
    finally { setPending(false); }
  }

  async function remove(definition: Definition) {
    if (!window.confirm(`Soft-delete “${definition.name}”? Collection stops, while versions and ClickHouse history are preserved. Phase 4 does not provide restore.`)) return;
    setPending(true); setMessage(null);
    try { await api(`/api/control/definitions/${definition.id}?revision=${definition.revision}`, { method: "DELETE" }); setMessage("Definition soft-deleted; versions, associations, and historical data were preserved."); setSelected(null); await onChanged(); }
    catch (error) { setMessage(error instanceof Error ? error.message : "Could not delete definition."); }
    finally { setPending(false); }
  }

  const valueDiagnostics = diagnostics.filter(({ section }) => section === "value");
  const filterDiagnostics = diagnostics.filter(({ section }) => section === "filter");
  const structurallyInvalid = Object.keys(validateDefinitionDraft(draft)).length > 0;
  const shownPreview = previewInput === previewSourceKey(definitionPayload(draft), previewSource, eventJson, selectedSampleId) ? preview : null;

  function selectSample(sampleId: string) {
    const sample = samples.find((item) => item.sampleId === sampleId);
    setSelectedSampleId(sample?.sampleId ?? null);
    if (sample) setEventJson(samplePayload(sample));
  }

  async function loadMoreSamples() {
    if (!sampleCursor || !activeSampleDescriptorId) return;
    setSampleLoading(true); setSampleError(null);
    try {
      const page = await api<SamplePage>(`/api/control/descriptors/${activeSampleDescriptorId}/samples?cursor=${encodeURIComponent(sampleCursor)}`);
      setSamples((current) => [...current, ...page.samples]); setSampleCursor(page.nextCursor);
      if (page.oversizedSample) setSampleError(`Sample ${page.oversizedSample.sampleId} is too large to display (${page.oversizedSample.encodedBytes} encoded bytes). Pagination cannot pass it; reduce the retained sample size at the producer.`);
    } catch (error) { setSampleError(error instanceof Error ? error.message : "Could not load more samples."); }
    finally { setSampleLoading(false); }
  }

  return <section className="workspace" aria-labelledby="definitions-heading">
    <div className="section-heading"><div><p className="eyebrow">Extraction</p><h2 id="definitions-heading">Metric definitions</h2></div><span className="count">{definitions.length}</span></div>
    <p className="lede">Author and preview the exact Zen extraction contract. Breaking fields create a new metric version; filters and coarser buckets retain identity.</p>
    {message ? <p className="notice" role="status">{message}</p> : null}
    <div className="split">
      <div className="card-list">{definitions.length === 0 ? <p className="empty">No definitions yet.</p> : definitions.map((definition) => <article className="card" key={definition.metricId}>
        <div className="card-title"><div><h3>{definition.name}</h3><span className={`status ${definition.schedulingStatus === "scheduled" ? "active" : definition.schedulingStatus === "disabled" ? "inactive" : "warning"}`}>{definition.schedulingStatus}</span><CollectionActivity metricId={definition.metricId} /></div><div className="actions"><button className="secondary" onClick={() => edit(definition)}>Edit</button><button className="secondary" disabled={pending} onClick={() => void toggle(definition)}>{definition.enabled ? "Disable" : "Enable"}</button></div></div>
        {definition.schedulingStatus === "unscheduled" ? <p className="danger" role="alert"><strong>Unscheduled.</strong> This enabled legacy definition has no active descriptor and cannot receive events.</p> : null}
        <dl className="metadata"><div><dt>Version</dt><dd>v{definition.version}</dd></div><div><dt>Value</dt><dd>{definition.valueType}</dd></div><div><dt>Bucket</dt><dd>{definition.granularitySeconds}s · {granularityPreset(String(definition.granularitySeconds))}</dd></div><div><dt>Metric ID</dt><dd><code>{definition.metricId}</code></dd></div></dl>
        <p className="expression"><span>Value</span><code>{definition.valueExpression}</code></p>{definition.filterExpression ? <p className="expression"><span>Filter</span><code>{definition.filterExpression}</code></p> : null}
        <p className="muted">Descriptors: {definition.descriptors.map(({ name }) => name).join(", ") || "none"}</p>
        <div className="danger-zone"><button disabled={pending} onClick={() => void remove(definition)}>Soft-delete…</button><small>Hidden from lists and snapshots; no Phase 4 restore.</small></div>
      </article>)}</div>
      <form className="editor" onSubmit={(event) => void save(event)} noValidate>
        <div className="editor-heading"><h3>{selected ? `Edit definition · v${selected.version}` : suggestionId ? "Suggested definition draft" : "New definition"}</h3>{selected || suggestionId ? <button type="button" className="text-button" onClick={newDraft}>Start new</button> : null}</div>
        {suggestionId ? <p className="draft-disclosure" role="note"><strong>Editable draft.</strong> The model supplied paths, not executable filters. Review and preview against a retained real sample; acceptance occurs only after Create definition succeeds.</p> : null}
        <div className="form-grid"><div><label htmlFor="definition-name">Name</label><input id="definition-name" value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} aria-invalid={Boolean(errors.name)} />{errors.name ? <small className="field-error">{errors.name}</small> : null}</div><div><label htmlFor="value-type">Value type</label><select id="value-type" value={draft.valueType} onChange={(event) => setDraft({ ...draft, valueType: event.target.value as "numeric" | "string" })}><option value="numeric">Numeric</option><option value="string">String</option></select></div></div>
        <label htmlFor="definition-description">Description <span className="optional">optional</span></label><textarea id="definition-description" value={draft.description} onChange={(event) => setDraft({ ...draft, description: event.target.value })} rows={2} />
        <fieldset><legend>Scheduling</legend><div className="checkbox-list">{descriptors.map((descriptor) => <label key={descriptor.id} className={descriptor.enabled ? "" : "muted"}><input type="checkbox" disabled={!descriptor.enabled} checked={draft.descriptorIds.includes(descriptor.id)} onChange={(event) => setDraft({ ...draft, descriptorIds: event.target.checked ? [...draft.descriptorIds, descriptor.id] : draft.descriptorIds.filter((id) => id !== descriptor.id) })} />{descriptor.name}{descriptor.enabled ? "" : " (disabled)"}</label>)}</div>{errors.descriptorIds ? <small className="field-error">{errors.descriptorIds}</small> : null}<label className="inline-check"><input type="checkbox" checked={draft.enabled} onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })} />Enable immediately</label></fieldset>
        <label htmlFor="value-expression">Value expression <span className={`zen-state ${zenState}`}>{zenState}</span></label><textarea className="code-input" id="value-expression" value={draft.valueExpression} onChange={(event) => { validationSequence.current.begin(); setDraft({ ...draft, valueExpression: event.target.value }); setZenState("checking"); setPreview(null); }} rows={3} spellCheck={false} aria-invalid={Boolean(errors.valueExpression || valueDiagnostics.length)} />{errors.valueExpression ? <small className="field-error">{errors.valueExpression}</small> : null}{valueDiagnostics.map((item) => <Diagnostic key={`${item.code}:${item.start}`} item={item} source={draft.valueExpression} />)}
        <label htmlFor="filter-expression">Filter expression <span className="optional">optional</span></label><textarea className="code-input" id="filter-expression" value={draft.filterExpression} onChange={(event) => { validationSequence.current.begin(); setDraft({ ...draft, filterExpression: event.target.value }); setZenState("checking"); setPreview(null); }} rows={2} spellCheck={false} aria-invalid={Boolean(filterDiagnostics.length)} />{filterDiagnostics.map((item) => <Diagnostic key={`${item.code}:${item.start}`} item={item} source={draft.filterExpression} />)}
        <fieldset><legend>Granularity</legend><div className="preset-grid">{GRANULARITY_PRESETS.map((preset) => <button type="button" aria-pressed={draft.granularitySeconds === String(preset.seconds)} className={draft.granularitySeconds === String(preset.seconds) ? "selected" : ""} key={preset.name} onClick={() => setDraft({ ...draft, granularitySeconds: String(preset.seconds) })}><strong>{preset.name}</strong><span>{preset.seconds}s</span></button>)}</div><label htmlFor="custom-granularity">Custom seconds</label><input id="custom-granularity" inputMode="numeric" value={draft.granularitySeconds} onChange={(event) => setDraft({ ...draft, granularitySeconds: event.target.value })} aria-invalid={Boolean(errors.granularitySeconds)} />{errors.granularitySeconds ? <small className="field-error">{errors.granularitySeconds}</small> : null}</fieldset>
        <fieldset><legend>Ordered labels</legend>{draft.labels.map((label, index) => <div className="label-row" key={index}><input aria-label={`Label ${index + 1} output name`} placeholder="region" value={label.name} onChange={(event) => setDraft({ ...draft, labels: draft.labels.map((item, itemIndex) => itemIndex === index ? { ...item, name: event.target.value } : item) })} /><input aria-label={`Label ${index + 1} event path`} placeholder="context.region" value={label.path} onChange={(event) => setDraft({ ...draft, labels: draft.labels.map((item, itemIndex) => itemIndex === index ? { ...item, path: event.target.value } : item) })} /><div className="row-actions"><button type="button" aria-label={`Move label ${index + 1} up`} disabled={index === 0} onClick={() => setDraft({ ...draft, labels: moveItem(draft.labels, index, index - 1) })}>↑</button><button type="button" aria-label={`Move label ${index + 1} down`} disabled={index === draft.labels.length - 1} onClick={() => setDraft({ ...draft, labels: moveItem(draft.labels, index, index + 1) })}>↓</button><button type="button" aria-label={`Remove label ${index + 1}`} onClick={() => setDraft({ ...draft, labels: draft.labels.filter((_, itemIndex) => itemIndex !== index) })}>×</button></div>{errors[`labels.${index}.name`] ? <small className="field-error">{errors[`labels.${index}.name`]}</small> : null}{errors[`labels.${index}.path`] ? <small className="field-error">{errors[`labels.${index}.path`]}</small> : null}</div>)}<button type="button" className="secondary add-row" onClick={() => setDraft({ ...draft, labels: [...draft.labels, { name: "", path: "" }] })}>Add label</button></fieldset>
        <fieldset><legend>Timestamp</legend><div className="segmented"><button type="button" aria-pressed={draft.timestampSource.kind === "wallClock"} className={draft.timestampSource.kind === "wallClock" ? "selected" : ""} onClick={() => setDraft({ ...draft, timestampSource: { kind: "wallClock" } })}>Arrival time</button><button type="button" aria-pressed={draft.timestampSource.kind === "field"} className={draft.timestampSource.kind === "field" ? "selected" : ""} onClick={() => setDraft({ ...draft, timestampSource: { kind: "field", path: "", encoding: "iso8601", onFailure: "wallClockFallback" } })}>Event field</button></div>{draft.timestampSource.kind === "field" ? <div className="form-grid three"><div><label htmlFor="timestamp-path">Event path</label><input id="timestamp-path" value={draft.timestampSource.path} onChange={(event) => draft.timestampSource.kind === "field" && setDraft({ ...draft, timestampSource: { ...draft.timestampSource, path: event.target.value } })} />{errors["timestampSource.path"] ? <small className="field-error">{errors["timestampSource.path"]}</small> : null}</div><div><label htmlFor="timestamp-encoding">Encoding</label><select id="timestamp-encoding" value={draft.timestampSource.encoding} onChange={(event) => draft.timestampSource.kind === "field" && setDraft({ ...draft, timestampSource: { ...draft.timestampSource, encoding: event.target.value as "epochSeconds" | "epochMillis" | "iso8601" } })}><option value="iso8601">ISO 8601</option><option value="epochSeconds">Epoch seconds</option><option value="epochMillis">Epoch millis</option></select></div><div><label htmlFor="timestamp-failure">On failure</label><select id="timestamp-failure" value={draft.timestampSource.onFailure} onChange={(event) => draft.timestampSource.kind === "field" && setDraft({ ...draft, timestampSource: { ...draft.timestampSource, onFailure: event.target.value as "wallClockFallback" | "rejectOutput" } })}><option value="wallClockFallback">Use arrival time</option><option value="rejectOutput">Reject output</option></select></div></div> : null}</fieldset>
        <fieldset className="preview"><legend>Extraction preview</legend>
          <div className="segmented"><button type="button" aria-pressed={previewSource === "stored"} className={previewSource === "stored" ? "selected" : ""} disabled={!canReadSamples} onClick={() => setPreviewSource("stored")}>Retained real sample</button><button type="button" aria-pressed={previewSource === "pasted"} className={previewSource === "pasted" ? "selected" : ""} onClick={() => setPreviewSource("pasted")}>Paste fallback</button></div>
          {previewSource === "stored" ? <div className="stored-sample-picker">
            <p className="privacy-inline"><strong>Unredacted payload.</strong> Viewing requires descriptor sample access. Payloads may contain sensitive fields.</p>
            <label htmlFor="sample-descriptor">Descriptor</label><select id="sample-descriptor" value={activeSampleDescriptorId} onChange={(event) => { setSampleLoading(true); setSampleError(null); setSampleDescriptorId(event.target.value); setSamples([]); setSelectedSampleId(null); setEventJson(""); }}><option value="">Choose a descriptor</option>{descriptors.map((descriptor) => <option key={descriptor.id} value={descriptor.id}>{descriptor.name}</option>)}</select>
            <label htmlFor="retained-sample">Retained sample</label><select id="retained-sample" value={selectedSampleId ?? ""} disabled={sampleLoading || !samples.length} onChange={(event) => selectSample(event.target.value)}><option value="">{sampleLoading ? "Loading samples…" : samples.length ? "Choose a sample" : "No retained samples"}</option>{samples.map((sample) => <option key={sample.sampleId} value={sample.sampleId}>{new Date(sample.sampledAt).toLocaleString()} · expires {new Date(sample.expiresAt).toLocaleString()}</option>)}</select>
            <div className="sample-picker-actions"><button type="button" className="text-button" disabled={sampleLoading || !activeSampleDescriptorId} onClick={() => { setSampleLoading(true); setSampleError(null); setSampleReload((value) => value + 1); }}>Refresh samples</button>{sampleCursor ? <button type="button" className="text-button" disabled={sampleLoading} onClick={() => void loadMoreSamples()}>Load older samples</button> : null}</div>
            {sampleError ? <small className="field-error">{sampleError}</small> : null}
            {selectedSampleId ? <details className="sample-payload"><summary>Inspect selected full payload</summary><pre>{eventJson}</pre></details> : null}
          </div> : <><p className="muted">Fallback for setup before a real sample is retained.</p><label htmlFor="preview-json">JSON event</label><textarea id="preview-json" className="code-input" rows={7} value={eventJson} onChange={(event) => { setSelectedSampleId(null); setEventJson(event.target.value); }} spellCheck={false} /></>}
          <button type="button" className="secondary" disabled={pending || zenState !== "valid" || (previewSource === "stored" && !selectedSampleId)} onClick={() => void runPreview()}>Run extraction preview</button>{shownPreview ? <div className={`preview-result ${shownPreview.failure ? "failed" : "passed"}`} role="status"><p><strong>Filter:</strong> {shownPreview.filter.outcome}</p>{shownPreview.extraction ? <><p><strong>Value:</strong> <code>{shownPreview.extraction.value.value}</code> ({shownPreview.extraction.value.type})</p><p><strong>Labels:</strong> {shownPreview.extraction.labels.length ? shownPreview.extraction.labels.map(({ name, value }) => `${name}=${value}`).join(", ") : "none"}</p><p><strong>Timestamp:</strong> {shownPreview.extraction.timestamp.resolvedUnixSeconds} via {shownPreview.extraction.timestamp.source}</p><p><strong>Bucket:</strong> {shownPreview.extraction.timestamp.bucketUnixSeconds} ({shownPreview.extraction.timestamp.granularitySeconds}s)</p></> : null}{shownPreview.failure ? <p className="danger"><strong>{shownPreview.failure.code}:</strong> {shownPreview.failure.message}</p> : null}</div> : null}</fieldset>
        <div className="sr-only" aria-live="polite">{diagnostics.length ? `${diagnostics.length} Zen expression ${diagnostics.length === 1 ? "error" : "errors"}.` : zenState === "valid" ? "Zen expressions valid." : ""}</div>
        {selected && isBreakingDefinitionEdit(selected, draft) ? <p className="breaking-warning" role="note"><strong>New metric version required.</strong> This draft changes a breaking identity field. Existing history remains on v{selected.version}.</p> : null}
        <div className="save-gate"><button className="primary" type="submit" disabled={pending || structurallyInvalid || zenState !== "valid"}>{pending ? "Saving…" : selected ? "Save definition" : "Create definition"}</button><span className={`validation-summary ${zenState}`}>Zen: {zenState}</span></div>
      </form>
    </div>
  </section>;
}
