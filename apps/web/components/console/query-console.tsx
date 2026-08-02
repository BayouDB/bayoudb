"use client";

import { useMemo, useState } from "react";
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
import { Button } from "@/components/ui/button";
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
import {
  buildBrowserQuery,
  builderError,
  builderShape,
  defaultsForSource,
  initialBrowserQuery,
  queryChartData,
  queryTableRows,
  type BrowserFilterDraft,
  type BrowserQueryState,
  type BrowserSource,
  type BrowserTableRow,
} from "@/lib/ui/query-browser";

import { api } from "./api";
import { DataTable } from "./data-table";
import { Pane, Split, Surface, Toolbar, View, ViewHeader } from "./primitives";

type ResultMode = "chart" | "table";

type ChartSeries = {
  configKey: string;
  dataKey: string;
};

const EMPTY_DEFINITIONS: BrowserSource[] = [];
const numericAggregations: Array<Aggregation["kind"]> = ["count", "min", "max", "sum", "avg", "first", "last", "variance", "stddev", "percentiles"];
const filterOperators: Array<LabelFilter["op"]> = ["in", "not_in", "not_like"];


/** Two catalogs share one picker, so the option has to say which it is. */
function sourceLabel(source: BrowserSource): string {
  return source.kind === "derived_metric" ? `${source.name} · derived` : source.name;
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

export function QueryConsole() {
  const metadata = useQuery({
    queryKey: ["query", "metadata"],
    queryFn: () => api<{ definitions: BrowserSource[] }>("/api/query/v1/metadata"),
  });
  const definitions = metadata.data?.definitions ?? EMPTY_DEFINITIONS;
  const [state, setState] = useState<BrowserQueryState>(() => initialBrowserQuery([]));
  const [resultMode, setResultMode] = useState<ResultMode>("chart");
  const query = useMutation({
    mutationFn: (request: QueryRequest) => api<QueryResponse>("/api/query/v1", {
      method: "POST",
      body: JSON.stringify(request),
    }),
  });

  // Seed the form defaults from the first source once metadata arrives. Runs
  // at render under a guard so it cannot cascade, instead of in an effect.
  if (!state.definitionId && definitions.length) {
    const first = definitions[0];
    if (first) setState((current) => ({ ...current, ...defaultsForSource(first) }));
  }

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
        label: row ? `v${row.version} · ${row.labels} · ${row.measurement}` : `Series ${index + 1}`,
        color: `var(--chart-${index % 5 + 1})`,
      };
      return { configKey, dataKey };
    });
    return { config, series };
  }, [chartData.series, rows]);

  function patch(changes: Partial<BrowserQueryState>) {
    setState((current) => ({ ...current, ...changes }));
  }

  function selectDefinition(definitionId: string) {
    const source = definitions.find((candidate) => candidate.definitionId === definitionId);
    if (!source) return;
    patch(defaultsForSource(source));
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
      cell: ({ row }) => row.original.value,
      meta: { numeric: true },
    },
  ], []);

  const loading = query.isPending;
  const error = metadata.error
    ? metadata.error instanceof Error ? metadata.error.message : "Could not load query metadata."
    : query.error
      ? query.error instanceof Error ? query.error.message : "Query failed."
      : null;

  return (
    <View>
      <ViewHeader
        title="Query"
        caption="Aggregate metric versions over a half-open UTC range"
        actions={(
          <Button size="sm" type="submit" form="query-builder" disabled={loading || metadata.isPending || !state.definitionId || Boolean(historyError)}>
            {loading ? "Running…" : "Run query"}
          </Button>
        )}
      />
      <Toolbar>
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
        {metadata.isPending ? (
          <Alert variant="info"><AlertDescription>Loading query metadata…</AlertDescription></Alert>
        ) : null}
        {error ? (
          <Alert variant="danger"><AlertDescription>{error}</AlertDescription></Alert>
        ) : null}
        {!metadata.isPending && !definitions.length ? (
          <QueryEmpty title="No queryable metrics" detail="Create a metric definition before querying aggregate data." />
        ) : (
          <Split weight="wide-left">
            <Pane title="Result" aside={result ? <code className="font-mono text-xs">[{result.from}, {result.to})</code> : undefined}>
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
                      <XAxis dataKey="bucket" axisLine={false} tickLine={false} minTickGap={24} />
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
                  empty={<QueryEmpty title="No result rows" />}
                  label="Aggregate query values"
                />
              ) : (
                <QueryEmpty title="No rows matched" detail="No aggregate rows matched this half-open time range and filter set." />
              ) : (
                <QueryEmpty title="Build a query" detail="Choose a metric, version, range, rollup, aggregation, labels, and filters." />
              )}
            </Pane>
            <Pane
              title="Builder"
              aside={queryShape ? <Badge variant="info">{queryShape.kind === "metric" ? queryShape.valueType : "derived"}</Badge> : undefined}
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
                    <FieldLabel>Derived metric</FieldLabel>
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
                <Button className="w-full" type="submit" disabled={loading || Boolean(historyError)}>{loading ? "Running query…" : "Run query"}</Button>
              </form>
            </Pane>
          </Split>
        )}
      </Surface>
    </View>
  );
}
