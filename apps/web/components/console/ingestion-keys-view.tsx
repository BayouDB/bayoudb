"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import { useRouter } from "next/navigation";
import { type FormEvent, useCallback, useMemo, useState } from "react";

import { api, type IngestionKey } from "@/components/console/api";
import { DataTable } from "@/components/console/data-table";
import { Surface, Toolbar, View, ViewHeader } from "@/components/console/primitives";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

type CreatedKeyResponse = {
  value: { id: string; name: string; keyPrefix: string; apiKey: string };
  snapshotVersion: string;
};

type RevokeKeyResponse = { value: { alreadyRevoked: boolean } };
type IngestionKeysResponse = { ingestionKeys: IngestionKey[] };

const ingestionKeysQueryKey = ["control", "ingestion-keys"] as const;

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
  const router = useRouter();
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [plaintext, setPlaintext] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const keysQuery = useQuery({
    queryKey: ingestionKeysQueryKey,
    queryFn: () => api<IngestionKeysResponse>("/api/control/ingestion-keys"),
    initialData: { ingestionKeys: initialKeys },
    enabled: canRead,
  });
  const keys = keysQuery.data.ingestionKeys;

  const createMutation = useMutation({
    mutationFn: (keyName: string) => api<CreatedKeyResponse>("/api/control/ingestion-keys", {
      method: "POST",
      body: JSON.stringify({ name: keyName }),
    }),
    onSuccess: async (result) => {
      setPlaintext(result.value.apiKey);
      setName("");
      await queryClient.invalidateQueries({ queryKey: ingestionKeysQueryKey });
      router.refresh();
    },
    onError: (error) => {
      setMessage(error instanceof Error ? error.message : "Could not create key.");
    },
  });

  const revokeMutation = useMutation({
    mutationFn: (key: IngestionKey) => api<RevokeKeyResponse>(`/api/control/ingestion-keys/${key.id}/revoke`, {
      method: "POST",
    }),
    onSuccess: async (result) => {
      setMessage(
        result.value.alreadyRevoked
          ? "Key was already revoked; no snapshot change was made."
          : "Key revoked. Audit metadata remains visible.",
      );
      await queryClient.invalidateQueries({ queryKey: ingestionKeysQueryKey });
      router.refresh();
    },
    onError: (error) => {
      setMessage(error instanceof Error ? error.message : "Could not revoke key.");
    },
  });
  const revokeKey = revokeMutation.mutate;

  const pending = createMutation.isPending || revokeMutation.isPending;
  const activeKeys = keys.filter(({ revokedAt }) => !revokedAt).length;

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setMessage(null);
    setPlaintext(null);
    if (!name.trim()) {
      setMessage("Enter a key name.");
      return;
    }
    createMutation.mutate(name);
  }

  const revoke = useCallback((key: IngestionKey) => {
    if (!window.confirm(`Revoke “${key.name}”? Producers using it will be rejected after the engine's next snapshot poll.`)) {
      return;
    }
    setMessage(null);
    revokeKey(key);
  }, [revokeKey]);

  async function copy(text: string, success: string) {
    try {
      await navigator.clipboard.writeText(text);
      setMessage(success);
    } catch {
      setMessage("Clipboard access failed. Select and copy the value manually.");
    }
  }

  const columns = useMemo<ColumnDef<IngestionKey, unknown>[]>(() => [
    {
      id: "name",
      header: "Name",
      accessorFn: (key) => key.name,
      cell: ({ row }) => row.original.name,
    },
    {
      id: "prefix",
      header: "Prefix",
      accessorFn: (key) => key.keyPrefix,
      cell: ({ row }) => <code className="font-mono">{row.original.keyPrefix}…</code>,
    },
    {
      id: "created",
      header: "Created",
      accessorFn: (key) => key.createdAt,
      cell: ({ row }) => (
        <time dateTime={row.original.createdAt}>
          {new Date(row.original.createdAt).toLocaleDateString()}
        </time>
      ),
    },
    {
      id: "status",
      header: "Status",
      accessorFn: (key) => key.revokedAt ?? "",
      cell: ({ row }) => row.original.revokedAt ? (
        <Badge variant="off">Revoked {new Date(row.original.revokedAt).toLocaleDateString()}</Badge>
      ) : (
        <Badge variant="ok">Active</Badge>
      ),
    },
    {
      id: "actions",
      header: "Actions",
      enableSorting: false,
      meta: { actions: true },
      cell: ({ row }) => row.original.revokedAt ? (
        <span className="text-muted-foreground">Audit only</span>
      ) : (
        <Button
          type="button"
          variant="destructive"
          size="sm"
          disabled={!canWrite || pending}
          aria-label={`Revoke ingestion key ${row.original.name}`}
          onClick={() => revoke(row.original)}
        >
          {revokeMutation.isPending && revokeMutation.variables?.id === row.original.id ? "Revoking…" : "Revoke…"}
        </Button>
      ),
    },
  ], [canWrite, pending, revoke, revokeMutation.isPending, revokeMutation.variables]);

  const queryMessage = keysQuery.error instanceof Error ? keysQuery.error.message : null;

  return (
    <View>
      <ViewHeader
        title="Ingestion keys"
        caption="Producer bearer credentials for the ingestion endpoint"
        actions={
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void copy(ingestExample(ingestUrl, plaintext), "cURL example copied to clipboard.")}
          >
            Copy cURL
          </Button>
        }
      />
      <Toolbar>
        <span className="text-muted-foreground">Active</span>
        <span className="font-mono tabular-nums">{activeKeys}</span>
        <span className="text-muted-foreground">Revoked</span>
        <span className="font-mono tabular-nums">{keys.length - activeKeys}</span>
        <span className="ml-auto text-muted-foreground">POST</span>
        <code className="font-mono">{ingestUrl}</code>
      </Toolbar>
      <Surface pad label="Ingestion key management">
        {!canRead ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>Ingestion keys unavailable</EmptyTitle>
              <EmptyDescription>
                This session is missing the <code className="font-mono">ingestion_keys:read</code> capability.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="grid gap-3">
            {plaintext ? (
              <Alert variant="warn" role="alert">
                <AlertDescription className="flex flex-wrap items-center gap-2">
                  <strong>Copy this key now</strong>
                  <span>It is shown once and cannot be recovered after dismissal, navigation, or reload.</span>
                  <code className="font-mono">{plaintext}</code>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="ml-auto"
                    onClick={() => void copy(plaintext, "Key copied to clipboard.")}
                  >
                    Copy key
                  </Button>
                  <Button type="button" size="sm" onClick={() => setPlaintext(null)}>
                    I saved it
                  </Button>
                </AlertDescription>
              </Alert>
            ) : null}

            {message || queryMessage ? (
              <Alert variant={keysQuery.error ? "danger" : "default"}>
                <AlertDescription>{message ?? queryMessage}</AlertDescription>
              </Alert>
            ) : null}

            <div className="grid grid-cols-[repeat(auto-fit,minmax(180px,1fr))] gap-3">
              <form className="grid content-start gap-3" onSubmit={create}>
                <Field>
                  <FieldLabel htmlFor="ingestion-key-name">Key name</FieldLabel>
                  <Input
                    id="ingestion-key-name"
                    value={name}
                    disabled={!canWrite || pending}
                    placeholder="Production checkout"
                    autoComplete="off"
                    onChange={(event) => setName(event.target.value)}
                  />
                  <FieldDescription>
                    {canWrite
                      ? "Use the producer or environment this credential belongs to."
                      : "The ingestion_keys:write capability is absent."}
                  </FieldDescription>
                </Field>
                <Button type="submit" size="sm" disabled={!canWrite || pending}>
                  {createMutation.isPending ? "Generating…" : "Generate key"}
                </Button>
              </form>

              <Collapsible className="rounded-lg border bg-card">
                <CollapsibleTrigger className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs font-medium before:font-mono before:text-muted-foreground before:content-['›'] data-[panel-open]:before:rotate-90">
                  Send your first event
                </CollapsibleTrigger>
                <CollapsibleContent className="space-y-2 px-3 pb-3 pl-7 text-xs leading-relaxed text-muted-foreground">
                  <p>
                    Generate an API key and save it when it appears—the plaintext is shown only once.
                    POST JSON directly to the engine and authenticate with the key as a Bearer token.
                  </p>
                  <p>Send one JSON object or batch multiple objects in an array. Batching is recommended.</p>
                  <pre className="overflow-x-auto rounded-lg border bg-muted/30 p-3 font-mono text-xs whitespace-pre-wrap text-muted-foreground">
                    <code>{ingestExample(ingestUrl, plaintext)}</code>
                  </pre>
                </CollapsibleContent>
              </Collapsible>
            </div>

            <DataTable
              columns={columns}
              rows={keys}
              getRowId={(key) => key.id}
              empty={
                <Empty>
                  <EmptyHeader>
                    <EmptyTitle>No ingestion keys.</EmptyTitle>
                  </EmptyHeader>
                </Empty>
              }
              label="Ingestion API keys"
            />
          </div>
        )}
      </Surface>
    </View>
  );
}
