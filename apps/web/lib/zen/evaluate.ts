import "server-only";

import { previewOf } from "../ui/payload-paths";
import type { RowSource } from "../db/metadata-types";
import { exactNumberText, isExactJsonNumber } from "../recommendations/exact-json";
import {
  evaluateZenExpression,
  parseVendorFailureMessage,
  validateZenExpression,
  type ZenDiagnostic,
  type ZenSection,
} from "./adapter";
import {
  isPreviewFailure,
  MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT,
  parseEvent,
} from "./preview";

export type ZenEvaluateResult =
  | { outcome: "value"; kind: "string" | "number" | "boolean" | "object" | "array"; text: string }
  | { outcome: "values"; candidates: number; evaluated: number; missing: number; failed: number; kind: "number" | "string" | "mixed" | null; examples: string[] }
  | { outcome: "missing" }
  | { outcome: "invalid"; diagnostic: ZenDiagnostic }
  | { outcome: "error"; message: string }
  | { outcome: "event_error"; message: string }
  | { outcome: "row_source_error"; code: "array_source_missing" | "array_source_not_array" | "array_items_limit_exceeded"; message: string };

function kindOfEvaluated(value: unknown): "string" | "number" | "boolean" | "object" | "array" {
  if (Array.isArray(value)) return "array";
  const type = typeof value;
  return type === "string" || type === "number" || type === "boolean" ? type : "object";
}

function readPath(root: Record<string, unknown>, path: string): unknown {
  const normalized = path.trim().replace(/^\$\./, "");
  if (!normalized || normalized.includes("[") || normalized.includes("]") || normalized.includes("*")) return undefined;
  let current: unknown = root;
  for (const segment of normalized.split(".")) {
    if (!segment || !current || typeof current !== "object" || Array.isArray(current) || isExactJsonNumber(current)) return undefined;
    if (!Object.hasOwn(current as Record<string, unknown>, segment)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function scalarResult(value: unknown): { kind: "number" | "string"; text: string } | null {
  if (typeof value === "string") return { kind: "string", text: value };
  const text = exactNumberText(value);
  if (text !== null) return { kind: "number", text };
  return null;
}

function rowSourceError(
  code: "array_source_missing" | "array_source_not_array" | "array_items_limit_exceeded",
  message: string,
): ZenEvaluateResult {
  return { outcome: "row_source_error", code, message };
}

function evaluateArrayReadout(expression: string, event: Record<string, unknown>, rowSource: { kind: "array"; path: string }): ZenEvaluateResult {
  const source = readPath(event, rowSource.path);
  if (source === null || source === undefined) return rowSourceError("array_source_missing", `Array source “${rowSource.path}” is missing or null.`);
  if (!Array.isArray(source)) return rowSourceError("array_source_not_array", `Array source “${rowSource.path}” is not an array.`);
  if (source.length > MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT) return rowSourceError("array_items_limit_exceeded", `Array source contains more than ${MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT} items.`);

  const examples: string[] = [];
  const kinds = new Set<"number" | "string">();
  let evaluated = 0;
  let missing = 0;
  let failed = 0;
  for (const item of source) {
    evaluated += 1;
    if (!item || typeof item !== "object" || Array.isArray(item) || isExactJsonNumber(item)) {
      failed += 1;
      continue;
    }
    let value: unknown;
    try {
      value = evaluateZenExpression(expression, { event, item });
    } catch (error) {
      failed += 1;
      continue;
    }
    if (value === null || value === undefined) {
      missing += 1;
      continue;
    }
    const scalar = scalarResult(value);
    if (!scalar) {
      failed += 1;
      continue;
    }
    kinds.add(scalar.kind);
    if (examples.length < 3) examples.push(scalar.text);
  }
  const kind = kinds.size === 1 ? [...kinds][0]! : kinds.size > 1 ? "mixed" : null;
  return { outcome: "values", candidates: source.length, evaluated, missing, failed, kind, examples };
}

export function evaluateZenReadout(
  expression: string,
  eventJson: string,
  section: ZenSection = "value",
  rowSource: RowSource = { kind: "event" },
): ZenEvaluateResult {
  const [invalid] = validateZenExpression(expression, section);
  if (invalid) return { outcome: "invalid", diagnostic: invalid };
  const event = parseEvent(eventJson);
  if (isPreviewFailure(event)) return { outcome: "event_error", message: event.message };
  if (section === "value" && rowSource.kind === "array") return evaluateArrayReadout(expression, event, rowSource);

  let value: unknown;
  try {
    value = evaluateZenExpression(expression, event);
  } catch (error) {
    const source = error instanceof Error ? parseVendorFailureMessage(error.message).source : null;
    return { outcome: "error", message: source ?? "Evaluation failed." };
  }
  if (value === null || value === undefined) return { outcome: "missing" };
  if (typeof value === "number" && !Number.isFinite(value)) {
    return { outcome: "error", message: "The expression did not return a finite number." };
  }
  return { outcome: "value", kind: kindOfEvaluated(value), text: previewOf(value) };
}
