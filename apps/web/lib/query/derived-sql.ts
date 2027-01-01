/**
 * The one bounded ClickHouse statement a derived metric compiles to.
 *
 * This is the *measured winner* of the specs/derived-metrics.md §16 proof gate
 * (`scripts/derived-query-proof.ts`, candidate "per-input subqueries"), ported
 * rather than promoted: the proof harness interpolates numeric constants and
 * dimension names as SQL text and addresses inputs by array position, neither
 * of which is safe in production. Every semantic invariant it measured is
 * preserved exactly:
 *
 *   - one scalar-merging aggregate CTE per pinned input, one `metrics` scan
 *     each, filtered and aggregated *before* any join (`query-join-filter-before`);
 *   - the driver CTE is the final row set, so a join can add columns but never
 *     rows — right-hand keys are unique by construction;
 *   - a regular nullable `LEFT JOIN` on the epoch-aligned bucket plus the
 *     canonical dimensions the input maps, or on the bucket alone for a full
 *     broadcaster. Not `ANY`, and no forced algorithm: `query-join-use-any`
 *     and `query-join-choose-algorithm` both require new measurement, and the
 *     measured joins were never the bottleneck;
 *   - labels an input does not map are rolled up by its own GROUP BY before
 *     the join, so alignment never multiplies rows;
 *   - stored and request filters apply only to an input that owns the label;
 *   - half-open `[from, to)` bounds, and `excludeInProgress` applied once to
 *     the coarsened derived output bucket;
 *   - `/ nullIf(denominator, 0)`, so a zero denominator is NULL and never
 *     Infinity, NaN, or a fabricated zero.
 *
 * Inputs are addressed through a slot-keyed map, never `inputs[slot]`: a draft
 * that survived edits has sparse, reordered slots, and array position would
 * silently point the driver or a formula reference at the wrong input.
 * Optional ranking evaluates a scoring core plus the chart core. Sampling
 * evaluates its selected input twice to discover run budgets before LTTB.
 * Arithmetic-only previews and unranked, unsampled requests retain one scan
 * per input. Analyses add source scans for values and completeness guards.
 */

import { validateOffset, shiftedTimestamp } from "./offset";
import type { ClickHouseParameter } from "../clickhouse/client";
import type { ResolvedDerivedInput, ResolvedDerivedMetricVersion } from "../db/derived";
import type { DerivedAggregation, DerivedFormulaNode } from "../db/metadata-types";
import { buildDerivedCalculation } from "./derived-calculations";
import { formulaSlots, minimumBucketSeconds } from "../derived/formula";
import { validationError } from "../errors/application-error";
import type { LabelFilter, QueryTimeMode } from "./contract";
import { MAX_QUERY_RANGE_MS } from "./contract";
import { rankingSql, type SeriesRanking } from "./ranking";
import { samplingSql, type Downsample } from "./sampling";

export type DerivedQueryExecutionRequest = {
  ranking?: SeriesRanking;
  downsample?: Downsample;
  /** Proven in Postgres before any SQL is built; never a predicate in the SQL. */
  namespaceId: string;
  definitionId: string;
  version: { mode: "current" } | { mode: "number"; number: number };
  from: string;
  to: string;
  timeMode?: QueryTimeMode;
  offsetSeconds?: number;
  bucketSeconds?: number;
  groupBy: string[];
  filters: LabelFilter[];
  seriesLimit: number;
  pointLimit: number;
  excludeInProgress: boolean;
};

export type BuiltDerivedQuery = {
  sql: string;
  parameters: Readonly<Record<string, ClickHouseParameter>>;
  bucketSeconds?: number;
  /** Logical source scan references, including ranking and sampling expansion. */
  physicalScans: number;
};


const PERCENTILE_RELATIVE_ACCURACY = 0.01;

/**
 * Allowlisted merge expressions. Whole fragments, rendered by trusted code —
 * never assembled from request text. `uniqCombinedMerge(14)`'s precision must
 * match `migrations/clickhouse/0015_swap_str_uniq_to_uniq_combined.sql`.
 */
