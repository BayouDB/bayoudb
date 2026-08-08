import { z } from "zod";

import {
  isMetricName,
  METRIC_NAME_FORMAT_MESSAGE,
} from "../validation/metric-name";
import { refineSampleTtlHours } from "./sampling-model";
import type {
  DefinitionDescriptor,
  DescriptorSelector,
  KeyBindingEntry,
  RowSource,
  ScopedLabelDeclaration,
  TaggedScalar,
  TimestampSource,
} from "../db/metadata-types";
import {
  effectiveTimestampSource,
  timestampIdentitiesEqual,
  timestampSourceFromColumns,
} from "../db/timestamps";

export type DescriptorDraft = {
  name: string;
  selectors: DescriptorSelector[];
  /** The default inheriting metrics on this descriptor evaluate with. */
  timestampSource: TimestampSource;
};
export type DefinitionDraftModel = {
  /** Where the metric is filed. Changing it on an edit is a catalog-only move. */
  namespaceId: string;
  name: string;
  description: string;
  enabled: boolean;
  /** Scheduling associations, each optionally narrowed to an index binding. */
  descriptors: DefinitionDescriptor[];
  valueExpression: string;
  filterExpression: string;
  valueType: "numeric" | "string";
  rowSource: RowSource;
  granularitySeconds: string;
  labels: ScopedLabelDeclaration[];
  /** `null` inherits the selected descriptors' common default. */
  timestampSource: TimestampSource | null;
};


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


/** Proposed output name for a label path while an operator is typing it. */
export function labelOutputName(path: string): string {
  return path.trim().replace(/^\$\./, "").split(".").filter(Boolean).at(-1) ?? "";
}

/** Updates an automatic proposal without overwriting an operator's override. */
export function nextLabelOutputName(currentName: string, previousPath: string, nextPath: string): string | null {
  const previousProposal = labelOutputName(previousPath);
  if (currentName.trim() && currentName.trim() !== previousProposal) return null;
  return labelOutputName(nextPath);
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

/**
 * A catalog `key_values` entry (JSON-encoded scalar text) as a tagged scalar.
 *
 * Strings, `true`/`false`, and `null` round-trip through `JSON.parse` exactly.
 * **Numbers keep their verbatim text.** The catalog's number text is already
 * canonical — the engine writes `Decimal::normalize().to_string()` — and it can
 * hold integers past 2^53 and decimals JavaScript cannot represent, so
 * `String(JSON.parse(text))` would round the value. A rounded binding value is
 * the worst kind of wrong: it commits cleanly, hashes to a combination no event
 * ever produces, and the metric silently never fires. Returns `null` for text
 * no tagged scalar can carry, so an unrepresentable value is dropped at the
 * source rather than widening a binding later.
 */
export function taggedScalarFromKeyValue(text: string): TaggedScalar | null {
  if (text === "null") return { type: "null" };
  if (text === "true") return { type: "boolean", value: true };
  if (text === "false") return { type: "boolean", value: false };
  if (text.startsWith("\"")) {
    try {
      const parsed: unknown = JSON.parse(text);
      return typeof parsed === "string" ? { type: "string", value: parsed } : null;
    } catch {
      return null;
    }
  }
  return validDecimal(text) ? { type: "number", value: text } : null;
}

/** Inverse of `taggedScalarFromKeyValue`: the catalog `key_values` text for a bound scalar. */
export function keyValueFromTaggedScalar(scalar: TaggedScalar): string {
  switch (scalar.type) {
    case "string": return JSON.stringify(scalar.value);
    // Verbatim, for the same reason the forward direction never parses it.
    case "number": return scalar.value;
    case "boolean": return scalar.value ? "true" : "false";
    case "null": return "null";
  }
}

/**
 * A wizard value selection (key path -> chosen catalog value texts) as an
 * association's index binding.
 *
 * A path with an empty selection is not a binding on the empty set; it means
 * "every value of this key" (docs/architecture/events.md § Index Bindings), so it is dropped and
 * stays a wildcard. When nothing at all is selected the association must
 * serialize with no `keyBinding` rather than an empty array, hence `undefined`.
 * Values the catalog rendered in a form no tagged scalar can carry are skipped;
 * callers offer only representable values, so this is a guard, not a path.
 */
export function keyBindingFromSelection(selection: Record<string, readonly string[]>): KeyBindingEntry[] | undefined {
  const entries: KeyBindingEntry[] = [];
  for (const [path, texts] of Object.entries(selection)) {
    const values = texts.map(taggedScalarFromKeyValue).filter((scalar) => scalar !== null);
    if (values.length) entries.push({ path, values });
  }
  return entries.length ? entries : undefined;
}

/** Reopen a saved binding as the wizard's per-path value selection. */
export function selectionFromKeyBinding(binding: readonly KeyBindingEntry[] | undefined): Record<string, string[]> {
  const selection: Record<string, string[]> = {};
  for (const { path, values } of binding ?? []) selection[path] = values.map(keyValueFromTaggedScalar);
  return selection;
}

/**
 * A binding rendered for people: one `path = value | value` line per bound
 * path, values as they read rather than as they are encoded (`login`, not
 * `"login"`). An absent binding produces no lines at all; whether that reads
 * as "every value" is the view's phrasing to choose, not the model's.
 */
export function keyBindingLines(binding: readonly KeyBindingEntry[] | undefined): string[] {
  return (binding ?? []).map(({ path, values }) =>
    `${path} = ${values.map((scalar) => scalar.type === "null" ? "null" : String(scalar.value)).join(" | ")}`);
}

const taggedScalar = z.discriminatedUnion("type", [
  z.object({ type: z.literal("string"), value: z.string() }),
  z.object({ type: z.literal("number"), value: z.string() }),
  z.object({ type: z.literal("boolean"), value: z.boolean() }),
  z.object({ type: z.literal("null") }),
]);

const timestampSourceShape = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("wallClock") }),
  z.object({
    kind: z.literal("field"),
    path: z.string(),
    encoding: z.enum(["epochSeconds", "epochMillis", "iso8601"]),
    onFailure: z.enum(["wallClockFallback", "rejectOutput"]),
  }),
]);

