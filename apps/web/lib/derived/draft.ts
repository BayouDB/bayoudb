/**
 * The one derived-metric draft shape, shared by the browser authoring model,
 * the control-plane routes, and the repository.
 *
 * A draft is deliberately *wider* than a published version: it carries the
 * operator's confirmations (`aggregationConfirmed`, `driverMappingConfirmed`,
 * `confirmedBroadcastDimensionIds`) and permits a not-yet-mapped driver
 * dimension. None of that is retained. A published version is by construction
 * complete, so the absence of a persisted mapping means broadcast rather than
 * "unanswered".
 *
 * This module is DOM-free and does no I/O. Everything here can be decided from
 * the draft alone; the checks that need the pinned sources' own metadata live
 * in `lib/db/derived.ts`, which can read them.
 */

import { calculationSchema, calculationErrors, usedCalculationSlots } from "./calculations";
import { validOffsetSeconds, OFFSET_ERROR } from "../query/offset";
import { validationError, type FieldErrors } from "../errors/application-error";
import {
  isMetricName,
  METRIC_NAME_FORMAT_MESSAGE,
  normalizeMetricName,
} from "../validation/metric-name";
import {
  MAX_DERIVED_DIMENSIONS,
  MAX_DERIVED_FORMULA_NODES,
  MAX_DERIVED_INPUTS,
  MAX_DERIVED_SLOT,
  MIN_DERIVED_INPUTS,
  type DerivedCalculation,
  type DerivedAggregation,
  type DerivedFormulaNode,
  type DerivedLabelMapping,
  type DerivedMissingPolicy,
  type DerivedStoredFilter,
} from "../db/metadata-types";
import {
  MAX_FILTER_VALUES,
  MAX_GROUP_BY_LABELS,
  MAX_LABEL_FILTERS,
  MAX_QUERY_POINTS,
  MAX_QUERY_RANGE_MS,
  MAX_QUERY_SERIES,
  type LabelFilter,
} from "../query/contract";
import { FormulaShapeError, walkFormula } from "./formula";

export type DerivedDraftInput = {
  /** Stable identity inside the version. Never an array index. */
  slot: number;
  alias: string;
  sourceDefinitionId: string;
  sourceMetricVersionId: string;
  aggregation: DerivedAggregation;
  percentileLevel: number | null;
  /**
   * Draft-only. A pin replaced by `review-source-update` comes back
   * unconfirmed so the operator has to look at the aggregate again before it
   * can be published.
   */
  aggregationConfirmed: boolean;
  filters: DerivedStoredFilter[];
  labelMappings: DerivedLabelMapping[];
  /**
   * Draft-only. Broadcasting one input's single value across a dimension is a
   * deliberate choice, not a default, so it is confirmed here and then implied
   * by the absence of a mapping in the published row.
   */
  confirmedBroadcastDimensionIds: string[];
  missingPolicy: DerivedMissingPolicy;
  offsetSeconds?: number;
};

export type DerivedDraftDimension = {
  id: string;
  name: string;
  /** Null only in a draft returned for source review. */
  driverSourceLabelName: string | null;
  driverMappingConfirmed: boolean;
};

export type DerivedMetricDraft = {
  calculations?: DerivedCalculation[];
  /**
   * The namespace this derived metric belongs to. Required, and required to
   * match every input's source namespace: an input is pinned by UUID, so a
   * cross-namespace pin would otherwise be invisible until a query resolved it.
   */
  namespaceId: string;
  name: string;
  description: string | null;
  enabled: boolean;
  outputUnit: string | null;
  inputs: DerivedDraftInput[];
  driverSlot: number;
  outputDimensions: DerivedDraftDimension[];
  formulaAst: DerivedFormulaNode;
};

const SCALAR_AGGREGATIONS: Record<DerivedAggregation, true> = {
  count: true,
  min: true,
  max: true,
  sum: true,
  avg: true,
  first: true,
  last: true,
  variance: true,
  stddev: true,
  approx_distinct: true,
  percentile: true,
};

const FILTER_OPERATORS: Record<DerivedStoredFilter["op"], true> = {
  in: true,
  not_in: true,
  not_like: true,
};

const BINARY_OPERATORS: Record<"+" | "-" | "*" | "/", true> = {
  "+": true,
  "-": true,
  "*": true,
  "/": true,
};

