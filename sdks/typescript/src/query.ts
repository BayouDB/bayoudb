import { invalidTimer, validateApiKey } from "./options";
import { instant, timestamp } from "./time";
import * as grpc from "@grpc/grpc-js";
import * as p from "./generated/query";

export type Duration = { seconds: number; nanos?: 0 };
function uint(n: number | undefined) {
  if (n !== undefined && (!Number.isInteger(n) || n < 0 || n > 0xffffffff))
    throw RangeError("Expected an unsigned 32-bit integer");
  return n;
}
export const seconds = (seconds: number): Duration => ({ seconds });
// Round only if converting back recovers the exact supplied component.
function wholeUnits(value: number, scale: number) {
  const rounded = Math.round(value * scale);
  return rounded / scale === value ? rounded : NaN;
}
export const minutes = (n: number) => seconds(wholeUnits(n, 60));
export const hours = (n: number) => seconds(wholeUnits(n, 3600));
export type Interval = { start: Date; end: Date } | { lastMs: number };
export function last({
  days = 0,
  hours = 0,
  minutes = 0,
  seconds = 0,
}): Interval {
  return {
    lastMs:
      wholeUnits(days, 86400000) +
      wholeUnits(hours, 3600000) +
      wholeUnits(minutes, 60000) +
      wholeUnits(seconds, 1000),
  };
}
function duration(d?: Duration) {
  if (d === undefined) return;
  const { seconds, nanos = 0 } = d;
  if (!Number.isSafeInteger(seconds) || seconds < 0 || nanos !== 0)
    throw RangeError("Expected non-negative whole seconds");
  return { seconds, nanos: 0 as const };
}
export const label = (label: string) => ({
  eq: (value: string) => ({ label, op: p.Predicate.IN, values: [value] }),
  in: (...values: string[]) => ({ label, op: p.Predicate.IN, values }),
  notIn: (...values: string[]) => ({ label, op: p.Predicate.NOT_IN, values }),
  notLike: (...values: string[]) => ({
    label,
    op: p.Predicate.NOT_LIKE,
    values,
  }),
});
type Rank = { by?: "range" | "peak" | "latest"; percentile?: number };
type Ref = { name: string } | { id: string };
type Source = {
  ref: Ref;
  derived: boolean;
  version?: number | "all";
  aggregation?: p.Aggregation;
};
type Options = {
  interval?: Interval;
  bucket?: Duration;
  offset?: Duration;
  range?: boolean;
  filters?: p.Filter[];
  groupBy?: string[];
  ranking?: p.Ranking;
  lttbMaxPoints?: number;
  pointLimit?: number;
  seriesLimit?: number;
  excludeInProgress?: boolean;
};
type Plan = {
  namespace: Ref;
  source?: Source;
  inputs?: Query[];
  formula?: p.Expression;
  operation?: p.Operation;
};
type Node = (inputs: Query[]) => p.Expression;
const node = (x: Expr | number): Node =>
  typeof x === "number"
    ? () => ({ node: { $case: "constant", value: x } })
    : x.compile;
