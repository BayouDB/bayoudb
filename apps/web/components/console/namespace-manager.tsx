"use client";

import { type RefObject, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ColumnDef } from "@tanstack/react-table";
import { useRouter } from "next/navigation";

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
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { MoreActionsMenu } from "./more-actions-menu";

import {
  ApiRequestError,
  createNamespaceRequest,
  deleteNamespaceRequest,
  listNamespacesRequest,
  renameNamespaceRequest,
  type Namespace,
} from "./api";
import { DataTable } from "./data-table";
import { Surface, Toolbar, View, ViewHeader } from "./primitives";

export const DEFAULT_IMMUTABLE_REASON = "The default namespace cannot be renamed or deleted";

function blockedDetail(details: Record<string, unknown> | undefined): string | null {
  const metricCount = Number(details?.metricCount);
  const derivedMetricCount = Number(details?.derivedMetricCount);
  if (!Number.isFinite(metricCount) || !Number.isFinite(derivedMetricCount)) return null;
  if (metricCount < 0 || derivedMetricCount < 0) return null;
  return `${metricCount} metric(s) and ${derivedMetricCount} equation(s) still live here.`;
}

function messageOf(cause: unknown, fallback: string): { message: string; detail?: string } {
  const message = cause instanceof Error ? cause.message : fallback;
  return {
    message,
    ...(cause instanceof ApiRequestError ? { detail: blockedDetail(cause.details) ?? undefined } : {}),
  };
}