function trimmedOrNull(value: string | null): string | null {
  const trimmed = (value ?? "").trim();
  return trimmed.length ? trimmed : null;
}

/**
 * Normalize presentation-only differences away before anything compares two
 * drafts. Order is preserved because it *is* presentation order; identity is
 * resolved through slots and dimension IDs everywhere else.
 */
export function normalizeDerivedDraft(draft: DerivedMetricDraft): DerivedMetricDraft {
  return {
    namespaceId: draft.namespaceId,
    name: normalizeMetricName(draft.name),
    description: trimmedOrNull(draft.description),
    enabled: draft.enabled,
    // A display hint, never a conversion instruction: blank collapses to "no
    // hint" so an empty box and an absent field cannot mean two things.
    outputUnit: trimmedOrNull(draft.outputUnit),
    driverSlot: draft.driverSlot,
    inputs: draft.inputs.map((input) => ({
      ...input,
      alias: input.alias.trim(),
      percentileLevel: input.aggregation === "percentile" ? input.percentileLevel : null,
      filters: input.filters.map((filter) => ({ ...filter, values: [...filter.values] })),
      labelMappings: [...input.labelMappings].sort((a, b) => (a.outputDimensionId < b.outputDimensionId ? -1 : a.outputDimensionId > b.outputDimensionId ? 1 : 0)),
      confirmedBroadcastDimensionIds: [...new Set(input.confirmedBroadcastDimensionIds)].sort(),
    })),
    outputDimensions: draft.outputDimensions.map((dimension) => ({
      ...dimension,
      name: dimension.name.trim(),
      driverSourceLabelName: trimmedOrNull(dimension.driverSourceLabelName),
    })),
    formulaAst: draft.formulaAst,
    calculations: (draft.calculations ?? []).map(c => ({ ...c, alias: c.alias.trim(), inputSlots: [...c.inputSlots] })),
  };
}

function push(fields: FieldErrors, key: string, message: string): void {
  (fields[key] ??= []).push(message);
}

/**
 * The user-facing alias a formula names an input by. It has to be a plain
 * lowercase identifier because the wizard's formula field lexes it out of free
 * text; anything else could not be written back unambiguously.
 */
export const DERIVED_ALIAS = /^[a-z_][a-z0-9_]*$/;

/**
 * The four distinct questions a draft is asked. A boolean cannot express them:
 * a preview is deliberately run *against* an incomplete draft, and answering
 * it with publish-grade rules is what makes an authorable draft come back as
 * `Request validation failed`.
 *
 * - `alignment_preview` executes aggregation, alignment, and the join, but no
 *   formula, so it ignores the name, the draft-only confirmations, and the
 *   formula entirely.
 * - `calculation_preview` also compiles the formula, so it adds every AST rule
 *   but still ignores the name and the confirmations.
 * - `publish` adds the non-empty name and the confirmations, which are the
 *   assertions a published row is not allowed to be missing.
 *
 * There is no default: a write caller that silently fell through to a preview
 * mode would publish a draft nobody confirmed.
 */
export type DerivedDraftValidationMode = "publish" | "alignment_preview" | "calculation_preview";

/**
 * Every §12 rejection that can be decided without reading the pinned sources.
 * Returns field errors rather than throwing so a caller can merge these with
 * the source-dependent diagnostics and report both in one response.
 */
