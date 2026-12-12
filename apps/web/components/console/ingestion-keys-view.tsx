"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import { Check, Clipboard, KeyRound, Terminal } from "lucide-react";
import { useRouter } from "next/navigation";
import { type ReactNode, type FormEvent, useCallback, useMemo, useState } from "react";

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
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";
import { Input } from "@/components/ui/input";
import { checkoutEvent } from "@/lib/ui/checkout-example";
import { copyTextToClipboard } from "@/lib/ui/clipboard";
import { formatLocalTimestamp } from "@/lib/ui/time";
import { useConfirmationDialog } from "./confirmation-dialog";

type CreatedKeyResponse = {
  value: { id: string; name: string; keyPrefix: string; apiKey: string };
  snapshotVersion: string;
};

type RevokeKeyResponse = { value: { alreadyRevoked: boolean } };
type IngestionKeysResponse = { ingestionKeys: IngestionKey[] };
type CreatedKey = { name: string; apiKey: string };

const ingestionKeysQueryKey = ["control", "ingestion-keys"] as const;

function ingestExample(ingestUrl: string, apiKey: string | null): string {
  const authorization = apiKey ? `'Authorization: Bearer ${apiKey}'` : '"Authorization: Bearer $BAYOU_INGEST_KEY"';
  return `curl --request POST '${ingestUrl}' \\
  --header ${authorization} \\
  --header 'Content-Type: application/json' \\
  --data '${JSON.stringify([checkoutEvent], null, 2)}'`;
}

