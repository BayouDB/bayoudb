// Derived-metrics SQL proof helpers.
//
// This module is PROOF CODE for the specs/derived-metrics.md §16 gate. It is
// deliberately isolated from `lib/query/*`: no production route imports it, and
// the implementation plan that follows a passing gate must re-implement the
// measured winner inside the production builder rather than promote this file.
//
// It contains the two bounded ClickHouse statement shapes under evaluation and
// the pure selection rule applied to their measurements. Everything here is
// pure: no I/O, no clock, no randomness, so `derived-query-proof.test.ts` can
// assert byte-exact SQL.

// ---------------------------------------------------------------------------
// Definition model (mirrors specs/derived-metrics.md §6.2, §6.4, §6.7, §6.8)
// ---------------------------------------------------------------------------

export type ScalarAggregation =
  | "count"
  | "min"
  | "max"
  | "sum"
  | "avg"
  | "first"
  | "last"
  | "variance"
  | "stddev"
  | "approx_distinct"
  | { kind: "percentile"; level: number };

export type StoredFilterOperator = "in" | "not_in" | "not_like";

export type StoredFilter = {
  readonly label: string;
  readonly op: StoredFilterOperator;
  readonly values: readonly string[];
};

export type MissingPolicy = "omit" | "zero";

/** One configured aggregate over one pinned base metric version. */
export type DerivedInput = {
  readonly alias: string;
  /** Pinned metric-version UUID. The same UUID may appear in several slots. */
  readonly metricVersionId: string;
  readonly aggregation: ScalarAggregation;
  readonly filters: readonly StoredFilter[];
  /**
   * canonical dimension id -> source label name. A dimension absent from this
   * record is an explicit broadcast for this input (spec §6.4).
   */
  readonly mappings: Readonly<Record<string, string>>;
  readonly missingPolicy: MissingPolicy;
  /** Stored bucket width of the pinned version, in seconds. */
  readonly granularitySeconds: number;
};

export type FormulaNode =
  | { readonly kind: "input"; readonly slot: number }
  | { readonly kind: "constant"; readonly value: number }
  | {
      readonly kind: "binary";
      readonly op: "+" | "-" | "*" | "/";
      readonly left: FormulaNode;
      readonly right: FormulaNode;
    }
  | { readonly kind: "negate"; readonly operand: FormulaNode };

export type DerivedDefinition = {
  /**
   * The scope the Query API envelope reports. Nothing here is persisted and the
   * SQL never mentions it: the proof carries it because the response contract
   * does, so a serialized envelope stays byte-comparable with the real one.
   */
  readonly namespaceId: string;
  readonly definitionId: string;
  readonly derivedVersionId: string;
  readonly version: number;
  /** Canonical output dimensions, in stable declaration order. */
  readonly dimensions: readonly string[];
  readonly driverSlot: number;
  readonly inputs: readonly DerivedInput[];
  readonly formula: FormulaNode;
};

export type LabelFilter = {
  readonly label: string;
  readonly op: StoredFilterOperator;
  readonly values: readonly string[];
};

export type DerivedQueryRequest = {
  readonly from: string;
  readonly to: string;
  readonly bucketSeconds?: number;
  readonly groupBy: readonly string[];
  readonly filters: readonly LabelFilter[];
  readonly seriesLimit: number;
  readonly pointLimit: number;
  readonly excludeInProgress: boolean;
};

export type CompiledQuery = {
  readonly sql: string;
  readonly parameters: Readonly<Record<string, string>>;
  /**
   * Names bound as `Array(String)`. The client escapes scalars and array
   * literals differently, and sniffing a leading `[` would misread a label
   * value that happens to start with one.
   */
  readonly arrayParameters: readonly string[];
  /** Output bucket width actually used. */
  readonly bucketSeconds: number;
  /** Number of physical `FROM metrics` scans the statement performs. */
  readonly physicalScans: number;
};

export type CandidateName = "per-input-subqueries" | "shared-scan";

// Production execution boundary, mirrored from lib/clickhouse/client.ts and
// lib/query/contract.ts so the proof measures the shipped limits.
export const CLICKHOUSE_MAX_EXECUTION_SECONDS = 10;
export const CLICKHOUSE_MAX_MEMORY_BYTES = 256 * 1024 * 1024;
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
export const MAX_QUERY_POINTS = 50_000;
export const MAX_QUERY_SERIES = 1_000;
export const PERCENTILE_RELATIVE_ACCURACY = 0.01;

export const TENANT_ID = "default";

// ---------------------------------------------------------------------------
// Time alignment (spec §6.6)
// ---------------------------------------------------------------------------

export function greatestCommonDivisor(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x;
}

export function leastCommonMultiple(a: number, b: number): number {
  if (a === 0 || b === 0) throw new Error("granularity must be positive");
  return Math.abs(a / greatestCommonDivisor(a, b) * b);
}

/**
 * Minimum derived bucket: the least common multiple of every pinned input's
 * stored granularity. The driver gets no precedence (spec §6.6).
 */
export function minimumBucketSeconds(definition: DerivedDefinition): number {
  return definition.inputs.reduce(
    (acc, input) => leastCommonMultiple(acc, input.granularitySeconds),
    1,
  );
}

export class DerivedQueryRejection extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "DerivedQueryRejection";
    this.code = code;
  }
}

/**
 * Resolve the output bucket. A requested width must equal the minimum or be an
 * exact multiple of it; anything else is rejected rather than silently rounded.
 */
export function resolveBucketSeconds(
  definition: DerivedDefinition,
  request: DerivedQueryRequest,
): number {
  const minimum = minimumBucketSeconds(definition);
  if (request.bucketSeconds === undefined) return minimum;
  const requested = request.bucketSeconds;
  if (!Number.isInteger(requested) || requested <= 0) {
    throw new DerivedQueryRejection(
      "invalid_bucket",
      "bucketSeconds must be a positive integer",
    );
  }
  if (requested < minimum) {
    throw new DerivedQueryRejection(
      "bucket_below_minimum",
      `bucketSeconds ${requested} is finer than the ${minimum}s minimum derived granularity`,
    );
  }
  if (requested % minimum !== 0) {
    throw new DerivedQueryRejection(
      "bucket_not_multiple",
      `bucketSeconds ${requested} is not an exact multiple of the ${minimum}s minimum derived granularity`,
    );
  }
  return requested;
}

// ---------------------------------------------------------------------------
// Validation (spec §12)
// ---------------------------------------------------------------------------