const descriptorDraftShape = z.object({
  name: z.string(),
  selectors: z.array(z.object({ path: z.string(), expected: taggedScalar.optional() })),
  timestampSource: timestampSourceShape,
});

/**
 * Exported so the descriptor wizard's combined form — draft plus retention
 * controls, one `useForm` — reuses exactly these issues rather than
 * re-deriving them.
 */
export function refineDescriptorDraft(
  draft: z.infer<typeof descriptorDraftShape>,
  ctx: z.RefinementCtx,
): void {
  if (!draft.name.trim()) {
    ctx.addIssue({ code: "custom", path: ["name"], message: "Enter a descriptor name." });
  }
  if (!draft.selectors.length) {
    ctx.addIssue({ code: "custom", path: ["selectors"], message: "Add at least one selector." });
  }
  draft.selectors.forEach((selector, index) => {
    if (!normalizeStaticPath(selector.path)) {
      ctx.addIssue({
        code: "custom",
        path: ["selectors", index, "path"],
        message: "Use a dotted object path without arrays or wildcards.",
      });
    }
    // A key selector has no expected value, so there is no decimal to check.
    if (selector.expected?.type === "number" && !validDecimal(selector.expected.value)) {
      ctx.addIssue({
        code: "custom",
        path: ["selectors", index, "value"],
        message: "Use a canonical decimal without an exponent, trailing zero, or unsafe rounding.",
      });
    }
  });
  if (draft.timestampSource.kind === "field" && !normalizeStaticPath(draft.timestampSource.path)) {
    ctx.addIssue({
      code: "custom",
      path: ["timestampSource", "path"],
      message: "Use a dotted object path.",
    });
  }
}

