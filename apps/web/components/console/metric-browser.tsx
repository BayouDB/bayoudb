"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { PlusIcon } from "lucide-react";
import { CartesianGrid, Line, LineChart, XAxis, YAxis } from "recharts";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import type { DerivedMetricStatus } from "@/lib/db/derived";
import type { QueryResponse } from "@/lib/query/types";
import { grafanaExploreUrl, type GrafanaBridgeConfig, type GrafanaExploreSource } from "@/lib/integrations/grafana";
import { formatMeasurementValue, queryBrowserUrl, queryChartData, queryTableRows, sortBrowserSources, type BrowserTableRow } from "@/lib/ui/query-browser";
import { formatChartTimestamp } from "@/lib/ui/time";

import {
  api,
  listNamespacesRequest,
  metricBrowserUrl,
  previewRequest,
  type Definition,
  type DefinitionActivity,
  type MetricBrowserKindFilter,
  type Namespace,
} from "./api";
import { useConfirmationDialog } from "./confirmation-dialog";
import { DataTable } from "./data-table";
import { MoreActionsMenu } from "./more-actions-menu";
import type { DerivedView } from "./derived-types";
import { NamespaceCreateDialog } from "./namespace-manager";
import { Pane, StatusDot, Surface, Toolbar, type Tone, View, ViewHeader } from "./primitives";

type RowKind = "metric" | "derived_metric";

const STATUS_TONE: Record<DerivedMetricStatus, "ok" | "warn" | "off"> = {
  current: "ok",
  needs_review: "warn",
  disabled: "off",
};

function metricStatusText(status: Definition["schedulingStatus"]): string {
  if (status === "scheduled") return "enabled";
  if (status === "unscheduled") return "enabled · no active descriptor";
  return "disabled";
}

function catalogStatus(row: Row): { tone: Tone; label: string } {
  if (row.metric) {
    if (row.metric.schedulingStatus === "scheduled") return { tone: "ok", label: "Online" };
    if (row.metric.schedulingStatus === "unscheduled") return { tone: "warn", label: "Awaiting active descriptor" };
    return { tone: "off", label: "Offline" };
  }
  if (row.derived?.status === "current") return { tone: "ok", label: "Online" };
  if (row.derived?.status === "needs_review") return { tone: "warn", label: "Needs review" };
  return { tone: "off", label: "Offline" };
}

const DEPENDENCY_TEXT: Record<string, string> = {
  missing_version: "Pinned version is missing",
  missing_definition: "Pinned metric is missing",
  missing_current_version: "Source has no current version",
  ownership_mismatch: "Pinned version belongs to another metric",
  namespace_mismatch: "Source belongs to another namespace",
  non_queryable: "Aggregate does not suit the source value type",
};

/**
 * One pane below this width, two above it. The same number appears in the
 * layout's rail breakpoint, and the browser has to agree with it: at 900px the
 * rail collapses to icons and there is no room for a list beside a detail.
 */
const TWO_PANE_QUERY = "(min-width: 901px)";
const CREATE_NAMESPACE_VALUE = "__create_namespace__";

function subscribeToViewport(onChange: () => void): () => void {
  const media = window.matchMedia(TWO_PANE_QUERY);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}


type Row = {
  definitionId: string;
  kind: RowKind;
  name: string;
  description: string | null;
  /** Everything search matches beyond the name. */
  haystack: string;
  currentVersion: number;
  metric: Definition | null;
  derived: DerivedView | null;
};

function metricRows(definitions: Definition[]): Row[] {
  return definitions.map((definition) => ({
    definitionId: definition.id,
    kind: "metric",
    name: definition.name,
    description: definition.description,
    haystack: definition.description ?? "",
    currentVersion: definition.version,
    metric: definition,
    derived: null,
  }));
}

function derivedRows(definitions: DerivedView[]): Row[] {
  return definitions.map((view) => ({
    definitionId: view.definitionId,
    kind: "derived_metric",
    name: view.name,
    description: view.description,
    haystack: `${view.description ?? ""} ${view.currentVersion.formulaSummary}`,
    currentVersion: view.currentVersion.version,
    metric: null,
    derived: view,
  }));
}

function filterRows(rows: readonly Row[], q: string): Row[] {
  const needle = q.trim().toLowerCase();
  return needle
    ? rows.filter((row) => `${row.name} ${row.haystack}`.toLowerCase().includes(needle))
    : [...rows];
}

function errorText(cause: unknown, fallback: string): string | null {
  if (!cause) return null;
  return cause instanceof Error ? cause.message : fallback;
}