export class Expr {
  constructor(
    readonly compile: Node,
    readonly nodes = 1,
  ) {
    if (nodes > 64) throw RangeError("Equation exceeds 64 nodes");
  }
  private binary(op: p.Binary_Operator, right: Expr | number) {
    return new Expr(
      (inputs) => ({
        node: {
          $case: "binary",
          value: { op, left: this.compile(inputs), right: node(right)(inputs) },
        },
      }),
      1 + this.nodes + (typeof right === "number" ? 1 : right.nodes),
    );
  }
  add(x: Expr | number) {
    return this.binary(p.Binary_Operator.ADD, x);
  }
  sub(x: Expr | number) {
    return this.binary(p.Binary_Operator.SUBTRACT, x);
  }
  mul(x: Expr | number) {
    return this.binary(p.Binary_Operator.MULTIPLY, x);
  }
  div(x: Expr | number) {
    return this.binary(p.Binary_Operator.DIVIDE, x);
  }
  negate(): Expr {
    return new Expr(
      (inputs) => ({
        node: { $case: "negate", value: this.compile(inputs) },
      }),
      this.nodes + 1,
    );
  }
}
export const constant = (value: number) => new Expr(node(value));
function checkText(value: string) {
  if (typeof value !== "string" || /[\uD800-\uDFFF]/u.test(value))
    throw new TypeError("Invalid Unicode string");
}
function copyPlan({ inputs, ...rest }: Plan): Plan {
  return { ...structuredClone(rest), inputs: inputs?.slice() };
}
export class Query extends Expr {
  readonly #plan: Plan;
  readonly #options: Options;
  get plan() {
    return copyPlan(this.#plan);
  }
  get options() {
    return structuredClone(this.#options);
  }
  constructor(plan: Plan, options: Options = {}) {
    for (const f of options.filters ?? []) {
      checkText(f.label);
      for (const value of f.values) checkText(value);
    }
    for (const name of options.groupBy ?? []) checkText(name);
    plan = copyPlan(plan);
    super((inputs) => {
      if (!plan.source?.aggregation || typeof plan.source.version !== "number")
        throw Error("Pin a base metric version for each input");
      if (!inputs.includes(this)) inputs.push(this);
      return { node: { $case: "input", value: inputs.indexOf(this) } };
    });
    this.#plan = plan;
    this.#options = structuredClone(options);
  }
  private with(changes: Options) {
    return new Query(this.#plan, { ...this.#options, ...changes });
  }
  during(interval: Interval) {
    return this.with({ interval });
  }
  bucket(bucket: Duration) {
    return this.with({ bucket: duration(bucket) });
  }
  range() {
    return this.with({ range: true });
  }
  offset(offset: Duration) {
    return this.with({ offset: duration(offset) });
  }
  where(...filters: p.Filter[]) {
    return this.with({
      filters: [
        ...(this.#options.filters ?? []),
        ...filters.map((f) => p.Filter.create(f)),
      ],
    });
  }
  groupBy(...groupBy: string[]) {
    return this.with({ groupBy });
  }
  sample(lttbMaxPoints: number) {
    return this.with({ lttbMaxPoints });
  }
  limits(options: { pointLimit?: number; seriesLimit?: number }) {
    return this.with({
      pointLimit: options.pointLimit ?? this.#options.pointLimit,
      seriesLimit: options.seriesLimit ?? this.#options.seriesLimit,
    });
  }
  excludeInProgress() {
    return this.with({ excludeInProgress: true });
  }
  private rank(
    direction: p.Ranking_Direction,
    limit: number,
    { by = "range", percentile }: Rank,
  ) {
    if (percentile !== undefined && !Number.isFinite(percentile))
      throw TypeError("Expected a finite numeric percentile");
    return this.with({
      ranking: {
        direction,
        limit: uint(limit)!,
        by: by.toUpperCase() as p.Ranking_Score,
        percentile,
      },
    });
  }
  top(n: number, r: Rank = {}) {
    return this.rank(p.Ranking_Direction.TOP, n, r);
  }
  bottom(n: number, r: Rank = {}) {
    return this.rank(p.Ranking_Direction.BOTTOM, n, r);
  }
}
export class Metric {
  constructor(
    private namespace: Ref,
    private ref: Ref,
    private selection?: number | "all",
  ) {
    if (selection !== "all") uint(selection);
  }
  version(version: number | "all") {
    if (version !== "all" && !(typeof version === "number" && version > 0))
      throw RangeError("Expected a positive version number or all");
    return new Metric(this.namespace, this.ref, version);
  }
  private aggregate(fn: p.Aggregation["function"]) {
    return new Query({
      namespace: this.namespace,
      source: {
        ref: this.ref,
        derived: false,
        version: this.selection,
        aggregation: { function: fn },
      },
    });
  }
  count() {
    return this.aggregate({ $case: "scalar", value: p.Scalar.COUNT });
  }
  sum() {
    return this.aggregate({ $case: "scalar", value: p.Scalar.SUM });
  }
  min() {
    return this.aggregate({ $case: "scalar", value: p.Scalar.MIN });
  }
  max() {
    return this.aggregate({ $case: "scalar", value: p.Scalar.MAX });
  }
  avg() {
    return this.aggregate({ $case: "scalar", value: p.Scalar.AVG });
  }
  first() {
    return this.aggregate({ $case: "scalar", value: p.Scalar.FIRST });
  }
  last() {
    return this.aggregate({ $case: "scalar", value: p.Scalar.LAST });
  }
  variance() {
    return this.aggregate({ $case: "scalar", value: p.Scalar.VARIANCE });
  }
  stddev() {
    return this.aggregate({ $case: "scalar", value: p.Scalar.STDDEV });
  }
  approxDistinct() {
    return this.aggregate({ $case: "scalar", value: p.Scalar.APPROX_DISTINCT });
  }
  percentiles(...values: number[]) {
    if (!values.every(Number.isFinite))
      throw TypeError("Expected finite numeric percentiles");
    return this.aggregate({ $case: "percentiles", value: { values } });
  }
  topValues(limit: number) {
    return this.aggregate({ $case: "topValues", value: uint(limit)! });
  }
}
export class Namespace {
  constructor(private namespace: Ref) {}
  metric(name: string) {
    return new Metric(this.namespace, { name });
  }
  metricById(id: string) {
    return new Metric(this.namespace, { id });
  }
  derived(name: string, version?: number) {
    return new Query({
      namespace: this.namespace,
      source: { ref: { name }, derived: true, version: uint(version) },
    });
  }
  derivedById(id: string, version?: number) {
    return new Query({
      namespace: this.namespace,
      source: { ref: { id }, derived: true, version: uint(version) },
    });
  }
  equation(expr: Expr, order: Query[] = []) {
    const inputs = order.slice();
    const formula = expr.compile(inputs);
    return new Query({ namespace: this.namespace, inputs, formula });
  }
  private analyze(inputs: Query[], operation: p.Operation["operation"]) {
    return new Query({
      namespace: this.namespace,
      inputs,
      operation: { operation },
    });
  }
  trend(
    input: Query,
    output: "slope" | "line" | "time_to_threshold",
    threshold?: number,
  ) {
    if (threshold !== undefined && !Number.isFinite(threshold))
      throw TypeError("Expected a finite numeric threshold");
    if ((output === "time_to_threshold") !== (threshold !== undefined))
      throw TypeError("Only time_to_threshold requires a threshold");
    return this.analyze([input], {
      $case: "trend",
      value: { output: output.toUpperCase() as p.Trend_Output, threshold },
    });
  }
  correlation(a: Query, b: Query) {
    return this.analyze([a, b], { $case: "correlation", value: {} });
  }
  slo(
    good: Query,
    total: Query,
    objective: number,
    output: "compliance" | "burn_rate" | "budget_remaining" = "compliance",
  ) {
    if (!Number.isFinite(objective))
      throw TypeError("Expected a finite numeric objective");
    return this.analyze([good, total], {
      $case: "slo",
      value: { objective, output: output.toUpperCase() as p.Slo_Output },
    });
  }
  set(
    a: Query,
    b: Query,
    output:
      | "union"
      | "intersection"
      | "difference"
      | "jaccard"
      | "intersection_ratio",
    identityDomain?: string,
  ) {
    if (identityDomain !== undefined) checkText(identityDomain);
    return this.analyze([a, b], {
      $case: "set",
      value: {
        output: output.toUpperCase() as p.SetOperation_Output,
        identityDomain,
      },
    });
  }
}
export class QueryError extends Error {
  constructor(
    readonly status: grpc.status,
    readonly code: string,
    readonly fields: Record<string, string[]> = {},
  ) {
    super(code);
  }
}
export type QueryClientOptions = {
  endpoint: string;
  apiKey: string;
  tls?: boolean;
  caCertificates?: Buffer;
  timeoutMs?: number;
};
export type Series = Omit<p.SeriesStart, "measurement"> & {
  measurement?: p.Measurement["measurement"];
  points: (Omit<p.Point, "timestamp"> & { timestamp: Date })[];
};
export type QueryHeader = Omit<p.Header, "start" | "end"> & {
  start: Date;
  end: Date;
};
export type QueryResult = { header: QueryHeader; series: Series[] };
async function* read<T>(
  call: grpc.ClientReadableStream<T>,
  signal?: AbortSignal,
): AsyncGenerator<T> {
  const cancel = () => call.cancel();
  signal?.addEventListener("abort", cancel);
  try {
    if (signal?.aborted) cancel();
    for await (const item of call) {
      signal?.throwIfAborted();
      yield item;
    }
    signal?.throwIfAborted();
  } catch (error) {
    signal?.throwIfAborted();
    const e = error as grpc.ServiceError;
    const bin = e.metadata?.get("bayou-error-bin")[0];
    let detail: p.QueryError | undefined;
    if (Buffer.isBuffer(bin) && bin.length <= 4096) {
      try {
        detail = p.QueryError.decode(bin);
      } catch {
        /* Malformed optional trailer. Keep the transport status. */
      }
    }
    throw new QueryError(
      e.code,
      detail?.code || grpc.status[e.code] || "query failed",
      Object.fromEntries(
        detail?.violations.map((v) => [v.field, v.messages]) ?? [],
      ),
    );
  } finally {
    signal?.removeEventListener("abort", cancel);
    call.cancel();
  }
}
async function collect<T>(rows: AsyncIterable<T>) {
  const values: T[] = [];
  for await (const row of rows) values.push(row);
  return values;
}
export class QueryClient {
  private catalog: p.CatalogServiceClient;
  private rpc: p.QueryServiceClient;
  private metadata = new grpc.Metadata();
  private timeout: number;
  private cache = new Map<string, Map<string, string | null>>();
  constructor({
    endpoint,
    apiKey,
    tls = true,
    caCertificates,
    timeoutMs = 30000,
  }: QueryClientOptions) {
    // grpc-js rounds long wire deadlines up to seconds before converting
    // them back to signed 32-bit milliseconds on the server.
    if (
      !endpoint ||
      !apiKey ||
      invalidTimer(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > 2_147_483_000
    )
      throw RangeError("Expected endpoint, query key and positive timeout");
    validateApiKey(apiKey);
    if (typeof tls !== "boolean") throw TypeError("tls must be a boolean");
    const creds = tls
      ? grpc.credentials.createSsl(caCertificates)
      : grpc.credentials.createInsecure();
    const options = { "grpc.max_receive_message_length": 8 * 1024 * 1024 };
    this.catalog = new p.CatalogServiceClient(endpoint, creds, options);
    this.rpc = new p.QueryServiceClient(endpoint, creds, options);
    this.metadata.set("authorization", "Bearer " + apiKey);
    this.timeout = timeoutMs;
  }
  close() {
    this.catalog.close();
    this.rpc.close();
  }
  refresh() {
    this.cache = new Map();
  }
  namespace(name: string) {
    return new Namespace({ name });
  }
  namespaceById(id: string) {
    return new Namespace({ id });
  }
  private get deadline() {
    return { deadline: Date.now() + this.timeout };
  }
  private namespaceRows(signal?: AbortSignal) {
    return read(
      this.catalog.listNamespaces({}, this.metadata, this.deadline),
      signal,
    );
  }
  listNamespaces(signal?: AbortSignal) {
    return collect(this.namespaceRows(signal));
  }
  private definitionRows(namespaceId: string, signal?: AbortSignal) {
    return read(
      this.catalog.listDefinitions(
        { namespaceId },
        this.metadata,
        this.deadline,
      ),
      signal,
    );
  }
  listDefinitions(namespaceId: string, signal?: AbortSignal) {
    return collect(this.definitionRows(namespaceId, signal));
  }
  async listVersions(
    namespaceId: string,
    definitionId: string,
    kind: "metric" | "derived_metric" = "metric",
    signal?: AbortSignal,
  ) {
    if (kind !== "metric" && kind !== "derived_metric")
      throw TypeError("Expected metric or derived_metric");
    return collect(
      read(
        this.catalog.listVersions(
          {
            namespaceId,
            definitionId,
            kind: kind === "metric" ? p.Kind.METRIC : p.Kind.DERIVED_METRIC,
          },
          this.metadata,
          this.deadline,
        ),
        signal,
      ),
    );
  }
  private async resolve(
    cache: QueryClient["cache"],
    ref: Ref,
    signal?: AbortSignal,
    ns?: string,
    derived = false,
  ) {
    if ("id" in ref) return ref.id;
    const scope =
      ns === undefined ? "namespaces" : "definitions:" + ns.toLowerCase();
    let index = cache.get(scope);
    const key = (name: string, isDerived: boolean) =>
      JSON.stringify([name, isDerived]);
    if (!index) {
      const entries = new Map<string, string | null>();
      const add = (name: string, isDerived: boolean, id: string) => {
        const k = key(name, isDerived);
        entries.set(k, entries.has(k) ? null : id);
      };
      if (ns === undefined) {
        for await (const row of this.namespaceRows(signal))
          add(row.name, false, row.id);
      } else {
        for await (const row of this.definitionRows(ns, signal))
          add(row.name, row.details?.$case === "derived", row.definitionId);
      }
      index = cache.get(scope) ?? entries;
      if (index === entries) cache.set(scope, index);
    }
    const id = index.get(key(ref.name, derived));
    if (!id) throw new QueryError(grpc.status.NOT_FOUND, "not_found");
    return id;
  }
  private async open({ plan, options: o }: Query, signal?: AbortSignal) {
    const t = o.interval;
    if (!t) throw Error("Choose a time interval");
    if ("lastMs" in t && (!Number.isSafeInteger(t.lastMs) || t.lastMs <= 0))
      throw RangeError("Expected positive whole milliseconds");
    const end = "end" in t ? t.end : new Date();
    const start = "start" in t ? t.start : new Date(+end - t.lastMs);
    if (!Number.isFinite(+start) || !Number.isFinite(+end))
      throw RangeError("Invalid time interval");
    const cache = this.cache;
    const namespaceId = await this.resolve(cache, plan.namespace, signal);
    const window: p.Window = {
      namespaceId,
      start: timestamp(start),
      end: timestamp(end),
      timeMode: o.range ? p.TimeMode.RANGE : p.TimeMode.SERIES,
      bucket: duration(o.bucket),
      excludeInProgress: !!o.excludeInProgress,
      seriesLimit: uint(o.seriesLimit),
      pointLimit: uint(o.pointLimit),
    };
    const common = {
      window,
      offset: duration(o.offset),
      ranking: o.ranking,
      lttbMaxPoints: uint(o.lttbMaxPoints),
    };
    signal?.throwIfAborted();
    const s = plan.source;
    if (s) {
      const definitionId = await this.resolve(
        cache,
        s.ref,
        signal,
        namespaceId,
        s.derived,
      );
      const selection: p.Version["selection"] =
        typeof s.version === "number"
          ? { $case: "number", value: s.version }
          : { $case: s.version ?? "current", value: {} };
      const source: p.QueryRequest["source"] = s.derived
        ? {
            $case: "derived",
            value: { definitionId, version: s.version as number | undefined },
          }
        : {
            $case: "metric",
            value: {
              definitionId,
              version: { selection },
              aggregation: s.aggregation,
            },
          };
      return this.rpc.query(
        {
          ...common,
          source,
          groupBy: o.groupBy ?? [],
          filters: o.filters ?? [],
        },
        this.metadata,
        this.deadline,
      );
    }
    if (o.groupBy || o.filters)
      throw Error("Group and filter individual inputs");
    const inputs: p.Input[] = [];
    for (const q of plan.inputs ?? []) {
      const src = q.plan.source,
        i = q.options;
      if (
        !src?.aggregation ||
        typeof src.version !== "number" ||
        (await this.resolve(cache, q.plan.namespace, signal)).toLowerCase() !==
          namespaceId.toLowerCase()
      )
        throw Error("Pin base inputs in the same namespace");
      if (
        Object.keys(i).some(
          (k) => !["offset", "groupBy", "filters"].includes(k),
        )
      )
        throw Error("Invalid input options");
      inputs.push({
        slot: inputs.length,
        definitionId: await this.resolve(cache, src.ref, signal, namespaceId),
        version: src.version,
        aggregation: src.aggregation,
        filters: i.filters ?? [],
        groupBy: i.groupBy ?? [],
        offset: duration(i.offset),
      });
    }
    if (plan.operation) {
      if (o.offset || o.ranking || o.lttbMaxPoints !== undefined)
        throw Error("Unsupported analysis option");
      return this.rpc.analyze(
        { window, inputs, operation: plan.operation },
        this.metadata,
        this.deadline,
      );
    }
    return this.rpc.queryEquation(
      { ...common, inputs, formula: plan.formula },
      this.metadata,
      this.deadline,
    );
  }
  async *chunks(query: Query, signal?: AbortSignal) {
    let header = false,
      done = false,
      remaining = 0,
      series = 0,
      points = 0;
    signal?.throwIfAborted();
    const invalid = () =>
      new QueryError(grpc.status.DATA_LOSS, "invalid_stream");
    function decodeTime(t: Parameters<typeof instant>[0] | undefined) {
      if (!t) throw invalid();
      try {
        return instant(t);
      } catch {
        throw invalid();
      }
    }
    for await (const { event: e } of read(
      await this.open(query, signal),
      signal,
    )) {
      signal?.throwIfAborted();
      if (!e || done || (!header && e.$case !== "header")) throw invalid();
      switch (e.$case) {
        case "header":
          if (header) throw invalid();
          header = true;
          break;
        case "series":
          if (remaining) throw invalid();
          series++;
          remaining = e.value.pointCount;
          break;
        case "chunk":
          remaining -= e.value.points.length;
          points += e.value.points.length;
          if (
            remaining < 0 ||
            !e.value.points.length ||
            e.value.points.length > 2048
          )
            throw invalid();
          break;
        case "summary":
          if (
            remaining ||
            series !== e.value.series ||
            points !== e.value.points
          )
            throw invalid();
          done = true;
          break;
      }
      if (e.$case === "header") {
        if (!e.value.start || !e.value.end) throw invalid();
        yield {
          $case: "header" as const,
          value: {
            ...e.value,
            start: decodeTime(e.value.start),
            end: decodeTime(e.value.end),
          },
        };
      } else if (e.$case === "chunk") {
        yield {
          $case: "chunk" as const,
          value: {
            points: e.value.points.map((pt) => {
              if (!pt.timestamp) throw invalid();
              return { ...pt, timestamp: decodeTime(pt.timestamp) };
            }),
          },
        };
      } else yield e;
    }
    if (!done) throw invalid();
  }
  async *stream(
    query: Query,
    signal?: AbortSignal,
    onHeader?: (header: QueryHeader) => void,
  ) {
    let current: Series | undefined;
    for await (const e of this.chunks(query, signal)) {
      if (e.$case === "header") onHeader?.(e.value);
      if (e.$case === "series")
        current = {
          ...e.value,
          measurement: e.value.measurement?.measurement,
          points: [],
        };
      if (e.$case === "chunk") current!.points.push(...e.value.points);
      if (current && current.points.length === current.pointCount) {
        signal?.throwIfAborted();
        yield current;
        current = undefined;
      }
    }
  }
  async execute(query: Query, signal?: AbortSignal): Promise<QueryResult> {
    let header!: QueryHeader;
    const series = await collect(
      this.stream(query, signal, (h) => (header = h)),
    );
    signal?.throwIfAborted();
    return { header, series };
  }
}