export function validateDerivedDraftShape(
  draft: DerivedMetricDraft,
  mode: DerivedDraftValidationMode,
): FieldErrors {
  const publishing = mode === "publish";
  const checksFormula = mode !== "alignment_preview";
  const fields: FieldErrors = {};

  // Self-describing, because this string is rendered in a flat list of
  // blocking reasons where "must not be empty" names nothing.
  if (publishing && !draft.name) push(fields, "name", "the equation needs a name before it can be published");
  else if (publishing && !isMetricName(draft.name)) push(fields, "name", METRIC_NAME_FORMAT_MESSAGE);

  const { inputs } = draft;
  const calculations = draft.calculations ?? [];
  // Catalog pages read these fields together. Stored filters, mappings and
  // descriptions have independent projections and are excluded here.
  if (publishing) {
    const utf8 = new TextEncoder();
    if (draft.outputUnit && utf8.encode(draft.outputUnit).length > 256) {
      push(fields, "outputUnit", "must be at most 256 UTF-8 bytes");
    }
    if (inputs.some(input => input.alias.length > 128)) push(fields, "inputs", "aliases must be at most 128 characters");
    if (calculations.some(c => c.alias.length > 128)) push(fields, "calculations", "aliases must be at most 128 characters");
    const metadata = JSON.stringify([draft.name, draft.outputDimensions, calculations, inputs.map(input => input.alias)]);
    if (utf8.encode(metadata).length > 32768) {
      push(fields, "outputDimensions", "combined name, dimensions, calculations and aliases must fit in 32 KiB");
    }
  }
  for (const error of calculationErrors(inputs, calculations)) push(fields, "calculations", error);
  if (inputs.length < MIN_DERIVED_INPUTS || inputs.length > MAX_DERIVED_INPUTS) {
    push(fields, "inputs", `must contain between ${MIN_DERIVED_INPUTS} and ${MAX_DERIVED_INPUTS} inputs`);
  }

  const bySlot = new Map<number, DerivedDraftInput>();
  const aliases = new Set<string>();
  let totalFilters = 0;
  for (const input of inputs) {
    if (!Number.isSafeInteger(input.slot) || input.slot < 0 || input.slot > MAX_DERIVED_SLOT) {
      push(fields, "inputs", `slot ${input.slot} must be a whole number from 0 through ${MAX_DERIVED_SLOT}`);
      continue;
    }
    if (bySlot.has(input.slot)) {
      push(fields, "inputs", `slot ${input.slot} is used more than once`);
      continue;
    }
    bySlot.set(input.slot, input);
    if (!input.alias) push(fields, "inputs", `slot ${input.slot} needs an alias`);
    else if (!DERIVED_ALIAS.test(input.alias)) {
      push(fields, "inputs", `alias ${input.alias} must start with a lowercase letter or underscore and use only lowercase letters, digits, and underscores`);
    } else if (aliases.has(input.alias)) push(fields, "inputs", `alias ${input.alias} is used more than once`);
    else aliases.add(input.alias);

    if (!SCALAR_AGGREGATIONS[input.aggregation]) {
      push(fields, "inputs", `slot ${input.slot} has an unsupported aggregation`);
    }
    const level = input.percentileLevel;
    if (input.aggregation === "percentile") {
      if (level === null || !Number.isFinite(level) || level <= 0 || level >= 1) {
        push(fields, "inputs", `slot ${input.slot} needs one finite percentile level strictly between 0 and 1`);
      }
    } else if (level !== null) {
      push(fields, "inputs", `slot ${input.slot} carries a percentile level without the percentile aggregation`);
    }
    if (publishing && !input.aggregationConfirmed) {
      push(fields, "inputs", `slot ${input.slot} has an unconfirmed aggregate`);
    }

    if (!validOffsetSeconds(input.offsetSeconds ?? 0)) push(fields, "inputs", `slot ${input.slot}: ${OFFSET_ERROR}`);
    totalFilters += input.filters.length;
    for (const filter of input.filters) {
      if (!filter.label) push(fields, "filters", `slot ${input.slot} has a filter without a label`);
      if (!FILTER_OPERATORS[filter.op]) push(fields, "filters", `slot ${input.slot} has an unsupported filter operator`);
      if (filter.values.length < 1 || filter.values.length > MAX_FILTER_VALUES || new Set(filter.values).size !== filter.values.length) {
        push(fields, "filters", `slot ${input.slot} filters must carry 1 through ${MAX_FILTER_VALUES} unique values`);
      }
    }
  }
  if (totalFilters > MAX_LABEL_FILTERS) {
    push(fields, "filters", `must contain at most ${MAX_LABEL_FILTERS} filters across every input`);
  }

  const driver = bySlot.get(draft.driverSlot);
  if (!driver) push(fields, "driverSlot", "must name a configured input slot");

  const dimensions = draft.outputDimensions;
  if (dimensions.length > MAX_DERIVED_DIMENSIONS) {
    push(fields, "outputDimensions", `must contain at most ${MAX_DERIVED_DIMENSIONS} dimensions`);
  }
  const dimensionIds = new Set<string>();
  const dimensionNames = new Set<string>();
  for (const dimension of dimensions) {
    if (!dimension.id) push(fields, "outputDimensions", "every dimension needs an id");
    else if (dimensionIds.has(dimension.id)) push(fields, "outputDimensions", `dimension id ${dimension.id} is duplicated`);
    else dimensionIds.add(dimension.id);
    if (!dimension.name) push(fields, "outputDimensions", "every dimension needs a name");
    else if (dimensionNames.has(dimension.name)) push(fields, "outputDimensions", `dimension name ${dimension.name} is duplicated`);
    else dimensionNames.add(dimension.name);
    // A dimension with no driver label cannot be executed at all — the driver
    // has nothing to read its values from — so every mode rejects it. Only
    // publish additionally demands that the operator confirmed it.
    if (dimension.driverSourceLabelName === null) {
      push(fields, "outputDimensions", `dimension ${dimension.name || dimension.id} needs a driver label`);
    } else if (publishing && !dimension.driverMappingConfirmed) {
      push(fields, "outputDimensions", `dimension ${dimension.name || dimension.id} needs a confirmed driver label`);
    }
  }

  for (const [slot, input] of bySlot) {
    const mappedDimensions = new Set<string>();
    const mappedSourceLabels = new Set<string>();
    for (const mapping of input.labelMappings) {
      if (!dimensionIds.has(mapping.outputDimensionId)) {
        push(fields, "labelMappings", `slot ${slot} maps an undeclared dimension`);
        continue;
      }
      if (mappedDimensions.has(mapping.outputDimensionId)) {
        push(fields, "labelMappings", `slot ${slot} maps one dimension more than once`);
        continue;
      }
      mappedDimensions.add(mapping.outputDimensionId);
      if (mappedSourceLabels.has(mapping.sourceLabelName)) {
        push(fields, "labelMappings", `slot ${slot} maps source label ${mapping.sourceLabelName} to more than one dimension`);
      }
      mappedSourceLabels.add(mapping.sourceLabelName);
    }
    const broadcasts = new Set(input.confirmedBroadcastDimensionIds);
    for (const id of broadcasts) {
      if (!dimensionIds.has(id)) push(fields, "labelMappings", `slot ${slot} confirms a broadcast for an undeclared dimension`);
    }
    for (const dimension of dimensions) {
      const mapped = mappedDimensions.has(dimension.id);
      if (slot === draft.driverSlot) {
        // The driver owns the output row set, so it must supply a value for
        // every dimension; a broadcasting driver would emit a row set the
        // dimension cannot label.
        if (!mapped) push(fields, "labelMappings", `the driver must map dimension ${dimension.name || dimension.id}`);
        if (mapped && dimension.driverSourceLabelName !== null) {
          const mapping = input.labelMappings.find((candidate) => candidate.outputDimensionId === dimension.id);
          if (mapping && mapping.sourceLabelName !== dimension.driverSourceLabelName) {
            push(fields, "labelMappings", `the driver mapping for ${dimension.name || dimension.id} disagrees with its declared source label`);
          }
        }
        continue;
      }
      const broadcast = broadcasts.has(dimension.id);
      if (mapped === broadcast) {
        push(
          fields,
          "labelMappings",
          mapped
            ? `slot ${slot} both maps and broadcasts dimension ${dimension.name || dimension.id}`
            : `slot ${slot} must either map or broadcast dimension ${dimension.name || dimension.id}`,
        );
      }
    }
  }

  // Alignment preview projects raw aligned input values and never compiles the
  // formula, so a draft that has no usable formula yet is a perfectly valid
  // alignment question.
  if (checksFormula) {
    try {
      walkFormula(draft.formulaAst, (node) => {
        switch (node.kind) {
          case "input":
            if (!bySlot.has(node.slot) && !calculations.some(c => c.slot === node.slot)) push(fields, "formulaAst", `references slot ${node.slot}, which is not configured`);
            return;
          case "constant":
            if (!Number.isFinite(node.value)) push(fields, "formulaAst", "constants must be finite");
            return;
          case "binary":
            if (!BINARY_OPERATORS[node.op]) push(fields, "formulaAst", "uses an unsupported operator");
            return;
          case "negate":
            return;
          default:
            push(fields, "formulaAst", "contains an unsupported node");
        }
      });
      const referenced = usedCalculationSlots(draft.formulaAst, calculations);
      for (const c of calculations) if (!referenced.has(c.slot)) push(fields, "formulaAst", `does not use calculation ${c.alias}`);
      for (const slot of bySlot.keys()) {
        if (!referenced.has(slot)) push(fields, "formulaAst", `does not use configured slot ${slot}`);
      }
    } catch (error) {
      push(fields, "formulaAst", error instanceof FormulaShapeError ? error.message : "is not a valid formula");
    }
  }

  return fields;
}

