import type { DescriptorSelector, LabelDeclaration, TaggedScalar, TimestampSource } from "../db/metadata-types";

export type DescriptorDraft = { name: string; selectors: DescriptorSelector[] };
export type DefinitionDraftModel = {
  name: string;
  description: string;
  enabled: boolean;
  descriptorIds: string[];
  valueExpression: string;
  filterExpression: string;
  valueType: "numeric" | "string";
  granularitySeconds: string;
  labels: LabelDeclaration[];
  timestampSource: TimestampSource;
};

export const GRANULARITY_PRESETS = [
  { name: "Spillway", seconds: 5 },
  { name: "Bayou", seconds: 30 },
  { name: "Backwater", seconds: 60 },
] as const;

const DECIMAL_MAX_MANTISSA = BigInt("79228162514264337593543950335");
const CANONICAL_DECIMAL = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/;

function normalizeStaticPath(path: string): string | null {
  const trimmed = path.trim();
  const normalized = trimmed.startsWith("$.") ? trimmed.slice(2) : trimmed;
  if (
    !normalized ||
    normalized.startsWith("$") ||
    normalized.includes("[") ||
    normalized.includes("]") ||
    normalized.includes("*") ||
    normalized.split(".").some((segment) => segment.length === 0)
  ) return null;
  return normalized;
}

export function emptyTaggedScalar(type: TaggedScalar["type"]): TaggedScalar {
  if (type === "null") return { type };
  if (type === "boolean") return { type, value: true };
  return { type, value: "" };
}

export function moveItem<T>(items: readonly T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= items.length || to >= items.length) return [...items];
  const result = [...items];
  const [item] = result.splice(from, 1);
  result.splice(to, 0, item);
  return result;
}

function validDecimal(value: string): boolean {
  if (!CANONICAL_DECIMAL.test(value)) return false;
  if (value.startsWith("-0") && !/[1-9]/.test(value)) return false;
  const unsigned = value.startsWith("-") ? value.slice(1) : value;
  const [integer, fraction] = unsigned.split(".");
  if (fraction?.endsWith("0") || (fraction?.length ?? 0) > 28) return false;
  return BigInt(`${integer}${fraction ?? ""}`) <= DECIMAL_MAX_MANTISSA;
}

export function validateDescriptorDraft(draft: DescriptorDraft): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!draft.name.trim()) errors.name = "Enter a descriptor name.";
  if (!draft.selectors.length) errors.selectors = "Add at least one selector.";
  draft.selectors.forEach((selector, index) => {
    if (!normalizeStaticPath(selector.path)) errors[`selectors.${index}.path`] = "Use a dotted object path without arrays or wildcards.";
    // A key selector has no expected value, so there is no decimal to check.
    if (selector.expected?.type === "number" && !validDecimal(selector.expected.value)) {
      errors[`selectors.${index}.value`] = "Use a canonical decimal without an exponent, trailing zero, or unsafe rounding.";
    }
  });
  return errors;
}

export function validateDefinitionDraft(draft: DefinitionDraftModel): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!draft.name.trim()) errors.name = "Enter a definition name.";
  if (!draft.valueExpression.trim()) errors.valueExpression = "Enter a value expression.";
  const granularity = Number(draft.granularitySeconds);
  if (!/^\d+$/.test(draft.granularitySeconds) || !Number.isSafeInteger(granularity) || granularity < 1) {
    errors.granularitySeconds = "Use a positive whole number of seconds.";
  }
  const names = new Set<string>();
  draft.labels.forEach((label, index) => {
    const name = label.name.trim();
    if (!name) errors[`labels.${index}.name`] = "Enter an output name.";
    else if (names.has(name)) errors[`labels.${index}.name`] = "Label output names must be unique.";
    names.add(name);
    if (!normalizeStaticPath(label.path)) errors[`labels.${index}.path`] = "Use a dotted object path.";
  });
  if (draft.timestampSource.kind === "field" && !normalizeStaticPath(draft.timestampSource.path)) {
    errors["timestampSource.path"] = "Use a dotted object path.";
  }
  if (draft.enabled && draft.descriptorIds.length === 0) {
    errors.descriptorIds = "Enabled definitions require an active descriptor.";
  }
  return errors;
}

export function granularityPreset(seconds: string): string {
  const value = Number(seconds);
  return GRANULARITY_PRESETS.find((preset) => preset.seconds === value)?.name ?? "Custom";
}

export function definitionPayload(draft: DefinitionDraftModel) {
  return { ...draft, granularitySeconds: Number(draft.granularitySeconds) };
}

export function isBreakingDefinitionEdit(current: {
  valueExpression: string;
  valueType: "numeric" | "string";
  labels: LabelDeclaration[];
  granularitySeconds: number;
  timestampSource: "wall_clock" | "field";
  timestampPath: string | null;
  timestampEncoding: "epoch_seconds" | "epoch_millis" | "iso8601" | null;
}, draft: DefinitionDraftModel): boolean {
  const source = draft.timestampSource.kind === "wallClock" ? {
    kind: "wall_clock", path: null, encoding: null,
  } : {
    kind: "field",
    path: normalizeStaticPath(draft.timestampSource.path),
    encoding: ({ epochSeconds: "epoch_seconds", epochMillis: "epoch_millis", iso8601: "iso8601" } as const)[draft.timestampSource.encoding],
  };
  return current.valueExpression.trim() !== draft.valueExpression.trim()
    || current.valueType !== draft.valueType
    || JSON.stringify(current.labels) !== JSON.stringify(draft.labels.map((label) => ({ ...label, path: normalizeStaticPath(label.path) })))
    || current.timestampSource !== source.kind
    || current.timestampPath !== source.path
    || current.timestampEncoding !== source.encoding
    || Number(draft.granularitySeconds) < current.granularitySeconds;
}
