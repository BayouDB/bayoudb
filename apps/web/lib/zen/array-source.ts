import "server-only";
import { evaluateZenExpression, parseVendorFailureMessage } from "./adapter";
import { evaluatedValue } from "./result";
import { MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT } from "../ui/payload-paths";
import type { PreviewFailure } from "./preview";

type ArraySourceFailure = PreviewFailure & { code: "array_source_evaluation_error" | "array_source_missing" | "array_source_not_array" | "array_items_limit_exceeded" };

export function selectArraySource(expression: string, event: Record<string, unknown>):
  { items: unknown[] } | { failure: ArraySourceFailure; candidates?: number } {
  let source: unknown;
  try { source = evaluateZenExpression(expression, expression.includes("$event")
    ? Object.assign(Object.create(null), event, { $event: event }) : event); }
  catch (error) {
    return { failure: { code: "array_source_evaluation_error", section: "rowSource",
      message: error instanceof Error ? parseVendorFailureMessage(error.message).source ?? "Array-source evaluation failed." : "Array-source evaluation failed." } };
  }
  if (source == null) return { failure: { code: "array_source_missing", section: "rowSource", message: "The array-source expression returned null or a missing field." } };
  if (!Array.isArray(source)) return { failure: { code: "array_source_not_array", section: "rowSource", message: "The array-source expression must return an array of objects.", actual: evaluatedValue(source) } };
  if (source.length > MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT) return { candidates: source.length, failure: { code: "array_items_limit_exceeded", section: "rowSource", message: `Array source contains more than ${MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT} items.` } };
  return { items: source };
}
