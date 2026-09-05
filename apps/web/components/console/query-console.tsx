"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import {
  CartesianGrid,
  Line,
  LineChart,
  XAxis,
  YAxis,
} from "recharts";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import type { Aggregation, LabelFilter, QueryRequest } from "@/lib/query/contract";
import type { QueryResponse } from "@/lib/query/types";
import { grafanaExploreUrl, type GrafanaBridgeConfig, type GrafanaExploreSource } from "@/lib/integrations/grafana";
import {
  buildBrowserQuery,
  builderError,
  builderShape,
  defaultsForSource,
  formatMeasurementValue,
  initialBrowserQuery,
  parseQueryBrowserUrl,
  queryBrowserUrl,
  queryChartData,
  queryTableRows,
  seriesDisplayName,
  selectNamespace,
  type BrowserFilterDraft,
  type BrowserNamespace,
  type BrowserQueryState,
  type BrowserSource,
  type BrowserTableRow,
} from "@/lib/ui/query-browser";
import { useFirstRun } from "./first-run-provider";
import { formatChartTimestamp, formatLocalTimestamp } from "@/lib/ui/time";

import { api } from "./api";
import { DataTable } from "./data-table";
import { Pane, Split, Surface, Toolbar, View, ViewHeader } from "./primitives";

type ResultMode = "chart" | "table";

type ChartSeries = {
  configKey: string;
  dataKey: string;
};

const EMPTY_DEFINITIONS: BrowserSource[] = [];
const EMPTY_NAMESPACES: BrowserNamespace[] = [];
const numericAggregations: Array<Aggregation["kind"]> = ["count", "min", "max", "sum", "avg", "first", "last", "variance", "stddev", "percentiles"];
const filterOperators: Array<LabelFilter["op"]> = ["in", "not_in", "not_like"];


/** Two catalogs share one picker, so the option has to say which it is. */
function sourceLabel(source: BrowserSource): string {
  return source.kind === "derived_metric" ? `${source.name} · equation` : source.name;
}

