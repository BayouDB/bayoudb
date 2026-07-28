"use client";

import { FormEvent, useState } from "react";

import type { DescriptorSelector, TaggedScalar } from "@/lib/db/metadata-types";
import { emptyTaggedScalar, moveItem, validateDescriptorDraft, type DescriptorDraft } from "@/lib/ui/authoring-model";
import { validateSampleTtlHours } from "@/lib/ui/sampling-model";
import type { DescriptorSuggestionDraft } from "@/lib/ui/suggestion-model";
import { AiConsentControl } from "./ai-consent-control";
import { api, type Descriptor } from "./types";

const blankSelector = (): DescriptorSelector => ({ path: "", expected: { type: "string", value: "" } });

function ScalarInput({ value, onChange }: { value: TaggedScalar; onChange: (value: TaggedScalar) => void }) {
  if (value.type === "null") return <span className="muted">Exact JSON null</span>;
  if (value.type === "boolean") return (
    <select aria-label="Expected boolean" value={String(value.value)} onChange={(event) => onChange({ type: "boolean", value: event.target.value === "true" })}>
      <option value="true">true</option><option value="false">false</option>
    </select>
  );
  return <input aria-label={`Expected ${value.type}`} value={value.value} onChange={(event) => onChange({ type: value.type, value: event.target.value })} placeholder={value.type === "number" ? "42.5" : "checkout"} />;
}

function DescriptorSamplingControls({ descriptor, canWrite, canReadSuggestions, canWriteAi, onChanged }: { descriptor: Descriptor; canWrite: boolean; canReadSuggestions: boolean; canWriteAi: boolean; onChanged: () => Promise<boolean> }) {
  const [enabled, setEnabled] = useState(descriptor.samplingEnabled);
  const [ttlHours, setTtlHours] = useState(String(descriptor.samplingTtlHours));
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const ttlError = validateSampleTtlHours(ttlHours);

  async function save() {
    if (ttlError) return;
    if (descriptor.samplingEnabled && !enabled && !window.confirm("Disable sampling? Future events will not be retained. Existing samples remain available until their original expiry.")) return;
    setPending(true); setMessage(null);
    try {
      await api(`/api/control/descriptors/${descriptor.id}/sampling`, {
        method: "PATCH",
        body: JSON.stringify({ enabled, ttlHours: Number(ttlHours), revision: descriptor.revision }),
      });
      setMessage(enabled ? "Sampling settings saved." : "Sampling disabled; retained rows were not purged.");
      await onChanged();
    } catch (error) { setMessage(error instanceof Error ? error.message : "Could not update sampling."); }
    finally { setPending(false); }
  }

  return <div className="sampling-controls">
    <div><strong>Raw event sampling</strong><span className={`status ${descriptor.samplingEnabled ? "active" : "inactive"}`}>{descriptor.samplingEnabled ? "On" : "Off"}</span></div>
    <p>Opt-in stores the full, unredacted event payload. It may contain credentials, personal data, or other sensitive fields.</p>
    {canWrite ? <>
      <label className="inline-check"><input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />Retain future matching events</label>
      <label htmlFor={`descriptor-sample-ttl-${descriptor.id}`}>Retention (hours)</label>
      <input id={`descriptor-sample-ttl-${descriptor.id}`} inputMode="numeric" value={ttlHours} onChange={(event) => setTtlHours(event.target.value)} aria-invalid={Boolean(ttlError)} />
      {ttlError ? <small className="field-error">{ttlError}</small> : null}
      <small>TTL changes apply only to rows sampled afterward. Disabling does not purge retained rows.</small>
      <button type="button" className="secondary" disabled={pending || Boolean(ttlError) || (enabled === descriptor.samplingEnabled && Number(ttlHours) === descriptor.samplingTtlHours)} onClick={() => void save()}>{pending ? "Saving…" : "Save sampling"}</button>
    </> : <small>Sampling settings are read-only for this session.</small>}
    {message ? <p className="notice" role="status">{message}</p> : null}
    <AiConsentControl scope={descriptor.id} scopeLabel={`descriptor “${descriptor.name}”`} samplingEnabled={descriptor.samplingEnabled} canRead={canReadSuggestions} canWrite={canWriteAi} />
  </div>;
}