const SCALAR_AGGREGATE_SQL: Record<Exclude<DerivedAggregation, "percentile">, string> = {
  count: "countMerge(num_count)",
  min: "minMerge(num_min)",
  max: "maxMerge(num_max)",
  sum: "sumMerge(num_sum)",
  avg: "avgMerge(num_avg)",
  first: "argMinMerge(num_first)",
  last: "argMaxMerge(num_last)",
  variance: "varPopMerge(num_var)",
  stddev: "sqrt(varPopMerge(num_var))",
  approx_distinct: "uniqCombinedMerge(14)(str_uniq)",
};

const BINARY_SQL: Record<"+" | "-" | "*", string> = { "+": "+", "-": "-", "*": "*" };

/**
 * Typed, positionally-named bindings. Names are generated (`p0`, `p1`, …), so
 * no request value can ever reach the statement text — only its placeholder.
 */
class ParameterBag {
  private readonly values: Record<string, ClickHouseParameter> = {};
  private next = 0;

  bind(type: string, value: string): string {
    const name = `p${this.next}`;
    this.next += 1;
    this.values[name] = { type, value };
    return `{${name}:${type}}`;
  }

  /**
   * An array parameter travels as a fully-formatted array literal with its own
   * escaping baked in, exactly as `arrayParameter` does in `sql.ts`; the client
   * deliberately does not re-escape a value whose type starts with `Array(`.
   */
  bindStringArray(values: readonly string[]): string {
    const literal = `[${values.map((value) => `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`).join(",")}]`;
    return this.bind("Array(String)", literal);
  }

  snapshot(): Readonly<Record<string, ClickHouseParameter>> {
    return { ...this.values };
  }
}

function labelPredicate(bag: ParameterBag, sourceLabel: string, filter: LabelFilter): string {
  const label = bag.bind("String", sourceLabel);
  const list = bag.bindStringArray(filter.values);
  switch (filter.op) {
    case "in":
      return `(mapContains(labels, ${label}) AND has(${list}, labels[${label}]))`;
    case "not_in":
      return `(NOT mapContains(labels, ${label}) OR NOT has(${list}, labels[${label}]))`;
    case "not_like":
      return `(NOT mapContains(labels, ${label}) OR NOT arrayExists((p) -> labels[${label}] LIKE p, ${list}))`;
  }
}

function aggregateSql(input: ResolvedDerivedInput): string {
  if (input.aggregation !== "percentile") return SCALAR_AGGREGATE_SQL[input.aggregation];
  const level = input.percentileLevel;
  if (level === null || !Number.isFinite(level) || level <= 0 || level >= 1) {
    throw validationError({ inputs: [`slot ${input.slot} has an unusable percentile level`] });
  }
  // The relative accuracy must match the accuracy the state was built at; a
  // mismatch is silently accepted by the server, so it is a constant here and
  // never derived from stored data.
  return `arrayElement(quantilesDDMerge(${PERCENTILE_RELATIVE_ACCURACY}, ${level})(num_quantiles), 1)`;
}

export function resolveDerivedBucketSeconds(
  version: ResolvedDerivedMetricVersion,
  requested: number | undefined,
): number {
  const granularities = version.inputs.map((input) => input.granularitySeconds);
  if (granularities.some((seconds) => !Number.isSafeInteger(seconds) || seconds <= 0)) {
    throw validationError({ inputs: ["a pinned source has no usable stored granularity"] });
  }
  const minimum = minimumBucketSeconds(granularities);
  if (!Number.isSafeInteger(minimum) || minimum * 1000 > MAX_QUERY_RANGE_MS) {
    throw validationError({
      bucketSeconds: [`the combined minimum bucket of ${minimum}s exceeds the maximum query range`],
    });
  }
  if (requested === undefined) return minimum;
  if (requested < minimum) {
    throw validationError({ bucketSeconds: [`must be at least the ${minimum}s minimum equation granularity`] });
  }
  if (requested % minimum !== 0) {
    throw validationError({ bucketSeconds: [`must be an exact multiple of the ${minimum}s minimum equation granularity`] });
  }
  return requested;
}

/**
 * Compile the formula against per-slot value expressions. A `zero` missing
 * policy collapses an unmatched (NULL) input to 0 here — after the join, where
 * "absent" is still distinguishable, which is the whole reason the derived
 * budget turns on `join_use_nulls`.
 */
