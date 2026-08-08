import { isLosslessNumber, parse } from "lossless-json";

/** Numeric token retained exactly as it appeared in the sampled JSON. */
export type ExactJsonNumber = { readonly isLosslessNumber: true; readonly value: string };

export function parseExactJson(text: string): unknown {
  return parse(text);
}

export function isExactJsonNumber(value: unknown): value is ExactJsonNumber {
  return isLosslessNumber(value);
}

export function exactNumberText(value: unknown): string | null {
  if (isExactJsonNumber(value)) return value.value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

/** Render a lossless JSON number the way Rust decimal normalization does. */
export function canonicalExactNumberText(value: unknown): string | null {
  const text = exactNumberText(value);
  if (text === null) return null;
  const match = text.match(/^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/);
  if (!match) return null;
  const sign = match[1] === "-" ? "-" : "";
  const fraction = match[3] ?? "";
  let digits = `${match[2]}${fraction}`.replace(/^0+/, "") || "0";
  let scale = fraction.length - Number(match[4] ?? 0);
  if (digits === "0") return "0";
  while (scale > 0 && digits.endsWith("0")) {
    digits = digits.slice(0, -1);
    scale -= 1;
  }
  if (scale <= 0) return `${sign}${digits}${"0".repeat(-scale)}`;
  if (scale >= digits.length) {
    return `${sign}0.${"0".repeat(scale - digits.length)}${digits}`;
  }
  return `${sign}${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}
