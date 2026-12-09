export const MAX_ROLLUP_SECONDS = 31 * 24 * 60 * 60;

/** Parse an already interpolated interval; only numeric seconds reach the API. */
export function bucketSeconds(value: number | string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const seconds = typeof value === "number" ? value : durationSeconds(value);
  if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > MAX_ROLLUP_SECONDS) {
    throw new Error("Granularity must be a positive whole number of seconds or a duration such as 30s, 5m, or 1h (at most 31 days).");
  }
  return seconds;
}

function durationSeconds(text: string): number {
  const match = /^(\d+)(?:\.(\d+))?(s|m|h|d|w)?$/.exec(text.trim());
  if (!match) return NaN;
  const units: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 };
  const width = units[match[3] ?? "s"]!;
  const whole = Number(match[1]) * width;
  const fraction = match[2]?.replace(/0+$/, "");
  if (!fraction) return whole;
  // The last digit is nonzero, so the unit must supply all factors of two or five.
  if (fraction.length > Math.floor(Math.log2(width))) return NaN;
  const numerator = BigInt(fraction) * BigInt(width);
  const denominator = BigInt(10) ** BigInt(fraction.length);
  return numerator % denominator === BigInt(0) ? whole + Number(numerator / denominator) : NaN;
}
