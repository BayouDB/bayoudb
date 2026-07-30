"use client";

import { useEffect, useMemo, useState } from "react";

import type { Aggregation, LabelFilter } from "@/lib/query/contract";
import type { QueryResponse } from "@/lib/query/types";
import {
  buildBrowserQuery,
  deriveHistoryQueryShape,
  initialBrowserQuery,
  queryChartLines,
  queryTableRows,
  type BrowserFilterDraft,
  type BrowserQueryState,
  type BrowserTableRow,
  type VersionQueryMetadata,
} from "@/lib/ui/query-browser";

import { api } from "./api";
import { DataTable, type Column } from "./data-table";
import { Badge, EmptyState, Field, Notice, Pane, Segmented, Split, Surface, Toolbar, ViewHeader } from "./primitives";

type QueryDefinition = {
  definitionId: string;
  name: string;
  description: string | null;
  currentVersion: number;
  versions: VersionQueryMetadata[];
};

type ResultMode = "chart" | "table";

const numericAggregations: Array<Aggregation["kind"]> = ["count", "min", "max", "sum", "avg", "first", "last", "variance", "stddev", "percentiles"];
const filterOperators: Array<LabelFilter["op"]> = ["in", "not_in", "not_like"];

function currentVersion(definition: QueryDefinition | undefined): VersionQueryMetadata | undefined {
  return definition?.versions.find(({ version }) => version === definition.currentVersion);
}

