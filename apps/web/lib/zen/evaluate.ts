import "server-only";

import { previewOf } from "../ui/payload-paths";
import {
  evaluateZenExpression,
  parseVendorFailureMessage,
  validateZenExpression,
  type ZenDiagnostic,
  type ZenSection,
} from "./adapter";
import { isPreviewFailure, parseEvent } from "./preview";

/**
 * Live readout for the authoring wizard's expression fields.
 *
 * The path type-ahead resolves plain dotted paths client-side; anything that
 * is not a plain path — arithmetic, conditionals, comprehensions — is still a
 * valid Zen expression the operator is expected to write, and it deserves the
 * same grounding. This evaluates one expression against the grounding payload
 * through the same engine the preview and the Rust hot path use, so the value
 * shown while typing is the value extraction will produce.
 *
 * Parse/compile failures come back as `invalid` with the character span the
 * native parser reports; runtime type failures come back as `error` with the
 * vendor message cleaned of its native stack backtrace.
 */
export type ZenEvaluateResult =
  | { outcome: "value"; kind: "string" | "number" | "boolean" | "object" | "array"; text: string }
  | { outcome: "missing" }
  | { outcome: "invalid"; diagnostic: ZenDiagnostic }
  | { outcome: "error"; message: string }
  | { outcome: "event_error"; message: string };

function kindOfEvaluated(value: unknown): "string" | "number" | "boolean" | "object" | "array" {
  if (Array.isArray(value)) return "array";
  const type = typeof value;
  return type === "string" || type === "number" || type === "boolean" ? type : "object";
}

export function evaluateZenReadout(expression: string, eventJson: string, section: ZenSection = "value"): ZenEvaluateResult {
  const [invalid] = validateZenExpression(expression, section);
  if (invalid) return { outcome: "invalid", diagnostic: invalid };
  const event = parseEvent(eventJson);
  if (isPreviewFailure(event)) return { outcome: "event_error", message: event.message };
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
