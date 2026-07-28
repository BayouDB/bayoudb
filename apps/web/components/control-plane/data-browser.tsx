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
  type BrowserQueryState,
  type VersionQueryMetadata,
} from "@/lib/ui/query-browser";

import { api, type Definition } from "./types";

const numericAggregations: Array<Aggregation["kind"]> = ["count", "min", "max", "sum", "avg", "percentiles"];
const filterOperators: Array<LabelFilter["op"]> = ["equals", "not_equals", "not_like"];
type VersionMetadata = VersionQueryMetadata;

export function DataBrowser({ definitions }: { definitions: Definition[] }) {
  const queryable = useMemo(() => definitions.filter(({ schedulingStatus }) => schedulingStatus === "scheduled"), [definitions]);
  const [state, setState] = useState<BrowserQueryState>(() => initialBrowserQuery(queryable));
  const [result, setResult] = useState<QueryResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [versions, setVersions] = useState<VersionMetadata[]>([]);
  const selected = queryable.find(({ id }) => id === state.definitionId);
  const historyShape = useMemo(() => deriveHistoryQueryShape(versions), [versions]);
  const selectedVersion = state.versionMode === "number" ? versions.find(({ version }) => version === Number(state.versionNumber)) : selected;
  const queryShape = state.versionMode === "all" ? (historyShape.compatible ? historyShape : undefined) : selectedVersion ?? selected;
  const historyError = state.versionMode === "all" && !historyShape.compatible ? historyShape.reason : null;
  const rows = result ? queryTableRows(result) : [];

  useEffect(() => {
    if (!state.definitionId) return;
    const controller = new AbortController();
    void api<{ versions: VersionMetadata[] }>(`/api/query/v1/metadata?definitionId=${encodeURIComponent(state.definitionId)}`, { signal: controller.signal })
      .then(({ versions: next }) => { if (!controller.signal.aborted) setVersions(next); })
      .catch((cause) => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not load metric version metadata."); });
    return () => controller.abort();
  }, [state.definitionId]);

  function patch(changes: Partial<BrowserQueryState>) {
    setState((current) => ({ ...current, ...changes }));
  }
  function selectDefinition(definitionId: string) {
    const definition = queryable.find(({ id }) => id === definitionId);
    if (!definition) return;
    patch({
      definitionId,
      versionNumber: String(definition.version),
      bucketSeconds: String(definition.granularitySeconds),
      aggregation: definition.valueType === "string" ? "approx_distinct" : "sum",
      groupBy: definition.labels.map(({ name }) => name),
      filters: [],
    });
  }
  function selectVersionMode(versionMode: BrowserQueryState["versionMode"]) {
    const shape = versionMode === "number"
      ? versions.find(({ version }) => version === Number(state.versionNumber)) ?? versions.at(-1)
      : versionMode === "all" && historyShape.compatible ? historyShape : selected;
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
  }
  function setGroup(label: string, checked: boolean) {
    patch({ groupBy: checked ? [...state.groupBy, label] : state.groupBy.filter((item) => item !== label) });
  }
  function patchFilter(index: number, changes: Partial<LabelFilter>) {
    patch({ filters: state.filters.map((filter, position) => position === index ? { ...filter, ...changes } : filter) });
  }
  function addFilter() {
    const label = queryShape?.labels[0]?.name;
    if (label) patch({ filters: [...state.filters, { label, op: "equals", value: "" }] });
  }
  async function runQuery() {
    setLoading(true);
    setError(null);
    try {
      setResult(await api<QueryResponse>("/api/query/v1", { method: "POST", body: JSON.stringify(buildBrowserQuery(state)) }));
    } catch (cause) {
      setResult(null);
      setError(cause instanceof Error ? cause.message : "Query failed.");
    } finally { setLoading(false); }
  }

  return <section className="workspace query-browser" aria-labelledby="data-browser-heading">
    <div className="section-heading"><div><p className="eyebrow">Explore</p><h2 id="data-browser-heading">Data browser</h2></div><span className="count">{result?.series.length ?? 0}</span></div>
    <p className="lede">Scan, roll up, filter, and chart the aggregate states behind each scheduled definition.</p>
    {!queryable.length ? <div className="notice">Create and schedule a metric definition before querying data.</div> : <>
      <form className="query-form" onSubmit={(event) => { event.preventDefault(); void runQuery(); }}>
        <div className="query-fields">
          <label>Metric definition<select value={state.definitionId} onChange={(event) => selectDefinition(event.target.value)}>{queryable.map((definition) => <option key={definition.id} value={definition.id}>{definition.name}</option>)}</select></label>
          <label>Version<select value={state.versionMode} onChange={(event) => selectVersionMode(event.target.value as BrowserQueryState["versionMode"])}><option value="current">Current</option><option value="number">Specific version</option><option value="all">All live history</option></select></label>
          {state.versionMode === "number" ? <label>Version number<select value={state.versionNumber} onChange={(event) => selectVersionNumber(event.target.value)}>{versions.map((version) => <option key={version.metricId} value={version.version}>v{version.version} · {version.granularitySeconds}s · {version.labels.map(({ name }) => name).join(", ") || "global"}</option>)}</select></label> : null}
          <label>From (local time)<input type="datetime-local" step="1" value={state.fromLocal} onChange={(event) => patch({ fromLocal: event.target.value })} /></label>
          <label>To (local time)<input type="datetime-local" step="1" value={state.toLocal} onChange={(event) => patch({ toLocal: event.target.value })} /></label>
          <label>Output bucket (seconds)<input type="number" min={queryShape?.granularitySeconds ?? 1} step={queryShape?.granularitySeconds ?? 1} value={state.bucketSeconds} onChange={(event) => patch({ bucketSeconds: event.target.value })} /></label>
          <label>Aggregation<select value={state.aggregation} onChange={(event) => patch({ aggregation: event.target.value as Aggregation["kind"] })}>{(queryShape?.valueType === "string" ? ["approx_distinct"] : numericAggregations).map((kind) => <option key={kind} value={kind}>{kind.replace("_", " ")}</option>)}</select></label>
          {state.aggregation === "percentiles" ? <label>Percentiles<input aria-describedby="percentile-help" value={state.percentiles} onChange={(event) => patch({ percentiles: event.target.value })} /><small id="percentile-help">Comma-separated levels, e.g. 0.5, 0.99, 0.999</small></label> : null}
        </div>
        <fieldset><legend>Group by declared labels</legend><div className="checkbox-list">{queryShape?.labels.map(({ name }) => <label key={name}><input type="checkbox" checked={state.groupBy.includes(name)} onChange={(event) => setGroup(name, event.target.checked)} />{name}</label>)}</div><small>Clear every label for a global rollup. Specific versions use that version&apos;s historical declarations.</small></fieldset>
        <fieldset><legend>Label filters</legend>{state.filters.map((filter, index) => <div className="query-filter" key={`${index}:${filter.label}`}><label><span className="sr-only">Filter {index + 1} label</span><select value={filter.label} onChange={(event) => patchFilter(index, { label: event.target.value })}>{queryShape?.labels.map(({ name }) => <option key={name}>{name}</option>)}</select></label><label><span className="sr-only">Filter {index + 1} operator</span><select value={filter.op} onChange={(event) => patchFilter(index, { op: event.target.value as LabelFilter["op"] })}>{filterOperators.map((operator) => <option key={operator}>{operator}</option>)}</select></label><label><span className="sr-only">Filter {index + 1} value</span><input value={filter.value} onChange={(event) => patchFilter(index, { value: event.target.value })} placeholder="Value or LIKE pattern" /></label><button type="button" onClick={() => patch({ filters: state.filters.filter((_, position) => position !== index) })}>Remove</button></div>)}<button type="button" className="secondary" disabled={!queryShape?.labels.length} onClick={addFilter}>Add filter</button></fieldset>
        {historyError ? <div className="load-error" role="alert">{historyError} Select one compatible version instead.</div> : null}
        <button className="primary" type="submit" disabled={loading || Boolean(historyError)}>{loading ? "Running query…" : "Run query"}</button>
      </form>
      {error ? <div className="load-error" role="alert">{error}</div> : null}
      {result ? <div className="query-results" aria-live="polite">
        <div className="query-result-heading"><div><p className="eyebrow">Result</p><h3>{rows.length} points across {result.series.length} series</h3></div><span><code>[{result.from}, {result.to})</code></span></div>
        {rows.length ? <><svg className="query-chart" viewBox="0 0 900 220" role="img" aria-labelledby="query-chart-title query-chart-description"><title id="query-chart-title">Aggregate query chart</title><desc id="query-chart-description">Separate visual trends for each series and measurement listed in the accessible table below.</desc><line x1="0" y1="208" x2="900" y2="208" />{queryChartLines(rows).map((line) => <g key={line.key} data-query-series={line.key}><polyline points={line.points} />{line.markers.map(({ x, y }, index) => <circle key={index} cx={x} cy={y} r="3" />)}</g>)}</svg><div className="table-wrap"><table><caption>Aggregate query values</caption><thead><tr><th>Version</th><th>Labels</th><th>Bucket (UTC)</th><th>Measurement</th><th>Value</th></tr></thead><tbody>{rows.map((row) => <tr key={row.key}><td>v{row.version}</td><td>{row.labels}</td><td>{row.bucket}</td><td>{row.measurement}</td><td>{row.value}</td></tr>)}</tbody></table></div></> : <div className="empty-result">No rows matched this half-open time range and filter set.</div>}
      </div> : null}
    </>}
  </section>;
}
