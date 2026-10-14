import "server-only";
import { selectArraySource } from "./array-source";
import { evaluatedRowContextPaths, type RowContextDiscovery } from "../ui/payload-paths";

import { evaluatedValue, type EvaluatedValue } from "./result";
import type { RowSource } from "../db/metadata-types";
import { exactNumberText, isExactJsonNumber } from "../json/exact-json";
import {
  evaluateZenExpression,
  parseVendorFailureMessage,
  validateZenExpression,
  type ZenDiagnostic,
  type ZenSection,
} from "./adapter";
import {
  isPreviewFailure,
  parseEvent,
} from "./preview";

export type ZenEvaluateResult =
  | ({ outcome: "value"; discovery?: RowContextDiscovery } & EvaluatedValue)
  | { outcome: "values"; candidates: number; evaluated: number; missing: number; failed: number; kind: "number" | "string" | "mixed" | null; examples: string[] }
  | { outcome: "missing" }
  | { outcome: "invalid"; diagnostic: ZenDiagnostic }
  | { outcome: "error"; message: string }
  | { outcome: "event_error"; message: string }
  | { outcome: "row_source_error"; code: "array_source_evaluation_error" | "array_source_missing" | "array_source_not_array" | "array_items_limit_exceeded"; message: string };

function scalarResult(value: unknown): { kind: "number" | "string"; text: string } | null {
  if (typeof value === "string") return { kind: "string", text: value };
  const text = exactNumberText(value);
  if (text !== null) return { kind: "number", text };
  return null;
}

function rowSourceError(
  code: "array_source_evaluation_error" | "array_source_missing" | "array_source_not_array" | "array_items_limit_exceeded",
  message: string,
): ZenEvaluateResult {
  return { outcome: "row_source_error", code, message };
}

function evaluateArrayReadout(expression: string, event: Record<string, unknown>, rowSource: { kind: "array"; expression: string }): ZenEvaluateResult {
  const selected = selectArraySource(rowSource.expression, event);
  if ("failure" in selected) return rowSourceError(selected.failure.code, selected.failure.message);
  const source = selected.items;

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
    } catch {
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
  if (section === "value" && rowSource.kind === "array") {
    const [invalidSource] = validateZenExpression(rowSource.expression, "rowSource");
    if (invalidSource) return { outcome: "invalid", diagnostic: invalidSource };
    return evaluateArrayReadout(expression, event, rowSource);
  }

  if (section === "rowSource") {
    const selected = selectArraySource(expression, event);
    if ("items" in selected) return { outcome: "value", ...evaluatedValue(selected.items), discovery: evaluatedRowContextPaths(eventJson, selected.items) };
    if (selected.failure.code === "array_source_missing") return { outcome: "missing" };
    if (selected.failure.actual) return { outcome: "value", ...selected.failure.actual };
    return rowSourceError(selected.failure.code, selected.failure.message);
  }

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
  return { outcome: "value", ...evaluatedValue(value) };
}
