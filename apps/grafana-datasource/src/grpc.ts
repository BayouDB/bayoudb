import { MAX_VERSION } from "../../web/lib/query/contract";
import type { AnalysisRequest, AnalysisResponse } from "../../web/lib/query/analysis-contract";
import type { ChartEquationRequest, ChartEquationResponse } from "../../web/lib/query/equation-contract";
import type { SamplingMetadata } from "../../web/lib/query/sampling";
import type { BayouAggregation, BayouApiRequest, BayouApiResponse, BayouApiPoint, BayouFilter, BayouMeasurement } from "./types";

export type DashboardRequest = BayouApiRequest | ChartEquationRequest | AnalysisRequest;
type DashboardResponse = BayouApiResponse | ChartEquationResponse | AnalysisResponse;
const duration = (seconds?: number) => seconds === undefined ? undefined : `${seconds}s`;
const filters = (rows: BayouFilter[]) => rows.map(row => ({ ...row, op: row.op.toUpperCase() }));

function aggregation(fn: BayouAggregation) {
  if (fn.kind === "percentiles") return { percentiles: { values: fn.values } };
  if (fn.kind === "top_values") return { topValues: fn.limit };
  return { scalar: fn.kind.toUpperCase() };
}

function expression(node: ChartEquationRequest["formulaAst"]): object {
  switch (node.kind) {
    case "input": return { input: node.slot };
    case "constant": return { constant: node.value };
    case "negate": return { negate: expression(node.operand) };
    case "binary": return { binary: {
      op: ({ "+": "ADD", "-": "SUBTRACT", "*": "MULTIPLY", "/": "DIVIDE" })[node.op],
      left: expression(node.left), right: expression(node.right),
    } };
  }
}

// The browser only speaks protobuf JSON to Grafana. The plugin instance owns
// the channel, destination and authorization metadata for the actual RPC.
export function rpcRequest(q: DashboardRequest) {
  const window = { namespaceId: q.namespaceId, start: q.from, end: q.to, timeMode: q.timeMode?.toUpperCase(),
    bucket: duration(q.bucketSeconds), seriesLimit: q.seriesLimit, pointLimit: q.pointLimit, excludeInProgress: q.excludeInProgress };
  const inputs = "inputs" in q ? q.inputs.map(i => ({
    slot: i.slot, definitionId: i.definitionId, version: i.version.number, aggregation: aggregation(i.aggregation),
    groupBy: i.groupBy, filters: filters(i.filters), offset: duration(i.offsetSeconds),
  })) : undefined;
  if ("operation" in q) {
    const { kind, ...args } = q.operation;
    const operation = { [kind]: "output" in args ? { ...args, output: args.output.toUpperCase() } : {} };
    return { window, inputs, operation };
  }
  const common = { window, offset: duration(q.offsetSeconds), lttbMaxPoints: q.downsample?.maxPointsPerSeries,
    ranking: q.ranking && { ...q.ranking, by: q.ranking.by.toUpperCase(), direction: q.ranking.direction.toUpperCase() } };
  if ("formulaAst" in q) return { ...common, inputs, formula: expression(q.formulaAst) };
  const { definitionId, version } = q.source;
  if (version.mode === "number" && (!Number.isSafeInteger(version.number) || version.number < 1 || version.number > MAX_VERSION)) {
    throw new Error("Invalid BayouDB version number");
  }
  if (q.source.kind === "derived_metric" && version.mode !== "current" && version.mode !== "number") {
    throw new Error("Invalid derived metric version");
  }
  const source = q.source.kind === "metric"
    ? { metric: { definitionId, version: { [version.mode]: version.mode === "number" ? version.number : {} }, aggregation: aggregation(q.source.aggregation) } }
    : { derived: { definitionId, version: version.mode === "number" ? version.number : undefined } };
  return { ...common, ...source, groupBy: q.groupBy, filters: filters(q.filters) };
}

type Measurement = { aggregate: string } | { percentile: number } | { topValues: string } | { derived: object };
type Series = { labels: Record<string, string>; sampling?: Omit<SamplingMetadata, "method">;
  sourceVersionId?: string; version?: number; measurement?: Measurement };
export type ResultEvent =
  | { header: { timeMode: "SERIES" | "RANGE"; start: string; end: string; bucket?: string; notices: string[]; unit?: string } }
  | { series: Series }
  | { chunk: { points: { timestamp: string; value: number; estimate?: { error: string; total: string }; breakBefore: boolean }[] } }
  | { summary: { series: number; points: number } };

function measurement(m: Measurement): BayouMeasurement {
  if ("aggregate" in m) return { kind: "aggregate", aggregation: m.aggregate.toLowerCase() };
  if ("percentile" in m) return { kind: "percentile", level: m.percentile };
  if ("topValues" in m) return { kind: "top_values", value: m.topValues };
  return { kind: "derived" };
}

// The Go backend verifies stream order, counts and trailers before returning.
export function rpcResponse(q: DashboardRequest, events: ResultEvent[]): DashboardResponse {
  const first = events[0];
  if (!first || !("header" in first)) throw new Error("Missing BayouDB result header");
  const h = first.header;
  const series: ChartEquationResponse["series"] = [];
  const metrics: BayouApiResponse["series"] = [];
  for (const event of events) {
    if ("series" in event) {
      const s = event.series;
      const row = { labels: s.labels, points: [] as BayouApiPoint[], sampling: s.sampling && { ...s.sampling, method: "lttb" as const } };
      series.push(row);
      if ("source" in q) {
        if (!s.measurement || !s.version || !s.sourceVersionId) throw new Error("Invalid BayouDB metric series");
        metrics.push({ ...row, measurement: measurement(s.measurement), version: s.version, sourceVersionId: s.sourceVersionId });
      }
    } else if ("chunk" in event) {
      const points = series.at(-1)!.points;
      for (const p of event.chunk.points) {
        const estimate = p.estimate && { error: Number(p.estimate.error), total: Number(p.estimate.total) };
        points.push({ bucket: p.timestamp, value: p.value, breakBefore: p.breakBefore, ...estimate && { estimate } });
      }
    }
  }
  const base = { apiVersion: "v1" as const, from: h.start, to: h.end, notices: h.notices, unit: h.unit,
    bucketSeconds: h.bucket ? Number(h.bucket.slice(0, -1)) : undefined, series };
  const namespaceId = q.namespaceId;
  if ("source" in q) return { ...base, series: metrics, source: { namespaceId, kind: q.source.kind, definitionId: q.source.definitionId } };
  if ("operation" in q) return { ...base, operation: q.operation, timeMode: h.timeMode === "RANGE" ? "range" : "series", source: { namespaceId, kind: "analysis" } };
  return { ...base, source: { namespaceId, kind: "inline_equation" } };
}