export function IngestionKeysView({
  initialKeys,
  ingestUrl,
  canRead,
  canWrite,
  children,
}: {
  initialKeys: IngestionKey[];
  ingestUrl: string;
  canRead: boolean;
  canWrite: boolean;
  children?: ReactNode;
}) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { confirm, dialog: confirmationDialog } = useConfirmationDialog();
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [createdKey, setCreatedKey] = useState<CreatedKey | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const [copied, setCopied] = useState<"key" | "curl" | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);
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
      setCreatedKey({ name: result.value.name, apiKey: result.value.apiKey });
      setCopied(null);
      setCopyFailed(false);
      setName("");
      await queryClient.invalidateQueries({ queryKey: ingestionKeysQueryKey });
      router.refresh();
    },
    onError: (error) => {
      setCreateError(error instanceof Error ? error.message : "Could not create key.");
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
    setCreateError(null);
    if (!name.trim()) {
      setCreateError("Enter a key name.");
      return;
    }
    createMutation.mutate(name.trim());
  }

  function openCreateDialog() {
    setName("");
    setCreatedKey(null);
    setCreateError(null);
    setCopied(null);
    setCopyFailed(false);
    setCreateOpen(true);
  }

  function finishCreateFlow() {
    setCreatedKey(null);
    setCreateOpen(false);
    setCopied(null);
    setCopyFailed(false);
  }

  const revoke = useCallback(async (key: IngestionKey) => {
    if (!await confirm({
      title: `Revoke ingestion key “${key.name}”?`,
      description: "Producers using it will be rejected after the engine's next snapshot poll. Audit metadata remains visible.",
      confirmLabel: "Revoke key",
      variant: "destructive",
    })) return;
    setMessage(null);
    revokeKey(key);
  }, [confirm, revokeKey]);

  async function copy(text: string, success: string) {
    if (await copyTextToClipboard(text)) {
      setMessage(success);
    } else {
      setMessage("Clipboard access failed. Select and copy the value manually.");
    }
  }

  async function copyCreated(kind: "key" | "curl") {
    if (!createdKey) return;
    const text = kind === "key" ? createdKey.apiKey : ingestExample(ingestUrl, createdKey.apiKey);
    if (await copyTextToClipboard(text)) {
      setCopied(kind);
      setCopyFailed(false);
    } else {
      setCopied(null);
      setCopyFailed(true);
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
          {formatLocalTimestamp({ kind: "iso", value: row.original.createdAt })}
        </time>
      ),
    },
    {
      id: "status",
      header: "Status",
      accessorFn: (key) => key.revokedAt ?? "",
      cell: ({ row }) => row.original.revokedAt ? (
        <Badge variant="off">Revoked {formatLocalTimestamp({ kind: "iso", value: row.original.revokedAt })}</Badge>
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
          onClick={() => void revoke(row.original)}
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
        caption="Give each app its own key to send events over HTTP."
        actions={
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void copy(ingestExample(ingestUrl, null), "cURL example copied to clipboard.")}
            >
              <Terminal aria-hidden="true" />
              Copy cURL
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!canWrite || pending}
              onClick={openCreateDialog}
            >
              <KeyRound aria-hidden="true" />
              Create key
            </Button>
          </>
        }
      />
      <Toolbar>
        <span className="text-muted-foreground">Active</span>
        <span className="font-mono tabular-nums">{activeKeys}</span>
        <span className="text-muted-foreground">Revoked</span>
        <span className="font-mono tabular-nums">{keys.length - activeKeys}</span>
        <div className="flex min-w-0 items-center gap-2 sm:ml-auto">
          <span className="text-muted-foreground">POST</span>
          <code className="font-mono">{ingestUrl}</code>
          <Button size="icon-xs" variant="ghost" aria-label="Copy ingest endpoint" onClick={() => void copy(ingestUrl, "Endpoint copied.")}><Clipboard /></Button>
        </div>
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
          <div className="grid min-w-0 grid-cols-1 gap-4">
            {message || queryMessage ? (
              <Alert variant={keysQuery.error ? "danger" : "default"}>
                <AlertDescription>{message ?? queryMessage}</AlertDescription>
              </Alert>
            ) : null}

            <Collapsible defaultOpen={keys.length === 0} className="rounded-lg border bg-card">
              <CollapsibleTrigger className="flex w-full items-center gap-2 px-5 py-4 text-left text-sm font-semibold before:font-mono before:text-muted-foreground before:content-['›'] data-[panel-open]:before:rotate-90">
                Send your first event
              </CollapsibleTrigger>
              <CollapsibleContent className="space-y-3 px-5 pb-5 text-sm leading-relaxed text-muted-foreground">
                <p>
                  Create a key for each app or environment. Copy it when it appears and keep it private.
                </p>
                <p>Set <code>BAYOU_INGEST_KEY</code> in your shell to the saved key. Run this example, then check incoming events on Overview. Send one object or a batch in an array.</p>
                <pre className="overflow-x-auto rounded-lg border bg-surface-inset p-4 font-mono text-xs whitespace-pre text-muted-foreground">
                  <code>{ingestExample(ingestUrl, null)}</code>
                </pre>
              </CollapsibleContent>
            </Collapsible>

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
        {children}
      </Surface>
      <Dialog
        open={createOpen}
        onOpenChange={(open) => {
          if (!open && createdKey) return;
          setCreateOpen(open);
          if (!open) {
            setName("");
            setCreateError(null);
          }
        }}
      >
        <DialogContent showCloseButton={!createdKey} className="sm:max-w-lg">
          {createdKey ? (
            <>
              <DialogHeader>
                <div className="flex items-start gap-3">
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-full border bg-muted text-foreground">
                    <KeyRound className="size-4" aria-hidden="true" />
                  </span>
                  <div className="grid min-w-0 gap-1.5">
                    <DialogTitle>Save your ingestion key</DialogTitle>
                    <DialogDescription>
                      <strong className="font-medium text-foreground">{createdKey.name}</strong> is ready. Store this key securely—you will not be able to view it again.
                    </DialogDescription>
                  </div>
                </div>
              </DialogHeader>

              <div className="grid gap-3">
                <Field>
                  <FieldLabel htmlFor="created-ingestion-key">Ingestion key</FieldLabel>
                  <InputGroup className="h-10">
                    <InputGroupInput
                      id="created-ingestion-key"
                      value={createdKey.apiKey}
                      readOnly
                      className="font-mono text-xs"
                      onFocus={(event) => event.currentTarget.select()}
                    />
                    <InputGroupAddon align="inline-end">
                      <InputGroupButton
                        aria-label="Copy ingestion key"
                        onClick={() => void copyCreated("key")}
                      >
                        {copied === "key" ? <Check aria-hidden="true" /> : <Clipboard aria-hidden="true" />}
                        {copied === "key" ? "Copied" : "Copy"}
                      </InputGroupButton>
                    </InputGroupAddon>
                  </InputGroup>
                  <FieldDescription>
                    This is the only time BayouDB displays the complete credential.
                  </FieldDescription>
                </Field>

                <div className="flex gap-3 rounded-lg border bg-muted/30 p-3 text-xs leading-relaxed">
                  <KeyRound className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <p>
                    Keep it out of source control and logs. If it is exposed, revoke it from this page and create a replacement.
                  </p>
                </div>

                {copyFailed ? (
                  <p role="alert" className="text-xs text-destructive">
                    Clipboard access failed. Select the key above and copy it manually.
                  </p>
                ) : (
                  <p role="status" aria-live="polite" className="sr-only">
                    {copied === "key" ? "Ingestion key copied." : copied === "curl" ? "cURL example copied." : ""}
                  </p>
                )}
              </div>

              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => void copyCreated("curl")}>
                  {copied === "curl" ? <Check aria-hidden="true" /> : <Terminal aria-hidden="true" />}
                  {copied === "curl" ? "cURL copied" : "Copy cURL"}
                </Button>
                <Button type="button" onClick={finishCreateFlow}>
                  I&apos;ve saved the key
                </Button>
              </DialogFooter>
            </>
          ) : (
            <>
              <DialogHeader>
                <DialogTitle>Create ingestion key</DialogTitle>
                <DialogDescription>
                  Give the credential a recognizable producer or environment name. You can revoke it later, but its secret will be shown only once.
                </DialogDescription>
              </DialogHeader>

              <form id="create-ingestion-key-form" className="grid gap-3" onSubmit={create}>
                <Field>
                  <FieldLabel htmlFor="ingestion-key-name">Key name</FieldLabel>
                  <Input
                    id="ingestion-key-name"
                    value={name}
                    disabled={!canWrite || createMutation.isPending}
                    placeholder="Production checkout"
                    autoComplete="off"
                    autoFocus
                    onChange={(event) => setName(event.target.value)}
                  />
                  <FieldDescription>
                    Use the producer or environment this credential belongs to.
                  </FieldDescription>
                </Field>
                {createError ? (
                  <Alert variant="danger">
                    <AlertDescription>{createError}</AlertDescription>
                  </Alert>
                ) : null}
              </form>

              <DialogFooter>
                <DialogClose render={<Button type="button" variant="outline" />}>
                  Cancel
                </DialogClose>
                <Button
                  type="submit"
                  form="create-ingestion-key-form"
                  disabled={!canWrite || createMutation.isPending}
                >
                  {createMutation.isPending ? "Creating…" : "Create key"}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
      {confirmationDialog}
    </View>
  );
}
