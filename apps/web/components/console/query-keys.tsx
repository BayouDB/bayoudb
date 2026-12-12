"use client";
import { useEffect, useState } from "react";
import { api } from "./api";
import { Input } from "@/components/ui/input";
import { copyTextToClipboard } from "@/lib/ui/clipboard";
import { useConfirmationDialog } from "./confirmation-dialog";
import { Button } from "@/components/ui/button";
type Key = {
  id: string;
  name: string;
  keyPrefix: string;
  revokedAt: string | null;
};
export function QueryKeys() {
  const [keys, setKeys] = useState<Key[]>([]);
  const [name, setName] = useState("");
  const [secret, setSecret] = useState<string>();
  const [error, setError] = useState<string>();
  const [copied, setCopied] = useState(false);
  const { confirm, dialog } = useConfirmationDialog();
  const [busy, setBusy] = useState(false);
  async function reload() {
    setKeys((await api<{ keys: Key[] }>("/api/control/query-keys")).keys);
  }
  useEffect(() => {
    let active = true;
    void api<{ keys: Key[] }>("/api/control/query-keys")
      .then((result) => {
        if (active) setKeys(result.keys);
      })
      .catch(() => {
        if (active) setError("Could not load query keys");
      });
    return () => {
      active = false;
    };
  }, []);
  async function change(run: () => Promise<unknown>) {
    setBusy(true);
    setError(undefined);
    try {
      await run();
      await reload();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not update query keys",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="mt-5 space-y-3 rounded-lg border bg-card p-5">
      {dialog}
      <h2 className="text-sm font-semibold">Query keys</h2>
      <p className="text-sm text-muted-foreground">
        Read-only access to this organization’s metrics, including all its
        namespaces. Use these keys with Grafana or the Query API.
      </p>
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void change(async () => {
            const created = await api<{ key: string }>(
              "/api/control/query-keys",
              { method: "POST", body: JSON.stringify({ name }) },
            );
            setCopied(false);
            setSecret(created.key);
            setName("");
          });
        }}
      >
        <Input
          className="max-w-xs"
          aria-label="Query key name"
          placeholder="Key name"
          required
          maxLength={80}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <Button type="submit" variant="outline" size="sm" disabled={busy || Boolean(secret)}>
          Create query key
        </Button>
      </form>
      {secret && (
        <div role="status" className="space-y-2 rounded border p-3">
          <p>Copy this key now. It is shown only once.</p>
          <code className="block break-all">{secret}</code>
          <Button size="sm" className="mr-2" onClick={async () => {
            const ok = await copyTextToClipboard(secret);
            setCopied(ok);
            if (!ok) setError("Select the key and copy it manually.");
          }}>{copied ? "Copied" : "Copy query key"}</Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => setSecret(undefined)}
          >
            Dismiss
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <ul className="space-y-2">
        {keys.map((key) => (
          <li key={key.id} className="flex flex-wrap items-center gap-3 border-t pt-3 text-sm">
            <strong>{key.name}</strong>
            <code>{key.keyPrefix}…</code>
            {key.revokedAt ? (
              <span>Revoked</span>
            ) : (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={async () => {
                  if (!await confirm({ title: `Revoke ${key.name}?`, description: "Dashboards and clients using this key will lose access.", confirmLabel: "Revoke key", variant: "destructive" })) return;
                  void change(() =>
                    api("/api/control/query-keys", {
                      method: "DELETE",
                      body: JSON.stringify({ id: key.id }),
                    }),
                  );
                }}
              >
                Revoke
              </Button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
