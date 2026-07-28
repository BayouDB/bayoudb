"use client";

import { FormEvent, useState } from "react";

import type { DescriptorSelector, TaggedScalar } from "@/lib/db/metadata-types";
import { emptyTaggedScalar, moveItem, validateDescriptorDraft, type DescriptorDraft } from "@/lib/ui/authoring-model";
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

export function DescriptorPanel({ descriptors, onChanged }: { descriptors: Descriptor[]; onChanged: () => Promise<boolean> }) {
  const [editing, setEditing] = useState<Descriptor | null>(null);
  const [draft, setDraft] = useState<DescriptorDraft>({ name: "", selectors: [blankSelector()] });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  function updateSelector(index: number, selector: DescriptorSelector) {
    setDraft((current) => ({ ...current, selectors: current.selectors.map((item, itemIndex) => itemIndex === index ? selector : item) }));
  }

  function beginEdit(descriptor: Descriptor) {
    setEditing(descriptor);
    setDraft({ name: descriptor.name, selectors: structuredClone(descriptor.selectors) });
    setErrors({}); setMessage(null);
  }

  function reset() {
    setEditing(null); setDraft({ name: "", selectors: [blankSelector()] }); setErrors({});
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const nextErrors = validateDescriptorDraft(draft);
    setErrors(nextErrors); setMessage(null);
    if (Object.keys(nextErrors).length) return;
    setPending(true);
    try {
      await api(editing ? `/api/control/descriptors/${editing.id}` : "/api/control/descriptors", {
        method: editing ? "PATCH" : "POST",
        body: JSON.stringify({ ...draft, ...(editing ? { revision: editing.revision } : {}) }),
      });
      setMessage(editing ? "Descriptor updated." : "Descriptor created.");
      reset();
      await onChanged();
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
            </article>
          ))}
        </div>
        <form className="editor" onSubmit={submit} noValidate>
          <div className="editor-heading"><h3>{editing ? `Edit ${editing.name}` : "New descriptor"}</h3>{editing ? <button type="button" className="text-button" onClick={reset}>Cancel</button> : null}</div>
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