/** The lowest slot a new input may take, so removal never renumbers a peer. */
export function nextAvailableSlot(usedSlots: readonly number[]): number {
  const used = new Set(usedSlots);
  for (let slot = 0; slot <= MAX_DERIVED_SLOT; slot += 1) {
    if (!used.has(slot)) return slot;
  }
  throw new Error(`an equation holds at most ${MAX_DERIVED_INPUTS} inputs`);
}

/**
 * Withdraw every alignment answer that a driver change could have invalidated.
 *
 * One rule, shared by the browser's driver transitions and the server's
 * `review-source-update` route, because two implementations of "what does a
 * driver change invalidate" would eventually disagree and leave a draft
 * asserting an alignment against a dimension whose driver label is unknown.
 *
 * Canonical dimension IDs and names survive: the operator's result shape is
 * still what they meant, so the canvas offers those dimensions back as empty
 * sockets rather than making them rebuild it.
 */
export function invalidateDriverAlignment(draft: DerivedMetricDraft): DerivedMetricDraft {
  return {
    ...draft,
    inputs: draft.inputs.map((input) => ({
      ...input,
      labelMappings: [],
      confirmedBroadcastDimensionIds: [],
    })),
    outputDimensions: draft.outputDimensions.map((dimension) => ({
      ...dimension,
      driverSourceLabelName: null,
      driverMappingConfirmed: false,
    })),
  };
}