export function DescriptorPanel({ descriptors, canWriteSampling, canReadSuggestions, canWriteAi, suggestionDraft, onChanged, onSuggestionChanged }: { descriptors: Descriptor[]; canWriteSampling: boolean; canReadSuggestions: boolean; canWriteAi: boolean; suggestionDraft: DescriptorSuggestionDraft | null; onChanged: () => Promise<boolean>; onSuggestionChanged: () => void }) {
  const [editing, setEditing] = useState<Descriptor | null>(null);
  const [draft, setDraft] = useState<DescriptorDraft>(() => suggestionDraft ? structuredClone(suggestionDraft.draft) : { name: "", selectors: [blankSelector()] });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<string | null>(suggestionDraft ? "Suggestion opened as an editable draft. Nothing has been applied." : null);
  const [pending, setPending] = useState(false);
  const [suggestionId, setSuggestionId] = useState<string | null>(suggestionDraft?.suggestionId ?? null);

  function updateSelector(index: number, selector: DescriptorSelector) {
    setDraft((current) => ({ ...current, selectors: current.selectors.map((item, itemIndex) => itemIndex === index ? selector : item) }));
  }

  function beginEdit(descriptor: Descriptor) {
    setSuggestionId(null);
    setEditing(descriptor);
    setDraft({ name: descriptor.name, selectors: structuredClone(descriptor.selectors) });
    setErrors({}); setMessage(null);
  }

  function reset() {
    setSuggestionId(null); setEditing(null); setDraft({ name: "", selectors: [blankSelector()] }); setErrors({});
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const nextErrors = validateDescriptorDraft(draft);
    setErrors(nextErrors); setMessage(null);
    if (Object.keys(nextErrors).length) return;
    setPending(true);
    try {
      const result = await api<{ suggestionTransition?: "accepted" | "unchanged" }>(editing ? `/api/control/descriptors/${editing.id}` : "/api/control/descriptors", {
        method: editing ? "PATCH" : "POST",
        body: JSON.stringify({ ...draft, ...(editing ? { revision: editing.revision } : {}), ...(suggestionId ? { suggestionId } : {}) }),
      });
      setMessage(editing ? "Descriptor updated." : suggestionId && result.suggestionTransition === "accepted" ? "Descriptor created and suggestion accepted." : suggestionId ? "Descriptor created, but the suggestion status was unchanged." : "Descriptor created.");
      reset();
      await onChanged();
      onSuggestionChanged();
    } catch (error) { setMessage(error instanceof Error ? error.message : "Could not save descriptor."); }
    finally { setPending(false); }
  }

  async function toggle(descriptor: Descriptor) {
    if (descriptor.enabled && descriptor.definitions.length && !window.confirm("Disable this descriptor? Enabled definitions must remain assigned to another active descriptor.")) return;
    setMessage(null); setPending(true);
    try {
      await api(`/api/control/descriptors/${descriptor.id}`, { method: "PATCH", body: JSON.stringify({ enabled: !descriptor.enabled, revision: descriptor.revision }) });
      setMessage(`Descriptor ${descriptor.enabled ? "disabled" : "enabled"}.`);
      await onChanged();
    } catch (error) { setMessage(error instanceof Error ? error.message : "Could not update descriptor."); }
    finally { setPending(false); }
  }

  return (
    <section className="workspace" aria-labelledby="descriptors-heading">
      <div className="section-heading"><div><p className="eyebrow">Routing</p><h2 id="descriptors-heading">Descriptors</h2></div><span className="count">{descriptors.length}</span></div>
      <p className="lede">Match exact typed values to schedule only relevant metric definitions. Selector order is preserved.</p>
      {message ? <p className="notice" role="status">{message}</p> : null}
      <div className="split">
        <div className="card-list" aria-label="Descriptors">
          {descriptors.length === 0 ? <p className="empty">No descriptors yet. Create the first routing rule.</p> : descriptors.map((descriptor) => (
            <article className="card" key={descriptor.id}>
              <div className="card-title"><div><h3>{descriptor.name}</h3><span className={`status ${descriptor.enabled ? "active" : "inactive"}`}>{descriptor.enabled ? "Active" : "Disabled"}</span></div><div className="actions"><button className="secondary" onClick={() => beginEdit(descriptor)}>Edit</button><button className="secondary" disabled={pending} onClick={() => void toggle(descriptor)}>{descriptor.enabled ? "Disable" : "Enable"}</button></div></div>
              <ol className="rule-list">{descriptor.selectors.map((selector, index) => <li key={`${selector.path}-${index}`}><code>{selector.path}</code><span>=</span><code>{selector.expected.type === "null" ? "null" : String(selector.expected.value)}</code><small>{selector.expected.type}</small></li>)}</ol>
              <div className="associations"><strong>Affected definitions</strong>{descriptor.definitions.length ? <ul>{descriptor.definitions.map((definition) => <li key={definition.id}>{definition.name}{definition.enabled ? "" : " (disabled)"}</li>)}</ul> : <p>None</p>}<small>Descriptors cannot be deleted. Reassign or disable associated definitions first.</small></div>
              <DescriptorSamplingControls key={`${descriptor.id}:${descriptor.revision}`} descriptor={descriptor} canWrite={canWriteSampling} canReadSuggestions={canReadSuggestions} canWriteAi={canWriteAi} onChanged={onChanged} />
            </article>
          ))}
        </div>
        <form className="editor" onSubmit={submit} noValidate>
          <div className="editor-heading"><h3>{editing ? `Edit ${editing.name}` : suggestionId ? "Suggested descriptor draft" : "New descriptor"}</h3>{editing || suggestionId ? <button type="button" className="text-button" onClick={reset}>Cancel</button> : null}</div>
          {suggestionId ? <p className="draft-disclosure" role="note"><strong>Editable draft.</strong> Review every selector. This suggestion is accepted only after Create descriptor succeeds.</p> : null}
          <label htmlFor="descriptor-name">Name</label><input id="descriptor-name" value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} aria-invalid={Boolean(errors.name)} aria-describedby={errors.name ? "descriptor-name-error" : undefined} />{errors.name ? <small className="field-error" id="descriptor-name-error">{errors.name}</small> : null}
          <fieldset><legend>Ordered selectors</legend>{draft.selectors.map((selector, index) => (
            <div className="repeat-row" key={index}>
              <span className="order">{index + 1}</span><div><label htmlFor={`selector-path-${index}`}>Event path</label><input id={`selector-path-${index}`} value={selector.path} onChange={(event) => updateSelector(index, { ...selector, path: event.target.value })} placeholder="event.name" aria-invalid={Boolean(errors[`selectors.${index}.path`])} />{errors[`selectors.${index}.path`] ? <small className="field-error">{errors[`selectors.${index}.path`]}</small> : null}</div>
              <div><label htmlFor={`selector-type-${index}`}>Type</label><select id={`selector-type-${index}`} value={selector.expected.type} onChange={(event) => updateSelector(index, { ...selector, expected: emptyTaggedScalar(event.target.value as TaggedScalar["type"]) })}><option value="string">String</option><option value="number">Number</option><option value="boolean">Boolean</option><option value="null">Null</option></select></div>
              <div><label>Expected value</label><ScalarInput value={selector.expected} onChange={(expected) => updateSelector(index, { ...selector, expected })} />{errors[`selectors.${index}.value`] ? <small className="field-error">{errors[`selectors.${index}.value`]}</small> : null}</div>
              <div className="row-actions"><button type="button" aria-label={`Move selector ${index + 1} up`} disabled={index === 0} onClick={() => setDraft({ ...draft, selectors: moveItem(draft.selectors, index, index - 1) })}>↑</button><button type="button" aria-label={`Move selector ${index + 1} down`} disabled={index === draft.selectors.length - 1} onClick={() => setDraft({ ...draft, selectors: moveItem(draft.selectors, index, index + 1) })}>↓</button><button type="button" aria-label={`Remove selector ${index + 1}`} disabled={draft.selectors.length === 1} onClick={() => setDraft({ ...draft, selectors: draft.selectors.filter((_, itemIndex) => itemIndex !== index) })}>×</button></div>
            </div>
          ))}<button type="button" className="secondary add-row" onClick={() => setDraft({ ...draft, selectors: [...draft.selectors, blankSelector()] })}>Add selector</button></fieldset>
          {errors.selectors ? <small className="field-error">{errors.selectors}</small> : null}
          <button className="primary" type="submit" disabled={pending}>{pending ? "Saving…" : editing ? "Save changes" : "Create descriptor"}</button>
        </form>
      </div>
    </section>
  );
}
