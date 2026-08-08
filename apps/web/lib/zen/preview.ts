import "server-only";

import type { DefinitionDraft } from "../db/definition-commands";
import { evaluateZenExpression, parseVendorFailureMessage, validateZenExpressions, type ZenDiagnostic } from "./adapter";
import type { TimestampSource } from "../db/metadata-types";
import { canonicalExactNumberText, exactNumberText, isExactJsonNumber, parseExactJson, type ExactJsonNumber } from "../recommendations/exact-json";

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

export const MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT = 1_024;
export const MAX_PREVIEW_ROWS = 100;

const DECIMAL_MAX = BigInt("79228162514264337593543950335");
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

export type PreviewFailureCode =
  | "event_not_json"
  | "event_must_be_object"
  | "numeric_out_of_range"
  | "expression_invalid"
  | "array_source_missing"
  | "array_source_not_array"
  | "array_items_limit_exceeded"
  | "array_item_not_object"
  | "value_missing"
  | "filter_evaluation_error"
  | "filter_not_boolean"
  | "value_evaluation_error"
  | "value_not_numeric"
  | "value_not_string"
  | "numeric_not_representable"
  | "label_extraction_failed"
  | "timestamp_extraction_failed";

export type PreviewFailure = {
  code: PreviewFailureCode;
  section: "event" | "rowSource" | "filter" | "value" | "labels" | "timestamp";
  message: string;
};

export type PreviewTimestamp = {
  resolvedUnixSeconds: number;
  bucketUnixSeconds: number;
  granularitySeconds: number;
  source: "wallClock" | "field" | "wallClockFallback";
};

export type PreviewRow =
  | {
      itemIndex: number | null;
      outcome: "emitted";
      value: { type: "numeric" | "string"; value: string };
      labels: Array<{ name: string; value: string }>;
    }
  | { itemIndex: number | null; outcome: "missed"; failure: PreviewFailure }
  | { itemIndex: number | null; outcome: "failed"; failure: PreviewFailure };

export type PreviewResult = {
  diagnostics: ZenDiagnostic[];
  filter: { outcome: "passed" | "skipped" | "error"; message?: string };
  rowSource: ({ kind: "event" } | { kind: "array"; path: string }) & { candidates: number };
  summary: { emitted: number; missed: number; failed: number };
  items: PreviewRow[];
  timestamp?: PreviewTimestamp;
  failure?: PreviewFailure;
  truncated: boolean;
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
    if (character === '"') {
      quoted = true;
      continue;
    }
    if (character === "-" || /\d/.test(character)) {
      const match = json.slice(index).match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/);
      if (match) {
        tokens.push(match[0]);
        index += match[0].length - 1;
      }
    }
  }
  return tokens;
}

function decimalFits(token: string): boolean {
  const match = token.match(/^-?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/);
  if (!match) return false;
  let digits = `${match[1]}${match[2] ?? ""}`.replace(/^0+/, "") || "0";
  let scale = (match[2]?.length ?? 0) - Number(match[3] ?? 0);
  while (scale > 28 && digits.endsWith("0")) {
    digits = digits.slice(0, -1);
    scale -= 1;
  }
  if (scale > 28) return false;
  if (scale < 0) digits += "0".repeat(-scale);
  const magnitude = BigInt(digits);
  return magnitude <= DECIMAL_MAX && magnitude <= MAX_SAFE;
}

export function isPreviewFailure(value: Record<string, unknown> | PreviewFailure): value is PreviewFailure {
  return "code" in value && "section" in value && "message" in value;
}

/** Parse one sample with the lossless helper used by payload discovery. */
export function parseEvent(eventJson: string): Record<string, unknown> | PreviewFailure {
  let value: unknown;
  try {
    value = parseExactJson(eventJson);
  } catch {
    return { code: "event_not_json", section: "event", message: "Paste valid JSON." };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { code: "event_must_be_object", section: "event", message: "The preview event must be a JSON object." };
  }
  if (numberTokens(eventJson).some((token) => !decimalFits(token))) {
    return {
      code: "numeric_out_of_range",
      section: "event",
      message: "A number cannot be represented exactly by both the browser and the engine. Use a safe decimal value.",
    };
  }
  return value as Record<string, unknown>;
}

