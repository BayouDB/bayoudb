import type { TimestampSource } from "../db/metadata-types";
import { validationError } from "../errors/application-error";

/**
 * Shape-check one nested `timestampSource` request object.
 *
 * Shared by the descriptor routes (`nullable: false` — a descriptor must state
 * its default, even though the wizard preselects arrival time) and the
 * definition draft parser (`nullable: true` — null is the sole representation
 * of "inherit the descriptor default"). One parser so the two boundaries cannot
 * drift on which encodings and failure policies exist, or on the field-error
 * keys the console reads to place messages next to the right control.
 *
 * Path normalization is deliberately *not* done here: the caller normalizes
 * with `normalizeStaticPath` against its own field key, so a rejected path
 * reports at the same place a rejected encoding does.
 */
export function parseTimestampSource(value: unknown, options: { nullable: false }): TimestampSource;
export function parseTimestampSource(value: unknown, options: { nullable: true }): TimestampSource | null;
export function parseTimestampSource(
  value: unknown,
  options: { nullable: boolean },
): TimestampSource | null {
  if (value === undefined || value === null) {
    if (options.nullable) return null;
    throw validationError({ timestampSource: ["must be an object"] });
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw validationError({ timestampSource: ["must be an object"] });
  }
  const source = value as Record<string, unknown>;
  if (source.kind === "wallClock") return { kind: "wallClock" };
  if (source.kind !== "field") {
    throw validationError({ "timestampSource.kind": ["must be wallClock or field"] });
  }
  if (typeof source.path !== "string" || !source.path.trim()) {
    throw validationError({ "timestampSource.path": ["must be a non-empty string"] });
  }
  if (source.encoding !== "epochSeconds" && source.encoding !== "epochMillis" && source.encoding !== "iso8601") {
    throw validationError({ "timestampSource.encoding": ["is invalid"] });
  }
  if (source.onFailure !== "wallClockFallback" && source.onFailure !== "rejectOutput") {
    throw validationError({ "timestampSource.onFailure": ["is invalid"] });
  }
  return {
    kind: "field",
    path: source.path,
    encoding: source.encoding,
    onFailure: source.onFailure,
  };
}
