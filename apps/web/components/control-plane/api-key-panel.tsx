"use client";

import { FormEvent, useState } from "react";

import { api, type IngestionKey } from "./types";

type CreatedKeyResponse = { value: { id: string; name: string; keyPrefix: string; apiKey: string }; snapshotVersion: string };

export function ApiKeyPanel({ keys, onChanged }: { keys: IngestionKey[]; onChanged: () => Promise<boolean> }) {
  const [name, setName] = useState("");
  const [plaintext, setPlaintext] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function create(event: FormEvent) {
    event.preventDefault(); setMessage(null); setPlaintext(null);
    if (!name.trim()) { setMessage("Enter a key name."); return; }
    setPending(true);
    try {
      const result = await api<CreatedKeyResponse>("/api/control/ingestion-keys", { method: "POST", body: JSON.stringify({ name }) });
      setPlaintext(result.value.apiKey); setName(""); await onChanged();
    } catch (error) { setMessage(error instanceof Error ? error.message : "Could not create key."); }
    finally { setPending(false); }
  }

  async function copyPlaintext() {
    if (!plaintext) return;
    try {
      await navigator.clipboard.writeText(plaintext);
      setMessage("Key copied to clipboard.");
    } catch {
      setMessage("Clipboard access failed. Select and copy the key manually.");
    }
  }

  async function revoke(key: IngestionKey) {
    if (!window.confirm(`Revoke “${key.name}”? Producers using it will be rejected after the engine's next snapshot poll.`)) return;
    setPending(true); setMessage(null);
    try {
      const result = await api<{ value: { alreadyRevoked: boolean } }>(`/api/control/ingestion-keys/${key.id}/revoke`, { method: "POST" });
      setMessage(result.value.alreadyRevoked ? "Key was already revoked; no snapshot change was made." : "Key revoked. Audit metadata remains visible.");
      await onChanged();
    } catch (error) { setMessage(error instanceof Error ? error.message : "Could not revoke key."); }
    finally { setPending(false); }
  }

  return (
    <section className="workspace" aria-labelledby="keys-heading">
      <div className="section-heading"><div><p className="eyebrow">Producer access</p><h2 id="keys-heading">Ingestion API keys</h2></div><span className="count">{keys.length}</span></div>
      <p className="lede">Machine credentials for <code>/ingest</code>. Revoked keys stay visible as safe audit metadata.</p>
      {plaintext ? <div className="secret-panel" role="alert"><div><strong>Copy this key now</strong><p>It is shown once and cannot be recovered after dismissal, navigation, or reload.</p></div><code>{plaintext}</code><div className="actions"><button type="button" onClick={() => void copyPlaintext()}>Copy</button><button type="button" onClick={() => setPlaintext(null)}>I saved it</button></div></div> : null}
      {message ? <p className="notice" role="status">{message}</p> : null}
      <div className="key-layout">
        <form className="editor compact" onSubmit={create}><h3>Generate key</h3><label htmlFor="key-name">Name</label><input id="key-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="Production checkout" /><button className="primary" disabled={pending}>{pending ? "Generating…" : "Generate key"}</button></form>
        <div className="table-wrap"><table><caption className="sr-only">Ingestion API keys</caption><thead><tr><th>Name</th><th>Prefix</th><th>Created</th><th>Status</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>{keys.length === 0 ? <tr><td colSpan={5} className="empty">No ingestion keys.</td></tr> : keys.map((key) => <tr key={key.id}><td>{key.name}</td><td><code>{key.keyPrefix}…</code></td><td>{new Date(key.createdAt).toLocaleDateString()}</td><td><span className={`status ${key.revokedAt ? "inactive" : "active"}`}>{key.revokedAt ? `Revoked ${new Date(key.revokedAt).toLocaleDateString()}` : "Active"}</span></td><td>{key.revokedAt ? <span className="muted">Audit only</span> : <button className="danger-button" disabled={pending} onClick={() => void revoke(key)}>Revoke…</button>}</td></tr>)}</tbody></table></div>
      </div>
    </section>
  );
}