function compileFormula(
  node: DerivedFormulaNode,
  bag: ParameterBag,
  valueRef: (slot: number) => string,
): string {
  switch (node.kind) {
    case "input":
      return valueRef(node.slot);
    case "constant":
      // Bound, not interpolated. The proof harness inlines this literal; a
      // production builder that did the same would put a stored number into
      // statement text for no benefit.
      return `CAST(${bag.bind("Float64", String(node.value))}, 'Float64')`;
    case "negate":
      return `(-(${compileFormula(node.operand, bag, valueRef)}))`;
    case "binary": {
      const left = compileFormula(node.left, bag, valueRef);
      const right = compileFormula(node.right, bag, valueRef);
      if (node.op === "/") return `((${left}) / nullIf((${right}), 0))`;
      return `((${left}) ${BINARY_SQL[node.op]} (${right}))`;
    }
  }
}

/**
 * What the statement projects.
 *
 * - `result` — the published contract: one finite `value` per row.
 * - `preview` — `result` plus every raw input value and the missing-input flag,
 *   retaining rows whose value is NULL because the omission is the answer.
 * - `alignment_preview` — the same CTEs, filters, bucket alignment, driver row
 *   set, and nullable joins, but *only* bucket, labels, and the raw input
 *   values. The formula is not compiled at all, which is what lets an operator
 *   check their alignment before they have written one.
 */
export type DerivedQueryProjection = "result" | "preview" | "alignment_preview";