function readPath(root: Record<string, unknown> | unknown, path: string): unknown {
  const normalized = path.trim().replace(/^\$\./, "");
  if (!normalized || normalized.includes("[") || normalized.includes("]") || normalized.includes("*")) return undefined;
  const segments = normalized.split(".");
  let value: unknown = root;
  for (const segment of segments) {
    if (!segment || !value || typeof value !== "object" || Array.isArray(value) || isExactJsonNumber(value)) return undefined;
    if (!Object.hasOwn(value as Record<string, unknown>, segment)) return undefined;
    value = (value as Record<string, unknown>)[segment];
  }
  return value;
}

function scalarLabel(value: unknown): string | null {
  if (typeof value === "string" || typeof value === "boolean") return String(value);
  return canonicalExactNumberText(value);
}

function valueText(value: unknown): string | null {
  if (typeof value === "string") return value;
  return exactNumberText(value);
}

function isNumericValue(value: unknown): boolean {
  if (isExactJsonNumber(value)) return /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value.value);
  return typeof value === "number" && Number.isFinite(value);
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

function resolveTimestamp(draft: ResolvedDefinitionDraft, event: Record<string, unknown>, now: number): PreviewTimestamp | null {
  if (draft.timestampSource.kind === "wallClock") {
    return {
      resolvedUnixSeconds: now,
      bucketUnixSeconds: Math.floor(now / draft.granularitySeconds) * draft.granularitySeconds,
      granularitySeconds: draft.granularitySeconds,
      source: "wallClock",
    };
  }
  const raw = readPath(event, draft.timestampSource.path);
  let value: number | null = null;
  if (draft.timestampSource.encoding === "epochSeconds" && isNumericValue(raw)) {
    value = isExactJsonNumber(raw) ? Math.floor(Number(raw.value)) : Math.floor(raw as number);
  }
  if (draft.timestampSource.encoding === "epochMillis" && isNumericValue(raw)) {
    value = isExactJsonNumber(raw) ? Math.floor(Number(raw.value) / 1000) : Math.floor((raw as number) / 1000);
  }
  if (draft.timestampSource.encoding === "iso8601" && typeof raw === "string") value = parseRfc3339UnixSeconds(raw);
  if (value !== null && Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff) {
    return {
      resolvedUnixSeconds: value,
      bucketUnixSeconds: Math.floor(value / draft.granularitySeconds) * draft.granularitySeconds,
      granularitySeconds: draft.granularitySeconds,
      source: "field",
    };
  }
  if (draft.timestampSource.onFailure !== "wallClockFallback") return null;
  return {
    resolvedUnixSeconds: now,
    bucketUnixSeconds: Math.floor(now / draft.granularitySeconds) * draft.granularitySeconds,
    granularitySeconds: draft.granularitySeconds,
    source: "wallClockFallback",
  };
}

function failure(code: PreviewFailureCode, section: PreviewFailure["section"], message: string): PreviewFailure {
  return { code, section, message };
}

function vendorMessage(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback;
  return parseVendorFailureMessage(error.message).source ?? fallback;
}
function emptyResult(
  filter: PreviewResult["filter"],
  rowSource: PreviewResult["rowSource"],
  summary: PreviewResult["summary"],
  extra: Partial<PreviewResult> = {},
): PreviewResult {
  return { diagnostics: [], filter, rowSource, summary, items: [], truncated: false, ...extra };
}

function filterFailureResult(
  draft: ResolvedDefinitionDraft,
  event: Record<string, unknown>,
): PreviewResult | null {
  if (!draft.filterExpression?.trim()) return null;
  try {
    const filter = evaluateZenExpression(draft.filterExpression, event);
    if (typeof filter !== "boolean") {
      const itemFailure = failure("filter_not_boolean", "filter", "Filter must return a boolean.");
      return emptyResult({ outcome: "error", message: itemFailure.message }, { ...draft.rowSource, candidates: 0 }, { emitted: 0, missed: 0, failed: 1 }, { failure: itemFailure });
    }
    if (!filter) return emptyResult({ outcome: "skipped" }, { ...draft.rowSource, candidates: 0 }, { emitted: 0, missed: 0, failed: 0 });
    return null;
  } catch (error) {
    const message = vendorMessage(error, "Filter evaluation failed.");
    const itemFailure = failure("filter_evaluation_error", "filter", message);
    return emptyResult({ outcome: "error", message }, { ...draft.rowSource, candidates: 0 }, { emitted: 0, missed: 0, failed: 1 }, { failure: itemFailure });
  }
}

