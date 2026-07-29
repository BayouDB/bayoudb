"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";

import { granularityPreset, keyBindingLines } from "@/lib/ui/authoring-model";

import { api, ApiRequestError, type Definition, type DefinitionActivity } from "./api";
import { DataTable, type Column } from "./data-table";
import { Badge, EmptyState, Notice, StatusDot, Surface, Toolbar, ViewHeader } from "./primitives";

const ACTIVITY_POLL_MS = 1_000;

function CollectionActivity({ metricId }: { metricId: string }) {
  const [activity, setActivity] = useState<DefinitionActivity | null>(null);

  useEffect(() => {
    let active = true;
    let timer: number | undefined;

    const poll = async () => {
      if (!active || document.visibilityState !== "visible") return;
      try {
        const next = await api<DefinitionActivity>(`/api/control/definitions/${metricId}/activity`);
        if (active) setActivity(next);
      } catch (error) {
        if (error instanceof ApiRequestError && error.status === 401) {
          active = false;
          return;
        }
      }
      if (active && document.visibilityState === "visible") {
        timer = window.setTimeout(() => void poll(), ACTIVITY_POLL_MS);
      }
    };

    const onVisibilityChange = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      timer = undefined;
      if (document.visibilityState === "visible") void poll();
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    if (document.visibilityState === "visible") void poll();
    return () => {
      active = false;
      if (timer !== undefined) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [metricId]);

  const received = activity?.hasRows === true;
  return (
    <span className="nowrap" title={activity?.latestBucket ? `Latest bucket ${activity.latestBucket}; ${activity.rowCount} stored rows` : undefined}>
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
  const [definitions, setDefinitions] = useState(initialDefinitions);
  const [message, setMessage] = useState<string | null>(initialNotice ?? null);
  const [error, setError] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);

  const refreshDefinitions = useCallback(async () => {
    const result = await api<{ definitions: Definition[] }>("/api/control/definitions");
    setDefinitions(result.definitions);
    router.refresh();
  }, [router]);

  const toggle = useCallback(async (definition: Definition) => {
    setPendingId(definition.id);
    setMessage(null);
    setError(null);
    try {
      await api(`/api/control/definitions/${definition.id}/enabled`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: !definition.enabled, revision: definition.revision }),
      });
      await refreshDefinitions();
      setMessage(`Definition ${definition.enabled ? "disabled" : "enabled"}.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not update definition.");
    } finally {
      setPendingId(null);
    }
  }, [refreshDefinitions]);

  const remove = useCallback(async (definition: Definition) => {
    if (!window.confirm(`Soft-delete “${definition.name}”? Collection stops, while versions and ClickHouse history are preserved. Phase 4 does not provide restore.`)) return;
    setPendingId(definition.id);
    setMessage(null);
    setError(null);
    try {
      await api(`/api/control/definitions/${definition.id}?revision=${definition.revision}`, { method: "DELETE" });
      await refreshDefinitions();
      setMessage("Definition soft-deleted; versions, associations, and historical data were preserved.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not delete definition.");
    } finally {
      setPendingId(null);
    }
  }, [refreshDefinitions]);

  const columns = useMemo<Array<Column<Definition>>>(() => [
    {
      header: "Metric",
      cell: (definition) => (
        <span>
          <strong>{definition.name}</strong>{" "}
          <code className="faint">{definition.id}</code>
        </span>
      ),
    },
    {
      header: "State",
      cell: (definition) => (
        <Badge tone={definition.schedulingStatus === "scheduled" ? "ok" : definition.schedulingStatus === "unscheduled" ? "warn" : "off"}>
          {definition.schedulingStatus}
        </Badge>
      ),
    },
    { header: "Value", cell: (definition) => <code>{definition.valueType}</code> },
    {
      // Which events a metric actually fires on is not visible from its
      // descriptors alone: an unbound association means every value on that
      // index, a bound one means only the values listed. Showing both side by
      // side is how an operator spots the metric that is wider than intended.
      header: "Index",
      cell: (definition) => definition.descriptors.length ? (
        <ul>
          {definition.descriptors.map(({ id, name, keyBinding }) => (
            <li key={id} className="nowrap">
              {name}{" "}
              {keyBinding?.length
                ? <code>{keyBindingLines(keyBinding).join(" · ")}</code>
                : <span className="faint">every value</span>}
            </li>
          ))}
        </ul>
      ) : <span className="faint">—</span>,
    },
    {
      header: "Bucket",
      numeric: true,
      cell: (definition) => <span>{definition.granularitySeconds}s · {granularityPreset(String(definition.granularitySeconds))}</span>,
    },
    { header: "Version", numeric: true, cell: (definition) => `v${definition.version}` },
    { header: "Collection", cell: (definition) => <CollectionActivity metricId={definition.metricId} /> },
    {
      header: "Actions",
      actions: true,
      cell: (definition) => (
        <>
          <Link className="btn sm" href={`/metrics/${definition.id}`} aria-label={`Edit ${definition.name}`}>Edit</Link>
          {canWrite ? (
            <>
              <button className="btn sm" type="button" disabled={pendingId === definition.id} onClick={() => void toggle(definition)} aria-label={`${definition.enabled ? "Disable" : "Enable"} ${definition.name}`}>
                {definition.enabled ? "Disable" : "Enable"}
              </button>
              <button className="btn danger sm" type="button" disabled={pendingId === definition.id} onClick={() => void remove(definition)} aria-label={`Soft-delete ${definition.name}`}>
                Delete…
              </button>
            </>
          ) : null}
        </>
      ),
    },
  ], [canWrite, pendingId, remove, toggle]);

  const scheduled = definitions.filter(({ schedulingStatus }) => schedulingStatus === "scheduled").length;
  const unscheduled = definitions.filter(({ schedulingStatus }) => schedulingStatus === "unscheduled").length;

  return (
    <main className="view">
      <ViewHeader
        title="Metrics"
        caption="Extraction definitions and collection state"
        actions={canWrite ? <Link className="btn primary" href="/metrics/new">New metric</Link> : undefined}
      />
      <Toolbar>
        <span><strong className="num">{definitions.length}</strong> definitions</span>
        <Badge tone="ok">{scheduled} scheduled</Badge>
        {unscheduled ? <Badge tone="warn">{unscheduled} unscheduled</Badge> : null}
        <span className="spacer" />
        <span className="faint">Breaking edits preserve history as a new version.</span>
      </Toolbar>
      <Surface label="Metric definitions">
        {message ? <Notice tone="ok">{message}</Notice> : null}
        {error ? <Notice tone="danger">{error}</Notice> : null}
        <DataTable
          columns={columns}
          rows={definitions}
          rowKey={(definition) => definition.id}
          empty={<EmptyState title="No metric definitions" detail="Create a definition from a retained event instance." action={canWrite ? <Link className="btn primary" href="/metrics/new">New metric</Link> : undefined} />}
          label="Metric definitions"
          rowClass={(definition) => definition.schedulingStatus === "disabled" ? "dim" : undefined}
        />
      </Surface>
    </main>
  );
}