export function NamespaceCreateDialog({
  open,
  onOpenChange,
  onCreated,
  finalFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (namespace: Namespace) => void | Promise<void>;
  finalFocus?: RefObject<HTMLElement | null>;
}): React.ReactNode {
  const [name, setName] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function reset() {
    setName("");
    setError(null);
  }

  function changeOpen(next: boolean) {
    if (pending) return;
    if (!next) reset();
    onOpenChange(next);
  }

  async function create() {
    const trimmed = name.trim();
    if (!trimmed || pending) return;
    setPending(true);
    setError(null);
    try {
      const created = await createNamespaceRequest(trimmed);
      reset();
      await onCreated(created);
      onOpenChange(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not create namespace.");
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent aria-label="Create namespace" finalFocus={finalFocus}>
        <DialogHeader>
          <DialogTitle>Create namespace</DialogTitle>
          <DialogDescription>A namespace scopes metric and equation names.</DialogDescription>
        </DialogHeader>
        {error ? <Alert variant="danger" role="alert"><AlertDescription>{error}</AlertDescription></Alert> : null}
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <Label htmlFor="namespace-create-name">Namespace name</Label>
          <Input
            id="namespace-create-name"
            autoFocus
            value={name}
            maxLength={63}
            disabled={pending}
            onChange={(event) => setName(event.target.value)}
          />
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => changeOpen(false)}>Cancel</Button>
            <Button type="submit" size="sm" disabled={pending || !name.trim()}>{pending ? "Creating…" : "Create namespace"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function NamespaceManager({
  initialNamespaces,
  canRead,
  canWrite,
}: {
  initialNamespaces: Namespace[];
  canRead: boolean;
  canWrite: boolean;
}): React.ReactNode {
  const router = useRouter();
  const queryClient = useQueryClient();
  const dialogTriggerRef = useRef<HTMLElement | null>(null);
  const namespacesQuery = useQuery({
    queryKey: ["control", "namespaces"],
    queryFn: ({ signal }) => listNamespacesRequest(signal),
    initialData: { namespaces: initialNamespaces },
    enabled: canRead,
  });
  const namespaces = namespacesQuery.data?.namespaces ?? initialNamespaces;
  const [createOpen, setCreateOpen] = useState(false);
  const [rename, setRename] = useState<{ namespace: Namespace; name: string } | null>(null);
  const [remove, setRemove] = useState<Namespace | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<{ message: string; detail?: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function refresh() {
    await queryClient.invalidateQueries({ queryKey: ["control", "namespaces"], exact: true, refetchType: "none" });
    router.refresh();
  }

  function updateNamespaces(transform: (current: Namespace[]) => Namespace[]) {
    queryClient.setQueryData<{ namespaces: Namespace[] }>(["control", "namespaces"], (current) =>
      current ? { namespaces: transform(current.namespaces) } : current,
    );
  }

  async function recoverStale(namespaceId: string, typed: string | null) {
    const fresh = await queryClient.fetchQuery({
      queryKey: ["control", "namespaces"],
      queryFn: ({ signal }) => listNamespacesRequest(signal),
    });
    const survivor = fresh.namespaces.find(({ id }) => id === namespaceId);
    if (!survivor) {
      setRename(null);
      setRemove(null);
      setError(null);
      return;
    }
    if (typed === null) setRemove(survivor);
    else setRename({ namespace: survivor, name: typed });
    setError({
      message: "Namespace was changed by another request",
      detail: typed === null
        ? `It is now “${survivor.name}”. Confirm the deletion again to proceed.`
        : `It is now “${survivor.name}”. Submit again to apply your change.`,
    });
  }

  async function run(action: () => Promise<void>, stale?: () => Promise<void>) {
    setPending(true);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (cause) {
      if (cause instanceof ApiRequestError && cause.message === "Namespace was changed by another request" && stale) {
        await stale();
      } else {
        setError(messageOf(cause, "Could not update namespaces."));
      }
    } finally {
      setPending(false);
    }
  }

  const columns = useMemo<ColumnDef<Namespace, unknown>[]>(() => [
    {
      accessorKey: "name",
      header: "Namespace",
      cell: ({ row }) => <>{row.original.name}{row.original.isDefault ? <Badge variant="info" className="ml-2">default</Badge> : null}</>,
    },
    { accessorKey: "metricCount", header: "Metrics", meta: { numeric: true } },
    { accessorKey: "derivedMetricCount", header: "Equations", meta: { numeric: true } },
    {
      id: "actions",
      header: "Actions",
      meta: { actions: true, width: "180px" },
      cell: ({ row }) => {
        const namespace = row.original;
        const disabled = !canWrite || namespace.isDefault || pending;
        return (
          <div className="flex justify-end gap-1">
            <Button type="button" variant="outline" size="xs" disabled={disabled} title={namespace.isDefault ? DEFAULT_IMMUTABLE_REASON : undefined} aria-label={`Rename ${namespace.name}`} onClick={(event) => { dialogTriggerRef.current = event.currentTarget; setError(null); setNotice(null); setRename({ namespace, name: namespace.name }); }}>Rename</Button>
            <MoreActionsMenu
              disabled={disabled}
              actions={[{
                label: "Delete namespace…",
                destructive: true,
                onSelect: (trigger) => {
                  if (trigger) dialogTriggerRef.current = trigger;
                  setError(null);
                  setNotice(null);
                  setRemove(namespace);
                },
              }]}
            />
          </div>
        );
      },
    },
  ], [canWrite, pending]);

  if (!canRead) {
    return (
      <View>
        <ViewHeader title="Namespaces" />
        <Toolbar><span className="text-muted-foreground">Capability required</span></Toolbar>
        <Surface center label="Namespaces unavailable"><Empty><EmptyHeader><EmptyTitle>Namespaces unavailable</EmptyTitle><EmptyDescription>This session is missing definitions:read.</EmptyDescription></EmptyHeader></Empty></Surface>
      </View>
    );
  }

  return (
    <View>
      <ViewHeader title="Namespaces" caption="A namespace scopes metric and equation names. Renaming one never changes a saved link." actions={canWrite ? <Button type="button" size="sm" onClick={(event) => { dialogTriggerRef.current = event.currentTarget; setCreateOpen(true); }}>New namespace</Button> : undefined} />
      <Toolbar><span className="text-muted-foreground">Showing</span><span className="font-mono tabular-nums">{namespaces.length}</span><span className="text-muted-foreground">{namespaces.length === 1 ? "namespace" : "namespaces"}</span></Toolbar>
      <Surface label="Namespaces">
        {notice ? <Alert variant="ok" role="status" className="m-2"><AlertDescription>{notice}</AlertDescription></Alert> : null}
        {namespacesQuery.error ? <Alert variant="danger" role="alert" className="m-2"><AlertDescription>{messageOf(namespacesQuery.error, "Could not load namespaces.").message}</AlertDescription></Alert> : null}
        {error ? <Alert variant="danger" role="alert" className="m-2"><AlertDescription>{error.message}{error.detail ? <> {error.detail}</> : null}</AlertDescription></Alert> : null}
        <DataTable columns={columns} rows={namespaces} getRowId={(namespace) => namespace.id} label="Namespaces" empty="No namespaces are available." />
      </Surface>
      <NamespaceCreateDialog open={createOpen} onOpenChange={setCreateOpen} finalFocus={dialogTriggerRef} onCreated={async (created) => { updateNamespaces((current) => [...current, created]); await refresh(); setNotice(`Created namespace ${created.name}.`); }} />
      <Dialog open={rename !== null} onOpenChange={(open) => { if (!pending && !open) { setRename(null); setError(null); } }}>
        <DialogContent aria-label={rename ? `Rename ${rename.namespace.name}` : "Rename namespace"} finalFocus={dialogTriggerRef}>
          <DialogHeader><DialogTitle>{rename ? `Rename ${rename.namespace.name}` : "Rename namespace"}</DialogTitle><DialogDescription>Renaming a namespace does not change saved links.</DialogDescription></DialogHeader>
          <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); if (!rename || !rename.name.trim()) return; void run(async () => { const renamed = await renameNamespaceRequest(rename.namespace, rename.name.trim()); updateNamespaces((current) => current.map((namespace) => namespace.id === renamed.id ? renamed : namespace)); await refresh(); setRename(null); setNotice(`Renamed namespace to ${renamed.name}.`); }, () => recoverStale(rename.namespace.id, rename.name.trim())); }}>
            <Label htmlFor="namespace-rename-name">Namespace name</Label>
            <Input id="namespace-rename-name" autoFocus value={rename?.name ?? ""} maxLength={63} disabled={pending} onChange={(event) => rename && setRename({ ...rename, name: event.target.value })} />
            <DialogFooter><Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => setRename(null)}>Cancel</Button><Button type="submit" size="sm" disabled={pending || !rename?.name.trim()}>{pending ? "Renaming…" : "Rename namespace"}</Button></DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <Dialog open={remove !== null} onOpenChange={(open) => { if (!pending && !open) { setRemove(null); setError(null); } }}>
        <DialogContent aria-label={remove ? `Delete ${remove.name}?` : "Delete namespace"} finalFocus={dialogTriggerRef}>
          <DialogHeader><DialogTitle>{remove ? `Delete ${remove.name}?` : "Delete namespace"}</DialogTitle><DialogDescription>{remove ? `${remove.metricCount} metric(s) and ${remove.derivedMetricCount} equation(s); a namespace can only be deleted while empty.` : ""}</DialogDescription></DialogHeader>
          <DialogFooter><Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => setRemove(null)}>Cancel</Button><Button type="button" variant="destructive" size="sm" disabled={pending} onClick={() => remove && void run(async () => { await deleteNamespaceRequest(remove); const name = remove.name; updateNamespaces((current) => current.filter((namespace) => namespace.id !== remove.id)); await refresh(); setRemove(null); setNotice(`Deleted namespace ${name}.`); }, () => recoverStale(remove.id, null))}>{pending ? "Deleting…" : "Delete namespace"}</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </View>
  );
}
