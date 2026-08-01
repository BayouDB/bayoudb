import "server-only";

import type { DefinitionDraft } from "../db/definition-commands";
import { evaluateZenExpression, validateZenExpressions, type ZenDiagnostic } from "./adapter";
import type { TimestampSource } from "../db/metadata-types";

/**
 * A draft whose timestamp inheritance has already been resolved to the one
 * policy the engine would evaluate with.
 *
 * Preview deliberately refuses the nullable authoring shape. Resolving
 * inheritance needs the selected descriptors' defaults, which only the control
 * plane can read; letting preview accept `null` would force it to invent a
 * fallback here and show a timestamp the deployed metric would never produce.
 */
export type ResolvedDefinitionDraft =
  Omit<DefinitionDraft, "timestampSource"> & { timestampSource: TimestampSource };

const DECIMAL_MAX = BigInt("79228162514264337593543950335");
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

export type PreviewFailure = { code: string; section: "event" | "filter" | "value" | "labels" | "timestamp"; message: string };
export type PreviewResult = {
  diagnostics: ZenDiagnostic[];
  filter: { outcome: "passed" | "skipped" | "error"; message?: string };
  extraction?: {
    value: { type: "numeric" | "string"; value: string };
    labels: Array<{ name: string; value: string }>;
    timestamp: { resolvedUnixSeconds: number; bucketUnixSeconds: number; granularitySeconds: number; source: "wallClock" | "field" | "wallClockFallback" };
  };
  failure?: PreviewFailure;
};

function numberTokens(json: string): string[] {
  const tokens: string[] = [];
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < json.length; index += 1) {
    const character = json[index]!;
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') quoted = false;
      continue;
    }
    if (character === '"') { quoted = true; continue; }
    if (character === "-" || /\d/.test(character)) {
      const match = json.slice(index).match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/);
      if (match) { tokens.push(match[0]); index += match[0].length - 1; }
    }
  }
  return tokens;
}

function decimalFits(token: string): boolean {
  const match = token.match(/^-?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/);
  if (!match) return false;
  let digits = `${match[1]}${match[2] ?? ""}`.replace(/^0+/, "") || "0";
  let scale = (match[2]?.length ?? 0) - Number(match[3] ?? 0);
  while (scale > 28 && digits.endsWith("0")) { digits = digits.slice(0, -1); scale -= 1; }
  if (scale > 28) return false;
  if (scale < 0) digits += "0".repeat(-scale);
  const magnitude = BigInt(digits);
  return magnitude <= DECIMAL_MAX && magnitude <= MAX_SAFE;
}

export function isPreviewFailure(value: Record<string, unknown> | PreviewFailure): value is PreviewFailure {
  return "code" in value && "section" in value && "message" in value;
}

export function parseEvent(eventJson: string): Record<string, unknown> | PreviewFailure {
  let value: unknown;
  try { value = JSON.parse(eventJson); }
  catch { return { code: "event_not_json", section: "event", message: "Paste valid JSON." }; }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { code: "event_must_be_object", section: "event", message: "The preview event must be a JSON object." };
  }
  if (numberTokens(eventJson).some((token) => !decimalFits(token))) {
    return { code: "numeric_out_of_range", section: "event", message: "A number cannot be represented exactly by both the browser and the engine. Use a safe decimal value." };
  }
  return value as Record<string, unknown>;
}

function readPath(event: Record<string, unknown>, path: string): unknown {
  const segments = path.replace(/^\$\./, "").split(".");
  let value: unknown = event;
  for (const segment of segments) {
    if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, segment)) return undefined;
    value = (value as Record<string, unknown>)[segment];
  }
  return value;
}

function scalarLabel(value: unknown): string | null {
  if (typeof value === "string" || typeof value === "boolean") return String(value);
  if (typeof value === "number" && Number.isFinite(value)) return Object.is(value, -0) ? "0" : String(value);
  return null;
}

function parseRfc3339UnixSeconds(input: string): number | null {
  const match = input.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|([+-])(\d{2}):(\d{2}))$/);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHour = match[9] ? Number(match[9]) : 0;
  const offsetMinute = match[10] ? Number(match[10]) : 0;
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (!daysInMonth || day < 1 || day > daysInMonth || hour > 23 || minute > 59 || second > 60 || offsetHour > 23 || offsetMinute > 59) {
    return null;
  }

  // Date.UTC normalizes invalid civil dates and treats years 0–99 specially;
  // the checks above and setUTCFullYear keep this conversion aligned with
  // chrono's strict RFC3339 parser used by ingestion.
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, Math.min(second, 59), 0);
  let millis = date.getTime();
  if (second === 60) millis += 1_000;
  if (match[8]) {
    const offset = (offsetHour * 60 + offsetMinute) * 60_000;
    millis += match[8] === "+" ? -offset : offset;
  }
  const value = Math.floor(millis / 1_000);
  return Number.isSafeInteger(value) ? value : null;
}

