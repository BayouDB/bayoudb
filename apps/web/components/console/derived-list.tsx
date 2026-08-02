"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import { useRouter } from "next/navigation";
import { useCallback, useMemo, useState } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import type { DerivedMetricStatus } from "@/lib/db/derived";

import { api } from "./api";
import { DataTable } from "./data-table";
import { DerivedWizard, type DerivedView } from "./derived-wizard";
import { Surface, Toolbar, View, ViewHeader } from "./primitives";

const STATUS_TONE: Record<DerivedMetricStatus, "ok" | "warn" | "off"> = {
  current: "ok",
  needs_review: "warn",
  disabled: "off",
};

/**
 * The derived-metric index, and the wizard it opens.
 *
 * Authoring is a mode of this view rather than a route of its own: a derived
 * metric has no grounding sample to deep-link to, so there is nothing for a
 * separate URL to restore that the list does not already hold.
 */
export function DerivedList({
  initialDefinitions,
  canWrite,
}: {
  initialDefinitions: DerivedView[];
  canWrite: boolean;
}) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<{ view: DerivedView | null } | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);

  const { data } = useQuery({
    queryKey: ["control", "derived"],
    queryFn: ({ signal }) => api<{ definitions: DerivedView[] }>("/api/control/derived", { signal }),
    initialData: { definitions: initialDefinitions },
  });
  const definitions = data.definitions;

  const refresh = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: ["control", "derived"], exact: true });
    router.refresh();
  }, [queryClient, router]);

  const toggleMutation = useMutation({
    mutationFn: (view: DerivedView) => api(`/api/control/derived/${view.definitionId}/enabled`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: !view.enabled, revision: view.revision }),
    }),
    onSuccess: async (_, view) => {
      await refresh();
      setMessage(`Derived metric ${view.enabled ? "disabled" : "enabled"}.`);
    },
  });

  const removeMutation = useMutation({
    mutationFn: (view: DerivedView) => api(`/api/control/derived/${view.definitionId}?revision=${view.revision}`, { method: "DELETE" }),
    onSuccess: async () => {
      await refresh();
      setMessage("Derived metric soft-deleted; its published versions were preserved.");
    },
  });

  const toggle = useCallback(async (view: DerivedView) => {
    setPendingId(view.definitionId);
    setMessage(null);
    setError(null);
    try {
      await toggleMutation.mutateAsync(view);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not update derived metric.");
    } finally {
      setPendingId(null);
    }
  }, [toggleMutation]);

  const remove = useCallback(async (view: DerivedView) => {
    if (!window.confirm(`Soft-delete “${view.name}”? Queries stop resolving it, while its published versions are preserved.`)) return;
    setPendingId(view.definitionId);
    setMessage(null);
    setError(null);
    try {
      await removeMutation.mutateAsync(view);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not delete derived metric.");
    } finally {
      setPendingId(null);
    }
  }, [removeMutation]);

  const columns = useMemo<Array<ColumnDef<DerivedView, unknown>>>(() => [
    {
      id: "name",
      header: "Derived metric",
      accessorFn: (view) => view.name,
      cell: ({ row }) => (
        <span>
          <strong>{row.original.name}</strong>
          {row.original.description ? <span className="text-muted-foreground"> — {row.original.description}</span> : null}
        </span>
      ),
    },
    {
      id: "status",
      header: "Status",
      accessorFn: (view) => view.status,
      cell: ({ row }) => (
        <Badge variant={STATUS_TONE[row.original.status]}>{row.original.status.replace("_", " ")}</Badge>
      ),
    },
    {
      id: "formula",
      header: "Formula",
      accessorFn: (view) => view.currentVersion.formulaSummary,
      cell: ({ row }) => <code>{row.original.currentVersion.formulaSummary}</code>,
    },
    {
      id: "bucket",
      header: "Minimum bucket",
      accessorFn: (view) => view.currentVersion.minimumGranularitySeconds,
      meta: { numeric: true },
      cell: ({ row }) => <span>{row.original.currentVersion.minimumGranularitySeconds} seconds</span>,
    },
    {
      id: "version",
      header: "Version",
      accessorFn: (view) => view.currentVersion.version,
      meta: { numeric: true },
      cell: ({ row }) => `v${row.original.currentVersion.version}`,
    },
    {
      id: "actions",
      header: "Actions",
      enableSorting: false,
      meta: { actions: true },
      cell: ({ row }) => {
        const view = row.original;
        return (
          <div className="inline-flex items-center gap-1">
            <Button variant="outline" size="xs" type="button" aria-label={`Edit ${view.name}`} onClick={() => setEditing({ view })}>Edit</Button>
            {canWrite ? (
              <>
                <Button variant="outline" size="xs" type="button" disabled={pendingId === view.definitionId} aria-label={`${view.enabled ? "Disable" : "Enable"} ${view.name}`} onClick={() => void toggle(view)}>
                  {view.enabled ? "Disable" : "Enable"}
                </Button>
                <Button variant="destructive" size="xs" type="button" disabled={pendingId === view.definitionId} aria-label={`Soft-delete ${view.name}`} onClick={() => void remove(view)}>
                  Delete…
                </Button>
              </>
            ) : null}
          </div>
        );
      },
    },
  ], [canWrite, pendingId, remove, toggle]);

  if (editing) {
    return (
      <DerivedWizard
        definition={editing.view}
        onClose={() => {
          setEditing(null);
          void refresh();
        }}
      />
    );
  }

  const needsReview = definitions.filter(({ status }) => status === "needs_review").length;

  return (
    <View>
      <ViewHeader
        title="Derived metrics"
        caption="Arithmetic over published metric versions"
        actions={canWrite ? <Button size="sm" type="button" onClick={() => setEditing({ view: null })}>New derived metric</Button> : undefined}
      />
      <Toolbar>
        <span><strong className="font-mono tabular-nums">{definitions.length}</strong> derived metrics</span>
        {needsReview ? <Badge variant="warn">{needsReview} need review</Badge> : null}
        <span className="ml-auto text-muted-foreground">A version-bearing edit publishes a new immutable version.</span>
      </Toolbar>
      <Surface label="Derived metrics">
        {message ? <Alert variant="ok" className="m-2"><AlertDescription>{message}</AlertDescription></Alert> : null}
        {error ? <Alert variant="danger" className="m-2"><AlertDescription>{error}</AlertDescription></Alert> : null}
        <DataTable
          columns={columns}
          rows={definitions}
          getRowId={(view) => view.definitionId}
          empty={(
            <Empty>
              <EmptyHeader>
                <EmptyTitle>No derived metrics</EmptyTitle>
                <EmptyDescription>Combine two published metrics into a rate, share, or difference.</EmptyDescription>
              </EmptyHeader>
              {canWrite ? <EmptyContent><Button size="sm" type="button" onClick={() => setEditing({ view: null })}>New derived metric</Button></EmptyContent> : null}
            </Empty>
          )}
          label="Derived metrics"
          rowMuted={(view) => !view.enabled}
          initialSorting={[{ id: "name", desc: false }]}
        />
      </Surface>
    </View>
  );
}