function sharedFailure(
  draft: ResolvedDefinitionDraft,
  filter: PreviewResult["filter"],
  candidates: number,
  itemFailure: PreviewFailure,
): PreviewResult {
  return emptyResult(
    filter,
    { ...draft.rowSource, candidates },
    { emitted: 0, missed: 0, failed: candidates },
    { failure: itemFailure },
  );
}

function extractLabels(
  draft: ResolvedDefinitionDraft,
  event: Record<string, unknown>,
  item: Record<string, unknown> | null,
  scope: "all" | "event" | "item" = "all",
): { labels: Array<{ name: string; value: string }>; failure: PreviewFailure | null } {
  const labels: Array<{ name: string; value: string }> = [];
  for (const label of draft.labels) {
    if (scope !== "all" && label.source !== scope) continue;
    const source = label.source === "item" ? item : event;
    const value = scalarLabel(source === null ? undefined : readPath(source, label.path));
    if (value === null) {
      return {
        labels: [],
        failure: failure("label_extraction_failed", "labels", `Label “${label.name}” is missing, null, or not scalar.`),
      };
    }
    labels.push({ name: label.name, value });
  }
  return { labels, failure: null };
}
function orderedLabels(
  draft: ResolvedDefinitionDraft,
  eventLabels: ReadonlyArray<{ name: string; value: string }>,
  itemLabels: ReadonlyArray<{ name: string; value: string }>,
): Array<{ name: string; value: string }> {
  const eventByName = new Map(eventLabels.map((label) => [label.name, label]));
  const itemByName = new Map(itemLabels.map((label) => [label.name, label]));
  return draft.labels.map((label) => (label.source === "event" ? eventByName : itemByName).get(label.name)!);
}


function evaluateValue(
  draft: ResolvedDefinitionDraft,
  event: Record<string, unknown>,
  item: Record<string, unknown> | null,
): { value: { type: "numeric" | "string"; value: string } } | { failure: PreviewFailure } {
  let rawValue: unknown;
  try {
    rawValue = evaluateZenExpression(
      draft.valueExpression,
      draft.rowSource.kind === "array" ? { event, item } : event,
    );
  } catch (error) {
    return { failure: failure("value_evaluation_error", "value", vendorMessage(error, "Value evaluation failed.")) };
  }
  if (rawValue === null || rawValue === undefined) {
    return { failure: failure("value_missing", "value", "The value expression returned null or a missing field.") };
  }
  if (draft.valueType === "numeric") {
    if (!isNumericValue(rawValue)) return { failure: failure("value_not_numeric", "value", "The value expression did not return a number.") };
    const text = valueText(rawValue);
    if (text === null) return { failure: failure("numeric_not_representable", "value", "The numeric value cannot be represented.") };
    return { value: { type: "numeric", value: text } };
  }
  if (typeof rawValue !== "string") return { failure: failure("value_not_string", "value", "The value expression did not return a string.") };
  return { value: { type: "string", value: rawValue } };
}

function cappedItems(items: PreviewRow[], summary: PreviewResult["summary"]): Pick<PreviewResult, "items" | "truncated" | "summary"> {
  return { items: items.slice(0, MAX_PREVIEW_ROWS), truncated: items.length > MAX_PREVIEW_ROWS, summary };
}