export function MetricBrowser({
  initialNamespaces,
  initialNamespaceId,
  initialMetrics,
  initialDerived,
  canWrite,
  canQuery,
  grafanaConfig = null,
}: {
  initialNamespaces: Namespace[];
  initialNamespaceId: string;
  initialMetrics: Definition[];
  initialDerived: DerivedView[];
  canWrite: boolean;
  canQuery: boolean;
  grafanaConfig?: GrafanaBridgeConfig | null;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const { confirm, dialog: confirmationDialog } = useConfirmationDialog();
  const twoPane = useSyncExternalStore(
    subscribeToViewport,
    () => window.matchMedia(TWO_PANE_QUERY).matches,
    () => true,
  );
  const namespacesQuery = useQuery({
    queryKey: ["control", "namespaces"],
    queryFn: ({ signal }) => listNamespacesRequest(signal),
    initialData: { namespaces: initialNamespaces },
  });
  const namespaces = namespacesQuery.data?.namespaces ?? [];
  const namespaceError = errorText(namespacesQuery.error, "Could not load namespaces.");
  const defaultNamespace = namespaces.find(({ isDefault }) => isDefault) ?? namespaces[0] ?? null;
  const requestedNamespaceId = searchParams.get("namespace");
  const namespace = namespaces.find(({ id }) => id === requestedNamespaceId) ?? defaultNamespace;
  const namespaceId = namespace?.id ?? initialNamespaceId;
  const kindParameters = searchParams.getAll("kind");
  const kind: MetricBrowserKindFilter =
    kindParameters.length === 1 && (kindParameters[0] === "metrics" || kindParameters[0] === "derived")
      ? kindParameters[0]
      : "all";
  const q = searchParams.get("q") ?? "";
  const requestedSelected = searchParams.get("selected");
  const noticeParameters = searchParams.getAll("notice");
  const creationNotice = noticeParameters.length === 1
    && (noticeParameters[0] === "metric-created" || noticeParameters[0] === "equation-published")
    ? noticeParameters[0]
    : null;
  const [searchDraft, setSearchDraft] = useState(q);
  const [searchOwned, setSearchOwned] = useState(false);
  if (!searchOwned && searchDraft !== q) setSearchDraft(q);
  if (searchOwned && (searchDraft.trim() ? searchDraft : "") === q) setSearchOwned(false);
  const filterSearch = searchOwned ? searchDraft : q;
  const [notice, setNotice] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [resultMode, setResultMode] = useState<"chart" | "table">("chart");
  const [kindMessage, setKindMessage] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const detailHeadingRef = useRef<HTMLHeadingElement>(null);
  const emptyActionRef = useRef<HTMLAnchorElement>(null);
  const restoreFocusTo = useRef<string | null>(null);
  const namespaceTriggerRef = useRef<HTMLButtonElement>(null);
  const [createNamespaceOpen, setCreateNamespaceOpen] = useState(false);
  const canonicalUrl = useMemo(
    () => metricBrowserUrl({ namespaceId, kind, q, selected: requestedSelected, notice: creationNotice }),
    [creationNotice, kind, namespaceId, q, requestedSelected],
  );
  const navigate = useCallback(
    (next: { kind?: MetricBrowserKindFilter; namespaceId?: string; q?: string | null; selected?: string | null }, mode: "push" | "replace") => {
      const url = metricBrowserUrl({
        namespaceId: next.namespaceId ?? namespaceId,
        kind: next.kind ?? kind,
        q: next.q === undefined ? q : next.q,
        selected: next.selected === undefined ? requestedSelected : next.selected,
      });
      if (mode === "push") router.push(url);
      else router.replace(url);
    },
    [kind, namespaceId, q, requestedSelected, router],
  );
  const catalogQuery = useQuery({
    queryKey: ["control", "catalog", namespaceId],
    queryFn: ({ signal }) =>
      Promise.all([
        api<{ definitions: Definition[] }>(`/api/control/definitions?namespaceId=${namespaceId}`, { signal }),
        api<{ definitions: DerivedView[] }>(`/api/control/derived?namespaceId=${namespaceId}`, { signal }),
      ]).then(([metrics, derived]) => ({ metrics: metrics.definitions, derived: derived.definitions })),
    initialData: namespaceId === initialNamespaceId ? { metrics: initialMetrics, derived: initialDerived } : undefined,
    enabled: !namespaceError && Boolean(namespaceId),
  });
  const catalogError = errorText(catalogQuery.error, "Could not load this namespace's catalog.");
  const rows = useMemo(
    () => sortBrowserSources([...metricRows(catalogQuery.data?.metrics ?? []), ...derivedRows(catalogQuery.data?.derived ?? [])]),
    [catalogQuery.data],
  );
  const searchedRows = useMemo(() => filterRows(rows, filterSearch), [filterSearch, rows]);
  const metricMatches = searchedRows.filter(({ kind: rowKind }) => rowKind === "metric").length;
  const equationMatches = searchedRows.filter(({ kind: rowKind }) => rowKind === "derived_metric").length;
  const visible = useMemo(
    () => searchedRows.filter((row) => kind === "all" || (kind === "metrics" ? row.kind === "metric" : row.kind === "derived_metric")),
    [kind, searchedRows],
  );
  const filteredRows = searchedRows;
  const chosen = requestedSelected ? visible.find((row) => row.definitionId === requestedSelected) ?? null : null;
  const selected = chosen ?? (twoPane ? visible[0] ?? null : null);
  useEffect(() => {
    // A pending native-history update or back/forward traversal may precede
    // Next's search-parameter context. Never normalize from that older state.
    if (searchParams.toString() !== new URLSearchParams(window.location.search).toString()) return;
    if (namespacesQuery.isPending || catalogQuery.isPending || searchOwned) return;
    const target = metricBrowserUrl({ namespaceId, kind, q, selected: selected?.definitionId ?? null, notice: creationNotice });
    if (target !== `/metrics?${searchParams.toString()}`) window.history.replaceState(null, "", target);
  }, [catalogQuery.isPending, creationNotice, kind, namespaceId, namespacesQuery.isPending, q, searchOwned, searchParams, selected]);
  useEffect(() => {
    if (!searchOwned || (searchDraft.trim() ? searchDraft : "") === q) return;
    const target = metricBrowserUrl({ namespaceId, kind, q: searchDraft, selected: null });
    window.history.replaceState(null, "", target);
  }, [kind, namespaceId, q, searchDraft, searchOwned]);
  useEffect(() => {
    const restoreSearch = () => setSearchOwned(false);
    window.addEventListener("popstate", restoreSearch);
    return () => window.removeEventListener("popstate", restoreSearch);
  }, []);
  const previewNow = useRef(0);
  const [previewGeneration, setPreviewGeneration] = useState(0);
  const previewBucket = selected?.metric
    ? selected.metric.granularitySeconds
    : selected?.derived?.currentVersion.minimumGranularitySeconds ?? 0;
  const previewSourceVersionId = selected?.metric?.metricId ?? selected?.derived?.currentVersion.sourceVersionId ?? null;
  const previewEnabled = canQuery && Boolean(selected) && previewBucket > 0;
  const previewQuery = useQuery({
    queryKey: ["metric-preview", namespaceId, selected?.kind ?? null, selected?.definitionId ?? null, previewSourceVersionId, previewGeneration],
    queryFn: ({ signal }) => {
      previewNow.current = Date.now();
      return api<QueryResponse>("/api/query/v1", {
        method: "POST",
        signal,
        body: JSON.stringify(previewRequest({
          namespaceId,
          sourceKind: selected!.kind,
          definitionId: selected!.definitionId,
          bucketSeconds: previewBucket,
          valueType: selected!.metric?.valueType ?? "numeric",
          now: previewNow.current,
        })),
      });
    },
    enabled: previewEnabled,
    refetchOnWindowFocus: false,
    staleTime: Infinity,
  });
  const previewRows: BrowserTableRow[] = useMemo(
    () => (previewQuery.data ? queryTableRows(previewQuery.data) : []),
    [previewQuery.data],
  );
  const previewChart = useMemo(() => queryChartData(previewRows), [previewRows]);
  const previewChartConfig = useMemo<ChartConfig>(
    () => Object.fromEntries(
      previewChart.series.map((key, index) => [key, { label: key, color: `var(--chart-${(index % 5) + 1})` }]),
    ),
    [previewChart.series],
  );
  const refreshCatalog = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["control", "catalog", namespaceId], exact: true }),
      queryClient.invalidateQueries({ queryKey: ["control", "namespaces"], exact: true }),
    ]);
    router.refresh();
  }, [namespaceId, queryClient, router]);

  const toggleMutation = useMutation({
    mutationFn: (row: Row) =>
      row.metric
        ? api(`/api/control/definitions/${row.definitionId}/enabled`, {
            method: "PATCH",
            body: JSON.stringify({ enabled: !row.metric.enabled, revision: row.metric.revision }),
          })
        : api(`/api/control/derived/${row.definitionId}/enabled`, {
            method: "PATCH",
            body: JSON.stringify({ enabled: !row.derived!.enabled, revision: row.derived!.revision }),
          }),
  });

  const removeMutation = useMutation({
    mutationFn: (row: Row) =>
      row.metric
        ? api(`/api/control/definitions/${row.definitionId}?revision=${row.metric.revision}`, { method: "DELETE" })
        : api(`/api/control/derived/${row.definitionId}?revision=${row.derived!.revision}`, { method: "DELETE" }),
  });

  async function toggle(row: Row): Promise<void> {
    const rowEnabled = row.metric?.enabled ?? row.derived?.enabled ?? false;
    if (rowEnabled && !await confirm({
      title: `Disable ${row.metric ? "metric" : "equation"} “${row.name}”?`,
      description: row.metric
        ? "Collection stops after the engine receives the next snapshot. Existing versions and ClickHouse history are preserved."
        : "New queries stop resolving this equation. Its published versions are preserved.",
      confirmLabel: `Disable ${row.metric ? "metric" : "equation"}`,
      variant: "destructive",
    })) return;
    setPendingId(row.definitionId);
    setNotice(null);
    setFailure(null);
    try {
      await toggleMutation.mutateAsync(row);
      await refreshCatalog();
      setNotice(`${row.name} ${rowEnabled ? "disabled" : "enabled"}.`);
    } catch (cause) {
      setFailure(errorText(cause, "Could not update this metric."));
    } finally {
      setPendingId(null);
    }
  }

  async function remove(row: Row): Promise<void> {
    const kindWord = row.metric ? "Collection stops, while versions and ClickHouse history are preserved." : "Queries stop resolving it, while its published versions are preserved.";
    if (!await confirm({
      title: `Delete ${row.metric ? "metric" : "equation"} “${row.name}”?`,
      description: `${kindWord} This item cannot be restored in the console.`,
      confirmLabel: `Delete ${row.metric ? "metric" : "equation"}`,
      variant: "destructive",
    })) return;
    setPendingId(row.definitionId);
    setNotice(null);
    setFailure(null);
    // Focus has to land somewhere deliberate once the row it was on is gone.
    const index = visible.findIndex((candidate) => candidate.definitionId === row.definitionId);
    const successor = visible[index + 1] ?? visible[index - 1] ?? null;
    try {
      await removeMutation.mutateAsync(row);
      await refreshCatalog();
      restoreFocusTo.current = successor?.definitionId ?? null;
      navigate({ selected: successor?.definitionId ?? null }, "replace");
      setNotice(`${row.name} soft-deleted; its retained versions were preserved.`);
    } catch (cause) {
      setFailure(errorText(cause, "Could not delete this metric."));
    } finally {
      setPendingId(null);
    }
  }

  // Focus moves only where a keyboard operator is entitled to expect it: onto a
  // row that replaced a deleted one, or onto the detail heading after following
  // a row link in the one-pane layout.
  useEffect(() => {
    const target = restoreFocusTo.current;
    if (!target) return;
    restoreFocusTo.current = null;
    const link = listRef.current?.querySelector<HTMLAnchorElement>(`a[data-definition-id="${target}"]`);
    (link ?? emptyActionRef.current)?.focus();
  }, [visible]);

  const showDetail = twoPane || Boolean(chosen);
  useEffect(() => {
    if (!twoPane && chosen) detailHeadingRef.current?.focus();
  }, [chosen, twoPane]);

  const authoringSuffix = `?namespace=${namespaceId}&returnTo=${encodeURIComponent(canonicalUrl)}`;
  const newMetricHref = `/metrics/new${authoringSuffix}`;
  const newDerivedHref = `/metrics/derived/new${authoringSuffix}`;
  const editHref = selected
    ? selected.metric
      ? `/metrics/${selected.definitionId}${authoringSuffix}`
      : `/metrics/derived/${selected.definitionId}${authoringSuffix}`
    : null;

  const listActions = canWrite ? (
    <>
      <Link ref={emptyActionRef} className={buttonVariants({ size: "xs" })} href={newMetricHref}>New metric</Link>
      <Link className={buttonVariants({ size: "xs" })} href={newDerivedHref}>New equation</Link>
    </>
  ) : undefined;
  const list = (
    <MetricList
      listRef={listRef}
      rows={visible}
      catalogRows={rows.length}
      selectedId={selected?.definitionId ?? null}
      namespaceName={namespace?.name ?? ""}
      kind={kind}
      q={filterSearch}
      loading={catalogQuery.isPending}
      error={catalogError}
      onRetry={() => void catalogQuery.refetch()}
      hrefFor={(row) => metricBrowserUrl({ namespaceId, kind, q, selected: row.definitionId })}
      actions={listActions}
    />
  );
  const preview = { enabled: previewEnabled, loading: previewQuery.isFetching, error: errorText(previewQuery.error, "Could not load a preview."), rows: previewRows, chart: previewChart, chartConfig: previewChartConfig, mode: resultMode, onMode: setResultMode, onRefresh: () => setPreviewGeneration((generation) => generation + 1) };
  return (
    <>
    <View>
      <ViewHeader title="Metric catalog" caption={namespace ? `${namespace.name} · ${namespace.metricCount} metrics · ${namespace.derivedMetricCount} equations` : "Namespace-scoped catalog"} />
      <Toolbar>
        <Label htmlFor="browser-namespace">Namespace</Label>
        <Select
          items={[
            ...namespaces.map((item) => ({ value: item.id, label: item.name })),
            ...(canWrite ? [{ value: CREATE_NAMESPACE_VALUE, label: "Add" }] : []),
          ]}
          value={namespaceId}
          onValueChange={(value) => {
            if (!value || value === namespaceId) return;
            if (value === CREATE_NAMESPACE_VALUE) {
              queueMicrotask(() => setCreateNamespaceOpen(true));
              return;
            }
            navigate({ namespaceId: value, selected: null }, "push");
          }}
        >
          <SelectTrigger ref={namespaceTriggerRef} id="browser-namespace" size="sm">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {namespaces.map((item) => (
              <SelectItem key={`namespace:${item.id}`} value={item.id}>
                {item.name}
              </SelectItem>
            ))}
            {canWrite ? (
              <>
                <SelectSeparator />
                <SelectItem value={CREATE_NAMESPACE_VALUE} className="font-medium">
                  <PlusIcon aria-hidden="true" />
                  Add
                </SelectItem>
              </>
            ) : null}
          </SelectContent>
        </Select>
        <NamespaceCreateDialog
          open={createNamespaceOpen}
          onOpenChange={(open) => {
            setCreateNamespaceOpen(open);
            if (!open) queueMicrotask(() => namespaceTriggerRef.current?.focus());
          }}
          onCreated={async (created) => {
            await queryClient.invalidateQueries({ queryKey: ["control", "namespaces"], exact: true });
            navigate({ namespaceId: created.id, q: null, selected: null }, "push");
          }}
        />
        <ToggleGroup
          aria-label="Show"
          multiple
          value={kind === "all" ? ["metrics", "derived"] : [kind]}
          onValueChange={(values) => {
            const hasMetrics = values.includes("metrics");
            const hasDerived = values.includes("derived");
            if (!hasMetrics && !hasDerived) {
              setKindMessage("Show at least one type");
              return;
            }
            const next: MetricBrowserKindFilter = hasMetrics && hasDerived ? "all" : hasMetrics ? "metrics" : "derived";
            setKindMessage(null);
            if (next !== kind) navigate({ kind: next, selected: null }, "push");
          }}
          size="sm"
          variant="outline"
          spacing={0}
        >
          <ToggleGroupItem value="metrics" aria-label={`Show metrics, ${metricMatches} matches`}>Metrics {metricMatches}</ToggleGroupItem>
          <ToggleGroupItem value="derived" aria-label={`Show equations, ${equationMatches} matches`}>Equations {equationMatches}</ToggleGroupItem>
        </ToggleGroup>
        {kindMessage ? <span role="status" className="text-status-warn text-xs">{kindMessage}</span> : null}
        <Label htmlFor="browser-search">Search</Label>
        <Input
          id="browser-search"
          className="h-7 w-44"
          value={searchDraft}
          placeholder="Filter by name"
          onChange={(event) => {
            setSearchOwned(true);
            setSearchDraft(event.target.value);
          }}
        />
        <span className="ml-auto" />
        <span className="font-mono tabular-nums">{visible.length}</span>
        <span className="text-muted-foreground">of {filteredRows.length}</span>
      </Toolbar>

      {namespaceError ? (
        <Surface center label="Namespaces unavailable">
          <Empty><EmptyHeader><EmptyTitle>Namespaces could not be loaded</EmptyTitle><EmptyDescription>{namespaceError}</EmptyDescription></EmptyHeader><EmptyContent><Button size="sm" type="button" onClick={() => void namespacesQuery.refetch()}>Retry</Button></EmptyContent></Empty>
        </Surface>
      ) : (
        <Surface pad label="Metric browser">
          {notice ? <Alert variant="ok" role="status" className="m-2"><AlertDescription>{notice}</AlertDescription></Alert> : null}
          {creationNotice && selected ? (
            <Alert variant="ok" role="status" className="m-2">
              <AlertDescription className="flex flex-wrap items-center gap-2">
                <span>
                  {selected.kind === "metric"
                    ? selected.metric?.enabled
                      ? `${selected.name} created and active. This metric starts collecting from new matching events. Earlier retained samples are for authoring only and are not backfilled.`
                      : `${selected.name} created but disabled. Enable it before sending events; disabled metrics collect nothing.`
                    : selected.derived?.enabled
                      ? `${selected.name} published`
                      : `${selected.name} saved but disabled`}
                </span>
                {selected.kind === "metric" && selected.metric?.enabled ? (
                  <Link className={buttonVariants({ size: "sm" })} href={queryBrowserUrl({ namespaceId, selection: { kind: "metric", definitionId: selected.definitionId } })}>Query it</Link>
                ) : null}
              </AlertDescription>
            </Alert>
          ) : null}
          {failure ? <Alert variant="danger" role="alert" className="m-2"><AlertDescription>{failure}</AlertDescription></Alert> : null}
          {twoPane ? (
            <div className="grid min-h-0 grid-cols-[clamp(18rem,20vw,20rem)_minmax(0,1fr)] gap-3">
              {list}
              <MetricDetail headingRef={detailHeadingRef} row={selected} namespaceId={namespaceId} grafanaConfig={grafanaConfig} editHref={editHref} canWrite={canWrite} canQuery={canQuery} pending={pendingId === selected?.definitionId} onToggle={() => selected && void toggle(selected)} onRemove={() => selected && void remove(selected)} preview={preview} backHref={null} />
            </div>
          ) : showDetail ? (
            <MetricDetail headingRef={detailHeadingRef} row={selected} namespaceId={namespaceId} grafanaConfig={grafanaConfig} editHref={editHref} canWrite={canWrite} canQuery={canQuery} pending={pendingId === selected?.definitionId} onToggle={() => selected && void toggle(selected)} onRemove={() => selected && void remove(selected)} preview={preview} backHref={metricBrowserUrl({ namespaceId, kind, q, selected: null })} />
          ) : list}
        </Surface>
      )}
    </View>
    {confirmationDialog}
    </>
  );
}

