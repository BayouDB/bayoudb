import type { Definition } from "@/components/console/api";
import type { DerivedMetricAuthoringView, DerivedMetricVersionView } from "@/lib/db/derived";
import type { DerivedAggregation, DerivedFormulaNode, DerivedStoredFilter } from "@/lib/db/metadata-types";
import { MAX_DERIVED_INPUTS } from "@/lib/db/metadata-types";
import {
  nextAvailableSlot,
  normalizeDerivedDraft,
  validateDerivedDraftShape,
  type DerivedMetricDraft,
  type DerivedPreviewQuery,
} from "@/lib/derived/draft";
import { minimumBucketSeconds, renderFormulaSummary } from "@/lib/derived/formula";

import { localDateTime, type BrowserFilterDraft } from "./query-browser";

/**
 * The derived-metric wizard's pure state machine.
 *
 * DOM-free and I/O-free, exactly like `authoring-model.ts`: every transition is
 * `(state, …) -> state`, so the four wizard steps hold no logic of their own
 * and the whole draft lifecycle is testable without a renderer.
 *
 * The diagnostics here mirror `validateDerivedDraftShape` and the two
 * source-dependent rules the browser can decide for itself (value-type fit and
 * the bucket LCM) so a mistake is visible while it is being made. They are a
 * UX affordance and nothing more: `POST /api/control/derived/validate` is the
 * authority, and the wizard runs it before preview and before publish.
 */

// ---------------------------------------------------------------------------
// The base-metric catalog, as the wizard needs it
// ---------------------------------------------------------------------------

/** One pinnable base-metric version. Built from `GET /api/control/definitions?history=true`. */
export type DerivedSourceVersion = {
  definitionId: string;
  definitionName: string;
  /** The metric *version* UUID a pin records. Never shown to an operator. */
  sourceMetricVersionId: string;
  version: number;
  valueType: "numeric" | "string";
  granularitySeconds: number;
  labels: string[];
  isCurrent: boolean;
};

/**
 * Flatten the definition catalog into pinnable versions.
 *
 * A history listing repeats one logical definition once per version and carries
 * no current flag, so the current version is recovered as the highest one —
 * which it is by construction, versions being minted in order.
 */
export function sourceVersionsFromDefinitions(definitions: readonly Definition[]): DerivedSourceVersion[] {
  const highest = new Map<string, number>();
  for (const definition of definitions) {
    highest.set(definition.id, Math.max(highest.get(definition.id) ?? 0, definition.version));
  }
  return definitions
    .map((definition) => ({
      definitionId: definition.id,
      definitionName: definition.name,
      sourceMetricVersionId: definition.metricId,
      version: definition.version,
      valueType: definition.valueType,
      granularitySeconds: definition.granularitySeconds,
      labels: definition.labels.map(({ name }) => name),
      isCurrent: definition.version === highest.get(definition.id),
    }))
    .sort((left, right) =>
      left.definitionName === right.definitionName
        ? right.version - left.version
        : left.definitionName < right.definitionName ? -1 : 1);
}

export type SourceCatalog = readonly DerivedSourceVersion[];

function sourceOf(catalog: SourceCatalog, sourceMetricVersionId: string): DerivedSourceVersion | undefined {
  return catalog.find((candidate) => candidate.sourceMetricVersionId === sourceMetricVersionId);
}

/**
 * Which scalar aggregates one pinned version admits. Mirrors
 * `aggregationSuitsValueType` in `lib/db/derived.ts`, which is server-only: a
 * string metric has no arithmetic, so counting its distinct values is the only
 * scalar it can produce.
 */
export function aggregationsFor(valueType: "numeric" | "string"): DerivedAggregation[] {
  return valueType === "string"
    ? ["approx_distinct"]
    : ["count", "min", "max", "sum", "avg", "first", "last", "variance", "stddev", "percentile"];
}

export function defaultAggregationFor(valueType: "numeric" | "string"): DerivedAggregation {
  return valueType === "string" ? "approx_distinct" : "sum";
}

