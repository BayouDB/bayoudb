"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import type { DerivedMetricStatus } from "@/lib/db/derived";
import type { QueryRequest } from "@/lib/query/contract";
import type { QueryResponse } from "@/lib/query/types";
import { keyBindingLines } from "@/lib/ui/authoring-model";
import { queryChartData, queryTableRows, type BrowserTableRow } from "@/lib/ui/query-browser";

import {
  api,
  listNamespacesRequest,
  metricBrowserUrl,
  type Definition,
  type DefinitionActivity,
  type Namespace,
} from "./api";
import { DataTable } from "./data-table";
import type { DerivedView } from "./derived-types";
import { NamespaceManager } from "./namespace-manager";
import { Pane, Split, StatusDot, Surface, Toolbar, View, ViewHeader } from "./primitives";

export type BrowserTab = "metrics" | "derived";

const STATUS_TONE: Record<DerivedMetricStatus, "ok" | "warn" | "off"> = {
  current: "ok",
  needs_review: "warn",
  disabled: "off",
};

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

function subscribeToViewport(onChange: () => void): () => void {
  const media = window.matchMedia(TWO_PANE_QUERY);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

/**
 * The one-hour preview window, in the exact shape the Query API expects.
 *
 * `now` is captured by the caller and passed in so a rerender cannot silently
 * shift the window under a request that is already in flight, and so a manual
 * refresh is provably a *new* window rather than the same one re-sent.
 */
export function previewRequest(input: {
  namespaceId: string;
  tab: BrowserTab;
  definitionId: string;
  bucketSeconds: number;
  valueType: "numeric" | "string";
  now: number;
}): QueryRequest {
  const to = new Date(input.now).toISOString();
  const from = new Date(input.now - 60 * 60 * 1000).toISOString();
  const shared = {
    namespaceId: input.namespaceId,
    from,
    to,
    bucketSeconds: input.bucketSeconds,
    groupBy: [],
    filters: [],
    seriesLimit: 5,
    pointLimit: 1000,
    // A half-filled trailing bucket reads as a trough, which is exactly the
    // wrong first impression of a metric an operator just opened.
    excludeInProgress: true,
  };
  if (input.tab === "derived") {
    return {
      ...shared,
      source: { kind: "derived_metric", definitionId: input.definitionId, version: { mode: "current" } },
    };
  }
  return {
    ...shared,
    source: {
      kind: "metric",
      definitionId: input.definitionId,
      version: { mode: "current" },
      // A string metric stores only a distinct-count sketch, so it supports
      // exactly one aggregate and `sum` would be rejected.
      aggregation: { kind: input.valueType === "string" ? "approx_distinct" : "sum" },
    },
  };
}

type Row = {
  definitionId: string;
  name: string;
  /** Everything search matches beyond the name. */
  haystack: string;
  currentVersion: number;
  metric: Definition | null;
  derived: DerivedView | null;
};

function metricRows(definitions: Definition[]): Row[] {
  return definitions.map((definition) => ({
    definitionId: definition.id,
    name: definition.name,
    haystack: definition.description ?? "",
    currentVersion: definition.version,
    metric: definition,
    derived: null,
  }));
}

function derivedRows(definitions: DerivedView[]): Row[] {
  return definitions.map((view) => ({
    definitionId: view.definitionId,
    name: view.name,
    haystack: `${view.description ?? ""} ${view.currentVersion.formulaSummary}`,
    currentVersion: view.currentVersion.version,
    metric: null,
    derived: view,
  }));
}

/**
 * Client-side substring search over the already fetched list. There is no server
 * search and no pagination: a namespace is a human-sized scope, so the whole
 * active catalog is in memory and filtering it locally keeps typing instant.
 */
function filterRows(rows: Row[], q: string): Row[] {
  const needle = q.trim().toLowerCase();
  const matched = needle
    ? rows.filter((row) => `${row.name} ${row.haystack}`.toLowerCase().includes(needle))
    : rows;
  return [...matched].sort(
    (a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.definitionId.localeCompare(b.definitionId),
  );
}

function errorText(cause: unknown, fallback: string): string | null {
  if (!cause) return null;
  return cause instanceof Error ? cause.message : fallback;
}

export function MetricBrowser({
  initialNamespaces,
  initialNamespaceId,
  initialTab,
  initialMetrics,
  initialDerived,
  canWrite,
  canQuery,
}: {
  initialNamespaces: Namespace[];
  initialNamespaceId: string;
  initialTab: BrowserTab;
  /** Server-rendered initial data for the active namespace and catalog only. */
  initialMetrics: Definition[] | null;
  initialDerived: DerivedView[] | null;
  canWrite: boolean;
  canQuery: boolean;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const twoPane = useSyncExternalStore(
    subscribeToViewport,
    () => window.matchMedia(TWO_PANE_QUERY).matches,
    // The server has no viewport. Rendering the two-pane layout first keeps the
    // desktop path free of a layout flash, and the narrow path corrects on mount.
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
  const namespace =
    namespaces.find(({ id }) => id === requestedNamespaceId) ?? defaultNamespace;
  const namespaceId = namespace?.id ?? initialNamespaceId;

  const requestedTab = searchParams.get("tab");
  const tab: BrowserTab = requestedTab === "derived" ? "derived" : "metrics";
  const q = searchParams.get("q") ?? "";
  const requestedSelected = searchParams.get("selected");

  const [searchDraft, setSearchDraft] = useState(q);
  const [searchOwned, setSearchOwned] = useState(false);
  // The URL is authority for `q`; the input mirrors it until the operator starts
  // typing, so a Back navigation restores the box as well as the results.
  if (!searchOwned && searchDraft !== q) setSearchDraft(q);

  const [notice, setNotice] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [resultMode, setResultMode] = useState<"chart" | "table">("chart");

  const listRef = useRef<HTMLUListElement>(null);
  const detailHeadingRef = useRef<HTMLHeadingElement>(null);
  const emptyActionRef = useRef<HTMLAnchorElement>(null);
  const restoreFocusTo = useRef<string | null>(null);

  const canonicalUrl = useMemo(
    () => metricBrowserUrl({ namespaceId, tab, q, selected: requestedSelected }),
    [namespaceId, tab, q, requestedSelected],
  );

  const navigate = useCallback(
    (next: { tab?: BrowserTab; namespaceId?: string; q?: string | null; selected?: string | null }, mode: "push" | "replace") => {
      const url = metricBrowserUrl({
        namespaceId: next.namespaceId ?? namespaceId,
        tab: next.tab ?? tab,
        q: next.q === undefined ? q : next.q,
        selected: next.selected === undefined ? requestedSelected : next.selected,
      });
      if (mode === "push") router.push(url);
      else router.replace(url);
    },
    [namespaceId, q, requestedSelected, router, tab],
  );

  const catalogQuery = useQuery({
    queryKey: ["control", tab, namespaceId],
    queryFn: ({ signal }) =>
      tab === "metrics"
        ? api<{ definitions: Definition[] }>(`/api/control/definitions?namespaceId=${namespaceId}`, { signal })
        : api<{ definitions: DerivedView[] }>(`/api/control/derived?namespaceId=${namespaceId}`, { signal }),
    // Only the namespace and catalog the server actually rendered may seed the
    // cache; any other combination has to be fetched.
    initialData:
      namespaceId === initialNamespaceId && tab === initialTab
        ? tab === "metrics"
          ? initialMetrics
            ? { definitions: initialMetrics }
            : undefined
          : initialDerived
            ? { definitions: initialDerived }
            : undefined
        : undefined,
    // A namespace list we could not load names no namespace worth fetching a
    // catalog for.
    enabled: !namespaceError && Boolean(namespaceId),
  });
  const catalogError = errorText(catalogQuery.error, "Could not load this namespace's catalog.");

  const rows = useMemo(() => {
    if (catalogError && !catalogQuery.data) return [];
    const definitions = catalogQuery.data?.definitions ?? [];
    return tab === "metrics" ? metricRows(definitions as Definition[]) : derivedRows(definitions as DerivedView[]);
  }, [catalogError, catalogQuery.data, tab]);
  const visible = useMemo(() => filterRows(rows, q), [rows, q]);

  const chosen = requestedSelected
    ? visible.find((row) => row.definitionId === requestedSelected) ?? null
    : null;
  // Two panes always show something on the right, so the first filtered row is
  // adopted by canonicalization. One pane shows the list until the operator
  // follows a row link, which is what makes Back meaningful there.
  const selected = chosen ?? (twoPane ? visible[0] ?? null : null);

  // Canonicalize the URL once the data needed to judge it has arrived: an
  // unknown namespace, an invalid tab, a repeated parameter, or a selection that
  // is not in the active filtered list all collapse to the shape above. This is
  // `replace` so it never adds a history entry the operator did not create.
  useEffect(() => {
    if (namespacesQuery.isPending || catalogQuery.isPending) return;
    const target = metricBrowserUrl({
      namespaceId,
      tab,
      q,
      selected: selected?.definitionId ?? null,
    });
    if (target !== `/metrics?${new URLSearchParams(searchParams).toString()}`) router.replace(target);
  }, [catalogQuery.isPending, namespaceId, namespacesQuery.isPending, q, router, searchParams, selected, tab]);

  // Search is debounced into the URL rather than held in component state, so a
  // deep link, a refresh, and Back all restore the same filtered view.
  useEffect(() => {
    if (!searchOwned || searchDraft === q) return;
    const timer = setTimeout(() => {
      navigate({ q: searchDraft.trim() ? searchDraft : null, selected: null }, "replace");
      setSearchOwned(false);
    }, 200);
    return () => clearTimeout(timer);
  }, [navigate, q, searchDraft, searchOwned]);

  // The request captures wall-clock time in the query function, never during
  // render. The initial value is deliberately unreachable while the query is
  // disabled or before its function assigns the captured timestamp.
  const previewNow = useRef(0);
  const [previewGeneration, setPreviewGeneration] = useState(0);
  const previewBucket = selected?.metric
    ? selected.metric.granularitySeconds
    : selected?.derived?.currentVersion.minimumGranularitySeconds ?? 0;
  const previewSourceVersionId = selected?.metric?.metricId ?? selected?.derived?.currentVersion.sourceVersionId ?? null;
  const previewEnabled = canQuery && Boolean(selected) && previewBucket > 0;

  const previewQuery = useQuery({
    queryKey: ["metric-preview", namespaceId, tab, selected?.definitionId ?? null, previewSourceVersionId, previewGeneration],
    queryFn: ({ signal }) => {
      previewNow.current = Date.now();
      return api<QueryResponse>("/api/query/v1", {
        method: "POST",
        signal,
        body: JSON.stringify(
          previewRequest({
            namespaceId,
            tab,
            definitionId: selected!.definitionId,
            bucketSeconds: previewBucket,
            valueType: selected!.metric?.valueType ?? "numeric",
            now: previewNow.current,
          }),
        ),
      });
    },
    enabled: previewEnabled,
    // A preview is a snapshot an operator asked for, never a live feed.
    refetchOnWindowFocus: false,
    staleTime: Infinity,
  });
  const previewRows: BrowserTableRow[] = useMemo(
    () => (previewQuery.data ? queryTableRows(previewQuery.data) : []),
    [previewQuery.data],
  );
  const previewChart = useMemo(() => queryChartData(previewRows), [previewRows]);
  const previewChartConfig = useMemo<ChartConfig>(
    () =>
      Object.fromEntries(
        previewChart.series.map((key, index) => [key, { label: key, color: `var(--chart-${(index % 5) + 1})` }]),
      ),
    [previewChart.series],
  );

  const refreshCatalog = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["control", tab, namespaceId], exact: true }),
      queryClient.invalidateQueries({ queryKey: ["control", "namespaces"], exact: true }),
    ]);
    router.refresh();
  }, [namespaceId, queryClient, router, tab]);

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

  const enabled = selected?.metric?.enabled ?? selected?.derived?.enabled ?? false;

  async function toggle(row: Row): Promise<void> {
    setPendingId(row.definitionId);
    setNotice(null);
    setFailure(null);
    try {
      await toggleMutation.mutateAsync(row);
      await refreshCatalog();
      setNotice(`${row.name} ${enabled ? "disabled" : "enabled"}.`);
    } catch (cause) {
      setFailure(errorText(cause, "Could not update this metric."));
    } finally {
      setPendingId(null);
    }
  }

  async function remove(row: Row): Promise<void> {
    const kindWord = row.metric ? "Collection stops, while versions and ClickHouse history are preserved." : "Queries stop resolving it, while its published versions are preserved.";
    if (!window.confirm(`Soft-delete “${row.name}”? ${kindWord}`)) return;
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

  return (
    <View>
      <ViewHeader
        title="Metrics"
        caption={namespace ? `${namespace.name} · ${namespace.metricCount} metrics · ${namespace.derivedMetricCount} derived` : "Namespace-scoped catalog"}
        actions={
          canWrite ? (
            <>
              <Link
                className={buttonVariants({ size: "sm", variant: tab === "metrics" ? "default" : "outline" })}
                href={newMetricHref}
              >
                New metric
              </Link>
              <Link
                className={buttonVariants({ size: "sm", variant: tab === "derived" ? "default" : "outline" })}
                href={newDerivedHref}
              >
                New derived metric
              </Link>
            </>
          ) : undefined
        }
      />
      <Toolbar>
        <Label htmlFor="browser-namespace">Namespace</Label>
        <Select
          items={namespaces.map((item) => ({ value: item.id, label: item.name }))}
          value={namespaceId}
          onValueChange={(value) => {
            if (!value || value === namespaceId) return;
            navigate({ namespaceId: value, selected: null }, "push");
          }}
        >
          <SelectTrigger id="browser-namespace" size="sm">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {namespaces.map((item) => (
              <SelectItem key={`namespace:${item.id}`} value={item.id}>
                {item.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <NamespaceManager
          namespaces={namespaces}
          activeNamespaceId={namespaceId}
          canWrite={canWrite}
          onCreated={(created) => {
            void queryClient.invalidateQueries({ queryKey: ["control", "namespaces"], exact: true });
            navigate({ namespaceId: created.id, q: null, selected: null }, "push");
          }}
          onRenamed={() => {
            // A rename changes no identifier, so the URL is already correct.
            void queryClient.invalidateQueries({ queryKey: ["control", "namespaces"], exact: true });
            router.refresh();
          }}
          onDeleted={(deletedId) => {
            void queryClient.invalidateQueries({ queryKey: ["control", "namespaces"], exact: true });
            if (deletedId !== namespaceId || !defaultNamespace) return;
            // `replace`, so Back cannot reopen a scope that no longer exists.
            navigate({ namespaceId: defaultNamespace.id, q: null, selected: null }, "replace");
          }}
          onRefetch={async () => {
            const fresh = await queryClient.fetchQuery({
              queryKey: ["control", "namespaces"],
              queryFn: ({ signal }) => listNamespacesRequest(signal),
            });
            return fresh.namespaces;
          }}
        />
        <ToggleGroup
          aria-label="Metric catalog type"
          value={[tab]}
          onValueChange={([next]) => {
            if (!next || next === tab) return;
            navigate({ tab: next as BrowserTab, selected: null }, "push");
          }}
          size="sm"
          variant="outline"
          spacing={0}
        >
          <ToggleGroupItem value="metrics">Metrics</ToggleGroupItem>
          <ToggleGroupItem value="derived">Derived</ToggleGroupItem>
        </ToggleGroup>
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
        <span className="text-muted-foreground">of {rows.length}</span>
      </Toolbar>

      {namespaceError ? (
        <Surface center label="Namespaces unavailable">
          <Empty>
            <EmptyHeader>
              <EmptyTitle>Namespaces could not be loaded</EmptyTitle>
              <EmptyDescription>{namespaceError}</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button size="sm" type="button" onClick={() => void namespacesQuery.refetch()}>
                Retry
              </Button>
            </EmptyContent>
          </Empty>
        </Surface>
      ) : (
        <Surface label="Metric browser">
          {notice ? <Alert variant="ok" role="status" className="m-2"><AlertDescription>{notice}</AlertDescription></Alert> : null}
          {failure ? <Alert variant="danger" role="alert" className="m-2"><AlertDescription>{failure}</AlertDescription></Alert> : null}
          {twoPane ? (
            <Split weight="wide-right">
              <MetricList
                heading={tab === "metrics" ? "Metrics" : "Derived metrics"}
                listRef={listRef}
                rows={visible}
                totalRows={rows.length}
                selectedId={selected?.definitionId ?? null}
                namespaceName={namespace?.name ?? ""}
                tab={tab}
                q={q}
                loading={catalogQuery.isPending}
                error={catalogError}
                onRetry={() => void catalogQuery.refetch()}
                hrefFor={(row) => metricBrowserUrl({ namespaceId, tab, q, selected: row.definitionId })}
                canWrite={canWrite}
                createHref={tab === "metrics" ? newMetricHref : newDerivedHref}
                emptyActionRef={emptyActionRef}
              />
              <MetricDetail
                headingRef={detailHeadingRef}
                row={selected}
                tab={tab}
                editHref={editHref}
                canWrite={canWrite}
                canQuery={canQuery}
                pending={pendingId === selected?.definitionId}
                onToggle={() => selected && void toggle(selected)}
                onRemove={() => selected && void remove(selected)}
                preview={{
                  enabled: previewEnabled,
                  loading: previewQuery.isFetching,
                  error: errorText(previewQuery.error, "Could not load a preview."),
                  rows: previewRows,
                  chart: previewChart,
                  chartConfig: previewChartConfig,
                  mode: resultMode,
                  onMode: setResultMode,
                  onRefresh: () => setPreviewGeneration((generation) => generation + 1),
                }}
                backHref={null}
              />
            </Split>
          ) : showDetail ? (
            <MetricDetail
              headingRef={detailHeadingRef}
              row={selected}
              tab={tab}
              editHref={editHref}
              canWrite={canWrite}
              canQuery={canQuery}
              pending={pendingId === selected?.definitionId}
              onToggle={() => selected && void toggle(selected)}
              onRemove={() => selected && void remove(selected)}
              preview={{
                enabled: previewEnabled,
                loading: previewQuery.isFetching,
                error: errorText(previewQuery.error, "Could not load a preview."),
                rows: previewRows,
                chart: previewChart,
                chartConfig: previewChartConfig,
                mode: resultMode,
                onMode: setResultMode,
                onRefresh: () => setPreviewGeneration((generation) => generation + 1),
              }}
              backHref={metricBrowserUrl({ namespaceId, tab, q, selected: null })}
            />
          ) : (
            <MetricList
              heading={tab === "metrics" ? "Metrics" : "Derived metrics"}
              listRef={listRef}
              rows={visible}
              totalRows={rows.length}
              selectedId={null}
              namespaceName={namespace?.name ?? ""}
              tab={tab}
              q={q}
              loading={catalogQuery.isPending}
              error={catalogError}
              onRetry={() => void catalogQuery.refetch()}
              hrefFor={(row) => metricBrowserUrl({ namespaceId, tab, q, selected: row.definitionId })}
              canWrite={canWrite}
              createHref={tab === "metrics" ? newMetricHref : newDerivedHref}
              emptyActionRef={emptyActionRef}
            />
          )}
        </Surface>
      )}
    </View>
  );
}

function MetricList({
  heading,
  listRef,
  rows,
  totalRows,
  selectedId,
  namespaceName,
  tab,
  q,
  loading,
  error,
  onRetry,
  hrefFor,
  canWrite,
  createHref,
  emptyActionRef,
}: {
  heading: string;
  listRef: React.RefObject<HTMLUListElement | null>;
  rows: Row[];
  totalRows: number;
  selectedId: string | null;
  namespaceName: string;
  tab: BrowserTab;
  q: string;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  hrefFor: (row: Row) => string;
  canWrite: boolean;
  createHref: string;
  emptyActionRef: React.RefObject<HTMLAnchorElement | null>;
}) {
  if (loading) {
    return (
      <Pane title={heading} pad>
        <Spinner aria-label={`Loading ${namespaceName} catalog`} />
      </Pane>
    );
  }
  if (error) {
    return (
      <Pane title={heading} pad>
        <Empty>
          <EmptyHeader>
            <EmptyTitle>{`The ${namespaceName} catalog could not be loaded`}</EmptyTitle>
            <EmptyDescription>{error}</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button size="sm" type="button" onClick={onRetry}>
              Retry
            </Button>
          </EmptyContent>
        </Empty>
      </Pane>
    );
  }
  if (!rows.length) {
    // An empty namespace and a search that matched nothing are different
    // problems with different fixes, so they never share one message.
    const searching = Boolean(q.trim()) && totalRows > 0;
    return (
      <Pane title={heading} pad>
        <Empty>
          <EmptyHeader>
            <EmptyTitle>
              {searching
                ? "No metrics match this search"
                : tab === "metrics"
                  ? `No metrics in ${namespaceName}`
                  : `No derived metrics in ${namespaceName}`}
            </EmptyTitle>
            <EmptyDescription>
              {searching
                ? "Clear the search to see everything in this namespace."
                : tab === "metrics"
                  ? "Author a metric over a retained event to start collecting."
                  : "Transform one published metric or combine several into a reusable calculation."}
            </EmptyDescription>
          </EmptyHeader>
          {!searching && canWrite ? (
            <EmptyContent>
              <Link ref={emptyActionRef} className={buttonVariants({ size: "sm" })} href={createHref}>
                {tab === "metrics" ? "New metric" : "New derived metric"}
              </Link>
            </EmptyContent>
          ) : null}
        </Empty>
      </Pane>
    );
  }

  return (
    <Pane title={heading} aside={<span className="font-mono tabular-nums">{rows.length}</span>}>
      <ul ref={listRef} className="grid" aria-label={heading}>
        {rows.map((row) => {
          const active = row.definitionId === selectedId;
          return (
            <li key={row.definitionId}>
              <Link
                href={hrefFor(row)}
                data-definition-id={row.definitionId}
                aria-current={active ? "true" : undefined}
                className="focus-visible:ring-ring grid gap-0.5 border-b px-3 py-2 text-xs outline-none focus-visible:ring-2 aria-[current]:bg-accent hover:bg-accent/50"
              >
                <span className="flex items-baseline gap-2">
                  <strong className="min-w-0 truncate">{row.name}</strong>
                  <span className="text-muted-foreground ml-auto font-mono tabular-nums">v{row.currentVersion}</span>
                </span>
                {row.metric ? (
                  <span className="text-muted-foreground flex items-center gap-2">
                    <Badge
                      variant={
                        row.metric.schedulingStatus === "scheduled"
                          ? "ok"
                          : row.metric.schedulingStatus === "unscheduled"
                            ? "warn"
                            : "off"
                      }
                    >
                      {row.metric.schedulingStatus}
                    </Badge>
                    <code>{row.metric.valueType}</code>
                    <span>{row.metric.granularitySeconds}s</span>
                  </span>
                ) : row.derived ? (
                  <span className="text-muted-foreground flex min-w-0 items-center gap-2">
                    <Badge variant={STATUS_TONE[row.derived.status]}>{row.derived.status.replace("_", " ")}</Badge>
                    <code className="min-w-0 truncate">{row.derived.currentVersion.formulaSummary}</code>
                    <span className="ml-auto whitespace-nowrap">
                      {row.derived.currentVersion.minimumGranularitySeconds}s
                    </span>
                  </span>
                ) : null}
              </Link>
            </li>
          );
        })}
      </ul>
    </Pane>
  );
}

function CollectionActivity({ metricId }: { metricId: string }) {
  const activityQuery = useQuery({
    queryKey: ["control", "definition-activity", metricId],
    queryFn: ({ signal }) => api<DefinitionActivity>(`/api/control/definitions/${metricId}/activity`, { signal }),
    refetchInterval: false,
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

const PREVIEW_COLUMNS = [
  { id: "bucket", header: "Bucket", accessorKey: "bucket" },
  { id: "labels", header: "Labels", accessorKey: "labels" },
  { id: "measurement", header: "Measurement", accessorKey: "measurement" },
  { id: "value", header: "Value", accessorKey: "value", meta: { numeric: true } },
] as const;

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
              <XAxis dataKey="bucket" axisLine={false} tickLine={false} minTickGap={24} />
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
          columns={[...PREVIEW_COLUMNS]}
          rows={preview.rows}
          getRowId={(row) => row.key}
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
  tab,
  editHref,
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
  tab: BrowserTab;
  editHref: string | null;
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
  return (
    <Pane
      title="Detail"
      aside={
        backHref ? (
          <Link className={buttonVariants({ variant: "outline", size: "xs" })} href={backHref}>
            {tab === "metrics" ? "Back to metrics" : "Back to derived metrics"}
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
                <Button
                  variant="outline"
                  size="xs"
                  type="button"
                  disabled={pending}
                  aria-label={`${enabled ? "Disable" : "Enable"} ${row.name}`}
                  onClick={onToggle}
                >
                  {enabled ? "Disable" : "Enable"}
                </Button>
                <Button
                  variant="destructive"
                  size="xs"
                  type="button"
                  disabled={pending}
                  aria-label={`Soft-delete ${row.name}`}
                  onClick={onRemove}
                >
                  Delete…
                </Button>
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
              <Fact label="Scheduling">{row.metric.schedulingStatus}</Fact>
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
                <ul>
                  {row.metric.descriptors.map((association) => (
                    <li key={association.id}>
                      {`${row.metric!.namespaceName}/${association.name}`}{" "}
                      {association.keyBinding?.length ? (
                        <code>{keyBindingLines(association.keyBinding).join(" · ")}</code>
                      ) : (
                        <span className="text-muted-foreground">every value</span>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-muted-foreground">Not scheduled through any descriptor.</p>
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
              <ul>
                {row.derived.currentVersion.inputs.map((input) => (
                  <li key={input.slot}>
                    <strong>{input.alias}</strong> <code className="text-muted-foreground">{input.aggregation}</code>
                  </li>
                ))}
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