function MetricList({
  listRef, rows, catalogRows, selectedId, namespaceName, kind, q, loading, error, onRetry, hrefFor, actions,
}: {
  listRef: React.RefObject<HTMLUListElement | null>;
  rows: Row[];
  catalogRows: number;
  selectedId: string | null;
  namespaceName: string;
  kind: MetricBrowserKindFilter;
  q: string;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  hrefFor: (row: Row) => string;
  actions?: React.ReactNode;
}) {
  const title = "Metrics";
  if (loading) return <Pane title={title} actions={actions} pad><Spinner aria-label={`Loading ${namespaceName} catalog`} /></Pane>;
  if (error) return <Pane title={title} actions={actions} pad><Empty><EmptyHeader><EmptyTitle>{`The ${namespaceName} catalog could not be loaded`}</EmptyTitle><EmptyDescription>{error}</EmptyDescription></EmptyHeader><EmptyContent><Button size="sm" type="button" onClick={onRetry}>Retry</Button></EmptyContent></Empty></Pane>;
  if (!rows.length) {
    const searching = Boolean(q.trim());
    const emptyTitle = searching ? "No metrics match this search" : kind === "derived" ? `No equations in ${namespaceName}` : `No metrics in ${namespaceName}`;
    const description = searching ? "Clear the search to see everything in this namespace." : catalogRows === 0 ? "Create either a metric or equation in this namespace." : kind === "derived" ? "Transform one published metric or combine several into a reusable calculation." : "Author a metric over a retained event to start collecting.";
    return <Pane title={title} actions={actions} pad><Empty><EmptyHeader><EmptyTitle>{emptyTitle}</EmptyTitle><EmptyDescription>{description}</EmptyDescription></EmptyHeader></Empty></Pane>;
  }
  return (
    <Pane title={title} actions={actions} aside={<span className="font-mono tabular-nums">{rows.length}</span>}>
      <ul ref={listRef} className="grid" aria-label={title}>
        {rows.map((row) => {
          const active = row.definitionId === selectedId;
          const status = catalogStatus(row);
          return <li key={`${row.kind}:${row.definitionId}`}><Link href={hrefFor(row)} data-definition-id={row.definitionId} aria-current={active ? "true" : undefined} className="focus-visible:ring-ring grid gap-1 border-b px-3 py-2 text-xs outline-none focus-visible:ring-2 aria-[current]:bg-accent hover:bg-accent/50">
            <span className="flex min-w-0 items-center gap-1.5"><Badge variant="off" className="h-4 shrink-0 px-1.5 py-0 text-[10px] leading-none">{row.kind === "metric" ? "metric" : "equation"}</Badge><strong className="min-w-0 truncate">{row.name}</strong><span className="shrink-0 text-muted-foreground font-mono tabular-nums">v{row.currentVersion}</span><StatusDot tone={status.tone} label={status.label} /></span>
            <span className="truncate text-muted-foreground">{row.description?.trim() || "No description"}</span>
          </Link></li>;
        })}
      </ul>
    </Pane>
  );
}

