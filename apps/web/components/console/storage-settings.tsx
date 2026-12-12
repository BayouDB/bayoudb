"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import type { ConnectionView } from "@/lib/storage/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api } from "./api";
import { Checkbox } from "@/components/ui/checkbox";
import { Pane } from "./primitives";

export function StorageSettings({
  initialConnection,
}: {
  initialConnection: ConnectionView | null;
}) {
  const router = useRouter();
  const [connection, setConnection] = useState(initialConnection);
  const [form, setForm] = useState({
    name: initialConnection?.name ?? "ClickHouse",
    host: initialConnection?.host ?? "",
    port: initialConnection?.port ?? 8443,
    secure: initialConnection?.secure ?? true,
    database: initialConnection?.database ?? "bayoudb",
    username: initialConnection?.username ?? "default",
    password: "",
  });
  const [replacePassword, setReplacePassword] = useState(!initialConnection);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function submit(test: boolean) {
    setBusy(true);
    setMessage("");
    try {
      const payload = {
        ...form,
        ...(connection ? { revision: connection.revision } : {}),
        password: replacePassword ? form.password : undefined,
      };
      if (test) {
        const result = await api<{ missingObjects: string[] }>(
          "/api/control/storage/connections/test",
          { method: "POST", body: JSON.stringify(payload) },
        );
        setMessage(
          result.missingObjects.length
            ? "Connection successful. Save to create the missing BayouDB tables."
            : "Connection and schema verified.",
        );
      } else {
        const result = await api<{ value: ConnectionView }>(
          "/api/control/storage/connections",
          { method: "POST", body: JSON.stringify(payload) },
        );
        setConnection(result.value);
        setReplacePassword(false);
        setForm((value) => ({ ...value, password: "" }));
        router.refresh();
        setMessage(
          "Connection saved. Engines receive updates within 10 seconds and verify access before accepting events.",
        );
      }
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : "Could not configure ClickHouse",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
      <Pane title="ClickHouse storage" pad>
        <form
          className="grid max-w-xl gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submit(false);
          }}
        >
          <p className="text-xs text-muted-foreground">
            {connection
              ? "This connection stores metrics and retained event samples. Credentials can be updated without restarting BayouDB."
              : "Connect ClickHouse to begin ingesting and querying. BayouDB creates the database and tables when needed."}
          </p>
          {(["name", "host", "database", "username"] as const).map((field) => (
            <label key={field} className="grid gap-1 text-xs">
              {
                {
                  name: "Connection name",
                  host: "Host",
                  database: "Database",
                  username: "Username",
                }[field]
              }
              <Input
                required
                value={form[field]}
                disabled={
                  busy ||
                  Boolean(
                    connection && (field === "host" || field === "database"),
                  )
                }
                onChange={(event) =>
                  setForm({ ...form, [field]: event.target.value })
                }
              />
            </label>
          ))}
          <label htmlFor="storage-secure" className="flex gap-2 text-xs">
            <Checkbox
              id="storage-secure"
              checked={form.secure}
              disabled={busy || Boolean(connection)}
              onCheckedChange={(secure) =>
                setForm({
                  ...form,
                  secure,
                  port: secure ? 8443 : 8123,
                })
              }
            />
            Use TLS (HTTPS)
          </label>
          <label className="grid gap-1 text-xs">
            HTTP(S) port
            <Input
              type="number"
              min={1}
              max={65535}
              required
              value={form.port}
              disabled={busy || Boolean(connection)}
              onChange={(event) =>
                setForm({ ...form, port: Number(event.target.value) })
              }
            />
          </label>
          {connection && (
            <label htmlFor="storage-password-reset" className="flex gap-2 text-xs">
              <Checkbox
                id="storage-password-reset"
                checked={replacePassword}
                onCheckedChange={setReplacePassword}
              />
              Replace password
            </label>
          )}
          {replacePassword && (
            <label className="grid gap-1 text-xs">
              Password
              <Input
                type="password"
                autoComplete="new-password"
                value={form.password}
                disabled={busy}
                onChange={(event) =>
                  setForm({ ...form, password: event.target.value })
                }
              />
            </label>
          )}
          {connection && (
            <p className="text-xs text-muted-foreground">
              The destination is fixed after setup. Moving existing data
              requires a separate migration.
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => void submit(true)}
            >
              Test connection
            </Button>
            <Button type="submit" disabled={busy}>
              {busy
                ? "Checking…"
                : connection
                  ? "Save changes"
                  : "Save and initialize"}
            </Button>
          </div>
          {message && (
            <p role="status" className="text-xs">
              {message}
            </p>
          )}
        </form>
      </Pane>
  );
}