function QueryEmpty({ title, detail }: { title: string; detail?: string }) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyTitle>{title}</EmptyTitle>
        {detail ? <EmptyDescription>{detail}</EmptyDescription> : null}
      </EmptyHeader>
    </Empty>
  );
}
export function QueryConsole({ grafanaConfig = null }: { grafanaConfig?: GrafanaBridgeConfig | null }) {
  const journey = useFirstRun();
  const setLastSuccessfulQuery = journey.setLastSuccessfulQuery;
  const router = useRouter();
  const searchParams = useSearchParams();
  const resultHeadingRef = useRef<HTMLHeadingElement>(null);
  const namespacesQuery = useQuery({
    queryKey: ["query", "metadata", "namespaces"],
    queryFn: () => api<{ namespaces: BrowserNamespace[] }>("/api/query/v1/metadata"),
  });
  const namespaces = namespacesQuery.data?.namespaces ?? EMPTY_NAMESPACES;
  const preliminaryLocation = useMemo(
    () => namespaces.length ? parseQueryBrowserUrl(searchParams, namespaces) : null,
    [namespaces, searchParams],
  );
  const catalogUrl = preliminaryLocation
    ? `/api/query/v1/metadata?namespaceId=${encodeURIComponent(preliminaryLocation.namespaceId)}`
    : null;
  const catalogQuery = useQuery({
    queryKey: ["query", "metadata", preliminaryLocation?.namespaceId],
    queryFn: () => api<{ namespace: BrowserNamespace; definitions: BrowserSource[] }>(catalogUrl!),
    enabled: Boolean(catalogUrl),
  });
  const definitions = catalogQuery.data?.definitions ?? EMPTY_DEFINITIONS;
  const [state, setState] = useState<BrowserQueryState>(() => initialBrowserQuery([]));
  const [resultMode, setResultMode] = useState<ResultMode>("chart");
  const query = useMutation({
    mutationFn: (request: QueryRequest) => api<QueryResponse>("/api/query/v1", {
      method: "POST",
      body: JSON.stringify(request),
    }),
    onSuccess: () => requestAnimationFrame(() => {
      resultHeadingRef.current?.focus({ preventScroll: false });
      resultHeadingRef.current?.scrollIntoView({ block: "nearest" });
    }),
  });

  useEffect(() => {
    if (!namespaces.length || !preliminaryLocation) return;
    const desired = queryBrowserUrl(preliminaryLocation);
    const current = `/query${searchParams.size ? `?${searchParams.toString()}` : ""}`;
    if (desired !== current) router.replace(desired, { scroll: false });
  }, [namespaces, preliminaryLocation, router, searchParams]);

  useEffect(() => {
    if (!catalogQuery.isSuccess || !preliminaryLocation) return;
    const location = parseQueryBrowserUrl(searchParams, namespaces, definitions);
    const initial = { ...initialBrowserQuery(namespaces, definitions), namespaceId: location.namespaceId };
    const source = location.selection
      ? definitions.find(({ kind, definitionId }) =>
          kind === location.selection!.kind && definitionId === location.selection!.definitionId)
      : definitions[0];
    queueMicrotask(() => setState((current) =>
      current.namespaceId === location.namespaceId
        && current.definitionId === (source?.definitionId ?? "")
        && current.sourceKind === (source?.kind ?? "metric")
        ? current
        : source
          ? { ...initial, ...defaultsForSource(source) }
          : initial
    ));
    const desired = queryBrowserUrl({
      namespaceId: location.namespaceId,
      selection: source ? { kind: source.kind, definitionId: source.definitionId } : null,
    });
    const current = `/query${searchParams.size ? `?${searchParams.toString()}` : ""}`;
    if (desired !== current) router.replace(desired, { scroll: false });
  }, [catalogQuery.dataUpdatedAt, catalogQuery.isSuccess, definitions, namespaces, preliminaryLocation, router, searchParams]);

  const selectedSource = useMemo(
    () => definitions.find(({ definitionId }) => definitionId === state.definitionId),
    [definitions, state.definitionId],
  );
  const versions = useMemo(
    () => (selectedSource?.kind === "metric" ? selectedSource.versions : []),
    [selectedSource],
  );
  const derived = selectedSource?.kind === "derived_metric" ? selectedSource : null;
  const queryShape = builderShape(state, definitions);
  const historyError = builderError(state, definitions);
  const result = query.data ?? null;
  const rows = useMemo(() => result ? queryTableRows(result) : [], [result]);
  const chartData = useMemo(() => queryChartData(rows), [rows]);
  const chart = useMemo(() => {
    const firstRowBySeries = new Map<string, BrowserTableRow>();
    for (const row of rows) {
      if (!firstRowBySeries.has(row.chartSeriesKey)) firstRowBySeries.set(row.chartSeriesKey, row);
    }
    const config: ChartConfig = {};
    const series: ChartSeries[] = chartData.series.map((dataKey, index) => {
      const configKey = `series${index + 1}`;
      const row = firstRowBySeries.get(dataKey);
      config[configKey] = {
        label: row && selectedSource
          ? seriesDisplayName({
              sourceKind: selectedSource.kind,
              sourceName: selectedSource.name,
              measurement: row.measurement,
              labels: row.labelsMap ?? {},
            })
          : `Series ${index + 1}`,
        color: `var(--chart-${index % 5 + 1})`,
      };
      return { configKey, dataKey };
    });
    return { config, series };
  }, [chartData.series, rows, selectedSource]);
  const grafanaSource = useMemo<GrafanaExploreSource | null>(() => selectedSource
    ? selectedSource.kind === "metric"
      ? (() => {
          const current = selectedSource.versions.find(({ version }) => version === selectedSource.currentVersion);
          return current ? {
            kind: "metric" as const,
            namespaceId: state.namespaceId,
            definitionId: selectedSource.definitionId,
            granularitySeconds: current.granularitySeconds,
            valueType: current.valueType,
            labels: current.labels.map(({ name }) => name),
          } : null;
        })()
      : {
          kind: "derived_metric" as const,
          namespaceId: state.namespaceId,
          definitionId: selectedSource.definitionId,
          granularitySeconds: selectedSource.minimumGranularitySeconds,
          dimensions: selectedSource.dimensions.map(({ name }) => name),
        }
    : null, [selectedSource, state.namespaceId]);
  useEffect(() => {
    if (query.isSuccess && rows.length > 0 && grafanaSource) setLastSuccessfulQuery(grafanaSource);
  }, [grafanaSource, query.isSuccess, rows.length, setLastSuccessfulQuery]);

  function patch(changes: Partial<BrowserQueryState>) {
    setState((current) => ({ ...current, ...changes }));
  }

  function selectDefinition(definitionId: string) {
    const source = definitions.find((candidate) => candidate.definitionId === definitionId);
    if (!source) return;
    patch(defaultsForSource(source));
    router.push(queryBrowserUrl({
      namespaceId: state.namespaceId,
      selection: { kind: source.kind, definitionId: source.definitionId },
    }), { scroll: false });
    query.reset();
  }

  function changeNamespace(namespaceId: string) {
    setState((current) => selectNamespace(current, namespaceId));
    router.push(queryBrowserUrl({ namespaceId, selection: null }), { scroll: false });
    query.reset();
  }

  function selectVersionMode(versionMode: BrowserQueryState["versionMode"]) {
    const shape = builderShape({ ...state, versionMode }, definitions);
    const version = versionMode === "number"
      ? versions.find((candidate) => candidate.version === Number(state.versionNumber)) ?? versions.at(-1)
      : undefined;
    patch({
      versionMode,
      ...(version ? { versionNumber: String(version.version) } : {}),
      ...(shape ? {
        bucketSeconds: String(shape.granularitySeconds),
        ...(shape.kind === "metric" ? { aggregation: shape.valueType === "string" ? "approx_distinct" as const : "sum" as const } : {}),
        groupBy: shape.labels.map(({ name }) => name),
        filters: [],
      } : {}),
    });
    query.reset();
  }

  function selectVersionNumber(versionNumber: string) {
    const version = versions.find((candidate) => candidate.version === Number(versionNumber));
    patch({
      versionNumber,
      ...(version ? {
        bucketSeconds: String(version.granularitySeconds),
        aggregation: version.valueType === "string" ? "approx_distinct" : "sum",
        groupBy: version.labels.map(({ name }) => name),
        filters: [],
      } : {}),
    });
    query.reset();
  }

  function setGroup(label: string, checked: boolean) {
    patch({ groupBy: checked ? [...state.groupBy, label] : state.groupBy.filter((item) => item !== label) });
  }

  function patchFilter(index: number, changes: Partial<BrowserFilterDraft>) {
    patch({ filters: state.filters.map((filter, position) => position === index ? { ...filter, ...changes } : filter) });
  }

  function addFilter() {
    const label = queryShape?.labels[0]?.name;
    if (label) patch({ filters: [...state.filters, { label, op: "in", values: "" }] });
  }

  function runQuery() {
    query.mutate(buildBrowserQuery(state));
  }

  const columns = useMemo<Array<ColumnDef<BrowserTableRow, unknown>>>(() => [
    {
      id: "version",
      header: "Version",
      accessorFn: (row) => row.version,
      cell: ({ row }) => `v${row.original.version}`,
      meta: { numeric: true },
    },
    {
      id: "labels",
      header: "Labels",
      accessorFn: (row) => row.labels,
      cell: ({ row }) => <code className="font-mono text-xs">{row.original.labels}</code>,
    },
    {
      id: "bucket",
      header: "Bucket (UTC)",
      accessorFn: (row) => row.bucket,
      cell: ({ row }) => <code className="font-mono text-xs">{row.original.bucket}</code>,
    },
    {
      id: "measurement",
      header: "Measurement",
      accessorFn: (row) => row.measurement,
      cell: ({ row }) => row.original.measurement,
    },
    {
      id: "value",
      header: "Value",
      accessorFn: (row) => row.value,
      cell: ({ row }) => <span className="font-mono tabular-nums">{formatMeasurementValue(row.original.value)}</span>,
      meta: { numeric: true },
    },
  ], []);

  const loading = query.isPending;
  const namespaceError = namespacesQuery.error instanceof Error
    ? namespacesQuery.error.message
    : namespacesQuery.error ? "Could not load namespaces." : null;
  const catalogError = catalogQuery.error instanceof Error
    ? catalogQuery.error.message
    : catalogQuery.error ? "Could not load namespace metadata." : null;
  const queryError = query.error instanceof Error
    ? query.error.message
    : query.error ? "Query failed." : null;
  const metadataPending = namespacesQuery.isPending || (Boolean(preliminaryLocation) && catalogQuery.isPending);

  return (
    <View>
      <ViewHeader
        title="Query"
        caption="Aggregate metric versions over a half-open UTC range"
        actions={(
          <>
            {grafanaConfig && grafanaSource && rows.length > 0 ? (
              <a className={buttonVariants({ size: "sm" })} href={grafanaExploreUrl(grafanaConfig, grafanaSource)} target="_blank" rel="noopener noreferrer">
                Open in Grafana Explore <span className="sr-only">(opens in a new tab)</span>
              </a>
            ) : null}
            <Button size="sm" type="submit" form="query-builder" disabled={loading || metadataPending || !state.definitionId || Boolean(historyError)}>
              {loading ? "Running…" : "Run query"}
            </Button>
          </>
        )}
      />
      <Toolbar>
        {namespaces.length ? (
          <Select
            items={namespaces.map((namespace) => ({ value: namespace.id, label: namespace.name }))}
            value={state.namespaceId || preliminaryLocation?.namespaceId || ""}
            onValueChange={(value) => { if (value) changeNamespace(value); }}
          >
            <SelectTrigger className="w-48" aria-label="Query namespace"><SelectValue /></SelectTrigger>
            <SelectContent>
              {namespaces.map((namespace) => (
                <SelectItem key={namespace.id} value={namespace.id}>{namespace.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}
        <Badge variant="info">{definitions.length} metrics</Badge>
        <Badge variant={result?.series.length ? "ok" : "off"}>{result?.series.length ?? 0} series</Badge>
        {result ? <span className="font-mono tabular-nums">{rows.length} points</span> : null}
        <ToggleGroup
          className="ml-auto"
          role="group"
          aria-label="Result display"
          value={[resultMode]}
          onValueChange={([next]) => next && setResultMode(next as ResultMode)}
          disabled={!result}
          size="sm"
          variant="outline"
          spacing={0}
        >
          <ToggleGroupItem value="chart">Chart</ToggleGroupItem>
          <ToggleGroupItem value="table">Table</ToggleGroupItem>
        </ToggleGroup>
      </Toolbar>
      <Surface label="Query builder and results">
        {metadataPending ? (
          <Alert variant="info"><AlertDescription>Loading query metadata…</AlertDescription></Alert>
        ) : null}
        {namespaceError ? (
          <Alert variant="danger">
            <AlertDescription>{namespaceError}</AlertDescription>
            <Button size="sm" variant="outline" onClick={() => void namespacesQuery.refetch()}>Retry</Button>
          </Alert>
        ) : null}
        {catalogError ? (
          <Alert variant="danger">
            <AlertDescription>{catalogError}</AlertDescription>
            <Button size="sm" variant="outline" onClick={() => void catalogQuery.refetch()}>Retry</Button>
          </Alert>
        ) : null}
        {queryError ? (
          <Alert variant="danger"><AlertDescription>{queryError}</AlertDescription></Alert>
        ) : null}
        <details className="border-b p-3 text-xs">
          <summary className="cursor-pointer font-medium">Metadata diagnostics</summary>
          <dl className="mt-2 grid gap-1 font-mono">
            <div><dt className="inline text-muted-foreground">Namespace: </dt><dd className="inline">{catalogQuery.data?.namespace.name ?? "Unavailable"} · {preliminaryLocation?.namespaceId ?? "unresolved"}</dd></div>
            <div><dt className="inline text-muted-foreground">URL: </dt><dd className="inline">{catalogUrl ?? "/api/query/v1/metadata"}</dd></div>
            <div><dt className="inline text-muted-foreground">State: </dt><dd className="inline">{catalogQuery.fetchStatus} / {catalogQuery.status}</dd></div>
            <div><dt className="inline text-muted-foreground">Last successful refresh: </dt><dd className="inline">{catalogQuery.dataUpdatedAt ? formatLocalTimestamp({ kind: "epochSeconds", value: Math.trunc(catalogQuery.dataUpdatedAt / 1_000) }) : "Never"}</dd></div>
          </dl>
        </details>
        {catalogQuery.isSuccess && !definitions.length ? (
          <QueryEmpty title={`No queryable metrics in ${catalogQuery.data.namespace.name}`} />
        ) : catalogQuery.isSuccess ? (
          <Split weight="wide-left" collapseBelow="console">
            <Pane
              title="Builder"
              aside={queryShape ? <Badge variant="info">{queryShape.kind === "metric" ? queryShape.valueType : "equation"}</Badge> : undefined}
              pad
            >
              <form id="query-builder" className="grid gap-3" onSubmit={(event) => { event.preventDefault(); runQuery(); }}>
                <Field>
                  <FieldLabel htmlFor="query-definition">Metric</FieldLabel>
                  {/* The trigger renders the item's `label`, so the kind
                      suffix has to live there and not only in the menu row, or
                      the closed control would drop the distinction. */}
                  <Select items={definitions.map((definition) => ({ value: definition.definitionId, label: sourceLabel(definition) }))} value={state.definitionId} onValueChange={(value) => { if (value) selectDefinition(value); }}>
                    <SelectTrigger className="w-full" id="query-definition"><SelectValue /></SelectTrigger>
                    <SelectContent>{definitions.map((definition) => <SelectItem key={`value:${definition.definitionId}`} value={definition.definitionId}>{sourceLabel(definition)}</SelectItem>)}</SelectContent>
                  </Select>
                </Field>
                {derived ? (
                  <Field data-derived-detail>
                    <FieldLabel>Equation</FieldLabel>
                    <div className="grid gap-1 text-xs">
                      <Badge variant={derived.status === "current" ? "ok" : derived.status === "disabled" ? "off" : "warn"}>{derived.status.replace("_", " ")}</Badge>
                      <code className="font-mono" data-derived-formula>{derived.formulaSummary}</code>
                      <span className="text-muted-foreground">
                        Minimum bucket {derived.minimumGranularitySeconds}s{derived.outputUnit ? ` · ${derived.outputUnit}` : ""}
                      </span>
                      <span className="text-muted-foreground">
                        Dimensions: {derived.dimensions.map(({ name }) => name).join(", ") || "none"}
                      </span>
                      {derived.dependencyIssues.length ? (
                        <ul className="text-muted-foreground grid gap-0.5" aria-label="Dependency issues">
                          {derived.dependencyIssues.map((issue) => (
                            <li key={`${issue.slot}:${issue.issue}`}>
                              {issue.alias}: {issue.issue.replace("_", " ")}{issue.unavailableReason ? ` (${issue.unavailableReason.replace(/_/g, " ")})` : ""}
                            </li>
                          ))}
                        </ul>
                      ) : null}
                    </div>
                  </Field>
                ) : null}
                {/* A derived metric publishes exactly one version lineage and no
                    cross-version arithmetic, so it offers current-or-specific
                    only; the API rejects `all` for it outright. */}
                <Field>
                  <FieldLabel>Metric version</FieldLabel>
                  <ToggleGroup
                    role="group"
                    aria-label="Metric version"
                    value={[state.versionMode]}
                    onValueChange={([next]) => next && selectVersionMode(next as BrowserQueryState["versionMode"])}
                    size="sm"
                    variant="outline"
                    spacing={0}
                  >
                    <ToggleGroupItem value="current">Current</ToggleGroupItem>
                    <ToggleGroupItem value="number">Specific</ToggleGroupItem>
                    {derived ? null : <ToggleGroupItem value="all">All history</ToggleGroupItem>}
                  </ToggleGroup>
                </Field>
                {state.versionMode === "number" && !derived ? (
                  <Field>
                    <FieldLabel htmlFor="query-version">Version number</FieldLabel>
                    <Select items={versions.map((version) => ({ value: String(version.version), label: `v${version.version} · ${version.granularitySeconds}s · ${version.labels.map(({ name }) => name).join(", ") || "global"}` }))} value={state.versionNumber} onValueChange={(value) => { if (value) selectVersionNumber(value); }}>
                      <SelectTrigger className="w-full" id="query-version"><SelectValue /></SelectTrigger>
                      <SelectContent>{versions.map((version) => <SelectItem key={`value:${version.version}`} value={String(version.version)}>v{version.version} · {version.granularitySeconds}s · {version.labels.map(({ name }) => name).join(", ") || "global"}</SelectItem>)}</SelectContent>
                    </Select>
                  </Field>
                ) : null}
                {state.versionMode === "number" && derived ? (
                  <Field>
                    <FieldLabel htmlFor="query-version">Version number</FieldLabel>
                    <Input id="query-version" className="font-mono" type="number" min={1} step={1} value={state.versionNumber} onChange={(event) => patch({ versionNumber: event.target.value })} />
                  </Field>
                ) : null}
                <div className="grid grid-cols-[repeat(auto-fit,minmax(180px,1fr))] gap-3">
                  <Field>
                    <FieldLabel htmlFor="query-from">From (local time)</FieldLabel>
                    <Input id="query-from" className="font-mono" type="datetime-local" step="1" value={state.fromLocal} onChange={(event) => patch({ fromLocal: event.target.value })} />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="query-to">To (local time)</FieldLabel>
                    <Input id="query-to" className="font-mono" type="datetime-local" step="1" value={state.toLocal} onChange={(event) => patch({ toLocal: event.target.value })} />
                  </Field>
                </div>
                <div className="grid grid-cols-[repeat(auto-fit,minmax(180px,1fr))] gap-3">
                  <Field>
                    <FieldLabel htmlFor="query-bucket">Output bucket (seconds)</FieldLabel>
                    <Input id="query-bucket" className="font-mono" type="number" min={queryShape?.granularitySeconds ?? 1} step={queryShape?.granularitySeconds ?? 1} value={state.bucketSeconds} onChange={(event) => patch({ bucketSeconds: event.target.value })} />
                    {queryShape ? <FieldDescription>Minimum and step: {queryShape.granularitySeconds}s</FieldDescription> : null}
                  </Field>
                  {/* No aggregation chips for a derived source: its aggregates
                      are part of the published version, and the API rejects a
                      caller-supplied one. */}
                  {queryShape?.kind === "metric" ? (
                    <Field>
                      <FieldLabel htmlFor="query-aggregation">Aggregation</FieldLabel>
                      <Select items={(queryShape.valueType === "string" ? ["approx_distinct"] : numericAggregations).map((kind) => ({ value: kind, label: kind.replace("_", " ") }))} value={state.aggregation} onValueChange={(value) => { if (value) patch({ aggregation: value as Aggregation["kind"] }); }}>
                        <SelectTrigger className="w-full" id="query-aggregation"><SelectValue /></SelectTrigger>
                        <SelectContent>{(queryShape.valueType === "string" ? ["approx_distinct"] : numericAggregations).map((kind) => <SelectItem key={`value:${kind}`} value={kind}>{kind.replace("_", " ")}</SelectItem>)}</SelectContent>
                      </Select>
                    </Field>
                  ) : null}
                </div>
                {queryShape?.kind === "metric" && state.aggregation === "percentiles" ? (
                  <Field>
                    <FieldLabel htmlFor="query-percentiles">Percentiles</FieldLabel>
                    <Input id="query-percentiles" className="font-mono" value={state.percentiles} onChange={(event) => patch({ percentiles: event.target.value })} />
                    <FieldDescription>Comma-separated levels, e.g. 0.5, 0.99, 0.999</FieldDescription>
                  </Field>
                ) : null}
                <Field>
                  <FieldLabel>{derived ? "Group by canonical dimensions" : "Group by declared labels"}</FieldLabel>
                  <FieldDescription>Clear every label for a global rollup. Specific versions use their historical declarations.</FieldDescription>
                  <div className="grid gap-2">
                    {queryShape?.labels.length ? queryShape.labels.map(({ name }) => (
                      <label className="flex items-center gap-2 text-sm" htmlFor={`query-group-${name}`} key={name}>
                        <Checkbox id={`query-group-${name}`} checked={state.groupBy.includes(name)} onCheckedChange={(checked) => setGroup(name, checked)} />
                        <code className="font-mono text-xs">{name}</code>
                      </label>
                    )) : <span className="text-muted-foreground text-xs">This metric has no declared labels.</span>}
                  </div>
                </Field>
                <Field>
                  <FieldLabel>Label filters</FieldLabel>
                  <FieldDescription>Comma-separated values; in/not_in test set membership and not_like tests each value as a LIKE pattern. Negative operators include rows where the label is missing.</FieldDescription>
                  <div className="grid gap-2">
                    {state.filters.map((filter, index) => (
                      <div className="grid grid-cols-[repeat(auto-fit,minmax(10rem,1fr))] gap-2" key={`${index}:${filter.label}`}>
                        <Select items={(queryShape?.labels ?? []).map(({ name }) => ({ value: name, label: name }))} value={filter.label} onValueChange={(value) => { if (value) patchFilter(index, { label: value }); }}>
                          <SelectTrigger className="w-full" aria-label={`Filter ${index + 1} label`}><SelectValue /></SelectTrigger>
                          <SelectContent>{queryShape?.labels.map(({ name }) => <SelectItem key={`value:${name}`} value={name}>{name}</SelectItem>)}</SelectContent>
                        </Select>
                        <Select items={filterOperators.map((operator) => ({ value: operator, label: operator }))} value={filter.op} onValueChange={(value) => { if (value) patchFilter(index, { op: value as LabelFilter["op"] }); }}>
                          <SelectTrigger className="w-full" aria-label={`Filter ${index + 1} operator`}><SelectValue /></SelectTrigger>
                          <SelectContent>{filterOperators.map((operator) => <SelectItem key={`value:${operator}`} value={operator}>{operator}</SelectItem>)}</SelectContent>
                        </Select>
                        <Input className="font-mono" aria-label={`Filter ${index + 1} values`} value={filter.values} onChange={(event) => patchFilter(index, { values: event.target.value })} placeholder="pc, mobile" />
                        <Button variant="destructive" size="sm" type="button" aria-label={`Remove filter ${index + 1}`} onClick={() => patch({ filters: state.filters.filter((_, position) => position !== index) })}>Remove</Button>
                      </div>
                    ))}
                    <Button className="justify-self-start" variant="outline" size="sm" type="button" disabled={!queryShape?.labels.length} onClick={addFilter}>Add filter</Button>
                  </div>
                </Field>
                {historyError ? (
                  <Alert variant="danger"><AlertDescription>{historyError} Select one compatible version instead.</AlertDescription></Alert>
                ) : null}
              </form>
            </Pane>
            <Pane title="Result" aside={result ? <code className="font-mono text-xs">[{result.from}, {result.to})</code> : undefined}>
              <h2 ref={resultHeadingRef} tabIndex={-1} className="sr-only">Query result</h2>
              {loading ? (
                <Alert variant="info"><AlertDescription>Scanning aggregate states…</AlertDescription></Alert>
              ) : result ? rows.length ? resultMode === "chart" ? (
                <div className="p-3">
                  <ChartContainer
                    className="min-h-56 w-full rounded-lg border bg-muted/20 p-2"
                    config={chart.config}
                    role="img"
                    aria-label="Aggregate query chart"
                    aria-describedby="query-chart-description"
                  >
                    <LineChart accessibilityLayer data={chartData.points} margin={{ top: 12, right: 12, bottom: 8, left: 0 }}>
                      <CartesianGrid vertical={false} />
                      <XAxis dataKey="bucket" axisLine={false} tickLine={false} minTickGap={24} tickFormatter={formatChartTimestamp} />
                      <YAxis axisLine={false} tickLine={false} width={56} />
                      <ChartTooltip content={<ChartTooltipContent />} />
                      {chart.series.map(({ configKey, dataKey }) => (
                        <Line
                          key={dataKey}
                          type="monotone"
                          dataKey={dataKey}
                          name={configKey}
                          data-query-series={dataKey}
                          stroke={`var(--color-${configKey})`}
                          strokeWidth={2}
                          connectNulls={false}
                          dot={{ r: 2 }}
                          isAnimationActive={false}
                        />
                      ))}
                    </LineChart>
                  </ChartContainer>
                  <p id="query-chart-description" className="sr-only">Separate visual trends for each series and measurement available in the table view.</p>
                </div>
              ) : (
                <DataTable
                  columns={columns}
                  rows={rows}
                  getRowId={(row) => row.key}
                  pageSize={100}
                  empty={<QueryEmpty title="No result rows" />}
                  label="Aggregate query values"
                />
              ) : (
                <QueryEmpty title="No rows matched" detail="No aggregate rows matched this half-open time range and filter set." />
              ) : (
                <QueryEmpty title="Build a query" detail="Choose a metric, version, range, rollup, aggregation, labels, and filters." />
              )}
            </Pane>
          </Split>
        ) : null}
      </Surface>
    </View>
  );
}
