import type { TimestampSource } from "./metadata-types";

/**
 * The four database columns that together persist one timestamp policy.
 *
 * All four null is a *metric* row inheriting its descriptor's default. A
 * descriptor row is never all-null: its check constraint requires a source.
 * There is exactly one nullable carrier so no reader has to reconcile a
 * parallel "inherit" flag with a materialized value.
 */
export type TimestampColumns = {
  timestampSource: "wall_clock" | "field" | null;
  timestampPath: string | null;
  timestampEncoding: "epoch_seconds" | "epoch_millis" | "iso8601" | null;
  timestampFailurePolicy: "wall_clock_fallback" | "reject_output" | null;
};

const ENCODING_TO_COLUMN = {
  epochSeconds: "epoch_seconds",
  epochMillis: "epoch_millis",
  iso8601: "iso8601",
} as const;

const ENCODING_FROM_COLUMN = {
  epoch_seconds: "epochSeconds",
  epoch_millis: "epochMillis",
  iso8601: "iso8601",
} as const;

const FAILURE_TO_COLUMN = {
  wallClockFallback: "wall_clock_fallback",
  rejectOutput: "reject_output",
} as const;

const FAILURE_FROM_COLUMN = {
  wall_clock_fallback: "wallClockFallback",
  reject_output: "rejectOutput",
} as const;

/** Domain policy (or `null` for inherit) as the four persisted columns. */
export function timestampColumns(source: TimestampSource | null): TimestampColumns {
  if (source === null) {
    return {
      timestampSource: null,
      timestampPath: null,
      timestampEncoding: null,
      timestampFailurePolicy: null,
    };
  }
  if (source.kind === "wallClock") {
    return {
      timestampSource: "wall_clock",
      timestampPath: null,
      timestampEncoding: null,
      timestampFailurePolicy: null,
    };
  }
  return {
    timestampSource: "field",
    timestampPath: source.path,
    timestampEncoding: ENCODING_TO_COLUMN[source.encoding],
    timestampFailurePolicy: FAILURE_TO_COLUMN[source.onFailure],
  };
}

/**
 * The four persisted columns as one domain policy, or `null` when the row
 * inherits. `context` names the row in the thrown message: a half-populated
 * timestamp configuration is a database invariant break, not a user error, and
 * an unlabeled throw is unactionable.
 */
export function timestampSourceFromColumns(
  row: TimestampColumns,
  context: string,
): TimestampSource | null {
  if (row.timestampSource === null) {
    if (row.timestampPath !== null || row.timestampEncoding !== null || row.timestampFailurePolicy !== null) {
      throw new Error(`inherited timestamp configuration must leave every auxiliary column null (${context})`);
    }
    return null;
  }
  if (row.timestampSource === "wall_clock") {
    if (row.timestampPath !== null || row.timestampEncoding !== null || row.timestampFailurePolicy !== null) {
      throw new Error(`wall clock timestamp configuration must leave every auxiliary column null (${context})`);
    }
    return { kind: "wallClock" };
  }
  if (!row.timestampPath || !row.timestampEncoding || !row.timestampFailurePolicy) {
    throw new Error(`invalid field timestamp configuration (${context})`);
  }
  return {
    kind: "field",
    path: row.timestampPath,
    encoding: ENCODING_FROM_COLUMN[row.timestampEncoding],
    onFailure: FAILURE_FROM_COLUMN[row.timestampFailurePolicy],
  };
}

/**
 * Whether two policies are identical in every respect, failure policy
 * included. This is the *inheritance* comparison: a metric may inherit from
 * several descriptors only when nothing about their policies differs, because
 * one metric is evaluated once and there is no precedence rule to break a tie.
 */
export function timestampPoliciesEqual(
  left: TimestampSource | null,
  right: TimestampSource | null,
): boolean {
  if (left === null || right === null) return left === right;
  if (left.kind !== right.kind) return false;
  if (left.kind === "wallClock" || right.kind === "wallClock") return true;
  return left.path === right.path
    && left.encoding === right.encoding
    && left.onFailure === right.onFailure;
}

/**
 * Whether two policies differ in *series identity*: source, path, encoding.
 * Failure policy is excluded on purpose — it decides what happens to an event
 * whose timestamp cannot be read, not what an already-stored point means, so
 * changing it continues the existing series (docs/architecture/metrics.md).
 */
export function timestampIdentitiesEqual(
  left: TimestampSource | null,
  right: TimestampSource | null,
): boolean {
  if (left === null || right === null) return left === right;
  if (left.kind !== right.kind) return false;
  if (left.kind === "wallClock" || right.kind === "wallClock") return true;
  return left.path === right.path && left.encoding === right.encoding;
}

/**
 * The one policy a definition actually evaluates with.
 *
 * An explicit override always wins and permits any descriptor combination.
 * Otherwise the associated descriptors must agree exactly; `null` is returned
 * only when there are no associations at all, and a genuine conflict throws so
 * no caller can silently pick a winner.
 */
export function effectiveTimestampSource(
  override: TimestampSource | null,
  descriptorDefaults: readonly TimestampSource[],
): TimestampSource | null {
  if (override !== null) return override;
  const [first, ...rest] = descriptorDefaults;
  if (first === undefined) return null;
  for (const candidate of rest) {
    if (!timestampPoliciesEqual(first, candidate)) {
      throw new Error("associated descriptors have different timestamp defaults");
    }
  }
  return first;
}
