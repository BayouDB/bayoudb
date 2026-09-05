import { normalizeStaticPath } from "../validation/static-path";
import { stringify } from "lossless-json";
import type { DescriptorSelector, TaggedScalar } from "../db/metadata-types";
import { canonicalExactNumberText, isExactJsonNumber, parseExactJson, type ExactJsonNumber } from "../json/exact-json";

export const MAX_DESCRIPTOR_EXAMPLES = 20;
export const MAX_DESCRIPTOR_EXAMPLE_BYTES = 1024 * 1024;
export const MAX_DESCRIPTOR_EXAMPLES_BYTES = 4 * 1024 * 1024;
export type DescriptorExample = { id: string; json: string; source: string };

function normalizedNumber(value: ExactJsonNumber): string {
  const exponent = Number(value.value.split(/[eE]/)[1] ?? 0);
  // Prevent untrusted exponents from allocating enormous normalized strings.
  return Math.abs(exponent) > 1000 ? value.value : canonicalExactNumberText(value) ?? value.value;
}

/** All-or-nothing import; numeric JSON tokens never pass through JS number. */
export function parseDescriptorExamples(text: string): string[] {
  if (new TextEncoder().encode(text).byteLength > MAX_DESCRIPTOR_EXAMPLES_BYTES) throw new Error("Examples must fit within 4 MiB in total.");
  let value: unknown;
  try { value = parseExactJson(text); } catch { throw new Error("Enter valid JSON: one object or an array of objects."); }
  const values = Array.isArray(value) ? value : [value];
  if (!values.length || values.length > MAX_DESCRIPTOR_EXAMPLES) throw new Error("Add between 1 and 20 example objects.");
  if (values.some(item => !item || typeof item !== "object" || Array.isArray(item) || isExactJsonNumber(item))) throw new Error("Every example must be a JSON object.");
  const examples = Array.isArray(value) ? values.map(item => stringify(item, undefined, 2)!) : [text];
  if (examples.some(json => new TextEncoder().encode(json).byteLength > MAX_DESCRIPTOR_EXAMPLE_BYTES)) throw new Error("Each example must fit within 1 MiB.");
  return examples;
}

export function scalarAtPath(payload: string, path: string): TaggedScalar | null {
  let current: unknown;
  try {
    current = parseExactJson(payload);
  } catch {
    return null;
  }
  return scalarValueAtPath(current, path);
}

function scalarValueAtPath(current: unknown, path: string): TaggedScalar | null {
  try { path = normalizeStaticPath(path, "path"); } catch { return null; }
  for (const segment of path.split(".")) {
    if (
      !segment
      || current === null
      || typeof current !== "object"
      || Array.isArray(current)
      || isExactJsonNumber(current)
      || !Object.hasOwn(current as Record<string, unknown>, segment)
    ) return null;
    current = (current as Record<string, unknown>)[segment];
  }
  if (current === null) return { type: "null" };
  if (typeof current === "string") return { type: "string", value: current };
  if (typeof current === "boolean") return { type: "boolean", value: current };
  if (isExactJsonNumber(current)) return { type: "number", value: normalizedNumber(current) };
  if (typeof current === "number" && Number.isFinite(current)) return { type: "number", value: String(current) };
  return null;
}
export function scalarText(value: TaggedScalar): string {
  if (value.type === "null") return "null";
  if (value.type === "string") return JSON.stringify(value.value);
  return String(value.value);
}

function scalarsEqual(left: TaggedScalar, right: TaggedScalar): boolean {
  if (left.type === "number" && right.type === "number") {
    try {
      const expected = parseExactJson(right.value);
      return isExactJsonNumber(expected) && left.value === normalizedNumber(expected);
    } catch { return false; }
  }
  return left.type === right.type && scalarText(left) === scalarText(right);
}

export type DescriptorExampleMatch =
  | { kind: "unavailable"; message: string }
  | { kind: "invalid"; message: string }
  | { kind: "match" }
  | { kind: "miss"; path: string; message: string };

/** Evaluate only the descriptor's real typed selector contract against one event. */
export function descriptorExampleMatch(
  payload: string,
  selectors: readonly DescriptorSelector[],
): DescriptorExampleMatch {
  if (!payload) return { kind: "unavailable", message: "Attach an example to test this descriptor." };
  let event: unknown;
  try {
    event = parseExactJson(payload);
    if (!event || typeof event !== "object" || Array.isArray(event) || isExactJsonNumber(event)) {
      return { kind: "invalid", message: "The example must be one JSON object." };
    }
  } catch {
    return { kind: "invalid", message: "The example is not valid JSON." };
  }
  if (!selectors.length) return { kind: "invalid", message: "Add at least one identity field or exact condition." };
  for (const selector of selectors) {
    if (!selector.path.trim()) return { kind: "invalid", message: "Every recognition field needs a path." };
    const actual = scalarValueAtPath(event, selector.path);
    if (!actual) {
      return {
        kind: "miss",
        path: selector.path,
        message: `${selector.path} is missing or is not a scalar value in this event.`,
      };
    }
    if (selector.expected && !scalarsEqual(actual, selector.expected)) {
      return {
        kind: "miss",
        path: selector.path,
        message: `${selector.path} is ${scalarText(actual)}, not ${scalarText(selector.expected)}.`,
      };
    }
  }
  return { kind: "match" };
}
