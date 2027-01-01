import { timestamp, instant } from "./time";
import * as p from "./generated/query";
import { validationError } from "../errors/application-error";
import {
  MAX_QUERY_RANGE_MS,
  parseQueryRequest,
  QueryValidationError,
} from "../query/contract";
import {
  parseAnalysisRequest,
  type AnalysisResponse,
} from "../query/analysis-contract";
import {
  parseChartEquationRequest,
  type ChartEquationResponse,
} from "../query/equation-contract";
import { parseGrafanaQuery } from "../integrations/grafana-query";
import type { GrafanaFrame } from "../../../grafana-datasource/src/mapping";
import type { QueryResponse, Measurement } from "../query/types";
import type {
  NamespaceSummary,
  QueryCatalogItem,
  QueryDerivedVersionMetadata,
} from "../query/metadata";
import type { ResolvedMetricVersion } from "../query/types";

function invalid(field: string): never {
  throw validationError({ [field]: ["Missing or invalid value"] });
}
function seconds(d?: { seconds: number; nanos: number }) {
  if (d && (d.nanos !== 0 || d.seconds < 0)) invalid("duration");
  return d?.seconds;
}
function windowFields(w?: p.Window) {
  if (!w?.start || !w.end) invalid("window");
  let from, to;
  try {
    from = instant(w.start).toISOString();
    to = instant(w.end).toISOString();
  } catch {
    invalid("window");
  }
  return {
    namespaceId: w.namespaceId,
    from,
    to,
    timeMode: w.timeMode.toLowerCase(),
    bucketSeconds: seconds(w.bucket),
    seriesLimit: w.seriesLimit,
    pointLimit: w.pointLimit,
    excludeInProgress: w.excludeInProgress,
  };
}
function version(v?: p.Version) {
  const s = v?.selection;
  if (v && !s) invalid("version");
  return s?.$case === "number"
    ? { mode: "number", number: s.value }
    : { mode: s?.$case ?? "current" };
}
function aggregation(a?: p.Aggregation) {
  const f = a?.function;
  if (!f) invalid("aggregation");
  switch (f.$case) {
    case "scalar":
      return { kind: f.value.toLowerCase() };
    case "percentiles":
      return { kind: "percentiles", values: f.value.values };
    case "topValues":
      return { kind: "top_values", limit: f.value };
  }
}
function filters(fs: p.Filter[]) {
  return fs.map((f) => ({ ...f, op: f.op.toLowerCase() }));
}
function ranking(r?: p.Ranking) {
  return (
    r && { ...r, direction: r.direction.toLowerCase(), by: r.by.toLowerCase() }
  );
}
function options(q: p.QueryRequest | p.EquationRequest) {
  return {
    ...windowFields(q.window),
    offsetSeconds: seconds(q.offset),
    ranking: ranking(q.ranking),
    downsample:
      q.lttbMaxPoints === undefined
        ? undefined
        : { method: "lttb", maxPointsPerSeries: q.lttbMaxPoints },
  };
}
export function query(q: p.QueryRequest) {
  const s = q.source;
  if (!s) invalid("source");
  const source =
    s.$case === "metric"
      ? {
          kind: "metric",
          definitionId: s.value.definitionId,
          version: version(s.value.version),
          aggregation: aggregation(s.value.aggregation),
        }
      : {
          kind: "derived_metric",
          definitionId: s.value.definitionId,
          version:
            s.value.version === undefined
              ? { mode: "current" }
              : { mode: "number", number: s.value.version },
        };
  return parseQueryRequest({
    ...options(q),
    source,
    groupBy: q.groupBy,
    filters: filters(q.filters),
  });
}
function input(i: p.Input) {
  return {
    slot: i.slot,
    definitionId: i.definitionId,
    version: { mode: "number", number: i.version },
    aggregation: aggregation(i.aggregation),
    groupBy: i.groupBy,
    filters: filters(i.filters),
    offsetSeconds: seconds(i.offset),
  };
}
function expression(e?: p.Expression, depth = 0): unknown {
  const n = e?.node;
  if (!n || depth >= 64)
    throw new QueryValidationError({
      formulaAst: ["Invalid or oversized expression"],
    });
  const kind = n.$case;
  switch (n.$case) {
    case "input":
      return { kind, slot: n.value };
    case "constant":
      return { kind, value: n.value };
    case "negate":
      return { kind, operand: expression(n.value, depth + 1) };
    case "binary":
      return {
        kind,
        op: (
          { ADD: "+", SUBTRACT: "-", MULTIPLY: "*", DIVIDE: "/" } as Record<
            string,
            string
          >
        )[n.value.op],
        left: expression(n.value.left, depth + 1),
        right: expression(n.value.right, depth + 1),
      };
  }
}
export function equation(q: p.EquationRequest) {
  return parseChartEquationRequest({
    ...options(q),
    inputs: q.inputs.map(input),
    formulaAst: expression(q.formula),
  });
}
function operation(o?: p.Operation) {
  const n = o?.operation;
  if (!n) invalid("operation");
  return n.$case === "correlation"
    ? { kind: n.$case }
    : { kind: n.$case, ...n.value, output: n.value.output.toLowerCase() };
}
export function analysis(q: p.AnalysisRequest) {
  return parseAnalysisRequest({
    ...windowFields(q.window),
    inputs: q.inputs.map(input),
    operation: operation(q.operation),
  });
}
export function grafana(q: p.GrafanaRequest) {
  const w = q.window;
  if (w?.seriesLimit !== undefined || w?.pointLimit !== undefined)
    invalid("window");
  const { from, to, bucketSeconds, timeMode, namespaceId, excludeInProgress } =
    windowFields(
      w?.timeMode === p.TimeMode.RANGE ? { ...w, bucket: undefined } : w,
    );
  const base = {
    namespaceId,
    timeMode,
    refId: q.refId,
    sourceKind: q.sourceKind.toLowerCase(),
  };
  const inputs = () =>
    q.inputs.map((i) => ({ ...input(i), version: i.version }));
  function target() {
    switch (q.sourceKind) {
      case p.Kind.ANALYSIS:
        if (q.inputs.some((input, index) => input.slot !== index))
          invalid("inputs");
        return {
          ...base,
          analysis: {
            inputs: inputs(),
            name: q.name,
            bucketSeconds,
            operation: operation(q.operation),
          },
        };
      case p.Kind.INLINE_EQUATION:
        return {
          ...base,
          offsetSeconds: seconds(q.offset),
          ranking: ranking(q.ranking),
          equation: {
            inputs: inputs(),
            name: q.name,
            bucketSeconds,
            expression: q.expression,
          },
        };
      case p.Kind.METRIC:
      case p.Kind.DERIVED_METRIC: {
        if (
          q.sourceKind === p.Kind.DERIVED_METRIC &&
          q.version?.selection?.$case === "all"
        )
          invalid("version");
        const common = {
          ...base,
          definitionId: q.definitionId,
          version: version(q.version),
          bucketSeconds,
          offsetSeconds: seconds(q.offset),
          filters: filters(q.filters),
        };
        if (q.sourceKind === p.Kind.DERIVED_METRIC)
          return { ...common, groupBy: q.groupBy, ranking: ranking(q.ranking) };
        return {
          ...common,
          aggregations: q.aggregations.map((f) => ({
            ...aggregation(f.aggregation),
            groupBy: f.groupBy,
            ranking: ranking(f.ranking),
          })),
        };
      }
      default:
        invalid("sourceKind");
    }
  }
  return parseGrafanaQuery({ from, to, excludeInProgress, query: target() });
}
export function frame(f: GrafanaFrame): p.Frame {
  const c = f.meta?.custom,
    r = c?.ranking;
  return {
    name: f.name,
    refId: f.refId,
    length: f.length,
    fields: f.fields.map((field) => ({
      name: field.name,
      type: field.type === "number" ? p.Field_Type.NUMBER : p.Field_Type.TIME,
      labels: field.labels ?? {},
      ...field.config,
      values: field.values.map((x) => ({ value: x ?? undefined })),
    })),
    notices: f.meta?.notices.map((n) => n.text) ?? [],
    sampling: c?.sampling,
    estimates:
      c?.estimates?.map((e) => ({
        ...e,
        bucket: timestamp(new Date(e.bucket)),
      })) ?? [],
    ranking: r && {
      ...r,
      direction: r.direction.toUpperCase() as p.Ranking_Direction,
      by: r.by.toUpperCase() as p.Ranking_Score,
    },
  };
}
function derived(
  d: Omit<QueryDerivedVersionMetadata, "sourceVersionId" | "version">,
): p.DerivedInfo {
  const granularityExceedsRange =
    d.minimumGranularitySeconds > MAX_QUERY_RANGE_MS / 1000;
  return {
    ...d,
    granularityExceedsRange,
    minimumGranularitySeconds: granularityExceedsRange
      ? undefined
      : d.minimumGranularitySeconds,
    outputUnit: d.outputUnit ?? undefined,
    analysis: d.analysis && {
      ...d.analysis,
      timeMode: d.analysis.timeMode?.toUpperCase() as p.TimeMode | undefined,
    },
  };
}
export function versionInfo(
  namespace: NamespaceSummary,
  definitionId: string,
  v: ResolvedMetricVersion | QueryDerivedVersionMetadata,
): p.VersionInfo {
  return {
    namespace,
    definitionId,
    version: v.version,
    sourceVersionId: v.sourceVersionId,
    details:
      "valueType" in v
        ? { $case: "metric", value: v }
        : { $case: "derived", value: derived(v) },
  };
}
export function definition(
  namespace: NamespaceSummary,
  d: QueryCatalogItem,
): p.Definition {
  return {
    namespace,
    definitionId: d.definitionId,
    name: d.name,
    descriptionOmitted: d.descriptionOmitted ?? false,
    description: d.description ?? undefined,
    currentVersion: d.currentVersion,
    details:
      d.kind === "metric"
        ? {
            $case: "metric",
            value: versionInfo(
              namespace,
              d.definitionId,
              d.versions.find((v) => v.version === d.currentVersion)!,
            ),
          }
        : { $case: "derived", value: derived(d) },
  };
}
function measurement(m: Measurement): p.Measurement {
  switch (m.kind) {
    case "derived":
      return { measurement: { $case: "derived", value: {} } };
    case "aggregate":
      return {
        measurement: {
          $case: "aggregate",
          value: m.aggregation.toUpperCase() as p.Scalar,
        },
      };
    case "percentile":
      return { measurement: { $case: "percentile", value: m.level } };
    case "top_values":
      return { measurement: { $case: "topValues", value: m.value } };
  }
}
function wireOperation(op: AnalysisResponse["operation"]): p.Operation {
  switch (op.kind) {
    case "correlation":
      return { operation: { $case: "correlation", value: {} } };
    case "trend":
      return {
        operation: {
          $case: "trend",
          value: {
            output: op.output.toUpperCase() as p.Trend_Output,
            threshold: op.threshold,
          },
        },
      };
    case "slo":
      return {
        operation: {
          $case: "slo",
          value: {
            output: op.output.toUpperCase() as p.Slo_Output,
            objective: op.objective,
          },
        },
      };
    case "set":
      return {
        operation: {
          $case: "set",
          value: {
            output: op.output.toUpperCase() as p.SetOperation_Output,
            identityDomain: op.identityDomain,
          },
        },
      };
  }
}
export function* results(
  r: QueryResponse | ChartEquationResponse | AnalysisResponse,
  w: p.Window,
): Generator<p.Result> {
  const mode =
    "timeMode" in r ? (r.timeMode.toUpperCase() as p.TimeMode) : w.timeMode;
  const width = "bucketSeconds" in r ? r.bucketSeconds : w.bucket?.seconds;
  yield {
    event: {
      $case: "header",
      value: {
        source: {
          ...r.source,
          definitionId: "definitionId" in r.source ? r.source.definitionId : "",
          kind: r.source.kind.toUpperCase() as p.Kind,
        },
        start: timestamp(new Date(r.from)),
        end: timestamp(new Date(r.to)),
        timeMode: mode,
        bucket:
          mode === p.TimeMode.SERIES && width
            ? { seconds: width, nanos: 0 }
            : undefined,
        unit: "unit" in r ? r.unit : undefined,
        notices: "notices" in r ? (r.notices ?? []) : [],
        operation: "operation" in r ? wireOperation(r.operation) : undefined,
      },
    },
  };
  let points = 0;
  for (const s of r.series) {
    yield {
      event: {
        $case: "series",
        value: {
          labels: s.labels,
          pointCount: s.points.length,
          sampling: "sampling" in s ? s.sampling : undefined,
          ...("measurement" in s
            ? {
                version: s.version,
                sourceVersionId: s.sourceVersionId,
                measurement: measurement(s.measurement),
              }
            : {}),
        },
      },
    };
    points += s.points.length;
    // Even a fully populated Point (timestamp, double, estimate and gap) is below 128 bytes.
    for (let i = 0; i < s.points.length; i += 2048) {
      const chunk = s.points.slice(i, i + 2048).map((point) => ({
        ...point,
        timestamp: timestamp(new Date(point.bucket)),
        breakBefore: point.breakBefore ?? false,
      }));
      yield { event: { $case: "chunk", value: { points: chunk } } };
    }
  }
  yield {
    event: { $case: "summary", value: { series: r.series.length, points } },
  };
}