function CollectionActivity({ metricId }: { metricId: string }) {
  const activityQuery = useQuery({
    queryKey: ["control", "definition-activity", metricId],
    queryFn: ({ signal }) => api<DefinitionActivity>(`/api/control/definitions/${metricId}/activity`, { signal }),
    refetchInterval: () => typeof document === "undefined" || document.visibilityState !== "visible" ? false : 1_000,
  });

  // A failed activity probe is not evidence that nothing arrived, so it must
  // never render as "Awaiting data".
  if (activityQuery.error) {
    return (
      <Alert variant="warn" role="alert">
        <AlertDescription>
          Collection activity is unavailable.{" "}
          <Button variant="outline" size="xs" type="button" onClick={() => void activityQuery.refetch()}>
            Retry
          </Button>
        </AlertDescription>
      </Alert>
    );
  }
  if (activityQuery.isPending) return <Spinner aria-label="Loading collection activity" />;
  const received = activityQuery.data?.hasRows === true;
  return (
    <span
      className="whitespace-nowrap"
      title={
        activityQuery.data?.latestBucket
          ? `Latest bucket ${activityQuery.data.latestBucket}; ${activityQuery.data.rowCount} stored rows`
          : undefined
      }
    >
      <StatusDot tone={received ? "ok" : "off"} label={received ? "Data received" : "Awaiting data"} />{" "}
      {received ? "Data received" : "Awaiting data"}
    </span>
  );
}