function resolveTimestamp(draft: ResolvedDefinitionDraft, event: Record<string, unknown>, now: number): { value: number; source: "wallClock" | "field" | "wallClockFallback" } | null {
  if (draft.timestampSource.kind === "wallClock") return { value: now, source: "wallClock" };
  const raw = readPath(event, draft.timestampSource.path);
  let value: number | null = null;
  if (draft.timestampSource.encoding === "epochSeconds" && typeof raw === "number") value = Math.floor(raw);
  if (draft.timestampSource.encoding === "epochMillis" && typeof raw === "number") value = Math.floor(raw / 1000);
  if (draft.timestampSource.encoding === "iso8601" && typeof raw === "string") {
    value = parseRfc3339UnixSeconds(raw);
  }
  if (value !== null && Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff) return { value, source: "field" };
  return draft.timestampSource.onFailure === "wallClockFallback" ? { value: now, source: "wallClockFallback" } : null;
}

export function previewDefinition(draft: ResolvedDefinitionDraft, eventJson: string, now = Math.floor(Date.now() / 1000)): PreviewResult {
  const diagnostics = validateZenExpressions(draft.valueExpression, draft.filterExpression);
  if (diagnostics.length) return { diagnostics, filter: { outcome: "error" }, failure: { code: "expression_invalid", section: diagnostics[0]!.section, message: diagnostics[0]!.message } };
  const event = parseEvent(eventJson);
  if (isPreviewFailure(event)) return { diagnostics: [], filter: { outcome: "error" }, failure: event };

  if (draft.filterExpression?.trim()) {
    try {
      const filter = evaluateZenExpression(draft.filterExpression, event);
      if (typeof filter !== "boolean") return { diagnostics: [], filter: { outcome: "error", message: "Filter must return a boolean." }, failure: { code: "filter_not_boolean", section: "filter", message: "Filter must return a boolean." } };
      if (!filter) return { diagnostics: [], filter: { outcome: "skipped" } };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Filter evaluation failed.";
      return { diagnostics: [], filter: { outcome: "error", message }, failure: { code: "filter_evaluation_error", section: "filter", message } };
    }
  }

  let rawValue: unknown;
  try { rawValue = evaluateZenExpression(draft.valueExpression, event); }
  catch (error) { const message = error instanceof Error ? error.message : "Value evaluation failed."; return { diagnostics: [], filter: { outcome: "passed" }, failure: { code: "value_evaluation_error", section: "value", message } }; }
  if (rawValue === null || rawValue === undefined) return { diagnostics: [], filter: { outcome: "passed" }, failure: { code: "value_missing", section: "value", message: "The value expression returned null or a missing field." } };
  if (draft.valueType === "numeric" && (typeof rawValue !== "number" || !Number.isFinite(rawValue))) return { diagnostics: [], filter: { outcome: "passed" }, failure: { code: "value_not_numeric", section: "value", message: "The value expression did not return a number." } };
  if (draft.valueType === "string" && typeof rawValue !== "string") return { diagnostics: [], filter: { outcome: "passed" }, failure: { code: "value_not_string", section: "value", message: "The value expression did not return a string." } };

  const labels: Array<{ name: string; value: string }> = [];
  for (const label of draft.labels) {
    const value = scalarLabel(readPath(event, label.path));
    if (value === null) return { diagnostics: [], filter: { outcome: "passed" }, failure: { code: "label_extraction_failed", section: "labels", message: `Label “${label.name}” is missing, null, or not scalar.` } };
    labels.push({ name: label.name, value });
  }
  const timestamp = resolveTimestamp(draft, event, now);
  if (!timestamp) return { diagnostics: [], filter: { outcome: "passed" }, failure: { code: "timestamp_extraction_failed", section: "timestamp", message: "The timestamp could not be resolved under the selected failure policy." } };
  const bucket = Math.floor(timestamp.value / draft.granularitySeconds) * draft.granularitySeconds;
  return {
    diagnostics: [], filter: { outcome: "passed" },
    extraction: {
      value: { type: draft.valueType, value: String(rawValue) }, labels,
      timestamp: { resolvedUnixSeconds: timestamp.value, bucketUnixSeconds: bucket, granularitySeconds: draft.granularitySeconds, source: timestamp.source },
    },
  };
}