function derivedCore(
  version: ResolvedDerivedMetricVersion,
  request: DerivedQueryExecutionRequest,
  projection: DerivedQueryProjection = "result",
  tenantId: string,
  rankingBucketSeconds?: number,
): BuiltDerivedQuery {
  // Slot-keyed, never positional: a draft that survived edits has sparse and
  // reordered slots, and array position would address the wrong input.
  const bySlot = new Map(version.inputs.map((input) => [input.slot, input]));
  const driver = bySlot.get(version.driverSlot);
  if (!driver) throw new Error(`equation version ${version.sourceVersionId} has no driver input`);

  const range = request.timeMode === "range";
  const bucketSeconds = range ? undefined : resolveDerivedBucketSeconds(version, request.bucketSeconds);
  const bag = new ParameterBag();
  const tenant = bag.bind("String", tenantId);
  // ClickHouse's DateTime64 parameter parser rejects the ISO `T`/`Z` form.
  const from = bag.bind("DateTime64(3, 'UTC')", request.from.replace("T", " ").replace(/Z$/, ""));
  const to = bag.bind("DateTime64(3, 'UTC')", request.to.replace("T", " ").replace(/Z$/, ""));
  const timeRange = `bucket_ts >= ${from} AND bucket_ts < ${to}`;
  // Every duration bucket shares the Unix epoch as its alignment origin, so no
  // query range can shift one input's windows relative to another's.
  const outputBucket = range ? from : `toStartOfInterval(bucket_ts, INTERVAL ${bucketSeconds} SECOND, 'UTC')`;

  const requestedNames = new Set(request.groupBy);
  const active = version.outputDimensions.filter((dimension) => requestedNames.has(dimension.name));
  const filterByDimensionId = new Map<string, LabelFilter[]>();
  for (const filter of request.filters) {
    const dimension = version.outputDimensions.find((candidate) => candidate.name === filter.label);
    if (!dimension) throw validationError({ filters: [`${filter.label} is not a dimension of this equation`] });
    filterByDimensionId.set(dimension.id, [...(filterByDimensionId.get(dimension.id) ?? []), filter]);
  }
  for (const name of request.groupBy) {
    if (!version.outputDimensions.some((dimension) => dimension.name === name)) {
      throw validationError({ groupBy: [`${name} is not a dimension of this equation`] });
    }
  }

  /** Active dimension positions this input maps, in canonical order. */
  const mappedPositions = (input: ResolvedDerivedInput): number[] => {
    const positions: number[] = [];
    active.forEach((dimension, position) => {
      if (input.labelMappings.some((mapping) => mapping.outputDimensionId === dimension.id)) positions.push(position);
    });
    return positions;
  };
  const sourceLabelFor = (input: ResolvedDerivedInput, dimensionId: string): string | undefined =>
    input.labelMappings.find((mapping) => mapping.outputDimensionId === dimensionId)?.sourceLabelName;

  const slots = [...bySlot.keys()].sort((a, b) => a - b);
  const ctes = slots.map((slot) => {
    const input = bySlot.get(slot)!;
    const offset = (request.offsetSeconds ?? 0) + (input.offsetSeconds ?? 0);
    validateOffset(offset, input.granularitySeconds, request.from);
    const shiftedFrom = offset ? bag.bind("DateTime64(3, 'UTC')", shiftedTimestamp(request.from, offset).replace("T", " ").replace(/Z$/, "")) : from;
    const shiftedTo = offset ? bag.bind("DateTime64(3, 'UTC')", shiftedTimestamp(request.to, offset).replace("T", " ").replace(/Z$/, "")) : to;
    const inputRange = offset ? `bucket_ts >= ${shiftedFrom} AND bucket_ts < ${shiftedTo}` : timeRange;
    const shift = offset ? bag.bind("UInt32", String(offset)) : undefined;
    const inputBucket = !range && shift ? `toStartOfInterval(bucket_ts + toIntervalSecond(${shift}), INTERVAL ${bucketSeconds} SECOND, 'UTC')` : outputBucket;
    const positions = mappedPositions(input);
    const dimensionColumns = positions.map((position) => {
      const label = bag.bind("String", sourceLabelFor(input, active[position]!.id)!);
      return `labels[${label}] AS d_${position}`;
    });
    const predicates = input.filters.map((filter) => labelPredicate(bag, filter.label, filter));
    if (!range && request.excludeInProgress && (request.offsetSeconds || version.inputs.some((candidate) => candidate.offsetSeconds))) {
      predicates.push(`${inputBucket} + INTERVAL ${bucketSeconds} SECOND${shift ? ` - toIntervalSecond(${shift})` : ""} <= now64(3)`);
    }
    if (range && request.excludeInProgress && rankingBucketSeconds) {
      predicates.push(`toStartOfInterval(bucket_ts + INTERVAL ${offset} SECOND, INTERVAL ${rankingBucketSeconds} SECOND, 'UTC') + INTERVAL ${rankingBucketSeconds - offset} SECOND <= now64(3)`);
    } else if (range && request.excludeInProgress) {
      predicates.push(`bucket_ts + INTERVAL ${input.granularitySeconds} SECOND <= now64(3)`);
    }
    for (const dimension of version.outputDimensions) {
      // Only an owner filters: a broadcaster holds no key for this dimension,
      // so filtering it would silently drop its single value instead of
      // narrowing the output.
      const sourceLabel = sourceLabelFor(input, dimension.id);
      if (sourceLabel === undefined) continue;
      for (const filter of filterByDimensionId.get(dimension.id) ?? []) {
        predicates.push(labelPredicate(bag, sourceLabel, filter));
      }
    }
    const metricId = bag.bind("UUID", input.sourceMetricVersionId);
    // `tenant_id`, `metric_id`, and `bucket_ts` stay inside every CTE so the
    // `(tenant_id, metric_id, bucket_ts, label_hash)` order-key prefix is usable.
    // Labels this input does not map are absent from GROUP BY and therefore
    // rolled up here, before any join can multiply them.
    return (
      `input_${slot} AS (\n` +
      `  SELECT\n` +
      `    ${inputBucket} AS output_bucket,\n` +
      (dimensionColumns.length ? `    ${dimensionColumns.join(",\n    ")},\n` : "") +
      `    ${aggregateSql(input)} AS value\n` +
      `  FROM metrics\n` +
      `  PREWHERE tenant_id = ${tenant} AND metric_id = ${metricId}\n` +
      `  WHERE ${inputRange}` +
      (predicates.length ? `\n    AND ${predicates.join("\n    AND ")}` : "") +
      `\n  GROUP BY ${["output_bucket", ...positions.map((position) => `d_${position}`)].join(", ")}\n` +
      // A constant-only grouping may be optimized to an empty-key aggregate.
      // Missing inputs must remain absent, including global count/sum inputs.
      (range ? `  HAVING count() > 0\n` : "") +
      `)`
    );
  });

  const calculationParameters: Record<string, ClickHouseParameter> = {};
  let calculationScans = 0;
  const calculations = projection === "alignment_preview" ? [] : version.calculations ?? [];
  const calculationJoins: string[] = [];
  const calculationGuards: string[] = [];
  for (const c of calculations) {
    const built = buildDerivedCalculation(version, request, c, tenantId, bucketSeconds);
    Object.assign(calculationParameters, built.parameters);
    calculationScans += built.physicalScans;
    const positions = built.dimensions.map(d => active.findIndex(a => a.id === d.id));
    ctes.push(`analysis_${c.slot} AS (${built.sql})`);
    // Global guards cannot be hidden by missing driver rows, NULL arithmetic, or LIMIT.
    calculationGuards.push(`(SELECT throwIf(countIf(complete = 0 OR invalid = 1) > 0, 'Invalid or incomplete analysis source states') FROM analysis_${c.slot}) = 0`);
    ctes.push(`input_${c.slot} AS (SELECT parseDateTime64BestEffort(bucket, 3, 'UTC') AS output_bucket,
      ${positions.map((position, index) => `labels[${bag.bind("String", built.dimensions[index]!.name)}] AS d_${position},`).join(" ")}
      value FROM analysis_${c.slot} WHERE complete = 1 AND invalid = 0)`);
    calculationJoins.push(`LEFT JOIN input_${c.slot} ON driver.output_bucket = input_${c.slot}.output_bucket${positions.map(p => ` AND driver.d_${p} = input_${c.slot}.d_${p}`).join("")}`);
  }
  const joins = slots
    .filter((slot) => slot !== version.driverSlot)
    .map((slot) => {
      const conditions = [
        `driver.output_bucket = input_${slot}.output_bucket`,
        ...mappedPositions(bySlot.get(slot)!).map((position) => `driver.d_${position} = input_${slot}.d_${position}`),
      ];
      return `LEFT JOIN input_${slot} ON ${conditions.join(" AND ")}`;
    });

  joins.push(...calculationJoins);
  const rawValue = (slot: number) => (slot === version.driverSlot ? "driver.value" : `input_${slot}.value`);
  const valueRef = (slot: number): string => {
    if (slot === version.driverSlot) return "driver.value";
    if (calculations.some(c => c.slot === slot)) return `input_${slot}.value`;
    const input = bySlot.get(slot);
    if (!input) throw validationError({ formulaAst: [`references slot ${slot}, which this version does not configure`] });
    return input.missingPolicy === "zero" ? `ifNull(input_${slot}.value, 0)` : `input_${slot}.value`;
  };

  const driverPositions = mappedPositions(driver);
  const labelPairs = driverPositions.map((position) => `${bag.bind("String", active[position]!.name)}, driver.d_${position}`);
  const labelsColumn = labelPairs.length ? `map(${labelPairs.join(", ")})` : "map()";
  // Compiled lazily: `alignment_preview` exists precisely so an operator can
  // check their alignment before a formula exists, so touching the AST here
  // would defeat the whole projection.
  const value = () => compileFormula(version.formulaAst, bag, valueRef);
  const inProgress = request.excludeInProgress && !range && !request.offsetSeconds && !version.inputs.some((input) => input.offsetSeconds)
    ? ` AND driver.output_bucket + INTERVAL ${bucketSeconds} SECOND <= now64(3)`
    : "";
  const resultSlots = [...slots, ...calculations.map(c => c.slot)];
  const directlyUsed = new Set(projection === "preview" ? formulaSlots(version.formulaAst) : []);
  const rawInputColumns = resultSlots.map((slot) => `  toNullable(${rawValue(slot)}) AS input_${slot}_value`);

  const projectionColumns =
    projection === "result"
      ? `  ${value()} AS value`
      : projection === "alignment_preview"
        ? // Alignment answers "did these inputs line up?", which is a question
          // about the join and nothing else. No formula is compiled, so a
          // draft with no usable expression still produces real rows.
          rawInputColumns.join(",\n")
        : // Calculation preview keeps every driver row and every raw input
          // value nullable, so the authoring UI can explain matched, broadcast,
          // missing, and divide-by-zero outcomes without joining or
          // calculating in Node.
          [
            ...rawInputColumns,
            `  ${value()} AS value`,
            `  ${resultSlots
              .filter((slot) => slot !== version.driverSlot && directlyUsed.has(slot) && (slot >= 8 || bySlot.get(slot)!.missingPolicy === "omit"))
              .map((slot) => `input_${slot}.value IS NULL`)
              .join(" OR ") || "0"} AS missing_input`,
          ].join(",\n");

  const core =
    `WITH\n${ctes.join(",\n")}\n` +
    `SELECT\n` +
    `  formatDateTime(driver.output_bucket, '${range ? "%Y-%m-%dT%H:%i:%S.%fZ" : "%Y-%m-%dT%H:%i:%SZ"}', 'UTC') AS bucket,\n` +
    `  ${labelsColumn} AS labels,\n` +
    `${projectionColumns}\n` +
    `FROM input_${version.driverSlot} AS driver\n` +
    (joins.length ? `${joins.join("\n")}\n` : "") +
    // `result` emits only finite, non-null rows; `preview` retains a driver row
    // whatever the formula produced, because the omission itself is the answer.
    `WHERE ${projection === "result" ? "isFinite(value)" : "1"}${inProgress}${calculationGuards.length ? ` AND ${calculationGuards.join(" AND ")}` : ""}`;
  return { sql: core, parameters: { ...bag.snapshot(), ...calculationParameters }, bucketSeconds, physicalScans: version.inputs.length + calculationScans * 2 };
}