export function QueryConsole() {
  const [definitions, setDefinitions] = useState<QueryDefinition[]>([]);
  const [metadataLoading, setMetadataLoading] = useState(true);
  const [state, setState] = useState<BrowserQueryState>(() => initialBrowserQuery([]));
  const [result, setResult] = useState<QueryResponse | null>(null);
  const [resultMode, setResultMode] = useState<ResultMode>("chart");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void api<{ definitions: QueryDefinition[] }>("/api/query/v1/metadata", { signal: controller.signal })
      .then(({ definitions: next }) => {
        if (controller.signal.aborted) return;
        setDefinitions(next);
        const first = next[0];
        const version = currentVersion(first);
        if (first && version) {
          setState((current) => ({
            ...current,
            definitionId: first.definitionId,
            versionMode: "current",
            versionNumber: String(version.version),
            bucketSeconds: String(version.granularitySeconds),
            aggregation: version.valueType === "string" ? "approx_distinct" : "sum",
            groupBy: version.labels.map(({ name }) => name),
            filters: [],
          }));
        }
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not load query metadata.");
      })
      .finally(() => {
        if (!controller.signal.aborted) setMetadataLoading(false);
      });
    return () => controller.abort();
  }, []);

  const selectedDefinition = useMemo(
    () => definitions.find(({ definitionId }) => definitionId === state.definitionId),
    [definitions, state.definitionId],
  );
  const versions = useMemo(() => selectedDefinition?.versions ?? [], [selectedDefinition]);
  const historyShape = useMemo(() => deriveHistoryQueryShape(versions), [versions]);
  const selectedVersion = state.versionMode === "number"
    ? versions.find(({ version }) => version === Number(state.versionNumber))
    : currentVersion(selectedDefinition);
  const queryShape = state.versionMode === "all" ? (historyShape.compatible ? historyShape : undefined) : selectedVersion;
  const historyError = state.versionMode === "all" && !historyShape.compatible ? historyShape.reason : null;
  const rows = useMemo(() => result ? queryTableRows(result) : [], [result]);
  const chartLines = useMemo(() => queryChartLines(rows), [rows]);

  function patch(changes: Partial<BrowserQueryState>) {
    setState((current) => ({ ...current, ...changes }));
  }

  function selectDefinition(definitionId: string) {
    const definition = definitions.find((candidate) => candidate.definitionId === definitionId);
    const version = currentVersion(definition);
    if (!definition || !version) return;
    patch({
      definitionId,
      versionMode: "current",
      versionNumber: String(version.version),
      bucketSeconds: String(version.granularitySeconds),
      aggregation: version.valueType === "string" ? "approx_distinct" : "sum",
      groupBy: version.labels.map(({ name }) => name),
      filters: [],
    });
    setResult(null);
  }

  function selectVersionMode(versionMode: BrowserQueryState["versionMode"]) {
    const shape = versionMode === "number"
      ? versions.find(({ version }) => version === Number(state.versionNumber)) ?? versions.at(-1)
      : versionMode === "all" && historyShape.compatible
        ? historyShape
        : currentVersion(selectedDefinition);
    patch({
      versionMode,
      ...(shape ? {
        ...("version" in shape ? { versionNumber: String(shape.version) } : {}),
        bucketSeconds: String(shape.granularitySeconds),
        aggregation: shape.valueType === "string" ? "approx_distinct" : "sum",
        groupBy: shape.labels.map(({ name }) => name),
        filters: [],
      } : {}),
    });
    setResult(null);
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
    setResult(null);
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

  async function runQuery() {
    setLoading(true);
    setError(null);
    try {
      const response = await api<QueryResponse>("/api/query/v1", {
        method: "POST",
        body: JSON.stringify(buildBrowserQuery(state)),
      });
      setResult(response);
    } catch (cause) {
      setResult(null);
      setError(cause instanceof Error ? cause.message : "Query failed.");
    } finally {
      setLoading(false);
    }
  }

  const columns = useMemo<Array<Column<BrowserTableRow>>>(() => [
    { header: "Version", numeric: true, cell: (row) => `v${row.version}` },
    { header: "Labels", cell: (row) => <code>{row.labels}</code> },
    { header: "Bucket (UTC)", cell: (row) => <code>{row.bucket}</code> },
    { header: "Measurement", cell: (row) => row.measurement },
    { header: "Value", numeric: true, cell: (row) => row.value },
  ], []);

  return (
    <main className="view">
      <ViewHeader
        title="Query"
        caption="Aggregate metric versions over a half-open UTC range"
        actions={<button className="btn primary" type="submit" form="query-builder" disabled={loading || metadataLoading || !state.definitionId || Boolean(historyError)}>{loading ? "Running…" : "Run query"}</button>}
      />
      <Toolbar>
        <Badge tone="info">{definitions.length} metrics</Badge>
        <Badge tone={result?.series.length ? "ok" : "off"}>{result?.series.length ?? 0} series</Badge>
        {result ? <span className="num">{rows.length} points</span> : null}
        <span className="spacer" />
        <Segmented label="Result display" value={resultMode} options={[{ value: "chart", label: "Chart" }, { value: "table", label: "Table" }]} onChange={setResultMode} disabled={!result} />
      </Toolbar>
      <Surface label="Query builder and results">
        {metadataLoading ? <Notice>Loading query metadata…</Notice> : null}
        {error ? <Notice tone="danger">{error}</Notice> : null}
        {!metadataLoading && !definitions.length ? (
          <EmptyState title="No queryable metrics" detail="Create a metric definition before querying aggregate data." />
        ) : (
          <Split weight="wide-left">
            <Pane title="Result" aside={result ? <code>[{result.from}, {result.to})</code> : undefined}>
              {loading ? <Notice>Scanning aggregate states…</Notice> : result ? rows.length ? resultMode === "chart" ? (
                <svg className="chart" viewBox="0 0 900 220" role="img" aria-labelledby="query-chart-title query-chart-description">
                  <title id="query-chart-title">Aggregate query chart</title>
                  <desc id="query-chart-description">Separate visual trends for each series and measurement available in the table view.</desc>
                  <line className="axis" x1="0" y1="208" x2="900" y2="208" />
                  {chartLines.map((line) => (
                    <g key={line.key} data-query-series={line.key}>
                      <polyline points={line.points} />
                      {line.markers.map(({ x, y }, index) => <circle key={index} cx={x} cy={y} r="3" />)}
                    </g>
                  ))}
                </svg>
              ) : (
                <DataTable columns={columns} rows={rows} rowKey={(row) => row.key} empty="No result rows" label="Aggregate query values" />
              ) : (
                <EmptyState title="No rows matched" detail="No aggregate rows matched this half-open time range and filter set." />
              ) : (
                <EmptyState title="Build a query" detail="Choose a metric, version, range, rollup, aggregation, labels, and filters." />
              )}
            </Pane>
            <Pane title="Builder" aside={queryShape ? <Badge tone="info">{queryShape.valueType}</Badge> : undefined} pad>
              <form id="query-builder" className="form-rows" onSubmit={(event) => { event.preventDefault(); void runQuery(); }}>
                <Field label="Metric definition" htmlFor="query-definition">
                  <select id="query-definition" className="select" value={state.definitionId} onChange={(event) => selectDefinition(event.target.value)}>
                    {definitions.map((definition) => <option key={definition.definitionId} value={definition.definitionId}>{definition.name}</option>)}
                  </select>
                </Field>
                <Segmented
                  label="Metric version"
                  value={state.versionMode}
                  options={[{ value: "current", label: "Current" }, { value: "number", label: "Specific" }, { value: "all", label: "All history" }]}
                  onChange={selectVersionMode}
                />
                {state.versionMode === "number" ? (
                  <Field label="Version number" htmlFor="query-version">
                    <select id="query-version" className="select" value={state.versionNumber} onChange={(event) => selectVersionNumber(event.target.value)}>
                      {versions.map((version) => <option key={version.metricId} value={version.version}>v{version.version} · {version.granularitySeconds}s · {version.labels.map(({ name }) => name).join(", ") || "global"}</option>)}
                    </select>
                  </Field>
                ) : null}
                <div className="form-cols">
                  <Field label="From (local time)" htmlFor="query-from">
                    <input id="query-from" className="input mono" type="datetime-local" step="1" value={state.fromLocal} onChange={(event) => patch({ fromLocal: event.target.value })} />
                  </Field>
                  <Field label="To (local time)" htmlFor="query-to">
                    <input id="query-to" className="input mono" type="datetime-local" step="1" value={state.toLocal} onChange={(event) => patch({ toLocal: event.target.value })} />
                  </Field>
                </div>
                <div className="form-cols">
                  <Field label="Output bucket (seconds)" htmlFor="query-bucket" hint={queryShape ? `Minimum and step: ${queryShape.granularitySeconds}s` : undefined}>
                    <input id="query-bucket" className="input mono" type="number" min={queryShape?.granularitySeconds ?? 1} step={queryShape?.granularitySeconds ?? 1} value={state.bucketSeconds} onChange={(event) => patch({ bucketSeconds: event.target.value })} />
                  </Field>
                  <Field label="Aggregation" htmlFor="query-aggregation">
                    <select id="query-aggregation" className="select" value={state.aggregation} onChange={(event) => patch({ aggregation: event.target.value as Aggregation["kind"] })}>
                      {(queryShape?.valueType === "string" ? ["approx_distinct"] : numericAggregations).map((kind) => <option key={kind} value={kind}>{kind.replace("_", " ")}</option>)}
                    </select>
                  </Field>
                </div>
                {state.aggregation === "percentiles" ? (
                  <Field label="Percentiles" htmlFor="query-percentiles" hint="Comma-separated levels, e.g. 0.5, 0.99, 0.999">
                    <input id="query-percentiles" className="input mono" value={state.percentiles} onChange={(event) => patch({ percentiles: event.target.value })} />
                  </Field>
                ) : null}
                <Field label="Group by declared labels" hint="Clear every label for a global rollup. Specific versions use their historical declarations.">
                  <div className="form-rows">
                    {queryShape?.labels.length ? queryShape.labels.map(({ name }) => (
                      <label key={name}><input type="checkbox" checked={state.groupBy.includes(name)} onChange={(event) => setGroup(name, event.target.checked)} /> <code>{name}</code></label>
                    )) : <span className="faint">This metric has no declared labels.</span>}
                  </div>
                </Field>
                <Field label="Label filters" hint="Comma-separated values; in/not_in test set membership and not_like tests each value as a LIKE pattern. Negative operators include rows where the label is missing.">
                  <div className="form-rows">
                    {state.filters.map((filter, index) => (
                      <div className="form-cols" key={`${index}:${filter.label}`}>
                        <label>
                          <span className="sr-only">Filter {index + 1} label</span>
                          <select className="select" aria-label={`Filter ${index + 1} label`} value={filter.label} onChange={(event) => patchFilter(index, { label: event.target.value })}>
                            {queryShape?.labels.map(({ name }) => <option key={name} value={name}>{name}</option>)}
                          </select>
                        </label>
                        <label>
                          <span className="sr-only">Filter {index + 1} operator</span>
                          <select className="select" aria-label={`Filter ${index + 1} operator`} value={filter.op} onChange={(event) => patchFilter(index, { op: event.target.value as LabelFilter["op"] })}>
                            {filterOperators.map((operator) => <option key={operator} value={operator}>{operator}</option>)}
                          </select>
                        </label>
                        <label>
                          <span className="sr-only">Filter {index + 1} values</span>
                          <input className="input mono" aria-label={`Filter ${index + 1} values`} value={filter.values} onChange={(event) => patchFilter(index, { values: event.target.value })} placeholder="pc, mobile" />
                        </label>
                        <button className="btn danger sm" type="button" aria-label={`Remove filter ${index + 1}`} onClick={() => patch({ filters: state.filters.filter((_, position) => position !== index) })}>Remove</button>
                      </div>
                    ))}
                    <button className="btn" type="button" disabled={!queryShape?.labels.length} onClick={addFilter}>Add filter</button>
                  </div>
                </Field>
                {historyError ? <Notice tone="danger">{historyError} Select one compatible version instead.</Notice> : null}
                <button className="btn primary wide" type="submit" disabled={loading || Boolean(historyError)}>{loading ? "Running query…" : "Run query"}</button>
              </form>
            </Pane>
          </Split>
        )}
      </Surface>
    </main>
  );
}