// ---------------------------------------------------------------------------
// Transport parsing
// ---------------------------------------------------------------------------
//
// Everything below turns *untrusted* JSON into the trusted shapes above. It
// answers one question only — "is this the right shape?" — and never repeats a
// semantic rule `validateDerivedDraftShape` already owns, so a rule can never
// drift between the two. The one exception is the formula node budget: a
// recursive descent has to be bounded before it descends, not after.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asStringArray(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? (value as string[]) : null;
}

/** A timestamp is accepted only in the exact form the API round-trips. */
function canonicalUtcMilliseconds(value: string): number {
  if (!ISO_UTC.test(value)) return NaN;
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) return NaN;
  const normalized = value.includes(".")
    ? value.replace(/\.(\d{1,3})Z$/, (_, fraction: string) => `.${fraction.padEnd(3, "0")}Z`)
    : value.replace(/Z$/, ".000Z");
  return new Date(milliseconds).toISOString() === normalized ? milliseconds : NaN;
}

type NodeBudget = { remaining: number; exhausted: boolean };

/**
 * Structural parse only. Depth, cycles, unknown slots, and slot coverage are
 * `validateDerivedDraftShape`'s job — but the budget must be spent *here*,
 * because an attacker-supplied 100k-deep body would otherwise overflow the
 * stack before any validator saw it.
 */
function parseFormulaNode(value: unknown, budget: NodeBudget): DerivedFormulaNode | null {
  if (budget.remaining <= 0) {
    budget.exhausted = true;
    return null;
  }
  budget.remaining -= 1;
  const node = asObject(value);
  if (!node) return null;
  switch (node.kind) {
    case "input":
      return Number.isSafeInteger(node.slot) ? { kind: "input", slot: node.slot as number } : null;
    case "constant":
      return typeof node.value === "number" ? { kind: "constant", value: node.value } : null;
    case "negate": {
      const operand = parseFormulaNode(node.operand, budget);
      return operand ? { kind: "negate", operand } : null;
    }
    case "binary": {
      if (!BINARY_OPERATORS[node.op as keyof typeof BINARY_OPERATORS]) return null;
      const left = parseFormulaNode(node.left, budget);
      const right = parseFormulaNode(node.right, budget);
      return left && right
        ? { kind: "binary", op: node.op as "+" | "-" | "*" | "/", left, right }
        : null;
    }
    default:
      return null;
  }
}