export function previewDefinition(draft: ResolvedDefinitionDraft, eventJson: string, now = Math.floor(Date.now() / 1000)): PreviewResult {
  const diagnostics = validateZenExpressions(draft.valueExpression, draft.filterExpression);
  if (diagnostics.length) {
    const first = diagnostics[0]!;
    const itemFailure = failure("expression_invalid", first.section, first.message);
    return emptyResult({ outcome: "error", message: first.message }, { ...draft.rowSource, candidates: 0 }, { emitted: 0, missed: 0, failed: 1 }, { diagnostics, failure: itemFailure });
  }
  if (draft.rowSource.kind === "event" && draft.labels.some((label) => label.source === "item")) {
    const itemFailure = failure("label_extraction_failed", "labels", "Item-scoped labels require an array row source.");
    return emptyResult({ outcome: "error", message: itemFailure.message }, { ...draft.rowSource, candidates: 0 }, { emitted: 0, missed: 0, failed: 1 }, { failure: itemFailure });
  }

  const parsed = parseEvent(eventJson);
  if (isPreviewFailure(parsed)) {
    return emptyResult({ outcome: "error" }, { ...draft.rowSource, candidates: 0 }, { emitted: 0, missed: 0, failed: 1 }, { failure: parsed });
  }
  const event = parsed;
  const filterResult = filterFailureResult(draft, event);
  if (filterResult) return filterResult;
  const filter: PreviewResult["filter"] = { outcome: "passed" };

  let candidates: number;
  let candidateItems: unknown[];
  if (draft.rowSource.kind === "event") {
    candidates = 1;
    candidateItems = [event];
  } else {
    const source = readPath(event, draft.rowSource.path);
    if (source === null || source === undefined) {
      const itemFailure = failure("array_source_missing", "rowSource", `Array source “${draft.rowSource.path}” is missing or null.`);
      return emptyResult(filter, { ...draft.rowSource, candidates: 0 }, { emitted: 0, missed: 1, failed: 0 }, { failure: itemFailure });
    }
    if (!Array.isArray(source)) {
      const itemFailure = failure("array_source_not_array", "rowSource", `Array source “${draft.rowSource.path}” is not an array.`);
      return emptyResult(filter, { ...draft.rowSource, candidates: 0 }, { emitted: 0, missed: 0, failed: 1 }, { failure: itemFailure });
    }
    candidates = source.length;
    if (source.length > MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT) {
      const itemFailure = failure("array_items_limit_exceeded", "rowSource", `Array source contains more than ${MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT} items.`);
      return emptyResult(filter, { ...draft.rowSource, candidates }, { emitted: 0, missed: 0, failed: 1 }, { failure: itemFailure });
    }
    if (source.length === 0) return emptyResult(filter, { ...draft.rowSource, candidates: 0 }, { emitted: 0, missed: 0, failed: 0 });
    candidateItems = source;
  }

  const sharedLabels = extractLabels(draft, event, null, "event");
  if (sharedLabels.failure) {
    return sharedFailure(draft, filter, candidates, sharedLabels.failure);
  }
  const timestamp = resolveTimestamp(draft, event, now);
  if (!timestamp) {
    const itemFailure = failure("timestamp_extraction_failed", "timestamp", "The timestamp could not be resolved under the selected failure policy.");
    return sharedFailure(draft, filter, candidates, itemFailure);
  }

  const items: PreviewRow[] = [];
  let emitted = 0;
  let missed = 0;
  let failed = 0;

  for (let index = 0; index < candidateItems.length; index += 1) {
    const candidate = candidateItems[index];
    const itemIndex = draft.rowSource.kind === "array" ? index : null;
    if (draft.rowSource.kind === "array" && (!candidate || typeof candidate !== "object" || Array.isArray(candidate) || isExactJsonNumber(candidate))) {
      const itemFailure = failure("array_item_not_object", "rowSource", "Array item must be an object.");
      failed += 1;
      items.push({ itemIndex, outcome: "failed", failure: itemFailure });
      continue;
    }
    const item = draft.rowSource.kind === "array" ? candidate as Record<string, unknown> : null;
    const value = evaluateValue(draft, event, item);
    if ("failure" in value) {
      if (value.failure.code === "value_missing") missed += 1;
      else failed += 1;
      items.push({ itemIndex, outcome: value.failure.code === "value_missing" ? "missed" : "failed", failure: value.failure });
      continue;
    }
    let labels = sharedLabels;
    if (draft.rowSource.kind === "array") {
      const itemLabels = extractLabels(draft, event, item, "item");
      if (itemLabels.failure) {
        failed += 1;
        items.push({ itemIndex, outcome: "failed", failure: itemLabels.failure });
        continue;
      }
      labels = { labels: orderedLabels(draft, sharedLabels.labels, itemLabels.labels), failure: null };
    }
    emitted += 1;
    items.push({ itemIndex, outcome: "emitted", value: value.value, labels: labels.labels });
  }

  return {
    diagnostics: [],
    filter,
    rowSource: { ...draft.rowSource, candidates },
    ...cappedItems(items, { emitted, missed, failed }),
    timestamp,
  };
}

export type { ExactJsonNumber };