export const descriptorDraftSchema = descriptorDraftShape.superRefine(refineDescriptorDraft);

/** What `DescriptorWizardView` actually drives: the draft plus its retention controls, one form. */
export const descriptorFormSchema = descriptorDraftShape
  .extend({ samplingEnabled: z.boolean(), ttlHours: z.string() })
  .superRefine((value, ctx) => {
    refineDescriptorDraft(value, ctx);
    refineSampleTtlHours(value.ttlHours, ctx, ["ttlHours"]);
  });

export const definitionDraftSchema = z
  .object({
    namespaceId: z.string().min(1, "Choose a namespace"),
    name: z.string(),
    description: z.string(),
    enabled: z.boolean(),
    descriptors: z.array(
      z.object({
        descriptorId: z.string(),
        keyBinding: z
          .array(z.object({ path: z.string(), values: z.array(taggedScalar) }))
          .optional(),
      }),
    ),
    valueExpression: z.string(),
    filterExpression: z.string(),
    valueType: z.enum(["numeric", "string"]),
    rowSource: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("event") }),
      z.object({ kind: z.literal("array"), path: z.string() }),
    ]),
    granularitySeconds: z.string(),
    labels: z.array(z.object({
      name: z.string(),
      path: z.string(),
      source: z.enum(["event", "item"]),
    })),
    // Nullable: the wizard's "Descriptor default" choice is the absence of an
    // override, not a materialized copy of whatever the descriptor says today.
    timestampSource: timestampSourceShape.nullable(),
  })
  .superRefine((draft, ctx) => {
    if (!isMetricName(draft.name)) {
      ctx.addIssue({ code: "custom", path: ["name"], message: METRIC_NAME_FORMAT_MESSAGE });
    }
    if (!draft.valueExpression.trim()) {
      ctx.addIssue({
        code: "custom",
        path: ["valueExpression"],
        message: "Enter a value expression.",
      });
    }
    const granularity = Number(draft.granularitySeconds);
    if (
      !/^\d+$/.test(draft.granularitySeconds) ||
      !Number.isSafeInteger(granularity) ||
      granularity < 1
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["granularitySeconds"],
        message: "Use a positive whole number of seconds.",
      });
    }
    if (draft.rowSource.kind === "array" && !normalizeStaticPath(draft.rowSource.path)) {
      ctx.addIssue({
        code: "custom",
        path: ["rowSource", "path"],
        message: "Use a dotted object path.",
      });
    }
    const names = new Set<string>();
    draft.labels.forEach((label, index) => {
      const name = label.name.trim();
      if (!name) {
        ctx.addIssue({
          code: "custom",
          path: ["labels", index, "name"],
          message: "Enter an output name.",
        });
      } else if (names.has(name)) {
        ctx.addIssue({
          code: "custom",
          path: ["labels", index, "name"],
          message: "Label output names must be unique.",
        });
      }
      names.add(name);
      if (!normalizeStaticPath(label.path)) {
        ctx.addIssue({
          code: "custom",
          path: ["labels", index, "path"],
          message: "Use a dotted object path.",
        });
      }
      if (label.source === "item" && draft.rowSource.kind !== "array") {
        ctx.addIssue({
          code: "custom",
          path: ["labels", index, "source"],
          message: "Item labels require an array row source.",
        });
      }
    });
    if (draft.timestampSource?.kind === "field" && !normalizeStaticPath(draft.timestampSource.path)) {
      ctx.addIssue({
        code: "custom",
        path: ["timestampSource", "path"],
        message: "Use a dotted object path.",
      });
    }
    if (draft.enabled && draft.descriptors.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["descriptors"],
        message: "Enabled definitions require an active descriptor.",
      });
    }
    const associated = new Set<string>();
    for (const { descriptorId } of draft.descriptors) {
      if (associated.has(descriptorId)) {
        ctx.addIssue({
          code: "custom",
          path: ["descriptors"],
          message: "Associate each descriptor at most once.",
        });
      }
      associated.add(descriptorId);
    }
  });