function parseDraftInput(candidate: unknown, index: number, fields: FieldErrors): DerivedDraftInput | null {
  const at = `input ${index}`;
  const raw = asObject(candidate);
  if (!raw) {
    push(fields, "inputs", `${at} must be an object`);
    return null;
  }
  let ok = true;
  const fail = (key: string, message: string) => {
    ok = false;
    push(fields, key, `${at} ${message}`);
  };

  if (!Number.isSafeInteger(raw.slot)) fail("inputs", "needs a whole-number slot");
  if (typeof raw.alias !== "string") fail("inputs", "needs an alias string");
  for (const key of ["sourceDefinitionId", "sourceMetricVersionId"] as const) {
    if (typeof raw[key] !== "string" || !UUID.test(raw[key])) fail("inputs", `needs a UUID ${key}`);
  }
  if (typeof raw.aggregation !== "string" || !SCALAR_AGGREGATIONS[raw.aggregation as DerivedAggregation]) {
    fail("inputs", "needs a supported aggregation");
  }
  if (raw.percentileLevel !== undefined && raw.percentileLevel !== null && typeof raw.percentileLevel !== "number") {
    fail("inputs", "percentileLevel must be a number or null");
  }
  if (raw.aggregationConfirmed !== undefined && typeof raw.aggregationConfirmed !== "boolean") {
    fail("inputs", "aggregationConfirmed must be a boolean");
  }
  if (raw.offsetSeconds !== undefined && !validOffsetSeconds(raw.offsetSeconds)) fail("inputs", OFFSET_ERROR);
  if (raw.missingPolicy !== undefined && raw.missingPolicy !== "omit" && raw.missingPolicy !== "zero") {
    fail("inputs", "missingPolicy must be omit or zero");
  }

  const filters: DerivedStoredFilter[] = [];
  const filterInput = raw.filters ?? [];
  if (!Array.isArray(filterInput)) fail("filters", "filters must be an array");
  else {
    for (const entry of filterInput) {
      const filter = asObject(entry);
      const values = filter ? asStringArray(filter.values) : null;
      if (!filter || typeof filter.label !== "string" || !FILTER_OPERATORS[filter.op as DerivedStoredFilter["op"]] || !values) {
        fail("filters", "filters need a label, one of in/not_in/not_like, and string values");
        break;
      }
      filters.push({ label: filter.label, op: filter.op as DerivedStoredFilter["op"], values });
    }
  }

  const labelMappings: DerivedLabelMapping[] = [];
  const mappingInput = raw.labelMappings ?? [];
  if (!Array.isArray(mappingInput)) fail("labelMappings", "labelMappings must be an array");
  else {
    for (const entry of mappingInput) {
      const mapping = asObject(entry);
      if (!mapping || typeof mapping.outputDimensionId !== "string" || typeof mapping.sourceLabelName !== "string") {
        fail("labelMappings", "labelMappings need an outputDimensionId and a sourceLabelName");
        break;
      }
      labelMappings.push({ outputDimensionId: mapping.outputDimensionId, sourceLabelName: mapping.sourceLabelName });
    }
  }

  const broadcasts = asStringArray(raw.confirmedBroadcastDimensionIds ?? []);
  if (!broadcasts) fail("labelMappings", "confirmedBroadcastDimensionIds must be an array of ids");

  if (!ok) return null;
  return {
    offsetSeconds: raw.offsetSeconds as number | undefined,
    slot: raw.slot as number,
    alias: raw.alias as string,
    sourceDefinitionId: raw.sourceDefinitionId as string,
    sourceMetricVersionId: raw.sourceMetricVersionId as string,
    aggregation: raw.aggregation as DerivedAggregation,
    percentileLevel: typeof raw.percentileLevel === "number" ? raw.percentileLevel : null,
    aggregationConfirmed: raw.aggregationConfirmed === true,
    filters,
    labelMappings,
    confirmedBroadcastDimensionIds: broadcasts ?? [],
    missingPolicy: (raw.missingPolicy as DerivedMissingPolicy | undefined) ?? "omit",
  };
}