type PreviewProps = {
  enabled: boolean;
  loading: boolean;
  error: string | null;
  rows: BrowserTableRow[];
  chart: { series: string[]; points: Array<Record<string, string | number>> };
  chartConfig: ChartConfig;
  mode: "chart" | "table";
  onMode: (mode: "chart" | "table") => void;
  onRefresh: () => void;
};

const PREVIEW_COLUMNS: Array<ColumnDef<BrowserTableRow, unknown>> = [
  { id: "bucket", header: "Bucket", accessorKey: "bucket" },
  { id: "labels", header: "Labels", accessorKey: "labels" },
  { id: "measurement", header: "Measurement", accessorKey: "measurement" },
  {
    id: "value",
    header: "Value",
    accessorKey: "value",
    cell: ({ row }) => <span className="font-mono tabular-nums">{formatMeasurementValue(row.original.value)}</span>,
    meta: { numeric: true },
  },
];

function MetricPreview({ preview }: { preview: PreviewProps }) {
  if (!preview.enabled) {
    return (
      <Alert variant="info">
        <AlertDescription>Preview unavailable. Querying aggregate data requires queries:read.</AlertDescription>
      </Alert>
    );
  }
  if (preview.loading) return <Spinner aria-label="Loading preview" />;
  if (preview.error) {
    return (
      <Alert variant="danger" role="alert">
        <AlertDescription>
          {preview.error}{" "}
          <Button variant="outline" size="xs" type="button" onClick={preview.onRefresh}>
            Retry
          </Button>
        </AlertDescription>
      </Alert>
    );
  }
  if (!preview.rows.length) {
    return (
      <Alert variant="info">
        <AlertDescription>No data in the last hour.</AlertDescription>
      </Alert>
    );
  }
  return (
    <div className="grid gap-2">
      <div className="flex items-center gap-2">
        <ToggleGroup
          aria-label="Preview display"
          value={[preview.mode]}
          onValueChange={([next]) => {
            if (next === "chart" || next === "table") preview.onMode(next);
          }}
          size="sm"
          variant="outline"
          spacing={0}
        >
          <ToggleGroupItem value="chart">Chart</ToggleGroupItem>
          <ToggleGroupItem value="table">Table</ToggleGroupItem>
        </ToggleGroup>
        <Button
          className="ml-auto"
          variant="outline"
          size="xs"
          type="button"
          disabled={preview.loading}
          onClick={preview.onRefresh}
        >
          Refresh
        </Button>
      </div>
      {preview.mode === "chart" ? (
        <>
          <ChartContainer
            className="min-h-48 w-full rounded-lg border bg-muted/20 p-2"
            config={preview.chartConfig}
            role="img"
            aria-label="Metric preview chart"
            aria-describedby="metric-preview-description"
          >
            <LineChart accessibilityLayer data={preview.chart.points} margin={{ top: 12, right: 12, bottom: 8, left: 0 }}>
              <CartesianGrid vertical={false} />
              <XAxis dataKey="bucket" axisLine={false} tickLine={false} minTickGap={24} tickFormatter={formatChartTimestamp} />
              <YAxis axisLine={false} tickLine={false} width={56} />
              <ChartTooltip content={<ChartTooltipContent />} />
              {preview.chart.series.map((key) => (
                <Line
                  key={key}
                  type="monotone"
                  dataKey={key}
                  name={key}
                  data-preview-series={key}
                  stroke={`var(--color-${key})`}
                  strokeWidth={2}
                  connectNulls={false}
                  dot={{ r: 2 }}
                  isAnimationActive={false}
                />
              ))}
            </LineChart>
          </ChartContainer>
          <p id="metric-preview-description" className="sr-only">
            The same values are available as a table through the Table option.
          </p>
        </>
      ) : (
        <DataTable
          columns={PREVIEW_COLUMNS}
          rows={preview.rows}
          getRowId={(row) => row.key}
          pageSize={100}
          label="Metric preview values"
          empty={null}
        />
      )}
    </div>
  );
}