export function definitionPayload(draft: DefinitionDraftModel) {
  return { ...draft, granularitySeconds: Number(draft.granularitySeconds) };
}

/** The database-shaped timestamp columns as they arrive on a saved row. */
type TimestampFields = {
  timestampSource: "wall_clock" | "field" | null;
  timestampPath: string | null;
  timestampEncoding: "epoch_seconds" | "epoch_millis" | "iso8601" | null;
  timestampFailurePolicy: "wall_clock_fallback" | "reject_output" | null;
};

/**
 * Whether an edit changes metric *identity* and therefore has to mint a new
 * version rather than continue the existing series.
 *
 * Deliberately blind to descriptor associations and their index bindings, and
 * to `filter_expression`, for one shared reason: those decide *which events
 * feed* the metric, not the meaning, type, or label shape of what is extracted
 * from them (docs/architecture/events.md § Index Bindings). Narrowing a binding from every
 * `eventName` to `login` leaves every already-stored point still meaning what
 * it meant. Coarsening granularity is likewise continuous; refining it is not,
 * because old buckets cannot be split.
 *
 * Associations *are* consulted for one narrow purpose: an inheriting metric
 * takes its timestamp from them, so re-pointing it at descriptors whose common
 * default reads a different field does change what its points mean. This
 * mirrors the server rule exactly so the confirmation the operator sees matches
 * what the save then does.
 */
export function isBreakingDefinitionEdit(
  current: {
    valueExpression: string;
    valueType: "numeric" | "string";
    rowSource: RowSource;
    labels: ScopedLabelDeclaration[];
    granularitySeconds: number;
    descriptors: readonly { id: string }[];
  } & TimestampFields,
  draft: DefinitionDraftModel,
  descriptors: readonly ({ id: string } & TimestampFields)[],
): boolean {
  const defaultsById = new Map(descriptors.map((descriptor) => [
    descriptor.id,
    timestampSourceFromColumns(descriptor, `descriptor ${descriptor.id}`),
  ]));
  const defaultsFor = (ids: readonly string[]): TimestampSource[] => ids
    .map((id) => defaultsById.get(id) ?? null)
    .filter((policy): policy is TimestampSource => policy !== null);

  const currentOverride = timestampSourceFromColumns(current, "saved definition");
  const draftOverride = draft.timestampSource === null ? null
    : draft.timestampSource.kind === "wallClock" ? draft.timestampSource
    : { ...draft.timestampSource, path: normalizeStaticPath(draft.timestampSource.path) ?? draft.timestampSource.path };

  let timestampBreaking: boolean;
  try {
    const currentEffective = effectiveTimestampSource(
      currentOverride,
      defaultsFor(current.descriptors.map(({ id }) => id)),
    );
    const draftEffective = effectiveTimestampSource(
      draftOverride,
      defaultsFor(draft.descriptors.map(({ descriptorId }) => descriptorId)),
    );
    timestampBreaking = (currentOverride === null) !== (draftOverride === null)
      || !timestampIdentitiesEqual(currentEffective, draftEffective);
  } catch {
    // Conflicting inherited defaults have no effective policy to compare. The
    // wizard already blocks saving in that state; warning is the safe answer.
    timestampBreaking = true;
  }

  const draftRowSource: RowSource = draft.rowSource.kind === "array"
    ? { kind: "array", path: normalizeStaticPath(draft.rowSource.path) ?? draft.rowSource.path }
    : { kind: "event" };
  return current.valueExpression.trim() !== draft.valueExpression.trim()
    || current.valueType !== draft.valueType
    || JSON.stringify(current.rowSource) !== JSON.stringify(draftRowSource)
    || JSON.stringify(current.labels) !== JSON.stringify(draft.labels.map((label) => ({
      ...label,
      path: normalizeStaticPath(label.path) ?? label.path,
    })))
    || timestampBreaking
    || Number(draft.granularitySeconds) < current.granularitySeconds;
}
