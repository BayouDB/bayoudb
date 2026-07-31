"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useMemo, useState } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { granularityPreset, keyBindingLines } from "@/lib/ui/authoring-model";

import { api, type Definition, type DefinitionActivity } from "./api";
import { DataTable } from "./data-table";
import { StatusDot, Surface, Toolbar, View, ViewHeader } from "./primitives";

function CollectionActivity({ metricId }: { metricId: string }) {
  const { data: activity } = useQuery({
    queryKey: ["control", "definition-activity", metricId],
    queryFn: ({ signal }) => api<DefinitionActivity>(`/api/control/definitions/${metricId}/activity`, { signal }),
    refetchInterval: 1_000,
    refetchIntervalInBackground: false,
  });

  const received = activity?.hasRows === true;
  return (
    <span className="whitespace-nowrap" title={activity?.latestBucket ? `Latest bucket ${activity.latestBucket}; ${activity.rowCount} stored rows` : undefined}>
      <StatusDot tone={received ? "ok" : "off"} label={received ? "Data received" : "Awaiting data"} />{" "}
      {received ? "Data received" : "Awaiting data"}
    </span>
  );
}

export function MetricList({
  initialDefinitions,
  canWrite,
  initialNotice,
}: {
  initialDefinitions: Definition[];
  canWrite: boolean;
  initialNotice?: string | null;
}) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [message, setMessage] = useState<string | null>(initialNotice ?? null);
  const [error, setError] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const { data } = useQuery({
    queryKey: ["control", "definitions"],
    queryFn: ({ signal }) => api<{ definitions: Definition[] }>("/api/control/definitions", { signal }),
    initialData: { definitions: initialDefinitions },
  });
  const definitions = data.definitions;

  const refreshDefinitions = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: ["control", "definitions"], exact: true });
    router.refresh();
  }, [queryClient, router]);

  const toggleMutation = useMutation({
    mutationFn: (definition: Definition) => api(`/api/control/definitions/${definition.id}/enabled`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: !definition.enabled, revision: definition.revision }),
    }),
    onSuccess: async (_, definition) => {
      await refreshDefinitions();
      setMessage(`Definition ${definition.enabled ? "disabled" : "enabled"}.`);
    },
  });

  const removeMutation = useMutation({
    mutationFn: (definition: Definition) => api(`/api/control/definitions/${definition.id}?revision=${definition.revision}`, { method: "DELETE" }),
    onSuccess: async () => {
      await refreshDefinitions();
      setMessage("Definition soft-deleted; versions, associations, and historical data were preserved.");
    },
  });

  const toggle = useCallback(async (definition: Definition) => {
    setPendingId(definition.id);
    setMessage(null);
    setError(null);
    try {
      await toggleMutation.mutateAsync(definition);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not update definition.");
    } finally {
      setPendingId(null);
    }
  }, [toggleMutation]);

  const remove = useCallback(async (definition: Definition) => {
    if (!window.confirm(`Soft-delete “${definition.name}”? Collection stops, while versions and ClickHouse history are preserved. Phase 4 does not provide restore.`)) return;
    setPendingId(definition.id);
    setMessage(null);
    setError(null);
    try {
      await removeMutation.mutateAsync(definition);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not delete definition.");
    } finally {
      setPendingId(null);
    }
  }, [removeMutation]);

  const columns = useMemo<Array<ColumnDef<Definition, unknown>>>(() => [
    {
      id: "name",
      header: "Metric",
      accessorFn: (definition) => definition.name,
      cell: ({ row }) => (
        <span>
          <strong>{row.original.name}</strong>{" "}
          <code className="text-muted-foreground">{row.original.id}</code>
        </span>
      ),
    },
    {
      id: "state",
      header: "State",
      accessorFn: (definition) => definition.schedulingStatus,
      cell: ({ row }) => (
        <Badge variant={row.original.schedulingStatus === "scheduled" ? "ok" : row.original.schedulingStatus === "unscheduled" ? "warn" : "off"}>
          {row.original.schedulingStatus}
        </Badge>
      ),
    },
    {
      id: "value",
      header: "Value",
      accessorFn: (definition) => definition.valueType,
      cell: ({ row }) => <code>{row.original.valueType}</code>,
    },
    {
      // Which events a metric actually fires on is not visible from its
      // descriptors alone: an unbound association means every value on that
      // index, a bound one means only the values listed.
      id: "index",
      header: "Index",
      accessorFn: (definition) => definition.descriptors.map(({ name, keyBinding }) => `${name}:${keyBindingLines(keyBinding).join("|")}`).join(";"),
      cell: ({ row }) => row.original.descriptors.length ? (
        <ul>
          {row.original.descriptors.map(({ id, name, keyBinding }) => (
            <li key={id} className="whitespace-nowrap">
              {name}{" "}
              {keyBinding?.length
                ? <code>{keyBindingLines(keyBinding).join(" · ")}</code>
                : <span className="text-muted-foreground">every value</span>}
            </li>
          ))}
        </ul>
      ) : <span className="text-muted-foreground">—</span>,
    },
    {
      id: "bucket",
      header: "Bucket",
      accessorFn: (definition) => definition.granularitySeconds,
      meta: { numeric: true },
      cell: ({ row }) => <span>{row.original.granularitySeconds}s · {granularityPreset(String(row.original.granularitySeconds))}</span>,
    },
    {
      id: "metric-version",
      header: "Version",
      accessorFn: (definition) => definition.version,
      meta: { numeric: true },
      cell: ({ row }) => `v${row.original.version}`,
    },
    {
      id: "collection",
      header: "Collection",
      enableSorting: false,
      cell: ({ row }) => <CollectionActivity metricId={row.original.metricId} />,
    },
    {
      id: "actions",
      header: "Actions",
      enableSorting: false,
      meta: { actions: true },
      cell: ({ row }) => {
        const definition = row.original;
        return (
          <div className="inline-flex items-center gap-1">
            <Link className={buttonVariants({ variant: "outline", size: "xs" })} href={`/metrics/${definition.id}`} aria-label={`Edit ${definition.name}`}>Edit</Link>
            {canWrite ? (
              <>
                <Button variant="outline" size="xs" type="button" disabled={pendingId === definition.id} onClick={() => void toggle(definition)} aria-label={`${definition.enabled ? "Disable" : "Enable"} ${definition.name}`}>
                  {definition.enabled ? "Disable" : "Enable"}
                </Button>
                <Button variant="destructive" size="xs" type="button" disabled={pendingId === definition.id} onClick={() => void remove(definition)} aria-label={`Soft-delete ${definition.name}`}>
                  Delete…
                </Button>
              </>
            ) : null}
          </div>
        );
      },
    },
  ], [canWrite, pendingId, remove, toggle]);

  const scheduled = definitions.filter(({ schedulingStatus }) => schedulingStatus === "scheduled").length;
  const unscheduled = definitions.filter(({ schedulingStatus }) => schedulingStatus === "unscheduled").length;

  return (
    <View>
      <ViewHeader
        title="Metrics"
        caption="Extraction definitions and collection state"
        actions={canWrite ? <Button size="sm" render={<Link href="/metrics/new" />}>New metric</Button> : undefined}
      />
      <Toolbar>
        <span><strong className="font-mono tabular-nums">{definitions.length}</strong> definitions</span>
        <Badge variant="ok">{scheduled} scheduled</Badge>
        {unscheduled ? <Badge variant="warn">{unscheduled} unscheduled</Badge> : null}
        <span className="ml-auto text-muted-foreground">Breaking edits preserve history as a new version.</span>
      </Toolbar>
      <Surface label="Metric definitions">
        {message ? <Alert variant="ok" className="m-2"><AlertDescription>{message}</AlertDescription></Alert> : null}
        {error ? <Alert variant="danger" className="m-2"><AlertDescription>{error}</AlertDescription></Alert> : null}
        <DataTable
          columns={columns}
          rows={definitions}
          getRowId={(definition) => definition.id}
          empty={(
            <Empty>
              <EmptyHeader>
                <EmptyTitle>No metric definitions</EmptyTitle>
                <EmptyDescription>Create a definition from a retained event instance.</EmptyDescription>
              </EmptyHeader>
              {canWrite ? <EmptyContent><Button size="sm" render={<Link href="/metrics/new" />}>New metric</Button></EmptyContent> : null}
            </Empty>
          )}
          label="Metric definitions"
          rowMuted={(definition) => definition.schedulingStatus === "disabled"}
          initialSorting={[{ id: "name", desc: false }]}
        />
      </Surface>
    </View>
  );
}
