import { validationError } from "../errors/application-error";

export const MAX_OFFSET_SECONDS = 366 * 86400;
export const OFFSET_ERROR = "offsetSeconds must be a non-negative whole number of seconds no larger than 366 days";
export function validOffsetSeconds(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_OFFSET_SECONDS;
}

export function validateOffset(offset: number, granularity: number, from: string): void {
  if (!validOffsetSeconds(offset)) throw validationError({ offsetSeconds: [OFFSET_ERROR] });
  if (offset % granularity !== 0) throw validationError({ offsetSeconds: [`must be a multiple of stored granularity ${granularity}s`] });
  if (Date.parse(from) - offset * 1000 < 0) throw validationError({ offsetSeconds: ["shifted range must not precede the Unix epoch"] });
}

export function shiftedTimestamp(value: string, offset: number): string {
  return offset ? new Date(Date.parse(value) - offset * 1000).toISOString() : value;
}

/** Human input uses fixed durations; blank means no offset. */
export function parseOffsetDuration(value: number | string | undefined): number | undefined {
  if (value === undefined || value === "") return undefined;
  const seconds = typeof value === "number" ? value : durationTextSeconds(value);
  if (!validOffsetSeconds(seconds)) throw new Error("Time offset must be seconds or a duration such as 1h, 1d, or 1w (0 through 366 days).");
  return seconds;
}
function durationTextSeconds(value: string): number {
  const match = /^(\d+)(?:\.(\d+))?(s|m|h|d|w)?$/.exec(value.trim());
  if (!match) return NaN;
  const units: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 };
  const width = units[match[3] ?? "s"]!;
  const wholeSeconds = Number(match[1]) * width;
  const fraction = match[2]?.replace(/0+$/, "") ?? "";
  if (!fraction) return wholeSeconds;
  // After trimming zeros, the reduced denominator retains either 2^n or 5^n.
  // If even 2^n exceeds the unit width, the fraction cannot yield whole seconds.
  if (fraction.length > Math.floor(Math.log2(width))) return NaN;
  const numerator = BigInt(fraction) * BigInt(width);
  const denominator = BigInt(10) ** BigInt(fraction.length);
  return numerator % denominator === BigInt(0) ? wholeSeconds + Number(numerator / denominator) : NaN;
}

export function formatOffset(seconds: number): string {
  for (const [unit, width] of [["w", 604800], ["d", 86400], ["h", 3600], ["m", 60]] as const) {
    if (seconds && seconds % width === 0) return `${seconds / width}${unit}`;
  }
  return `${seconds}s`;
}