// A direct projection retains its input's numeric domain. Even simple
// arithmetic (e.g. count / 2) can legitimately return a fraction.
export function projectsCount(version: ResolvedDerivedMetricVersion): boolean {
  const root = version.formulaAst;
  if (root.kind !== "input") return false;
  const aggregate = version.inputs.find(input => input.slot === root.slot)?.aggregation;
  if (aggregate === "count" || aggregate === "approx_distinct") return true;
  const operation = version.calculations?.find(c => c.slot === root.slot)?.operation;
  return operation?.kind === "set" && ["union", "intersection", "difference"].includes(operation.output);
}

export function buildDerivedQuery(
  version: ResolvedDerivedMetricVersion,
  request: DerivedQueryExecutionRequest,
  projection: DerivedQueryProjection = "result",
  tenantId: string,
): BuiltDerivedQuery {
  const built = derivedCore(version, request, projection, tenantId);
  const range = request.timeMode === "range";
  let core = built.sql;
  let parameters = built.parameters;
  let physicalScans = built.physicalScans;
  if (request.ranking && projection === "result") {
    let scores = core;
    if (request.ranking.by === "range" && !range) {
      const ranked = derivedCore(version, { ...request, timeMode: "range" }, projection, tenantId, built.bucketSeconds);
      // Range compilation binds different expressions: give its parameters an
      // independent namespace rather than accidentally reusing chart bindings.
      scores = ranked.sql.replace(/\{p(\d+):/g, "{ranking_p$1:");
      parameters = { ...parameters, ...Object.fromEntries(Object.entries(ranked.parameters).map(([key, value]) => [`ranking_${key}`, value])) };
    }
    core = rankingSql(core, scores, request.ranking, { labels: "labels", value: "value" });
    physicalScans *= 2;
  }
  if (request.downsample && !range && projection === "result") {
    return { sql: samplingSql(`SELECT '' AS identity, labels, toUInt8(0) AS measurement_index,
      toUnixTimestamp(parseDateTimeBestEffort(bucket, 'UTC')) AS ts, value FROM (${core})`, request, built.bucketSeconds!, projectsCount(version)),
      parameters, bucketSeconds: built.bucketSeconds, physicalScans: physicalScans * 2 };
  }
  return { sql: core + `\nORDER BY bucket ASC, labels ASC\nLIMIT ${request.pointLimit + 1}\nFORMAT JSONEachRow`,
    parameters, bucketSeconds: built.bucketSeconds, physicalScans };
}