/** A unique, readable alias proposed from the source name, never typed by hand. */
export function suggestAlias(definitionName: string, used: readonly string[]): string {
  const base = definitionName.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "input";
  const taken = new Set(used);
  if (!taken.has(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base}_${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

// ---------------------------------------------------------------------------
// The formula, as tokens
// ---------------------------------------------------------------------------
//
// An operator builds a formula by pressing chips, so the authored form is a
// token sequence, not a tree: `(`, `)`, and a half-typed `a ÷` are states a
// tree cannot hold. The tree is derived — the last sequence that parsed — and
// it is the only thing that ever reaches the wire.

export type FormulaToken =
  | { kind: "input"; slot: number }
  | { kind: "constant"; value: number }
  | { kind: "operator"; op: "+" | "-" | "*" | "/" }
  | { kind: "negate" }
  | { kind: "open" }
  | { kind: "close" };

export type FormulaCompilation =
  | { ok: true; ast: DerivedFormulaNode }
  | { ok: false; message: string };

/**
 * Recursive descent over the token sequence, with the same precedence the
 * renderer assumes: `+`/`-` loosest, `*`/`/` tighter, negation and grouping
 * atomic.
 */
export function compileFormulaTokens(tokens: readonly FormulaToken[]): FormulaCompilation {
  if (!tokens.length) return { ok: false, message: "add at least one input to the formula" };
  let position = 0;
  let failure: string | null = null;

  const fail = (message: string): null => {
    failure ??= message;
    return null;
  };

  const parseFactor = (): DerivedFormulaNode | null => {
    const token = tokens[position];
    if (!token) return fail("the formula ends where a value was expected");
    position += 1;
    switch (token.kind) {
      case "input":
        return { kind: "input", slot: token.slot };
      case "constant":
        return Number.isFinite(token.value)
          ? { kind: "constant", value: token.value }
          : fail("constants must be finite");
      case "negate": {
        const operand = parseFactor();
        return operand && { kind: "negate", operand };
      }
      case "open": {
        const inner = parseExpression();
        if (!inner) return null;
        if (tokens[position]?.kind !== "close") return fail("a group was opened and never closed");
        position += 1;
        return inner;
      }
      default:
        return fail("an operator appears where a value was expected");
    }
  };

  const parseTerm = (): DerivedFormulaNode | null => {
    let left = parseFactor();
    for (;;) {
      const token = tokens[position];
      if (!left || token?.kind !== "operator" || (token.op !== "*" && token.op !== "/")) return left;
      position += 1;
      const right = parseFactor();
      if (!right) return null;
      left = { kind: "binary", op: token.op, left, right };
    }
  };

  const parseExpression = (): DerivedFormulaNode | null => {
    let left = parseTerm();
    for (;;) {
      const token = tokens[position];
      if (!left || token?.kind !== "operator" || (token.op !== "+" && token.op !== "-")) return left;
      position += 1;
      const right = parseTerm();
      if (!right) return null;
      left = { kind: "binary", op: token.op, left, right };
    }
  };

  const ast = parseExpression();
  if (!ast) return { ok: false, message: failure ?? "the formula is incomplete" };
  if (position !== tokens.length) {
    return { ok: false, message: failure ?? "the formula has a group that was closed but never opened" };
  }
  return { ok: true, ast };
}

function precedenceOf(node: DerivedFormulaNode): number {
  if (node.kind !== "binary") return 3;
  return node.op === "+" || node.op === "-" ? 1 : 2;
}

/** A saved formula reopened as the token sequence that would have produced it. */
export function formulaTokensOf(ast: DerivedFormulaNode): FormulaToken[] {
  const emit = (node: DerivedFormulaNode, parenthesize: boolean): FormulaToken[] => {
    const body: FormulaToken[] = node.kind === "input"
      ? [{ kind: "input", slot: node.slot }]
      : node.kind === "constant"
        ? [{ kind: "constant", value: node.value }]
        : node.kind === "negate"
          ? [{ kind: "negate" }, ...emit(node.operand, precedenceOf(node.operand) < 3)]
          : [
            ...emit(node.left, precedenceOf(node.left) < precedenceOf(node)),
            { kind: "operator", op: node.op },
            ...emit(
              node.right,
              precedenceOf(node.right) < precedenceOf(node)
                || (precedenceOf(node.right) === precedenceOf(node) && (node.op === "-" || node.op === "/")),
            ),
          ];
    return parenthesize ? [{ kind: "open" }, ...body, { kind: "close" }] : body;
  };
  return emit(ast, false);
}

// ---------------------------------------------------------------------------
// Authoring state
// ---------------------------------------------------------------------------

export type DerivedAuthoringState = {
  draft: DerivedMetricDraft;
  /**
   * The formula the operator is currently building. `draft.formulaAst` holds
   * the last sequence that compiled, so an incomplete edit never destroys a
   * working formula.
   */
  formulaTokens: FormulaToken[];
  /** Why `formulaTokens` does not compile, or why a template was refused. */
  formulaError: string | null;
};

const ZERO: DerivedFormulaNode = { kind: "constant", value: 0 };

export function blankDerivedState(): DerivedAuthoringState {
  return {
    draft: {
      name: "",
      description: null,
      enabled: true,
      outputUnit: null,
      inputs: [],
      driverSlot: 0,
      outputDimensions: [],
      formulaAst: ZERO,
    },
    formulaTokens: [],
    formulaError: null,
  };
}

/** Adopt a draft handed back by the server — review-source update, or a reopen. */
export function stateFromDraft(draft: DerivedMetricDraft): DerivedAuthoringState {
  return { draft: normalizeDerivedDraft(draft), formulaTokens: formulaTokensOf(draft.formulaAst), formulaError: null };
}

/**
 * A published version reopened as an editable draft. Everything already
 * published is confirmed by construction — the operator answered these
 * questions when they published — and broadcast is re-derived from the absence
 * of a mapping, which is exactly how a published row records it.
 */
export function draftFromVersion(
  view: Pick<DerivedMetricAuthoringView, "name" | "description" | "enabled" | "currentVersion">,
): DerivedMetricDraft {
  const version = view.currentVersion;
  return normalizeDerivedDraft({
    name: view.name,
    description: view.description,
    enabled: view.enabled,
    outputUnit: version.outputUnit,
    driverSlot: version.driverSlot,
    inputs: version.inputs.map((input) => {
      const mapped = new Set(input.labelMappings.map((mapping) => mapping.outputDimensionId));
      return {
        slot: input.slot,
        alias: input.alias,
        sourceDefinitionId: input.sourceDefinitionId,
        sourceMetricVersionId: input.sourceMetricVersionId,
        aggregation: input.aggregation,
        percentileLevel: input.percentileLevel,
        aggregationConfirmed: true,
        filters: input.filters.map((filter) => ({ ...filter, values: [...filter.values] })),
        labelMappings: input.labelMappings.map((mapping) => ({ ...mapping })),
        confirmedBroadcastDimensionIds: input.slot === version.driverSlot
          ? []
          : version.outputDimensions.filter((dimension) => !mapped.has(dimension.id)).map((dimension) => dimension.id),
        missingPolicy: input.missingPolicy,
      };
    }),
    outputDimensions: version.outputDimensions.map((dimension) => ({
      id: dimension.id,
      name: dimension.name,
      driverSourceLabelName: dimension.driverSourceLabelName,
      driverMappingConfirmed: true,
    })),
    formulaAst: version.formulaAst,
  });
}

function withDraft(state: DerivedAuthoringState, draft: DerivedMetricDraft): DerivedAuthoringState {
  return { ...state, draft };
}

type DraftInput = DerivedMetricDraft["inputs"][number];

function mapInput(
  state: DerivedAuthoringState,
  slot: number,
  transform: (input: DraftInput) => DraftInput,
): DerivedAuthoringState {
  return withDraft(state, {
    ...state.draft,
    inputs: state.draft.inputs.map((input) => (input.slot === slot ? transform(input) : input)),
  });
}

export function setName(state: DerivedAuthoringState, name: string): DerivedAuthoringState {
  return withDraft(state, { ...state.draft, name });
}

export function setDescription(state: DerivedAuthoringState, description: string): DerivedAuthoringState {
  return withDraft(state, { ...state.draft, description: description.length ? description : null });
}

export function setOutputUnit(state: DerivedAuthoringState, outputUnit: string): DerivedAuthoringState {
  return withDraft(state, { ...state.draft, outputUnit: outputUnit.length ? outputUnit : null });
}

export function setEnabled(state: DerivedAuthoringState, enabled: boolean): DerivedAuthoringState {
  return withDraft(state, { ...state.draft, enabled });
}

/**
 * Pin one more source. The same source version may be pinned into several
 * slots — an error share over one metric filtered two ways is exactly that —
 * so nothing here deduplicates.
 */
export function addInput(state: DerivedAuthoringState, source: DerivedSourceVersion): DerivedAuthoringState {
  if (state.draft.inputs.length >= MAX_DERIVED_INPUTS) return state;
  const slot = nextAvailableSlot(state.draft.inputs.map((input) => input.slot));
  const input = {
    slot,
    alias: suggestAlias(source.definitionName, state.draft.inputs.map(({ alias }) => alias)),
    sourceDefinitionId: source.definitionId,
    sourceMetricVersionId: source.sourceMetricVersionId,
    aggregation: defaultAggregationFor(source.valueType),
    percentileLevel: null,
    aggregationConfirmed: false,
    filters: [],
    labelMappings: [],
    confirmedBroadcastDimensionIds: [],
    missingPolicy: "omit" as const,
  };
  const first = state.draft.inputs.length === 0;
  return withDraft(state, {
    ...state.draft,
    inputs: [...state.draft.inputs, input],
    // The first input has to drive: there is nothing else to own the row set.
    driverSlot: first ? slot : state.draft.driverSlot,
  });
}

/**
 * Drop one input. Its slot is *not* reused by the survivors, so no other
 * input's identity — and no other formula reference — changes underneath the
 * operator. The formula loses only the terms that named the removed slot.
 */
export function removeInput(state: DerivedAuthoringState, slot: number): DerivedAuthoringState {
  const inputs = state.draft.inputs.filter((input) => input.slot !== slot);
  const referenced = state.formulaTokens.some((token) => token.kind === "input" && token.slot === slot);
  const dropped = recompile({
    ...state,
    // A formula that named the removed input cannot be repaired term by term
    // without guessing what it should have said; it is cleared and rebuilt.
    formulaTokens: referenced ? [] : state.formulaTokens,
    formulaError: null,
    draft: { ...state.draft, inputs },
  });
  return slot === state.draft.driverSlot && inputs.length ? chooseDriver(dropped, inputs[0]!.slot) : dropped;
}

/**
 * Re-pin one input onto a different source version. Every answer that depended
 * on the old pin is withdrawn: a new version can change the value type, the
 * bucket, and the declared labels, so the aggregate, its filters, and its
 * alignment all have to be given again.
 */
export function repinInput(
  state: DerivedAuthoringState,
  slot: number,
  source: DerivedSourceVersion,
): DerivedAuthoringState {
  const repinned = mapInput(state, slot, (input) => ({
    ...input,
    sourceDefinitionId: source.definitionId,
    sourceMetricVersionId: source.sourceMetricVersionId,
    aggregation: defaultAggregationFor(source.valueType),
    percentileLevel: null,
    aggregationConfirmed: false,
    filters: [],
    labelMappings: [],
    confirmedBroadcastDimensionIds: [],
  }));
  return slot === state.draft.driverSlot ? invalidateDriverMappings(repinned) : repinned;
}

export function setAlias(state: DerivedAuthoringState, slot: number, alias: string): DerivedAuthoringState {
  return mapInput(state, slot, (input) => ({ ...input, alias }));
}

/** Changing the aggregate withdraws its confirmation: the answer changed. */
export function setAggregation(
  state: DerivedAuthoringState,
  slot: number,
  aggregation: DerivedAggregation,
): DerivedAuthoringState {
  return mapInput(state, slot, (input) => ({
    ...input,
    aggregation,
    percentileLevel: aggregation === "percentile" ? input.percentileLevel ?? 0.99 : null,
    aggregationConfirmed: false,
  }));
}

export function setPercentileLevel(
  state: DerivedAuthoringState,
  slot: number,
  percentileLevel: number | null,
): DerivedAuthoringState {
  return mapInput(state, slot, (input) => ({ ...input, percentileLevel, aggregationConfirmed: false }));
}

export function confirmAggregation(state: DerivedAuthoringState, slot: number, confirmed = true): DerivedAuthoringState {
  return mapInput(state, slot, (input) => ({ ...input, aggregationConfirmed: confirmed }));
}

export function setMissingPolicy(
  state: DerivedAuthoringState,
  slot: number,
  missingPolicy: "omit" | "zero",
): DerivedAuthoringState {
  return mapInput(state, slot, (input) => ({ ...input, missingPolicy }));
}

export function addFilter(state: DerivedAuthoringState, slot: number, label: string): DerivedAuthoringState {
  return mapInput(state, slot, (input) => ({
    ...input,
    filters: [...input.filters, { label, op: "in", values: [] }],
  }));
}

export function setFilter(
  state: DerivedAuthoringState,
  slot: number,
  index: number,
  filter: Partial<DerivedStoredFilter>,
): DerivedAuthoringState {
  return mapInput(state, slot, (input) => ({
    ...input,
    filters: input.filters.map((existing, position) => (position === index ? { ...existing, ...filter } : existing)),
  }));
}

export function removeFilter(state: DerivedAuthoringState, slot: number, index: number): DerivedAuthoringState {
  return mapInput(state, slot, (input) => ({
    ...input,
    filters: input.filters.filter((_, position) => position !== index),
  }));
}

/**
 * Dimensions are named by the *driver's* labels, so a driver change invalidates
 * every dimension mapping at once — including the non-driver alignments, which
 * were answered against dimensions that may no longer be supplied.
 */
function invalidateDriverMappings(state: DerivedAuthoringState): DerivedAuthoringState {
  return withDraft(state, {
    ...state.draft,
    inputs: state.draft.inputs.map((input) => ({ ...input, labelMappings: [], confirmedBroadcastDimensionIds: [] })),
    outputDimensions: state.draft.outputDimensions.map((dimension) => ({
      ...dimension,
      driverSourceLabelName: null,
      driverMappingConfirmed: false,
    })),
  });
}

export function chooseDriver(state: DerivedAuthoringState, driverSlot: number): DerivedAuthoringState {
  if (driverSlot === state.draft.driverSlot) return state;
  return invalidateDriverMappings(withDraft(state, { ...state.draft, driverSlot }));
}

// ---------------------------------------------------------------------------
// Alignment
// ---------------------------------------------------------------------------

/**
 * Declare one canonical output dimension from a driver label. The driver's own
 * mapping is written immediately — a driver that does not supply a dimension
 * cannot label the rows it owns — but the operator still has to confirm the
 * name, because an exactly matching name is a suggestion, not an answer.
 */
export function addDimension(
  state: DerivedAuthoringState,
  driverSourceLabelName: string,
  name: string,
  newId: () => string,
): DerivedAuthoringState {
  const id = newId();
  const withDimension = withDraft(state, {
    ...state.draft,
    outputDimensions: [
      ...state.draft.outputDimensions,
      { id, name, driverSourceLabelName, driverMappingConfirmed: false },
    ],
  });
  return mapInput(withDimension, state.draft.driverSlot, (input) => ({
    ...input,
    labelMappings: [...input.labelMappings, { outputDimensionId: id, sourceLabelName: driverSourceLabelName }],
  }));
}

export function renameDimension(state: DerivedAuthoringState, id: string, name: string): DerivedAuthoringState {
  return withDraft(state, {
    ...state.draft,
    outputDimensions: state.draft.outputDimensions.map((dimension) =>
      (dimension.id === id ? { ...dimension, name } : dimension)),
  });
}

export function confirmDimension(state: DerivedAuthoringState, id: string, confirmed = true): DerivedAuthoringState {
  return withDraft(state, {
    ...state.draft,
    outputDimensions: state.draft.outputDimensions.map((dimension) =>
      (dimension.id === id ? { ...dimension, driverMappingConfirmed: confirmed } : dimension)),
  });
}

export function removeDimension(state: DerivedAuthoringState, id: string): DerivedAuthoringState {
  return withDraft(state, {
    ...state.draft,
    outputDimensions: state.draft.outputDimensions.filter((dimension) => dimension.id !== id),
    inputs: state.draft.inputs.map((input) => ({
      ...input,
      labelMappings: input.labelMappings.filter((mapping) => mapping.outputDimensionId !== id),
      confirmedBroadcastDimensionIds: input.confirmedBroadcastDimensionIds.filter((candidate) => candidate !== id),
    })),
  });
}

/** Align one non-driver input to a dimension by naming its own source label. */
export function matchDimension(
  state: DerivedAuthoringState,
  slot: number,
  dimensionId: string,
  sourceLabelName: string,
): DerivedAuthoringState {
  return mapInput(state, slot, (input) => ({
    ...input,
    labelMappings: [
      ...input.labelMappings.filter((mapping) => mapping.outputDimensionId !== dimensionId),
      { outputDimensionId: dimensionId, sourceLabelName },
    ],
    confirmedBroadcastDimensionIds: input.confirmedBroadcastDimensionIds.filter((id) => id !== dimensionId),
  }));
}

/** Broadcast one input's single value across a dimension, deliberately. */
export function broadcastDimension(
  state: DerivedAuthoringState,
  slot: number,
  dimensionId: string,
): DerivedAuthoringState {
  return mapInput(state, slot, (input) => ({
    ...input,
    labelMappings: input.labelMappings.filter((mapping) => mapping.outputDimensionId !== dimensionId),
    confirmedBroadcastDimensionIds: [...new Set([...input.confirmedBroadcastDimensionIds, dimensionId])],
  }));
}

export type DimensionAlignment =
  | { kind: "match"; sourceLabelName: string }
  | { kind: "broadcast" }
  | { kind: "unanswered" };

export function alignmentOf(
  draft: DerivedMetricDraft,
  slot: number,
  dimensionId: string,
): DimensionAlignment {
  const input = draft.inputs.find((candidate) => candidate.slot === slot);
  if (!input) return { kind: "unanswered" };
  const mapping = input.labelMappings.find((candidate) => candidate.outputDimensionId === dimensionId);
  if (mapping) return { kind: "match", sourceLabelName: mapping.sourceLabelName };
  return input.confirmedBroadcastDimensionIds.includes(dimensionId) ? { kind: "broadcast" } : { kind: "unanswered" };
}

/** The exact-name candidate for a dimension on one input. A suggestion only. */
export function suggestedSourceLabel(dimensionName: string, sourceLabels: readonly string[]): string | null {
  return sourceLabels.includes(dimensionName) ? dimensionName : null;
}

/**
 * The source labels one input carries that no dimension consumes. They are
 * rolled up before the join — every value of them collapses into one — and the
 * operator has to be told, because a silent rollup changes what the number
 * means.
 */
export function rolledUpLabels(
  draft: DerivedMetricDraft,
  slot: number,
  sourceLabels: readonly string[],
): string[] {
  const input = draft.inputs.find((candidate) => candidate.slot === slot);
  if (!input) return [...sourceLabels];
  const mapped = new Set(input.labelMappings.map((mapping) => mapping.sourceLabelName));
  return sourceLabels.filter((label) => !mapped.has(label));
}

// ---------------------------------------------------------------------------
// Formula transitions
// ---------------------------------------------------------------------------

function recompile(state: DerivedAuthoringState): DerivedAuthoringState {
  if (!state.formulaTokens.length) return { ...state, draft: { ...state.draft, formulaAst: ZERO }, formulaError: null };
  const compiled = compileFormulaTokens(state.formulaTokens);
  return compiled.ok
    ? { ...state, draft: { ...state.draft, formulaAst: compiled.ast }, formulaError: null }
    : { ...state, formulaError: compiled.message };
}

export function appendFormulaToken(state: DerivedAuthoringState, token: FormulaToken): DerivedAuthoringState {
  return recompile({ ...state, formulaTokens: [...state.formulaTokens, token] });
}

export function removeLastFormulaToken(state: DerivedAuthoringState): DerivedAuthoringState {
  return recompile({ ...state, formulaTokens: state.formulaTokens.slice(0, -1) });
}

export function clearFormula(state: DerivedAuthoringState): DerivedAuthoringState {
  return { ...state, formulaTokens: [], formulaError: null, draft: { ...state.draft, formulaAst: ZERO } };
}

/** The readable expression, in aliases. Empty while the formula does not render. */
export function readableFormula(draft: DerivedMetricDraft): string {
  try {
    return renderFormulaSummary(draft.formulaAst, new Map(draft.inputs.map((input) => [input.slot, input.alias])));
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

export type DerivedTemplateId = "error_share" | "error_to_success_ratio" | "average_from_components" | "difference";

export type DerivedTemplate = {
  id: DerivedTemplateId;
  label: string;
  /** What each named operand means, in the operator's words. */
  roles: { id: string; label: string }[];
  summary: string;
};

/**
 * `average_from_components` and `error_to_success_ratio` compile to the same
 * `a ÷ b` shape but are not the same tool, and offering only one of them would
 * push operators into the wrong mental model:
 *
 * - the ratio divides two *disjoint* populations — errors against successes —
 *   and answers "how many of these per one of those";
 * - the average divides two aggregates of the *same* population — a summed
 *   total against the count of the observations that produced it — and
 *   recovers a mean the store never held, because a stored per-bucket average
 *   cannot be re-averaged across buckets or across series without weighting.
 *
 * They differ in the operands they demand and in the unit they produce, which
 * is exactly what the template exists to make explicit.
 */
export const DERIVED_TEMPLATES: readonly DerivedTemplate[] = [
  {
    id: "error_share",
    label: "Error share",
    roles: [{ id: "errors", label: "Errors" }, { id: "successes", label: "Successes" }],
    summary: "100 × errors ÷ (errors + successes)",
  },
  {
    id: "error_to_success_ratio",
    label: "Error-to-success ratio",
    roles: [{ id: "errors", label: "Errors" }, { id: "successes", label: "Successes" }],
    summary: "errors ÷ successes",
  },
  {
    id: "average_from_components",
    label: "Average from components",
    roles: [{ id: "total", label: "Summed total" }, { id: "count", label: "Observation count" }],
    summary: "total ÷ count",
  },
  {
    id: "difference",
    label: "Difference",
    roles: [{ id: "minuend", label: "Starting value" }, { id: "subtrahend", label: "Subtracted value" }],
    summary: "value − subtracted",
  },
];

function templateTokens(template: DerivedTemplateId, slots: Record<string, number>): FormulaToken[] {
  const input = (role: string): FormulaToken => ({ kind: "input", slot: slots[role]! });
  switch (template) {
    case "error_share":
      return [
        { kind: "constant", value: 100 },
        { kind: "operator", op: "*" },
        input("errors"),
        { kind: "operator", op: "/" },
        { kind: "open" },
        input("errors"),
        { kind: "operator", op: "+" },
        input("successes"),
        { kind: "close" },
      ];
    case "error_to_success_ratio":
      return [input("errors"), { kind: "operator", op: "/" }, input("successes")];
    case "average_from_components":
      return [input("total"), { kind: "operator", op: "/" }, input("count")];
    case "difference":
      return [input("minuend"), { kind: "operator", op: "-" }, input("subtrahend")];
  }
}

/**
 * Apply a template to named slots. A template names its operands, so anything
 * other than exactly those operands — a missing role, a stray one, one slot
 * used twice, or a slot that is not configured — is refused with a reason
 * rather than silently reinterpreted.
 */
export function applyTemplate(
  state: DerivedAuthoringState,
  template: DerivedTemplateId,
  slots: Record<string, number>,
): DerivedAuthoringState {
  const definition = DERIVED_TEMPLATES.find(({ id }) => id === template)!;
  const required = definition.roles.map(({ id }) => id);
  const provided = Object.keys(slots);
  const refuse = (message: string): DerivedAuthoringState => ({ ...state, formulaError: message });

  if (provided.length !== required.length || required.some((role) => !(role in slots))) {
    return refuse(`${definition.label} needs exactly ${required.join(" and ")}`);
  }
  const chosen = required.map((role) => slots[role]!);
  if (new Set(chosen).size !== chosen.length) {
    return refuse(`${definition.label} needs a different input for each operand`);
  }
  const configured = new Set(state.draft.inputs.map(({ slot }) => slot));
  if (chosen.some((slot) => !configured.has(slot))) {
    return refuse(`${definition.label} names an input that is not configured`);
  }
  return recompile({ ...state, formulaTokens: templateTokens(template, slots), formulaError: null });
}

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

export type DerivedStepId = "inputs" | "align" | "calculate" | "review";

/** Which step owns each `validateDerivedDraftShape` field. */
const STEP_OF_FIELD: Record<string, DerivedStepId> = {
  inputs: "inputs",
  filters: "inputs",
  driverSlot: "inputs",
  outputDimensions: "align",
  labelMappings: "align",
  formulaAst: "calculate",
  name: "review",
};

/**
 * The derived bucket every input can fill exactly. `0` means at least one pin
 * is unknown to the loaded catalog, so no honest LCM exists yet.
 */
export function minimumBucketFor(draft: DerivedMetricDraft, catalog: SourceCatalog): number {
  const granularities = draft.inputs.map((input) => sourceOf(catalog, input.sourceMetricVersionId)?.granularitySeconds);
  return granularities.length && granularities.every((seconds): seconds is number => typeof seconds === "number")
    ? minimumBucketSeconds(granularities)
    : 0;
}

/**
 * Per-step blocking reasons for immediate feedback while authoring.
 *
 * This mirrors the server; it does not replace it. `POST /validate` sees the
 * pinned sources as they are *now* and is the authority before preview and
 * publish.
 */
export function stepDiagnostics(
  state: DerivedAuthoringState,
  catalog: SourceCatalog,
): Record<DerivedStepId, string[]> {
  const diagnostics: Record<DerivedStepId, string[]> = { inputs: [], align: [], calculate: [], review: [] };
  const draft = normalizeDerivedDraft(state.draft);

  for (const [field, messages] of Object.entries(validateDerivedDraftShape(draft))) {
    const step = STEP_OF_FIELD[field] ?? "review";
    diagnostics[step].push(...messages);
  }

  for (const input of draft.inputs) {
    const source = sourceOf(catalog, input.sourceMetricVersionId);
    if (!source) {
      diagnostics.inputs.push(`${input.alias || `slot ${input.slot}`} is pinned to a version this catalog does not list`);
      continue;
    }
    if (!aggregationsFor(source.valueType).includes(input.aggregation)) {
      diagnostics.inputs.push(source.valueType === "string"
        ? `${input.alias} is a string metric, which supports approx_distinct only`
        : `${input.alias} is a numeric metric, which does not support approx_distinct`);
    }
  }

  if (state.formulaError) diagnostics.calculate.push(state.formulaError);
  return diagnostics;
}

export function blockedReason(diagnostics: Record<DerivedStepId, string[]>, step: DerivedStepId): string | null {
  return diagnostics[step][0] ?? null;
}

/**
 * Whether publishing this draft mints a new immutable version rather than only
 * touching metadata. Mirrors the repository's comparison: everything the
 * version retains — including aliases, which appear in its readable formula —
 * is version-bearing; name, description, and enabled are not.
 */
export function mintsNewVersion(current: DerivedMetricVersionView, draft: DerivedMetricDraft): boolean {
  const normalized = normalizeDerivedDraft(draft);
  const proposed = {
    outputUnit: normalized.outputUnit,
    driverSlot: normalized.driverSlot,
    formulaAst: normalized.formulaAst,
    inputs: normalized.inputs
      .map((input) => ({
        slot: input.slot,
        alias: input.alias,
        sourceDefinitionId: input.sourceDefinitionId,
        sourceMetricVersionId: input.sourceMetricVersionId,
        aggregation: input.aggregation,
        percentileLevel: input.percentileLevel,
        filters: input.filters,
        labelMappings: input.labelMappings,
        missingPolicy: input.missingPolicy,
      }))
      .sort((left, right) => left.slot - right.slot),
    outputDimensions: normalized.outputDimensions.map((dimension) => ({
      id: dimension.id,
      name: dimension.name,
      driverSourceLabelName: dimension.driverSourceLabelName,
    })),
  };
  const published = {
    outputUnit: current.outputUnit,
    driverSlot: current.driverSlot,
    formulaAst: current.formulaAst,
    inputs: [...current.inputs]
      .map((input) => ({
        slot: input.slot,
        alias: input.alias,
        sourceDefinitionId: input.sourceDefinitionId,
        sourceMetricVersionId: input.sourceMetricVersionId,
        aggregation: input.aggregation,
        percentileLevel: input.percentileLevel,
        filters: input.filters,
        labelMappings: [...input.labelMappings].sort((left, right) =>
          (left.outputDimensionId < right.outputDimensionId ? -1 : left.outputDimensionId > right.outputDimensionId ? 1 : 0)),
        missingPolicy: input.missingPolicy,
      }))
      .sort((left, right) => left.slot - right.slot),
    outputDimensions: current.outputDimensions.map((dimension) => ({
      id: dimension.id,
      name: dimension.name,
      driverSourceLabelName: dimension.driverSourceLabelName,
    })),
  };
  return JSON.stringify(proposed) !== JSON.stringify(published);
}

// ---------------------------------------------------------------------------
// Preview query
// ---------------------------------------------------------------------------

export type DerivedPreviewQueryState = {
  fromLocal: string;
  toLocal: string;
  bucketSeconds: string;
  groupBy: string[];
  filters: BrowserFilterDraft[];
};

/**
 * The preview's opening question, on `initialBrowserQuery`'s terms: the last
 * hour ending now, the derived minimum bucket, and every declared dimension
 * selected — all of it editable afterwards with the same range, bucket,
 * grouping, and filter controls the query browser offers.
 */
export function initialDerivedPreviewQuery(
  draft: DerivedMetricDraft,
  catalog: SourceCatalog,
  now = new Date(),
): DerivedPreviewQueryState {
  const bucket = minimumBucketFor(draft, catalog);
  return {
    fromLocal: localDateTime(new Date(now.getTime() - 60 * 60_000)),
    toLocal: localDateTime(now),
    bucketSeconds: String(bucket || 30),
    groupBy: draft.outputDimensions.map(({ name }) => name),
    filters: [],
  };
}

export function buildDerivedPreviewQuery(state: DerivedPreviewQueryState): DerivedPreviewQuery {
  return {
    from: new Date(state.fromLocal).toISOString(),
    to: new Date(state.toLocal).toISOString(),
    bucketSeconds: Number(state.bucketSeconds),
    groupBy: state.groupBy,
    filters: state.filters
      .map(({ label, op, values }) => ({
        label,
        op,
        values: [...new Set(values.split(",").map((value) => value.trim()).filter(Boolean))],
      }))
      .filter(({ values }) => values.length > 0),
    seriesLimit: 100,
    pointLimit: 50_000,
    excludeInProgress: false,
  };
}

/** The operator-facing reason one preview row produced no value. */
export function omissionText(reason: "missing_input" | "division_by_zero" | null): string | null {
  if (reason === "missing_input") return "omitted (missing input)";
  if (reason === "division_by_zero") return "omitted (division by zero)";
  return null;
}
