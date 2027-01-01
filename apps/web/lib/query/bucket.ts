import { canonicalUtcMilliseconds } from "./contract";

// ClickHouse %f prints six digits for DateTime64(3). Only the final
// three padding zeroes may be discarded without losing precision.
export function bucketMilliseconds(value: unknown): number {
  if (typeof value !== "string") return NaN;
  return canonicalUtcMilliseconds(value.replace(/(\.\d{3})000Z$/, "$1Z"));
}

// Previous points are always canonical UTC millisecond timestamps.
export function validNextBucket(previous: { bucket: string } | undefined, next: number, rangeStart?: string) {
  if (rangeStart !== undefined) return !previous && next === Date.parse(rangeStart);
  return !previous || next > Date.parse(previous.bucket);
}