function parseDraftDimension(candidate: unknown, index: number, fields: FieldErrors): DerivedDraftDimension | null {
  const raw = asObject(candidate);
  if (!raw) {
    push(fields, "outputDimensions", `dimension ${index} must be an object`);
    return null;
  }
  let ok = true;
  const fail = (message: string) => {
    ok = false;
    push(fields, "outputDimensions", `dimension ${index} ${message}`);
  };
  if (typeof raw.id !== "string") fail("needs an id string");
  if (typeof raw.name !== "string") fail("needs a name string");
  if (raw.driverSourceLabelName !== undefined && raw.driverSourceLabelName !== null && typeof raw.driverSourceLabelName !== "string") {
    fail("driverSourceLabelName must be a string or null");
  }
  if (raw.driverMappingConfirmed !== undefined && typeof raw.driverMappingConfirmed !== "boolean") {
    fail("driverMappingConfirmed must be a boolean");
  }
  if (!ok) return null;
  return {
    id: raw.id as string,
    name: raw.name as string,
    driverSourceLabelName: typeof raw.driverSourceLabelName === "string" ? raw.driverSourceLabelName : null,
    driverMappingConfirmed: raw.driverMappingConfirmed === true,
  };
}

/**
 * Parse one transport body into a normalized draft. Every field error is
 * collected and thrown as a single envelope, because an operator fixing a
 * wizard step deserves the whole list rather than one round trip per mistake.
 */
export function parseDerivedMetricDraft(input: unknown): DerivedMetricDraft {
  const body = asObject(input);
  if (!body) throw validationError({ body: ["must be a JSON object"] });
  const fields: FieldErrors = {};
  const calculations = calculationSchema.array().max(8).safeParse(body.calculations ?? []);
  if (!calculations.success) push(fields, "calculations", "Invalid analysis calculation settings");

  // Structural only: a blank name is a *shape* the transport accepts, because
  // a preview is legitimately run before the metric has been named. Publish
  // mode is what refuses it.
  if (typeof body.namespaceId !== "string" || !UUID.test(body.namespaceId)) {
    push(fields, "namespaceId", "must be a UUID");
  }
  if (typeof body.name !== "string") push(fields, "name", "must be a string");
  if (body.description !== undefined && body.description !== null && typeof body.description !== "string") {
    push(fields, "description", "must be a string or null");
  }
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") push(fields, "enabled", "must be a boolean");
  if (body.outputUnit !== undefined && body.outputUnit !== null && typeof body.outputUnit !== "string") {
    push(fields, "outputUnit", "must be a string or null");
  }
  if (!Number.isSafeInteger(body.driverSlot)) push(fields, "driverSlot", "must be a whole number");

  const inputs: DerivedDraftInput[] = [];
  if (!Array.isArray(body.inputs)) push(fields, "inputs", "must be an array");
  else {
    body.inputs.forEach((candidate, index) => {
      const parsed = parseDraftInput(candidate, index, fields);
      if (parsed) inputs.push(parsed);
    });
  }

  const outputDimensions: DerivedDraftDimension[] = [];
  if (!Array.isArray(body.outputDimensions)) push(fields, "outputDimensions", "must be an array");
  else {
    body.outputDimensions.forEach((candidate, index) => {
      const parsed = parseDraftDimension(candidate, index, fields);
      if (parsed) outputDimensions.push(parsed);
    });
  }

  const budget: NodeBudget = { remaining: MAX_DERIVED_FORMULA_NODES, exhausted: false };
  const formulaAst = parseFormulaNode(body.formulaAst, budget);
  if (!formulaAst) {
    push(
      fields,
      "formulaAst",
      budget.exhausted
        ? `must contain at most ${MAX_DERIVED_FORMULA_NODES} nodes`
        : "must be an input, constant, negate, or binary node tree",
    );
  }

  if (Object.keys(fields).length) throw validationError(fields);
  return normalizeDerivedDraft({
    namespaceId: body.namespaceId as string,
    name: body.name as string,
    description: (body.description as string | undefined) ?? null,
    enabled: body.enabled === undefined ? true : (body.enabled as boolean),
    outputUnit: (body.outputUnit as string | undefined) ?? null,
    inputs,
    driverSlot: body.driverSlot as number,
    outputDimensions,
    formulaAst: formulaAst!,
    calculations: calculations.success ? calculations.data : [],
  });
}

/**
 * The shared time/bucket/group/filter/limit shape a preview borrows from the
 * Query API. Deliberately no source selector: a preview runs against a draft
 * that has no identity yet.
 */
export type DerivedPreviewQuery = {
  timeMode?: "series" | "range";
  from: string;
  to: string;
  bucketSeconds?: number;
  groupBy: string[];
  filters: LabelFilter[];
  seriesLimit: number;
  pointLimit: number;
  excludeInProgress: boolean;
};