export function validateDefinition(definition: DerivedDefinition): void {
  const count = definition.inputs.length;
  if (count < 1 || count > 8) {
    throw new DerivedQueryRejection(
      "input_count",
      `a derived metric needs between one and eight inputs, got ${count}`,
    );
  }
  if (definition.driverSlot < 0 || definition.driverSlot >= count) {
    throw new DerivedQueryRejection("driver_slot", "driver slot is out of range");
  }
  const aliases = new Set(definition.inputs.map((i) => i.alias));
  if (aliases.size !== count) {
    throw new DerivedQueryRejection("alias_collision", "input aliases must be unique");
  }
  const dimensions = new Set(definition.dimensions);
  if (dimensions.size !== definition.dimensions.length) {
    throw new DerivedQueryRejection("duplicate_dimension", "canonical dimensions must be unique");
  }
  const driver = definition.inputs[definition.driverSlot]!;
  for (const dimension of definition.dimensions) {
    if (driver.mappings[dimension] === undefined) {
      throw new DerivedQueryRejection(
        "driver_missing_dimension",
        `the driver must own every canonical dimension; ${dimension} is unmapped`,
      );
    }
  }
  definition.inputs.forEach((input, slot) => {
    const sourceLabels = new Set<string>();
    for (const [dimension, sourceLabel] of Object.entries(input.mappings)) {
      if (!dimensions.has(dimension)) {
        throw new DerivedQueryRejection(
          "foreign_dimension",
          `slot ${slot} maps ${sourceLabel} to undeclared dimension ${dimension}`,
        );
      }
      if (sourceLabels.has(sourceLabel)) {
        throw new DerivedQueryRejection(
          "duplicate_source_label",
          `slot ${slot} maps source label ${sourceLabel} to more than one dimension`,
        );
      }
      sourceLabels.add(sourceLabel);
    }
  });
  const referenced = new Set<number>();
  let nodes = 0;
  const walk = (node: FormulaNode): void => {
    nodes += 1;
    if (nodes > 64) {
      throw new DerivedQueryRejection("formula_size", "formula exceeds 64 nodes");
    }
    switch (node.kind) {
      case "input":
        if (node.slot < 0 || node.slot >= count) {
          throw new DerivedQueryRejection("foreign_input", "formula references an unknown input");
        }
        referenced.add(node.slot);
        return;
      case "constant":
        if (!Number.isFinite(node.value)) {
          throw new DerivedQueryRejection("formula_constant", "formula constants must be finite");
        }
        return;
      case "negate":
        walk(node.operand);
        return;
      case "binary":
        walk(node.left);
        walk(node.right);
        return;
    }
  };
  walk(definition.formula);
  if (referenced.size !== count) {
    throw new DerivedQueryRejection("unused_input", "every configured input must be used");
  }
}