function MetricDetail({
  headingRef,
  row,
  editHref,
  namespaceId,
  grafanaConfig,
  canWrite,
  canQuery,
  pending,
  onToggle,
  onRemove,
  preview,
  backHref,
}: {
  headingRef: React.RefObject<HTMLHeadingElement | null>;
  row: Row | null;
  editHref: string | null;
  namespaceId: string;
  grafanaConfig: GrafanaBridgeConfig | null;
  canWrite: boolean;
  canQuery: boolean;
  pending: boolean;
  onToggle: () => void;
  onRemove: () => void;
  preview: PreviewProps;
  /** Present only in the one-pane layout, where the list is a separate view. */
  backHref: string | null;
}) {
  if (!row) {
    return (
      <Pane title="Detail" pad>
        <Empty>
          <EmptyHeader>
            <EmptyTitle>Select a metric</EmptyTitle>
            <EmptyDescription>Its definition, dependencies, and a one-hour preview appear here.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </Pane>
    );
  }

  const enabled = row.metric?.enabled ?? row.derived?.enabled ?? false;
  const grafanaSource: GrafanaExploreSource = row.kind === "metric"
    ? {
        kind: "metric",
        namespaceId,
        definitionId: row.definitionId,
        granularitySeconds: row.metric!.granularitySeconds,
        valueType: row.metric!.valueType,
        labels: row.metric!.labels.map(({ name }) => name),
      }
    : {
        kind: "derived_metric",
        namespaceId,
        definitionId: row.definitionId,
        granularitySeconds: row.derived!.currentVersion.minimumGranularitySeconds,
        dimensions: row.derived!.currentVersion.outputDimensions.map(({ name }) => name),
      };
  return (
    <Pane
      title="Detail"
      aside={
        backHref ? (
          <Link className={buttonVariants({ variant: "outline", size: "xs" })} href={backHref}>
            Back to metrics
          </Link>
        ) : undefined
      }
      pad
    >
      <div className="grid gap-3">
        <div className="flex flex-wrap items-baseline gap-2">
          <h2 ref={headingRef} tabIndex={-1} className="text-sm font-semibold outline-none">
            {row.name}
          </h2>
          <span className="text-muted-foreground font-mono text-xs">v{row.currentVersion}</span>
          <span className="ml-auto flex items-center gap-1">
            {canQuery ? (
              <Link className={buttonVariants({ variant: "outline", size: "xs" })} href={queryBrowserUrl({ namespaceId, selection: { kind: row.kind, definitionId: row.definitionId } })}>
                Query
              </Link>
            ) : null}
            {grafanaConfig ? (
              <a className={buttonVariants({ variant: "outline", size: "xs" })} href={grafanaExploreUrl(grafanaConfig, grafanaSource)} target="_blank" rel="noopener noreferrer">
                Open in Grafana <span className="sr-only">(opens in a new tab)</span>
              </a>
            ) : null}
            {editHref ? (
              <Link
                className={buttonVariants({ variant: "outline", size: "xs" })}
                href={editHref}
                aria-label={`Edit ${row.name}`}
              >
                Edit
              </Link>
            ) : null}
            {canWrite ? (
              <>
                {!enabled ? (
                  <Button
                    variant="outline"
                    size="xs"
                    type="button"
                    disabled={pending}
                    aria-label={`Enable ${row.name}`}
                    onClick={onToggle}
                  >
                    Enable
                  </Button>
                ) : null}
                <MoreActionsMenu
                  size="xs"
                  disabled={pending}
                  actions={[
                    ...(enabled ? [{ label: "Disable…", destructive: true, onSelect: onToggle }] : []),
                    { label: "Delete…", destructive: true, onSelect: onRemove },
                  ]}
                />
              </>
            ) : null}
          </span>
        </div>

        {row.metric ? (
          <>
            {row.metric.description ? <p className="text-muted-foreground text-xs">{row.metric.description}</p> : null}
            <dl className="grid grid-cols-[repeat(auto-fit,minmax(160px,1fr))] gap-3 text-xs">
              <Fact label="Value type">
                <code>{row.metric.valueType}</code>
              </Fact>
              <Fact label="Native bucket">{row.metric.granularitySeconds} seconds</Fact>
              <Fact label="Status">{metricStatusText(row.metric.schedulingStatus)}</Fact>
              <Fact label="Value">
                <code className="break-all">{row.metric.valueExpression}</code>
              </Fact>
              {row.metric.filterExpression ? (
                <Fact label="Filter">
                  <code className="break-all">{row.metric.filterExpression}</code>
                </Fact>
              ) : null}
            </dl>
            <section aria-label="Labels" className="grid gap-1 text-xs">
              <h3 className="font-medium">Labels</h3>
              {row.metric.labels.length ? (
                <ul>
                  {row.metric.labels.map((label) => (
                    <li key={label.name}>
                      <strong>{label.name}</strong> <code className="text-muted-foreground">{label.path}</code>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-muted-foreground">None declared.</p>
              )}
            </section>
            <section aria-label="Descriptor associations" className="grid gap-1 text-xs">
              <h3 className="font-medium">Descriptors</h3>
              {row.metric.descriptors.length ? (
                <ul className="grid gap-2">
                  {row.metric.descriptors.map((association) => (
                    <li key={association.id} className="rounded-md border border-border bg-muted/30 px-2 py-1.5">
                      <code className="break-all font-medium">{`${row.metric!.namespaceName}/${association.name}`}</code>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        <span className="text-muted-foreground">Matches</span>
                        {association.keyBinding?.length ? (
                          association.keyBinding.map(({ path, values }) => (
                            <span key={path} className="inline-flex items-center gap-1">
                              <code className="rounded-sm bg-background px-1 py-0.5">{path}</code>
                              <span className="text-muted-foreground">=</span>
                              <span className="flex flex-wrap gap-1">
                                {values.map((scalar, index) => (
                                  <Badge
                                    key={`${scalar.type}:${scalar.type === "null" ? "" : scalar.value}:${index}`}
                                    variant="outline"
                                    className="font-mono font-normal"
                                  >
                                    {scalar.type === "null" ? "null" : String(scalar.value)}
                                  </Badge>
                                ))}
                              </span>
                            </span>
                          ))
                        ) : (
                          <Badge variant="outline" className="font-normal">Every indexed event</Badge>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-muted-foreground">No active descriptor.</p>
              )}
            </section>
            <section aria-label="Collection activity" className="grid gap-1 text-xs">
              <h3 className="font-medium">Collection</h3>
              <CollectionActivity metricId={row.metric.metricId} />
            </section>
          </>
        ) : null}

        {row.derived ? (
          <>
            {row.derived.description ? <p className="text-muted-foreground text-xs">{row.derived.description}</p> : null}
            <dl className="grid grid-cols-[repeat(auto-fit,minmax(160px,1fr))] gap-3 text-xs">
              <Fact label="Status">
                <Badge variant={STATUS_TONE[row.derived.status]}>{row.derived.status.replace("_", " ")}</Badge>
              </Fact>
              <Fact label="Minimum bucket">{row.derived.currentVersion.minimumGranularitySeconds} seconds</Fact>
              <Fact label="Formula">
                <code className="break-all">{row.derived.currentVersion.formulaSummary}</code>
              </Fact>
              {row.derived.currentVersion.outputUnit ? (
                <Fact label="Unit">{row.derived.currentVersion.outputUnit}</Fact>
              ) : null}
            </dl>
            <section aria-label="Output dimensions" className="grid gap-1 text-xs">
              <h3 className="font-medium">Output dimensions</h3>
              {row.derived.currentVersion.outputDimensions.length ? (
                <ul>
                  {row.derived.currentVersion.outputDimensions.map((dimension) => (
                    <li key={dimension.id}>{dimension.name}</li>
                  ))}
                </ul>
              ) : (
                <p className="text-muted-foreground">Ungrouped.</p>
              )}
            </section>
            <section aria-label="Input dependencies" className="grid gap-1 text-xs">
              <h3 className="font-medium">Inputs</h3>
              <ul className="grid gap-1.5">
                {row.derived.currentVersion.inputs.map((input) => {
                  const sourceName = input.sourceDefinitionName ?? `Unavailable metric ${input.sourceDefinitionId.slice(0, 8)}`;
                  const sourceVersion = input.sourceMetricVersion === null ? "pinned version unavailable" : `v${input.sourceMetricVersion}`;
                  const formula = input.aggregation === "percentile"
                    ? `percentile(${input.percentileLevel ?? "?"}, ${sourceName} · ${sourceVersion})`
                    : `${input.aggregation}(${sourceName} · ${sourceVersion})`;
                  return (
                    <li key={input.slot} className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border px-2.5 py-1.5 text-xs">
                      <code className="break-words">{input.alias} = {formula}</code>
                      {input.slot === row.derived!.currentVersion.driverSlot ? <Badge variant="info">Base metric</Badge> : null}
                      {input.filters.length ? <span className="text-muted-foreground">{input.filters.length} {input.filters.length === 1 ? "filter" : "filters"}</span> : null}
                      {input.slot !== row.derived!.currentVersion.driverSlot ? <span className="text-muted-foreground">missing → {input.missingPolicy}</span> : null}
                    </li>
                  );
                })}
              </ul>
            </section>
            {row.derived.dependencyIssues.length ? (
              <section aria-label="Dependency issues" className="grid gap-1 text-xs">
                <h3 className="font-medium">Issues</h3>
                <ul>
                  {row.derived.dependencyIssues.map((issue) => (
                    <li key={issue.slot}>
                      <strong>{issue.alias}</strong>{" "}
                      {issue.unavailableReason
                        ? DEPENDENCY_TEXT[issue.unavailableReason] ?? issue.unavailableReason
                        : issue.issue}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
          </>
        ) : null}

        <section aria-label="Preview" className="grid gap-1 text-xs">
          <h3 className="font-medium">Last hour</h3>
          <MetricPreview preview={{ ...preview, enabled: preview.enabled && canQuery }} />
        </section>
      </div>
    </Pane>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid min-w-0 gap-0.5">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  );
}
