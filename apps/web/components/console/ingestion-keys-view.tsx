"use client";

import { type FormEvent, useState } from "react";

import { DataTable, type Column } from "@/components/console/data-table";
import { api, type IngestionKey } from "@/components/console/api";
import { Badge, Disclosure, EmptyState, Field, Notice, Surface, Toolbar, ViewHeader } from "@/components/console/primitives";

type CreatedKeyResponse = {
  value: { id: string; name: string; keyPrefix: string; apiKey: string };
  snapshotVersion: string;
};

type RevokeKeyResponse = { value: { alreadyRevoked: boolean } };

function ingestExample(ingestUrl: string, apiKey: string | null): string {
  return `curl --request POST '${ingestUrl}' \\
  --header 'Authorization: Bearer ${apiKey ?? "$BAYOU_INGEST_KEY"}' \\
  --header 'Content-Type: application/json' \\
  --data '[
    {
      "eventName": "checkout.completed",
      "appName": "storefront",
      "duration_ms": 42
    }
  ]'`;
}

export function IngestionKeysView({
  initialKeys,
  ingestUrl,
  canRead,
  canWrite,
}: {
  initialKeys: IngestionKey[];
  ingestUrl: string;
  canRead: boolean;
  canWrite: boolean;
}) {
  const [keys, setKeys] = useState(initialKeys);
  const [name, setName] = useState("");
  const [plaintext, setPlaintext] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);

  const activeKeys = keys.filter(({ revokedAt }) => !revokedAt).length;

  async function refresh() {
    const result = await api<{ ingestionKeys: IngestionKey[] }>("/api/control/ingestion-keys");
    setKeys(result.ingestionKeys);
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setMessage(null);
    setPlaintext(null);
    if (!name.trim()) {
      setMessage("Enter a key name.");
      return;
    }

    setPending("create");
    try {
      const result = await api<CreatedKeyResponse>("/api/control/ingestion-keys", {
        method: "POST",
        body: JSON.stringify({ name }),
      });
      setPlaintext(result.value.apiKey);
      setName("");
      await refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not create key.");
    } finally {
      setPending(null);
    }
  }

  async function revoke(key: IngestionKey) {
    if (!window.confirm(`Revoke “${key.name}”? Producers using it will be rejected after the engine's next snapshot poll.`)) {
      return;
    }

    setPending(key.id);
    setMessage(null);
    try {
      const result = await api<RevokeKeyResponse>(`/api/control/ingestion-keys/${key.id}/revoke`, {
        method: "POST",
      });
      setMessage(
        result.value.alreadyRevoked
          ? "Key was already revoked; no snapshot change was made."
          : "Key revoked. Audit metadata remains visible.",
      );
      await refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not revoke key.");
    } finally {
      setPending(null);
    }
  }

  async function copy(text: string, success: string) {
    try {
      await navigator.clipboard.writeText(text);
      setMessage(success);
    } catch {
      setMessage("Clipboard access failed. Select and copy the value manually.");
    }
  }

  const columns: Column<IngestionKey>[] = [
    { header: "Name", cell: (key) => key.name },
    { header: "Prefix", cell: (key) => <code>{key.keyPrefix}…</code> },
    {
      header: "Created",
      cell: (key) => <time dateTime={key.createdAt}>{new Date(key.createdAt).toLocaleDateString()}</time>,
    },
    {
      header: "Status",
      cell: (key) => key.revokedAt
        ? <Badge tone="off">Revoked {new Date(key.revokedAt).toLocaleDateString()}</Badge>
        : <Badge tone="ok">Active</Badge>,
    },
    {
      header: "Actions",
      actions: true,
      cell: (key) => key.revokedAt
        ? <span className="faint">Audit only</span>
        : (
          <button
            type="button"
            className="btn danger sm"
            disabled={!canWrite || pending !== null}
            aria-label={`Revoke ingestion key ${key.name}`}
            onClick={() => void revoke(key)}
          >
            {pending === key.id ? "Revoking…" : "Revoke…"}
          </button>
        ),
    },
  ];

  return (
    <main className="view">
      <ViewHeader
        title="Ingestion keys"
        caption="Producer bearer credentials for the ingestion endpoint"
        actions={
          <button
            type="button"
            className="btn"
            onClick={() => void copy(ingestExample(ingestUrl, plaintext), "cURL example copied to clipboard.")}
          >
            Copy cURL
          </button>
        }
      />
      <Toolbar>
        <span className="faint">Active</span>
        <span className="num">{activeKeys}</span>
        <span className="faint">Revoked</span>
        <span className="num">{keys.length - activeKeys}</span>
        <span className="spacer" />
        <span className="faint">POST</span>
        <code>{ingestUrl}</code>
      </Toolbar>
      <Surface pad label="Ingestion key management">
        {!canRead ? (
          <EmptyState
            title="Ingestion keys unavailable"
            detail={<>This session is missing the <code>ingestion_keys:read</code> capability.</>}
          />
        ) : (
          <div className="form-rows">
            {plaintext ? (
              <div className="notice warn" role="alert">
                <strong>Copy this key now</strong>
                <span>It is shown once and cannot be recovered after dismissal, navigation, or reload.</span>
                <code>{plaintext}</code>
                <span className="spacer" />
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => void copy(plaintext, "Key copied to clipboard.")}
                >
                  Copy key
                </button>
                <button type="button" className="btn primary sm" onClick={() => setPlaintext(null)}>
                  I saved it
                </button>
              </div>
            ) : null}

            {message ? <Notice>{message}</Notice> : null}

            <div className="form-cols">
              <form className="form-rows" onSubmit={create}>
                <Field
                  label="Key name"
                  htmlFor="ingestion-key-name"
                  hint={canWrite ? "Use the producer or environment this credential belongs to." : "The ingestion_keys:write capability is absent."}
                >
                  <input
                    id="ingestion-key-name"
                    className="input"
                    value={name}
                    disabled={!canWrite || pending !== null}
                    placeholder="Production checkout"
                    autoComplete="off"
                    onChange={(event) => setName(event.target.value)}
                  />
                </Field>
                <button className="btn primary" disabled={!canWrite || pending !== null}>
                  {pending === "create" ? "Generating…" : "Generate key"}
                </button>
              </form>

              <Disclosure label="Send your first event">
                <p>
                  Generate an API key and save it when it appears—the plaintext is shown only once.
                  POST JSON directly to the engine and authenticate with the key as a Bearer token.
                </p>
                <p>Send one JSON object or batch multiple objects in an array. Batching is recommended.</p>
                <pre className="payload"><code>{ingestExample(ingestUrl, plaintext)}</code></pre>
              </Disclosure>
            </div>

            <DataTable
              columns={columns}
              rows={keys}
              rowKey={(key) => key.id}
              empty="No ingestion keys."
              label="Ingestion API keys"
            />
          </div>
        )}
      </Surface>
    </main>
  );
}