export function validateRequest(
  definition: DerivedDefinition,
  request: DerivedQueryRequest,
): void {
  const dimensions = new Set(definition.dimensions);
  for (const dimension of request.groupBy) {
    if (!dimensions.has(dimension)) {
      throw new DerivedQueryRejection(
        "unknown_group_by",
        `groupBy references undeclared dimension ${dimension}`,
      );
    }
  }
  for (const filter of request.filters) {
    if (!dimensions.has(filter.label)) {
      throw new DerivedQueryRejection(
        "unknown_filter",
        `filter references undeclared dimension ${filter.label}`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Aggregate vocabulary
// ---------------------------------------------------------------------------

/**
 * Every scalar aggregate the shared scan materialises. Order is fixed so both
 * candidates and the Rust harness agree on the emitted column list.
 */
export const SHARED_SCAN_AGGREGATE_COLUMNS: readonly {
  readonly name: string;
  readonly expression: string;
}[] = [
  { name: "agg_count", expression: "countMerge(num_count)" },
  { name: "agg_min", expression: "minMerge(num_min)" },
  { name: "agg_max", expression: "maxMerge(num_max)" },
  { name: "agg_sum", expression: "sumMerge(num_sum)" },
  { name: "agg_avg", expression: "avgMerge(num_avg)" },
  { name: "agg_first", expression: "argMinMerge(num_first)" },
  { name: "agg_last", expression: "argMaxMerge(num_last)" },
  { name: "agg_variance", expression: "varPopMerge(num_var)" },
  { name: "agg_stddev", expression: "sqrt(varPopMerge(num_var))" },
  { name: "agg_approx_distinct", expression: "uniqCombinedMerge(14)(str_uniq)" },
];

function percentileLevel(aggregation: ScalarAggregation): number | undefined {
  return typeof aggregation === "object" ? aggregation.level : undefined;
}

/** The merge expression for one input, used by the per-input candidate. */
export function aggregateExpression(aggregation: ScalarAggregation): string {
  if (typeof aggregation === "object") {
    if (!Number.isFinite(aggregation.level) || aggregation.level <= 0 || aggregation.level >= 1) {
      throw new DerivedQueryRejection(
        "percentile_level",
        "a percentile input needs one finite level strictly between 0 and 1",
      );
    }
    // `String(level)` is locale-independent; only trusted server code renders
    // this allowlisted numeric literal.
    return `arrayElement(quantilesDDMerge(${PERCENTILE_RELATIVE_ACCURACY}, ${String(aggregation.level)})(num_quantiles), 1)`;
  }
  const found = SHARED_SCAN_AGGREGATE_COLUMNS.find((c) => c.name === `agg_${aggregation}`);
  if (!found) {
    throw new DerivedQueryRejection("aggregation", `unsupported aggregation ${aggregation}`);
  }
  return found.expression;
}

/**
 * The shared scan materialises every allowlisted scalar once per group, then
 * picks the configured one per slot. A percentile slot needs its own level, so
 * it contributes an extra column rather than reusing the fixed block.
 */
function sharedScanSelectedValueExpression(inputs: readonly DerivedInput[]): {
  readonly extraColumns: readonly { readonly name: string; readonly expression: string }[];
  readonly selector: string;
} {
  const extraColumns: { name: string; expression: string }[] = [];
  // Every branch is coerced to Float64 so the selector's type is fixed rather
  // than inferred from whichever aggregations this definition happens to use;
  // `countMerge` is UInt64 and would otherwise widen the result to a Variant.
  const columnFor = (input: DerivedInput, slot: number): string => {
    if (percentileLevel(input.aggregation) === undefined) {
      return `toFloat64(agg_${input.aggregation as string})`;
    }
    const name = `agg_percentile_${slot}`;
    extraColumns.push({ name, expression: aggregateExpression(input.aggregation) });
    return `toFloat64(${name})`;
  };
  // `slot` is generated by arrayFilter over range(N), so the last input is the
  // exhaustive `else` branch: there is no unreachable fallback value to invent.
  const branches = inputs
    .slice(0, -1)
    .map((input, slot) => `slot = ${slot}, ${columnFor(input, slot)}`);
  const last = inputs[inputs.length - 1]!;
  branches.push(columnFor(last, inputs.length - 1));
  return { extraColumns, selector: `multiIf(${branches.join(", ")})` };
}

// ---------------------------------------------------------------------------
// Parameter binding
// ---------------------------------------------------------------------------

class ParameterBag {
  private readonly values: Record<string, string> = {};
  private readonly arrays: string[] = [];
  private next = 0;

  bind(value: string): string {
    const name = `p${this.next}`;
    this.next += 1;
    this.values[name] = value;
    return name;
  }

  bindStringArray(values: readonly string[]): string {
    const name = `p${this.next}`;
    this.next += 1;
    // Array parameters travel as a fully formatted array literal with its own
    // escaping baked in, exactly as `arrayParameter` does in lib/query/sql.ts.
    this.values[name] = `[${values.map((v) => `'${v.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`).join(",")}]`;
    this.arrays.push(name);
    return name;
  }

  snapshot(): { values: Record<string, string>; arrays: string[] } {
    return { values: { ...this.values }, arrays: [...this.arrays] };
  }
}

// ---------------------------------------------------------------------------
// Predicates
// ---------------------------------------------------------------------------

/**
 * Label predicate over the row's `labels` map, mirroring the production forms
 * in lib/query/sql.ts. The label name and every value are typed parameters.
 */
function labelPredicate(
  bag: ParameterBag,
  sourceLabel: string,
  op: StoredFilterOperator,
  values: readonly string[],
): string {
  const labelParam = bag.bind(sourceLabel);
  const valuesParam = bag.bindStringArray(values);
  const label = `{${labelParam}:String}`;
  const list = `{${valuesParam}:Array(String)}`;
  switch (op) {
    case "in":
      return `(mapContains(labels, ${label}) AND has(${list}, labels[${label}]))`;
    case "not_in":
      return `(NOT mapContains(labels, ${label}) OR NOT has(${list}, labels[${label}]))`;
    case "not_like":
      return `(NOT mapContains(labels, ${label}) OR NOT arrayExists((p) -> labels[${label}] LIKE p, ${list}))`;
  }
}

/**
 * Predicates that apply to one input before rollup: its stored filters, plus
 * every canonical request filter on a dimension this input actually owns. A
 * broadcaster owns no key for that dimension and is deliberately not filtered
 * (spec §8).
 */
function inputPredicates(
  bag: ParameterBag,
  input: DerivedInput,
  request: DerivedQueryRequest,
): string[] {
  const predicates: string[] = [];
  for (const filter of input.filters) {
    predicates.push(labelPredicate(bag, filter.label, filter.op, filter.values));
  }
  for (const filter of request.filters) {
    const sourceLabel = input.mappings[filter.label];
    if (sourceLabel === undefined) continue;
    predicates.push(labelPredicate(bag, sourceLabel, filter.op, filter.values));
  }
  return predicates;
}

// ---------------------------------------------------------------------------
// Join keys
// ---------------------------------------------------------------------------

/**
 * Collision-free canonical join key: each value is length-prefixed, so no
 * concatenation of a different value sequence can produce the same bytes. A
 * delimiter join would collide on reachable label values.
 */
export function encodeJoinKey(values: readonly string[]): string {
  return values.map((v) => `${[...v].length}:${v}`).join("");
}

function joinKeySqlFromLabels(sourceLabels: readonly string[]): string {
  if (sourceLabels.length === 0) return `''`;
  const parts = sourceLabels.map(
    (label) => `toString(length(labels[${label}])), ':', labels[${label}]`,
  );
  return `concat(${parts.join(", ")})`;
}

function joinKeySqlFromArray(arrayExpression: string, indexes: readonly number[]): string {
  if (indexes.length === 0) return `''`;
  const parts = indexes.map(
    (i) =>
      `toString(length(${arrayExpression}[${i + 1}])), ':', ${arrayExpression}[${i + 1}]`,
  );
  return `concat(${parts.join(", ")})`;
}

/** Active dimensions for a request, in canonical declaration order. */
function activeDimensions(
  definition: DerivedDefinition,
  request: DerivedQueryRequest,
): string[] {
  const requested = new Set(request.groupBy);
  return definition.dimensions.filter((d) => requested.has(d));
}

/** Indexes into the active dimension list that this input maps (spec §6.5). */
function mappedDimensionIndexes(
  input: DerivedInput,
  active: readonly string[],
): number[] {
  const indexes: number[] = [];
  active.forEach((dimension, index) => {
    if (input.mappings[dimension] !== undefined) indexes.push(index);
  });
  return indexes;
}

// ---------------------------------------------------------------------------
// Formula compilation
// ---------------------------------------------------------------------------

function compileFormula(node: FormulaNode, valueRef: (slot: number) => string): string {
  switch (node.kind) {
    case "input":
      return valueRef(node.slot);
    case "constant":
      return `CAST(${node.value}, 'Float64')`;
    case "negate":
      return `(-(${compileFormula(node.operand, valueRef)}))`;
    case "binary": {
      const left = compileFormula(node.left, valueRef);
      const right = compileFormula(node.right, valueRef);
      if (node.op === "/") {
        // Safe division by contract: a zero or missing denominator yields NULL,
        // never Infinity, NaN, or a fabricated zero (spec §6.7).
        return `((${left}) / nullIf((${right}), 0))`;
      }
      return `((${left}) ${node.op} (${right}))`;
    }
  }
}

// ---------------------------------------------------------------------------
// Shared prologue
// ---------------------------------------------------------------------------

type Prepared = {
  readonly bag: ParameterBag;
  readonly bucketSeconds: number;
  readonly active: string[];
  readonly driver: DerivedInput;
  readonly tenantParam: string;
  readonly fromParam: string;
  readonly toParam: string;
};

function prepare(
  definition: DerivedDefinition,
  request: DerivedQueryRequest,
): Prepared {
  validateDefinition(definition);
  validateRequest(definition, request);
  const bucketSeconds = resolveBucketSeconds(definition, request);
  const bag = new ParameterBag();
  return {
    bag,
    bucketSeconds,
    active: activeDimensions(definition, request),
    driver: definition.inputs[definition.driverSlot]!,
    tenantParam: bag.bind(TENANT_ID),
    // ClickHouse's DateTime64 parameter parser rejects the ISO `T`/`Z` form,
    // exactly as lib/query/sql.ts already handles it.
    fromParam: bag.bind(request.from.replace("T", " ").replace(/Z$/, "")),
    toParam: bag.bind(request.to.replace("T", " ").replace(/Z$/, "")),
  };
}

function timeRangeSql(p: Prepared): string {
  return `bucket_ts >= {${p.fromParam}:DateTime64(3, 'UTC')} AND bucket_ts < {${p.toParam}:DateTime64(3, 'UTC')}`;
}

function outputBucketSql(bucketSeconds: number): string {
  // Every duration bucket shares the Unix epoch as its alignment origin, so the
  // query range can never shift one input's windows relative to another.
  return `toStartOfInterval(bucket_ts, INTERVAL ${bucketSeconds} SECOND, 'UTC')`;
}

function excludeInProgressSql(
  request: DerivedQueryRequest,
  bucketSeconds: number,
  bucketColumn: string,
  toParam: string,
): string {
  if (!request.excludeInProgress) return "";
  // Applies once, to the derived output bucket: the bucket is emitted only
  // after its end boundary has passed.
  return ` AND ${bucketColumn} + INTERVAL ${bucketSeconds} SECOND <= {${toParam}:DateTime64(3, 'UTC')}`;
}

// ---------------------------------------------------------------------------
// Candidate 1 — per-input subqueries
// ---------------------------------------------------------------------------

export function buildPerInputSubqueryQuery(
  definition: DerivedDefinition,
  request: DerivedQueryRequest,
): CompiledQuery {
  const p = prepare(definition, request);
  const { bag, bucketSeconds, active } = p;

  const ctes: string[] = [];
  definition.inputs.forEach((input, slot) => {
    const metricParam = bag.bind(input.metricVersionId);
    const indexes = mappedDimensionIndexes(input, active);
    const dimensionColumns = indexes.map((i) => {
      const labelParam = bag.bind(input.mappings[active[i]!]!);
      return `labels[{${labelParam}:String}] AS d_${i}`;
    });
    const predicates = inputPredicates(bag, input, request);
    const groupColumns = ["output_bucket", ...indexes.map((i) => `d_${i}`)];
    ctes.push(
      `input_${slot} AS (\n` +
        `  SELECT\n` +
        `    ${outputBucketSql(bucketSeconds)} AS output_bucket,\n` +
        (dimensionColumns.length > 0 ? `    ${dimensionColumns.join(",\n    ")},\n` : "") +
        `    ${aggregateExpression(input.aggregation)} AS value\n` +
        `  FROM metrics\n` +
        `  PREWHERE tenant_id = {${p.tenantParam}:String} AND metric_id = {${metricParam}:UUID}\n` +
        `  WHERE ${timeRangeSql(p)}` +
        (predicates.length > 0 ? `\n    AND ${predicates.join("\n    AND ")}` : "") +
        `\n  GROUP BY ${groupColumns.join(", ")}\n` +
        `)`,
    );
  });

  const driverIndexes = mappedDimensionIndexes(p.driver, active);
  const joins: string[] = [];
  definition.inputs.forEach((input, slot) => {
    if (slot === definition.driverSlot) return;
    const indexes = mappedDimensionIndexes(input, active);
    const conditions = [
      `driver.output_bucket = input_${slot}.output_bucket`,
      ...indexes.map((i) => `driver.d_${i} = input_${slot}.d_${i}`),
    ];
    joins.push(`LEFT JOIN input_${slot} ON ${conditions.join(" AND ")}`);
  });

  const valueRef = (slot: number): string => {
    if (slot === definition.driverSlot) return `driver.value`;
    const input = definition.inputs[slot]!;
    // join_use_nulls = 1 makes an unmatched row NULL rather than a Float64 zero,
    // which is the only way "absent" stays distinguishable from a real zero.
    return input.missingPolicy === "zero"
      ? `ifNull(input_${slot}.value, 0)`
      : `input_${slot}.value`;
  };

  const labelPairs = driverIndexes
    .map((i) => `'${active[i]}', driver.d_${i}`)
    .join(", ");
  const labelsColumn = driverIndexes.length > 0 ? `map(${labelPairs})` : `map()`;

  const sql =
    `WITH\n${ctes.join(",\n")}\n` +
    `SELECT\n` +
    `  formatDateTime(driver.output_bucket, '%Y-%m-%dT%H:%i:%SZ', 'UTC') AS bucket,\n` +
    `  ${labelsColumn} AS labels,\n` +
    `  ${compileFormula(definition.formula, valueRef)} AS value\n` +
    `FROM input_${definition.driverSlot} AS driver\n` +
    (joins.length > 0 ? `${joins.join("\n")}\n` : "") +
    `WHERE isFinite(value)` +
    excludeInProgressSql(request, bucketSeconds, "driver.output_bucket", p.toParam) +
    `\n` +
    `ORDER BY bucket ASC, labels ASC\n` +
    `LIMIT ${request.pointLimit + 1}\n` +
    `FORMAT JSONEachRow`;

  return {
    sql,
    parameters: bag.snapshot().values,
    arrayParameters: bag.snapshot().arrays,
    bucketSeconds,
    physicalScans: definition.inputs.length,
  };
}

// ---------------------------------------------------------------------------
// Candidate 2 — one shared physical scan
// ---------------------------------------------------------------------------

export function buildSharedScanQuery(
  definition: DerivedDefinition,
  request: DerivedQueryRequest,
): CompiledQuery {
  const p = prepare(definition, request);
  const { bag, bucketSeconds, active } = p;

  // Slot membership: one ARRAY JOIN over range(N) keeps exactly one physical
  // scan while still letting each slot own an independent metric id and an
  // independent stored/canonical filter set. A source row that qualifies for
  // several slots is expanded once per slot, which is what makes reusing one
  // base metric in two inputs work.
  const slotPredicates: string[] = [];
  // One parameter per DISTINCT pinned version: reusing a base metric in two
  // slots must not widen the PREWHERE id list, or the scan would look like it
  // reads more of the table than it does.
  const metricParamByVersion = new Map<string, string>();
  definition.inputs.forEach((input, slot) => {
    let metricParam = metricParamByVersion.get(input.metricVersionId);
    if (metricParam === undefined) {
      metricParam = bag.bind(input.metricVersionId);
      metricParamByVersion.set(input.metricVersionId, metricParam);
    }
    const predicates = [
      `metric_id = {${metricParam}:UUID}`,
      ...inputPredicates(bag, input, request),
    ];
    slotPredicates.push(`(s = ${slot} AND ${predicates.join(" AND ")})`);
  });
  const metricParams = [...metricParamByVersion.values()].map((p) => `{${p}:UUID}`);

  // Per-slot join key and, for the driver, the canonical dimension values.
  const keyBranches: string[] = [];
  const dimsBranches: string[] = [];
  definition.inputs.forEach((input, slot) => {
    const indexes = mappedDimensionIndexes(input, active);
    const labelParams = indexes.map((i) => `{${bag.bind(input.mappings[active[i]!]!)}:String}`);
    keyBranches.push(`slot = ${slot}, ${joinKeySqlFromLabels(labelParams)}`);
    if (slot === definition.driverSlot) {
      const driverLabelParams = indexes.map(
        (i) => `labels[{${bag.bind(input.mappings[active[i]!]!)}:String}]`,
      );
      dimsBranches.push(
        `slot = ${slot}, ${driverLabelParams.length > 0 ? `[${driverLabelParams.join(", ")}]` : `CAST([], 'Array(String)')`}`,
      );
    }
  });

  const selected = sharedScanSelectedValueExpression(definition.inputs);
  const aggregateColumns = [...SHARED_SCAN_AGGREGATE_COLUMNS, ...selected.extraColumns];

  const scan =
    `scan AS (\n` +
    `  SELECT\n` +
    `    slot,\n` +
    `    ${outputBucketSql(bucketSeconds)} AS output_bucket,\n` +
    `    multiIf(${keyBranches.join(", ")}, '') AS join_key,\n` +
    `    multiIf(${dimsBranches.join(", ")}, CAST([], 'Array(String)')) AS dim_values,\n` +
    aggregateColumns.map((c) => `    ${c.expression} AS ${c.name}`).join(",\n") +
    `\n  FROM metrics\n` +
    `  ARRAY JOIN arrayFilter(s ->\n      ${slotPredicates.join("\n      OR ")},\n    range(${definition.inputs.length})) AS slot\n` +
    `  PREWHERE tenant_id = {${p.tenantParam}:String} AND metric_id IN (${metricParams.join(", ")})\n` +
    `  WHERE ${timeRangeSql(p)}\n` +
    `  GROUP BY slot, output_bucket, join_key, dim_values\n` +
    `)`;

  // One outer bucket grouping consumes the scan exactly once: the driver's
  // (dimensions, value) pairs become the final row set, and every non-driver
  // becomes a Map from its canonical join key to its value. mapContains is what
  // separates "absent" from a genuine numeric zero.
  const mapColumns: string[] = [];
  definition.inputs.forEach((_, slot) => {
    if (slot === definition.driverSlot) return;
    mapColumns.push(
      `    CAST((groupArrayIf(join_key, slot = ${slot}), groupArrayIf(${selected.selector}, slot = ${slot})), 'Map(String, Float64)') AS m_${slot}`,
    );
  });

  const grouped =
    `grouped AS (\n` +
    `  SELECT\n` +
    `    output_bucket,\n` +
    `    groupArrayIf(tuple(dim_values, ${selected.selector}), slot = ${definition.driverSlot}) AS driver_rows` +
    (mapColumns.length > 0 ? `,\n${mapColumns.join(",\n")}` : "") +
    `\n  FROM scan\n` +
    `  GROUP BY output_bucket\n` +
    `)`;

  const driverIndexes = mappedDimensionIndexes(p.driver, active);
  const keyExpressions: string[] = [];
  definition.inputs.forEach((input, slot) => {
    if (slot === definition.driverSlot) return;
    const indexes = mappedDimensionIndexes(input, active);
    // Positions of this input's mapped dimensions inside the driver's dim array.
    const driverPositions = indexes.map((i) => driverIndexes.indexOf(i));
    keyExpressions.push(
      `  ${joinKeySqlFromArray("driver_row.1", driverPositions)} AS k_${slot}`,
    );
  });

  const valueColumns: string[] = [];
  definition.inputs.forEach((input, slot) => {
    if (slot === definition.driverSlot) return;
    valueColumns.push(
      input.missingPolicy === "zero"
        ? `  if(mapContains(m_${slot}, k_${slot}), m_${slot}[k_${slot}], 0) AS v_${slot}`
        : `  if(mapContains(m_${slot}, k_${slot}), toNullable(m_${slot}[k_${slot}]), CAST(NULL, 'Nullable(Float64)')) AS v_${slot}`,
    );
  });

  const valueRef = (slot: number): string =>
    slot === definition.driverSlot ? `driver_row.2` : `v_${slot}`;

  const labelPairs = driverIndexes
    .map((i, position) => `'${active[i]}', driver_row.1[${position + 1}]`)
    .join(", ");
  const labelsColumn = driverIndexes.length > 0 ? `map(${labelPairs})` : `map()`;

  const projectionColumns = [...keyExpressions, ...valueColumns];

  const sql =
    `WITH\n${scan},\n${grouped}\n` +
    `SELECT\n` +
    `  formatDateTime(output_bucket, '%Y-%m-%dT%H:%i:%SZ', 'UTC') AS bucket,\n` +
    `  ${labelsColumn} AS labels,\n` +
    `  ${compileFormula(definition.formula, valueRef)} AS value\n` +
    `FROM (\n` +
    `  SELECT\n` +
    `  output_bucket,\n` +
    `  driver_row` +
    (projectionColumns.length > 0 ? `,\n${projectionColumns.join(",\n")}` : "") +
    `\n  FROM grouped\n` +
    `  ARRAY JOIN driver_rows AS driver_row\n` +
    `)\n` +
    `WHERE isFinite(value)` +
    excludeInProgressSql(request, bucketSeconds, "output_bucket", p.toParam) +
    `\n` +
    `ORDER BY bucket ASC, labels ASC\n` +
    `LIMIT ${request.pointLimit + 1}\n` +
    `FORMAT JSONEachRow`;

  return { sql, parameters: bag.snapshot().values, arrayParameters: bag.snapshot().arrays, bucketSeconds, physicalScans: 1 };
}

export function buildCandidateQuery(
  candidate: CandidateName,
  definition: DerivedDefinition,
  request: DerivedQueryRequest,
): CompiledQuery {
  return candidate === "shared-scan"
    ? buildSharedScanQuery(definition, request)
    : buildPerInputSubqueryQuery(definition, request);
}

/**
 * Splice execution settings in before `FORMAT`. `executeClickHouseQueryUsing`
 * owns the request target and only sets `max_execution_time`/`max_memory_usage`
 * there, so per-statement settings have to ride in the statement.
 *
 * `join_use_nulls = 1` is load-bearing, not tuning: with it off, an unmatched
 * LEFT JOIN row reads as Float64 zero and the per-input candidate emits a point
 * that should not exist.
 */
export function withSettings(
  compiled: CompiledQuery,
  settings: Readonly<Record<string, string | number>>,
): CompiledQuery {
  const entries = Object.entries(settings);
  if (entries.length === 0) return compiled;
  const rendered = entries
    .map(([name, value]) => {
      if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new Error(`invalid setting name ${name}`);
      return typeof value === "number"
        ? `${name} = ${value}`
        : `${name} = '${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
    })
    .join(", ");
  const marker = "\nFORMAT JSONEachRow";
  const at = compiled.sql.lastIndexOf(marker);
  if (at < 0) throw new Error("compiled statement has no FORMAT clause");
  return {
    ...compiled,
    sql: `${compiled.sql.slice(0, at)}\nSETTINGS ${rendered}${compiled.sql.slice(at)}`,
  };
}

// ---------------------------------------------------------------------------
// Shared fixture matrix (crates/bayou-bench/fixtures/derived-query-proof.json)
// ---------------------------------------------------------------------------

export type ProofFixtureSlot = {
  readonly slot: number;
  readonly alias: string;
  readonly source: string;
  readonly aggregation: ScalarAggregation;
  readonly driver: boolean;
  readonly mappings: Readonly<Record<string, string>>;
  readonly filters: readonly StoredFilter[];
  readonly missingPolicy: MissingPolicy;
  readonly absentEveryNthProjectedKey: number;
};

export type ProofFixtureCell = {
  readonly name: string;
  readonly distribution: string;
  readonly rangeHours: number;
  readonly bucketSeconds: number;
  readonly groupBy: readonly string[];
  readonly expectedDriverSeries: number;
  readonly expectedPoints: number;
  readonly harnesses: readonly string[];
};

export type ProofFixtureDistribution = {
  readonly seriesPerSource: number;
  readonly bucketsPerSource: number;
  readonly storedBucketSeconds: number;
  readonly hours: number;
  readonly startTimestamp: string;
  readonly projectedSeries: number;
  readonly labelCardinality: Readonly<Record<string, number>>;
  readonly driverKeyDimensions: readonly string[];
};

export type ProofFixture = {
  readonly schemaVersion: number;
  readonly clickHouseVersion: string;
  readonly sources: Readonly<
    Record<
      string,
      {
        readonly metricVersionId: string;
        readonly valueType: "numeric" | "string";
        readonly granularitySeconds: number;
        readonly regionLabel: string;
        readonly labels: readonly string[];
      }
    >
  >;
  readonly distributions: Readonly<Record<string, ProofFixtureDistribution>>;
  readonly dimensions: readonly string[];
  readonly slots: readonly ProofFixtureSlot[];
  readonly formulas: Readonly<
    Record<string, { readonly text: string; readonly numeratorSlots: readonly number[]; readonly denominatorSlots: readonly number[] }>
  >;
  readonly inputCounts: readonly number[];
  readonly cells: readonly ProofFixtureCell[];
  readonly measurement: {
    readonly warmupPerCell: number;
    readonly samplesPerCell: number;
    readonly alternateCandidateOrder: boolean;
    readonly useQueryCache: boolean;
    readonly concurrentClients: number;
    readonly maxExecutionSeconds: number;
    readonly maxMemoryBytes: number;
    readonly maxResponseBytes: number;
    readonly maxResponsePoints: number;
    readonly sharedScanBaselineReadRowTolerance: number;
    readonly sharedScanRegressionTolerance: number;
    readonly scoreTieTolerance: number;
  };
};

export const PROOF_NAMESPACE_ID = "9a1c0d3e-0000-4000-8000-00000000d000";
export const PROOF_DEFINITION_ID = "9a1c0d3e-0000-4000-8000-00000000d001";
export const PROOF_DERIVED_VERSION_ID = "9a1c0d3e-0000-4000-8000-00000000d002";

/**
 * `100 * sum(numerator) / sum(denominator)` — the one formula family the
 * benchmark matrix uses at 2, 4, and 8 inputs. Left-associated so both
 * harnesses render identical SQL.
 */
export function proofFormula(
  numeratorSlots: readonly number[],
  denominatorSlots: readonly number[],
): FormulaNode {
  const sum = (slots: readonly number[]): FormulaNode =>
    slots
      .map((slot): FormulaNode => ({ kind: "input", slot }))
      .reduce((left, right) => ({ kind: "binary", op: "+", left, right }));
  return {
    kind: "binary",
    op: "/",
    left: { kind: "binary", op: "*", left: { kind: "constant", value: 100 }, right: sum(numeratorSlots) },
    right: sum(denominatorSlots),
  };
}

/**
 * Build the definition for one input-count prefix of the fixed slot matrix.
 * `dimensions` is narrowed to the cell's canonical dimensions so a 2-dimension
 * cell and a 3-dimension cell share one slot table.
 */
export function definitionFromFixture(
  fixture: ProofFixture,
  inputCount: number,
  dimensions: readonly string[],
): DerivedDefinition {
  const slots = fixture.slots.slice(0, inputCount);
  if (slots.length !== inputCount) {
    throw new DerivedQueryRejection(
      "fixture_slots",
      `fixture declares ${fixture.slots.length} slots, need ${inputCount}`,
    );
  }
  const driverSlot = slots.findIndex((s) => s.driver);
  if (driverSlot < 0) {
    throw new DerivedQueryRejection("fixture_driver", "the slot prefix contains no driver");
  }
  const active = new Set(dimensions);
  const formula = fixture.formulas[String(inputCount)];
  if (!formula) {
    throw new DerivedQueryRejection("fixture_formula", `no formula for ${inputCount} inputs`);
  }
  return {
    namespaceId: PROOF_NAMESPACE_ID,
    definitionId: PROOF_DEFINITION_ID,
    derivedVersionId: PROOF_DERIVED_VERSION_ID,
    version: 1,
    dimensions: fixture.dimensions.filter((d) => active.has(d)),
    driverSlot,
    inputs: slots.map((slot) => {
      const source = fixture.sources[slot.source];
      if (!source) {
        throw new DerivedQueryRejection("fixture_source", `unknown source ${slot.source}`);
      }
      const mappings: Record<string, string> = {};
      for (const [dimension, sourceLabel] of Object.entries(slot.mappings)) {
        if (active.has(dimension)) mappings[dimension] = sourceLabel;
      }
      return {
        alias: slot.alias,
        metricVersionId: source.metricVersionId,
        aggregation: slot.aggregation,
        filters: slot.filters,
        mappings,
        missingPolicy: slot.missingPolicy,
        granularitySeconds: source.granularitySeconds,
      };
    }),
    formula: proofFormula(formula.numeratorSlots, formula.denominatorSlots),
  };
}

// ---------------------------------------------------------------------------
// Evidence SQL: intermediate row bounds (Approach 2.5)
// ---------------------------------------------------------------------------

/**
 * Companion counts over the same aggregate shape as the per-input candidate.
 * Every non-driver must be unique at its join key, or the driver-shaped
 * invariant that joins cannot multiply rows is unproven.
 */
export function buildRowBoundsQuery(
  definition: DerivedDefinition,
  request: DerivedQueryRequest,
): CompiledQuery {
  const p = prepare(definition, request);
  const { bag, bucketSeconds, active } = p;
  const selects: string[] = [];
  definition.inputs.forEach((input, slot) => {
    const metricParam = bag.bind(input.metricVersionId);
    const indexes = mappedDimensionIndexes(input, active);
    const labelParams = indexes.map((i) => `{${bag.bind(input.mappings[active[i]!]!)}:String}`);
    const predicates = inputPredicates(bag, input, request);
    selects.push(
      `SELECT ${slot} AS slot, count() AS group_rows, uniqExact(tuple(output_bucket, join_key)) AS distinct_keys FROM (\n` +
        `  SELECT ${outputBucketSql(bucketSeconds)} AS output_bucket, ${joinKeySqlFromLabels(labelParams)} AS join_key\n` +
        `  FROM metrics\n` +
        `  PREWHERE tenant_id = {${p.tenantParam}:String} AND metric_id = {${metricParam}:UUID}\n` +
        `  WHERE ${timeRangeSql(p)}` +
        (predicates.length > 0 ? `\n    AND ${predicates.join("\n    AND ")}` : "") +
        `\n  GROUP BY output_bucket, join_key\n` +
        `)`,
    );
  });
  return {
    sql: `${selects.join("\nUNION ALL\n")}\nORDER BY slot ASC\nFORMAT JSONEachRow`,
    parameters: bag.snapshot().values,
    arrayParameters: bag.snapshot().arrays,
    bucketSeconds,
    physicalScans: definition.inputs.length,
  };
}

/** The driver's distinct (bucket, key) set, used to prove no non-driver-only output. */
export function buildDriverKeySetQuery(
  definition: DerivedDefinition,
  request: DerivedQueryRequest,
): CompiledQuery {
  const p = prepare(definition, request);
  const { bag, bucketSeconds, active } = p;
  const driver = p.driver;
  const metricParam = bag.bind(driver.metricVersionId);
  const indexes = mappedDimensionIndexes(driver, active);
  const labelParams = indexes.map((i) => `{${bag.bind(driver.mappings[active[i]!]!)}:String}`);
  const predicates = inputPredicates(bag, driver, request);
  const sql =
    `SELECT formatDateTime(output_bucket, '%Y-%m-%dT%H:%i:%SZ', 'UTC') AS bucket, join_key FROM (\n` +
    `  SELECT ${outputBucketSql(bucketSeconds)} AS output_bucket, ${joinKeySqlFromLabels(labelParams)} AS join_key\n` +
    `  FROM metrics\n` +
    `  PREWHERE tenant_id = {${p.tenantParam}:String} AND metric_id = {${metricParam}:UUID}\n` +
    `  WHERE ${timeRangeSql(p)}` +
    (predicates.length > 0 ? `\n    AND ${predicates.join("\n    AND ")}` : "") +
    `\n  GROUP BY output_bucket, join_key\n` +
    `)\nORDER BY bucket ASC, join_key ASC\nFORMAT JSONEachRow`;
  return { sql, parameters: bag.snapshot().values, arrayParameters: bag.snapshot().arrays, bucketSeconds, physicalScans: 1 };
}

/** Baseline physical rows a single unexpanded scan of every pinned source reads. */
export function buildBaselineReadRowsQuery(
  definition: DerivedDefinition,
  request: DerivedQueryRequest,
): CompiledQuery {
  const p = prepare(definition, request);
  const { bag } = p;
  // The baseline is what ONE unexpanded scan of the distinct pinned versions
  // reads, so a reused base metric contributes its rows once.
  const metricParams = [...new Set(definition.inputs.map((i) => i.metricVersionId))].map(
    (id) => `{${bag.bind(id)}:UUID}`,
  );
  const sql =
    `SELECT count() AS baseline_rows\n` +
    `FROM metrics\n` +
    `PREWHERE tenant_id = {${p.tenantParam}:String} AND metric_id IN (${metricParams.join(", ")})\n` +
    `WHERE ${timeRangeSql(p)}\n` +
    `FORMAT JSONEachRow`;
  return { sql, parameters: bag.snapshot().values, arrayParameters: bag.snapshot().arrays, bucketSeconds: p.bucketSeconds, physicalScans: 1 };
}

// ---------------------------------------------------------------------------
// Response serialization (Approach 1.3 generic envelope)
// ---------------------------------------------------------------------------

export type DerivedResultRow = {
  readonly bucket: string;
  readonly labels: Record<string, string>;
  readonly value: number;
};

export type Measurement =
  | { readonly kind: "derived" }
  | { readonly kind: "aggregate"; readonly aggregation: string }
  | { readonly kind: "percentile"; readonly level: number };

export type QuerySeriesEnvelope = {
  readonly sourceVersionId: string;
  readonly version: number;
  readonly measurement: Measurement;
  readonly labels: Record<string, string>;
  readonly points: { readonly bucket: string; readonly value: number }[];
};

export type QueryResponseEnvelope = {
  readonly apiVersion: "v1";
  readonly source: {
    readonly namespaceId: string;
    readonly kind: "metric" | "derived_metric";
    readonly definitionId: string;
  };
  readonly from: string;
  readonly to: string;
  readonly series: QuerySeriesEnvelope[];
};

export function serializeDerivedResponse(
  definition: DerivedDefinition,
  request: DerivedQueryRequest,
  rows: readonly DerivedResultRow[],
): QueryResponseEnvelope {
  if (rows.length > request.pointLimit) {
    throw new DerivedQueryRejection("point_limit", "result exceeds the requested point limit");
  }
  const byKey = new Map<string, QuerySeriesEnvelope>();
  let points = 0;
  for (const row of rows) {
    if (!Number.isFinite(row.value)) {
      throw new DerivedQueryRejection("non_finite", "upstream returned a non-finite value");
    }
    const labelKey = encodeJoinKey(
      Object.keys(row.labels)
        .sort()
        .flatMap((k) => [k, row.labels[k]!]),
    );
    let series = byKey.get(labelKey);
    if (series === undefined) {
      if (byKey.size >= request.seriesLimit) {
        throw new DerivedQueryRejection("series_limit", "result exceeds the requested series limit");
      }
      const sortedLabels: Record<string, string> = {};
      for (const k of Object.keys(row.labels).sort()) sortedLabels[k] = row.labels[k]!;
      series = {
        sourceVersionId: definition.derivedVersionId,
        version: definition.version,
        measurement: { kind: "derived" },
        labels: sortedLabels,
        points: [],
      };
      byKey.set(labelKey, series);
    }
    points += 1;
    if (points > request.pointLimit) {
      throw new DerivedQueryRejection("point_limit", "result exceeds the requested point limit");
    }
    series.points.push({ bucket: row.bucket, value: row.value });
  }
  return {
    apiVersion: "v1",
    source: { namespaceId: definition.namespaceId, kind: "derived_metric", definitionId: definition.definitionId },
    from: request.from,
    to: request.to,
    series: [...byKey.values()].sort((a, b) =>
      JSON.stringify(a.labels) < JSON.stringify(b.labels) ? -1 : 1,
    ),
  };
}

export function responseByteLength(envelope: QueryResponseEnvelope): number {
  return Buffer.byteLength(JSON.stringify(envelope), "utf8");
}

export function responsePointCount(envelope: QueryResponseEnvelope): number {
  return envelope.series.reduce((acc, s) => acc + s.points.length, 0);
}

// ---------------------------------------------------------------------------
// Selection rule (Approach 3.4)
// ---------------------------------------------------------------------------

export type CellRecord = {
  readonly harness: "rust" | "typescript";
  readonly candidate: CandidateName;
  readonly inputCount: number;
  readonly cell: string;
  readonly wallMsP50: number;
  readonly wallMsP95: number;
  readonly wallMsWorst: number;
  readonly queryDurationMs: number;
  readonly serverCpuMicroseconds: number;
  readonly peakMemoryBytes: number;
  readonly readRows: number;
  readonly baselineReadRows: number;
  readonly readBytes: number;
  readonly inputRows: number;
  readonly driverRows: number;
  readonly finalRows: number;
  readonly responseRows: number;
  readonly responseBytes: number;
  readonly responsePoints: number;
  readonly failures: number;
  readonly resultHash: string;
  /** Present when the cell could not execute at all. */
  readonly rejection?: string;
};

export const REQUIRED_INPUT_COUNTS: readonly number[] = [2, 4, 8];

export type CandidateVerdict = {
  readonly candidate: CandidateName;
  readonly complete: boolean;
  readonly rejected: boolean;
  readonly reasons: string[];
  readonly memoryScore: number;
  readonly latencyScore: number;
};

export type SelectionOutcome = {
  readonly winner: CandidateName | null;
  readonly verdicts: CandidateVerdict[];
};

function hardRejections(record: CellRecord): string[] {
  const reasons: string[] = [];
  if (record.rejection) reasons.push(`${record.cell}: ${record.rejection}`);
  if (record.failures > 0) reasons.push(`${record.cell}: ${record.failures} failed request(s)`);
  if (record.wallMsP95 >= 10_000) {
    reasons.push(`${record.cell}: p95 ${record.wallMsP95} ms at or above the 10,000 ms boundary`);
  }
  if (record.wallMsWorst >= 10_000) {
    reasons.push(`${record.cell}: worst ${record.wallMsWorst} ms at or above the 10,000 ms boundary`);
  }
  if (record.peakMemoryBytes > CLICKHOUSE_MAX_MEMORY_BYTES) {
    reasons.push(
      `${record.cell}: peak memory ${record.peakMemoryBytes} bytes above ${CLICKHOUSE_MAX_MEMORY_BYTES}`,
    );
  }
  if (record.responsePoints > MAX_QUERY_POINTS) {
    reasons.push(`${record.cell}: ${record.responsePoints} serialized points above ${MAX_QUERY_POINTS}`);
  }
  if (record.responseBytes > MAX_RESPONSE_BYTES) {
    reasons.push(`${record.cell}: ${record.responseBytes} response bytes above ${MAX_RESPONSE_BYTES}`);
  }
  if (record.finalRows > record.driverRows) {
    reasons.push(
      `${record.cell}: ${record.finalRows} final rows exceed ${record.driverRows} driver rows (row multiplication)`,
    );
  }
  return reasons;
}

function worseByMoreThan(a: number, b: number, fraction: number): boolean {
  if (b === 0) return a > 0;
  return (a - b) / b > fraction;
}

export function selectCandidate(records: readonly CellRecord[]): SelectionOutcome {
  const candidates: CandidateName[] = ["per-input-subqueries", "shared-scan"];
  const byCandidate = new Map<CandidateName, CellRecord[]>(
    candidates.map((c) => [c, records.filter((r) => r.candidate === c)]),
  );

  // Correctness first: wherever both candidates ran the same cell their result
  // hashes must be identical, or neither measurement means anything.
  const mismatches: string[] = [];
  for (const record of byCandidate.get("per-input-subqueries") ?? []) {
    if (record.rejection) continue;
    const twin = (byCandidate.get("shared-scan") ?? []).find(
      (r) =>
        r.harness === record.harness && r.inputCount === record.inputCount && r.cell === record.cell,
    );
    if (twin && !twin.rejection && twin.resultHash !== record.resultHash) {
      mismatches.push(`${record.harness}/${record.inputCount}/${record.cell}: result hash mismatch`);
    }
  }

  const verdicts: CandidateVerdict[] = candidates.map((candidate) => {
    const cells = byCandidate.get(candidate) ?? [];
    const reasons: string[] = [...mismatches];
    for (const record of cells) reasons.push(...hardRejections(record));

    const covered = new Set(cells.filter((c) => !c.rejection).map((c) => c.inputCount));
    const complete = REQUIRED_INPUT_COUNTS.every((n) => covered.has(n));
    if (!complete) {
      reasons.push(
        `incomplete matrix: missing input counts ${REQUIRED_INPUT_COUNTS.filter((n) => !covered.has(n)).join(", ")}`,
      );
    }

    if (candidate === "shared-scan") {
      for (const record of cells) {
        if (record.rejection) continue;
        if (record.baselineReadRows > 0 && record.readRows > record.baselineReadRows * 1.1) {
          reasons.push(
            `${record.cell}: ${record.readRows} read rows exceed 110% of the ${record.baselineReadRows}-row single-scan baseline`,
          );
        }
        const twin = (byCandidate.get("per-input-subqueries") ?? []).find(
          (r) =>
            r.harness === record.harness &&
            r.inputCount === record.inputCount &&
            r.cell === record.cell &&
            !r.rejection,
        );
        if (!twin) continue;
        if (worseByMoreThan(record.wallMsP95, twin.wallMsP95, 0.1)) {
          reasons.push(`${record.cell}: p95 more than 10% worse than per-input subqueries`);
        }
        if (worseByMoreThan(record.peakMemoryBytes, twin.peakMemoryBytes, 0.1)) {
          reasons.push(`${record.cell}: peak memory more than 10% worse than per-input subqueries`);
        }
      }
    }

    const usable = cells.filter((c) => !c.rejection);
    const memoryScore = usable.reduce(
      (acc, c) => Math.max(acc, c.peakMemoryBytes / CLICKHOUSE_MAX_MEMORY_BYTES),
      0,
    );
    const latencyScore = usable.reduce((acc, c) => Math.max(acc, c.wallMsP95 / 10_000), 0);

    return {
      candidate,
      complete,
      rejected: reasons.length > 0,
      reasons,
      memoryScore,
      latencyScore,
    };
  });

  const survivors = verdicts.filter((v) => !v.rejected && v.complete);
  if (survivors.length === 0) return { winner: null, verdicts };
  if (survivors.length === 1) return { winner: survivors[0]!.candidate, verdicts };

  const [a, b] = survivors as [CandidateVerdict, CandidateVerdict];
  const tied = (x: number, y: number): boolean => Math.abs(x - y) / Math.max(x, y, 1e-12) < 0.01;
  if (!tied(a.memoryScore, b.memoryScore)) {
    return { winner: a.memoryScore < b.memoryScore ? a.candidate : b.candidate, verdicts };
  }
  if (!tied(a.latencyScore, b.latencyScore)) {
    return { winner: a.latencyScore < b.latencyScore ? a.candidate : b.candidate, verdicts };
  }
  return { winner: "per-input-subqueries", verdicts };
}