export function parseDerivedPreviewQuery(input: unknown): DerivedPreviewQuery {
  const body = asObject(input);
  if (!body) throw validationError({ query: ["must be a JSON object"] });
  const fields: FieldErrors = {};

  const from = typeof body.from === "string" ? body.from : "";
  const to = typeof body.to === "string" ? body.to : "";
  const fromMs = canonicalUtcMilliseconds(from);
  const toMs = canonicalUtcMilliseconds(to);
  if (!Number.isFinite(fromMs)) push(fields, "from", "must be an ISO-8601 UTC timestamp ending in Z");
  if (!Number.isFinite(toMs)) push(fields, "to", "must be an ISO-8601 UTC timestamp ending in Z");
  if (Number.isFinite(fromMs) && Number.isFinite(toMs) && (toMs <= fromMs || toMs - fromMs > MAX_QUERY_RANGE_MS)) {
    push(fields, "range", "must be non-empty and no longer than 31 days");
  }

  const timeMode = body.timeMode;
  if (timeMode !== undefined && timeMode !== "series" && timeMode !== "range") push(fields, "timeMode", "must be series or range");
  if (timeMode === "range" && body.bucketSeconds !== undefined) push(fields, "bucketSeconds", "is not used for a whole-range preview");
  let bucketSeconds: number | undefined;
  if (body.bucketSeconds !== undefined) {
    const candidate = Number(body.bucketSeconds);
    if (!Number.isSafeInteger(candidate) || candidate <= 0 || candidate > MAX_QUERY_RANGE_MS / 1000) {
      push(fields, "bucketSeconds", "must be a positive whole number no larger than 31 days");
    } else bucketSeconds = candidate;
  }

  const groupBy = asStringArray(body.groupBy ?? []);
  if (!groupBy || groupBy.length > MAX_GROUP_BY_LABELS || new Set(groupBy).size !== groupBy.length || groupBy.some((label) => !label)) {
    push(fields, "groupBy", `must contain at most ${MAX_GROUP_BY_LABELS} unique non-empty dimension names`);
  }

  const filters: LabelFilter[] = [];
  const filterInput = body.filters ?? [];
  if (!Array.isArray(filterInput) || filterInput.length > MAX_LABEL_FILTERS) {
    push(fields, "filters", `must contain at most ${MAX_LABEL_FILTERS} filters`);
  } else {
    for (const candidate of filterInput) {
      const filter = asObject(candidate);
      const values = filter ? asStringArray(filter.values) : null;
      if (!filter || typeof filter.label !== "string" || !filter.label || !FILTER_OPERATORS[filter.op as LabelFilter["op"]]) {
        push(fields, "filters", "must contain a label and one of in, not_in, or not_like");
        break;
      }
      // An empty set has no defensible meaning: `in []` matches nothing and
      // `not_in []` matches everything, so both are caller mistakes.
      if (!values || values.length < 1 || values.length > MAX_FILTER_VALUES || new Set(values).size !== values.length) {
        push(fields, "filters", `must contain 1 through ${MAX_FILTER_VALUES} unique string values`);
        break;
      }
      filters.push({ label: filter.label, op: filter.op as LabelFilter["op"], values });
    }
  }

  const seriesLimit = body.seriesLimit === undefined ? 100 : Number(body.seriesLimit);
  const pointLimit = body.pointLimit === undefined ? MAX_QUERY_POINTS : Number(body.pointLimit);
  if (!Number.isSafeInteger(seriesLimit) || seriesLimit < 1 || seriesLimit > MAX_QUERY_SERIES) {
    push(fields, "seriesLimit", `must be from 1 through ${MAX_QUERY_SERIES}`);
  }
  if (!Number.isSafeInteger(pointLimit) || pointLimit < 1 || pointLimit > MAX_QUERY_POINTS) {
    push(fields, "pointLimit", `must be from 1 through ${MAX_QUERY_POINTS}`);
  }

  let excludeInProgress = false;
  if (body.excludeInProgress !== undefined) {
    if (typeof body.excludeInProgress !== "boolean") push(fields, "excludeInProgress", "must be a boolean");
    else excludeInProgress = body.excludeInProgress;
  }

  if (Object.keys(fields).length) throw validationError(fields);
  return { from, to, ...(timeMode === undefined ? {} : { timeMode: timeMode as "series" | "range" }), bucketSeconds, groupBy: groupBy!, filters, seriesLimit, pointLimit, excludeInProgress };
}
