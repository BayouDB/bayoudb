import type { AnalysisOperation } from "../query/analysis-contract";
export type TaggedScalar =
  | { type: "string"; value: string }
  /** Canonical, non-exponent decimal string; never a JavaScript number. */
  | { type: "number"; value: string }
  | { type: "boolean"; value: boolean }
  | { type: "null" };

/**
 * A selector is either a **match** (the path holds one exact tagged scalar) or
 * a **key** (the path holds any scalar and contributes to the sample key
 * tuple). A key selector carries no `expected` property at all; `{"type":
 * "null"}` is a match on exact JSON null and is a different thing.
 */
export type DescriptorSelector = {
  path: string;
  expected?: TaggedScalar;
};

export function isKeySelector(selector: DescriptorSelector): boolean {
  return selector.expected === undefined;
}

/**
 * Values a `(definition, descriptor)` association accepts at one of that
 * descriptor's **key** paths. Binding a match selector is invalid: its value is
 * already pinned, so a binding could only agree redundantly or contradict and
 * silently schedule nothing.
 */
export type KeyBindingEntry = {
  path: string;
  values: TaggedScalar[];
};

/**
 * One scheduling association. `keyBinding` absent means *every* value on that
 * descriptor's index — the right default for an all-match descriptor, which has
 * no key paths to bind. Absence is the encoding, never `null`: the column is
 * SQL NULL and the snapshot omits the property entirely.
 */
export type DefinitionDescriptor = {
  descriptorId: string;
  keyBinding?: KeyBindingEntry[];
};

/**
 * Cap on a single association's binding cross product, so a binding cannot make
 * engine index construction unbounded. Mirrors `MAX_BINDING_COMBINATIONS` in
 * `bayou-core`; the two must agree or the control plane will accept a binding
 * the engine then refuses to install.
 */
export const MAX_BINDING_COMBINATIONS = 1024;

export type LabelDeclaration = {
  name: string;
  path: string;
};

/** The event root or one root-relative array that produces extraction rows. */
export type RowSource =
  | { kind: "event" }
  | { kind: "array"; expression: string };

/** Base extraction labels retain whether their path is read from the event or item. */
export type ScopedLabelDeclaration = LabelDeclaration & {
  source: "event" | "item";
};

export type TimestampEncoding = "epochSeconds" | "epochMillis" | "iso8601";
export type TimestampFailurePolicy = "wallClockFallback" | "rejectOutput";

export type TimestampSource =
  | { kind: "wallClock" }
  | {
      kind: "field";
      path: string;
      encoding: TimestampEncoding;
      onFailure: TimestampFailurePolicy;
    };

/**
 * Scalar aggregates a derived input may configure over one pinned base metric
 * version. `percentile` is the only one that carries a level, and it is stored
 * in its own column rather than inside this union so a row CHECK can prove the
 * pairing.
 */
export type DerivedAggregation =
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
  | "percentile";

export const DERIVED_SCALAR_AGGREGATIONS = [
  "count",
  "min",
  "max",
  "sum",
  "avg",
  "first",
  "last",
  "variance",
  "stddev",
  "approx_distinct",
] as const;

/** How one input's absence at a driver row is resolved (spec §6.7). */
export type DerivedMissingPolicy = "omit" | "zero";

/**
 * A canonical output dimension of a published derived version. `name` is the
 * public label a query groups and filters by; `driverSourceLabelName` is the
 * driver input's own label that supplies its values.
 */
export type DerivedOutputDimension = {
  id: string;
  name: string;
  driverSourceLabelName: string;
};

/**
 * Formula nodes reference **slots**, not aliases. A slot is the stable
 * identifier of an input inside its version, so removing or reordering a draft
 * input never silently re-points an existing reference at another input.
 */
export type DerivedFormulaNode =
  | { kind: "input"; slot: number }
  | { kind: "constant"; value: number }
  | { kind: "binary"; op: "+" | "-" | "*" | "/"; left: DerivedFormulaNode; right: DerivedFormulaNode }
  | { kind: "negate"; operand: DerivedFormulaNode };

/** A stored, owner-only label predicate applied to one input before rollup. */
export type DerivedStoredFilter = {
  label: string;
  op: "in" | "not_in" | "not_like";
  values: string[];
};

/**
 * One input's alignment for one canonical dimension. A dimension with **no**
 * persisted mapping is a broadcast for that input: the deliberate confirmation
 * an operator gives while drafting is not retained, because a published version
 * is by construction complete.
 */
export type DerivedLabelMapping = {
  outputDimensionId: string;
  sourceLabelName: string;
};

/** One input is legal: the sole input is the driver and needs no join. */
export const MIN_DERIVED_INPUTS = 1;
export const MAX_DERIVED_INPUTS = 8;
/** Slots are stable identifiers in this range, never array indexes. */
export const MAX_DERIVED_SLOT = MAX_DERIVED_INPUTS - 1;
export const MAX_DERIVED_DIMENSIONS = 32;
export const MAX_DERIVED_FORMULA_NODES = 64;

/** Named query-time analysis result. Source slots always refer to pinned base inputs. */
export type DerivedCalculation = {
  slot: number;
  alias: string;
  operation: AnalysisOperation;
  inputSlots: number[];
  /** Required for range-valued trend/correlation, whose samples remain bucketed. */
  bucketSeconds?: number;
};
export const MAX_DERIVED_CALCULATIONS = 8;
