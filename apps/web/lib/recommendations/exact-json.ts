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
