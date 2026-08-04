"use client";

import { useState } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

import {
  ApiRequestError,
  createNamespaceRequest,
  deleteNamespaceRequest,
  renameNamespaceRequest,
  type Namespace,
} from "./api";

/** Every mutation this dialog can be in the middle of. */
type Draft =
  | { kind: "idle" }
  | { kind: "create"; name: string }
  | { kind: "rename"; namespace: Namespace; name: string }
  | { kind: "delete"; namespace: Namespace };

export const DEFAULT_IMMUTABLE_REASON = "The default namespace cannot be renamed or deleted";

/**
 * A non-empty delete answers with live counts. They are rendered only when they
 * are finite and non-negative, so a malformed envelope degrades to the plain
 * message rather than to `NaN metrics`.
 */
function blockedDetail(details: Record<string, unknown> | undefined): string | null {
  const metricCount = Number(details?.metricCount);
  const derivedMetricCount = Number(details?.derivedMetricCount);
  if (!Number.isFinite(metricCount) || !Number.isFinite(derivedMetricCount)) return null;
  if (metricCount < 0 || derivedMetricCount < 0) return null;
  return `${metricCount} metric(s) and ${derivedMetricCount} derived metric(s) still live here.`;
}

export function NamespaceManager({
  namespaces,
  activeNamespaceId,
  canWrite,
  onCreated,
  onRenamed,
  onDeleted,
  onRefetch,
}: {
  namespaces: Namespace[];
  activeNamespaceId: string;
  canWrite: boolean;
  onCreated: (namespace: Namespace) => void;
  onRenamed: (namespace: Namespace) => void;
  onDeleted: (namespaceId: string) => void;
  /** Refetch the list and hand back the fresh rows so a stale revision can recover. */
  onRefetch: () => Promise<Namespace[]>;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Draft>({ kind: "idle" });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<{ message: string; detail?: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  function reset() {
    setDraft({ kind: "idle" });
    setError(null);
    setNotice(null);
    setPending(false);
  }

  /**
   * A stale revision is recoverable without losing what the operator typed. The
   * list is refetched, and either the row survives — in which case its fresh
   * revision and current name are adopted and an explicit resubmit is required —
   * or it is gone, and the dialog closes after handing the scope back to the
   * default. Nothing is ever auto-applied after a refetch.
   */
  async function recoverStale(namespaceId: string, typed: string | null): Promise<void> {
    const fresh = await onRefetch();
    const survivor = fresh.find(({ id }) => id === namespaceId);
    if (!survivor) {
      setDraft({ kind: "idle" });
      setError(null);
      onDeleted(namespaceId);
      setOpen(false);
      return;
    }
    setDraft(
      typed === null
        ? { kind: "delete", namespace: survivor }
        : { kind: "rename", namespace: survivor, name: typed },
    );
    setError({
      message: "Namespace was changed by another request",
      detail: typed === null
        ? `It is now “${survivor.name}”. Confirm the deletion again to proceed.`
        : `It is now “${survivor.name}”. Submit again to apply your change.`,
    });
  }

  async function run(action: () => Promise<void>, staleRecovery?: () => Promise<void>): Promise<void> {
    setPending(true);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Could not update namespaces.";
      if (
        cause instanceof ApiRequestError &&
        message === "Namespace was changed by another request" &&
        staleRecovery
      ) {
        await staleRecovery();
      } else {
        setError({
          message,
          ...(cause instanceof ApiRequestError ? { detail: blockedDetail(cause.details) ?? undefined } : {}),
        });
      }
    } finally {
      setPending(false);
    }
  }

  async function create(name: string): Promise<void> {
    await run(async () => {
      const created = await createNamespaceRequest(name);
      onCreated(created);
      setDraft({ kind: "idle" });
      setNotice(`Created namespace ${created.name}.`);
    });
  }

  async function rename(namespace: Namespace, name: string): Promise<void> {
    await run(
      async () => {
        const renamed = await renameNamespaceRequest(namespace, name);
        onRenamed(renamed);
        setDraft({ kind: "idle" });
        setNotice(`Renamed namespace to ${renamed.name}.`);
      },
      () => recoverStale(namespace.id, name),
    );
  }

  async function remove(namespace: Namespace): Promise<void> {
    await run(
      async () => {
        await deleteNamespaceRequest(namespace);
        onDeleted(namespace.id);
        setDraft({ kind: "idle" });
        setNotice(`Deleted namespace ${namespace.name}.`);
      },
      () => recoverStale(namespace.id, null),
    );
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) reset();
      }}
    >
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-label="Manage namespaces"
        onClick={() => setOpen(true)}
      >
        Manage namespaces
      </Button>
      <DialogContent className="sm:max-w-lg" aria-label="Manage namespaces">
        <DialogHeader>
          <DialogTitle>Namespaces</DialogTitle>
          <DialogDescription>
            A namespace scopes metric and derived-metric names. Renaming one never changes a saved link.
          </DialogDescription>
        </DialogHeader>

        {notice ? <Alert variant="ok" role="status"><AlertDescription>{notice}</AlertDescription></Alert> : null}
        {error ? (
          <Alert variant="danger" role="alert">
            <AlertDescription>
              {error.message}
              {error.detail ? <> {error.detail}</> : null}
            </AlertDescription>
          </Alert>
        ) : null}

        <ul className="grid gap-1" aria-label="Namespace list">
          {namespaces.map((namespace) => (
            <li key={namespace.id} className="flex items-center gap-2 rounded border px-2 py-1.5">
              <span className="min-w-0 flex-1 truncate">
                <strong>{namespace.name}</strong>
                {namespace.isDefault ? <Badge variant="info" className="ml-2">default</Badge> : null}
                {namespace.id === activeNamespaceId ? <Badge variant="ok" className="ml-2">active</Badge> : null}
              </span>
              <span className="text-muted-foreground font-mono tabular-nums text-xs whitespace-nowrap">
                {namespace.metricCount} / {namespace.derivedMetricCount}
              </span>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={!canWrite || namespace.isDefault || pending}
                title={namespace.isDefault ? DEFAULT_IMMUTABLE_REASON : undefined}
                aria-label={`Rename ${namespace.name}`}
                onClick={() => {
                  setError(null);
                  setNotice(null);
                  setDraft({ kind: "rename", namespace, name: namespace.name });
                }}
              >
                Rename
              </Button>
              <Button
                type="button"
                variant="destructive"
                size="xs"
                disabled={!canWrite || namespace.isDefault || pending}
                title={namespace.isDefault ? DEFAULT_IMMUTABLE_REASON : undefined}
                aria-label={`Delete ${namespace.name}`}
                onClick={() => {
                  setError(null);
                  setNotice(null);
                  setDraft({ kind: "delete", namespace });
                }}
              >
                Delete…
              </Button>
            </li>
          ))}
        </ul>

        {draft.kind === "create" || draft.kind === "rename" ? (
          <form
            className="grid gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (pending) return;
              const name = draft.name.trim();
              if (!name) return;
              if (draft.kind === "create") void create(name);
              else void rename(draft.namespace, name);
            }}
          >
            <Label htmlFor="namespace-name">
              {draft.kind === "create" ? "New namespace name" : `Rename ${draft.namespace.name}`}
            </Label>
            <Input
              id="namespace-name"
              autoFocus
              value={draft.name}
              maxLength={63}
              onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            />
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => setDraft({ kind: "idle" })}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={pending || !draft.name.trim()}>
                {pending ? "Saving…" : draft.kind === "create" ? "Create" : "Rename"}
              </Button>
            </div>
          </form>
        ) : null}

        {draft.kind === "delete" ? (
          <div className="grid gap-2" role="group" aria-label={`Delete ${draft.namespace.name}`}>
            <p>
              {`Delete “${draft.namespace.name}”? It holds ${draft.namespace.metricCount} metric(s) and ${draft.namespace.derivedMetricCount} derived metric(s); it can only be deleted while empty.`}
            </p>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => setDraft({ kind: "idle" })}>
                Cancel
              </Button>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                disabled={pending}
                onClick={() => void remove(draft.namespace)}
              >
                {pending ? "Deleting…" : "Delete namespace"}
              </Button>
            </div>
          </div>
        ) : null}

        <DialogFooter>
          {draft.kind === "idle" && canWrite ? (
            <Button
              type="button"
              size="sm"
              onClick={() => {
                setError(null);
                setNotice(null);
                setDraft({ kind: "create", name: "" });
              }}
            >
              New namespace
            </Button>
          ) : null}
          <Button type="button" variant="outline" size="sm" onClick={() => setOpen(false)}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
