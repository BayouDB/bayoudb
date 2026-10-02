import type { Definition } from "@/components/console/api";
import type { QueryRequest } from "@/lib/query/contract";
import { MAX_QUERY_POINTS, MAX_QUERY_SERIES } from "@/lib/query/contract";
import type { QueryResponse } from "@/lib/query/types";
import type { DerivedMetricAuthoringView, DerivedMetricVersionView } from "@/lib/db/derived";
import type { DerivedAggregation, DerivedFormulaNode, DerivedStoredFilter } from "@/lib/db/metadata-types";
import { MAX_DERIVED_FORMULA_NODES, MAX_DERIVED_INPUTS } from "@/lib/db/metadata-types";
import {
  DERIVED_ALIAS,
  invalidateDriverAlignment,
  nextAvailableSlot,
  normalizeDerivedDraft,
  validateDerivedDraftShape,
  type DerivedDraftDimension,
  type DerivedDraftInput,
  type DerivedDraftValidationMode,
  type DerivedMetricDraft,
  type DerivedPreviewQuery,
} from "@/lib/derived/draft";
import { minimumBucketSeconds, renderFormulaSummary, renderFormulaText } from "@/lib/derived/formula";

import { localDateTime } from "./time";
import type { LabelFilter } from "@/lib/query/contract";

type BrowserFilterDraft = { label: string; op: LabelFilter["op"]; values: string };

/**
 * The derived-metric wizard's pure state machine.
 *
 * DOM-free and I/O-free, exactly like `authoring-model.ts`: every transition is
 * `(state, …) -> state`, so the wizard steps hold no logic of their own and the
 * whole draft lifecycle is testable without a renderer.
 *
 * The diagnostics here mirror `validateDerivedDraftShape` and the two
 * source-dependent rules the browser can decide for itself (value-type fit and
 * the bucket LCM) so a mistake is visible while it is being made. They are a
 * UX affordance and nothing more: the control-plane routes are the authority.
 */

// ---------------------------------------------------------------------------
// The base-metric catalog, as the wizard needs it
// ---------------------------------------------------------------------------

/** One pinnable base-metric version. Built from `GET /api/control/definitions?history=true`. */
export type DerivedSourceVersion = {
  namespaceId: string;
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
      namespaceId: definition.namespaceId,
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

export type LabelValueDiscoveryRange = Pick<DerivedPreviewQueryState, "fromLocal" | "toLocal">;

/**
 * A bounded base-metric query for values observed on one label. This mirrors
 * Grafana discovery while retaining every filter except the label being edited.
 */
export function buildLabelValueDiscoveryQuery(
  source: DerivedSourceVersion,
  editedLabel: string,
  filters: readonly DerivedStoredFilter[],
  range: LabelValueDiscoveryRange,
): QueryRequest {
  const from = new Date(range.fromLocal);
  const to = new Date(range.toLocal);
  const rangeSeconds = Math.max(source.granularitySeconds, Math.floor((to.getTime() - from.getTime()) / 1_000));
  const bucketSeconds = Math.max(
    source.granularitySeconds,
    Math.floor(rangeSeconds / source.granularitySeconds) * source.granularitySeconds,
  );
  return {
    namespaceId: source.namespaceId,
    source: {
      kind: "metric",
      definitionId: source.definitionId,
      version: { mode: "number", number: source.version },
      aggregation: { kind: source.valueType === "numeric" ? "count" : "approx_distinct" },
    },
    from: from.toISOString(),
    to: to.toISOString(),
    bucketSeconds,
    groupBy: [editedLabel],
    filters: filters.filter((filter) => filter.label !== editedLabel).map((filter) => ({ ...filter, values: [...filter.values] })),
    seriesLimit: MAX_QUERY_SERIES,
    pointLimit: MAX_QUERY_POINTS,
    excludeInProgress: false,
  };
}

/** Extract sorted unique observed values for one discovered label. */
export function labelValuesFromQueryResponse(response: QueryResponse, label: string): string[] {
  return [...new Set(response.series.map((series) => series.labels[label]).filter((value): value is string => value !== undefined))]
    .sort((left, right) => left.localeCompare(right));
}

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

/**
 * A unique, readable alias proposed from the source name.
 *
 * The result has to be a legal formula identifier, because the operator writes
 * the formula by typing these aliases: a metric called "5xx errors" would
 * otherwise propose `5xx_errors`, which no lexer can tell from a number
 * followed by a word.
 */
export function suggestAlias(definitionName: string, used: readonly string[]): string {
  const cleaned = definitionName.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  const base = !cleaned ? "input" : DERIVED_ALIAS.test(cleaned) ? cleaned : `_${cleaned}`;
  const taken = new Set(used);
  if (!taken.has(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base}_${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

// ---------------------------------------------------------------------------
// The formula, as text
// ---------------------------------------------------------------------------
//
// An operator writes the formula as an expression over their own aliases. That
// text never leaves the browser: it is compiled here, and only the typed AST
// crosses the API, persistence, and SQL boundary. The rule that makes this
// honest is that the *visible* text is what executes — a stale hidden tree may
// be retained so an incomplete edit does not destroy working work, but it may
// never be previewed or published.

export type FormulaTextCompilation =
  | { ok: true; ast: DerivedFormulaNode; nodeCount: number; usedSlots: readonly number[] }
  /** `start`/`end` are half-open UTF-16 offsets into the source text. */
  | { ok: false; message: string; start: number; end: number };

type Lexeme =
  | { kind: "alias"; text: string; start: number; end: number }
  | { kind: "number"; value: number; start: number; end: number }
  | { kind: "operator"; op: "+" | "-" | "*" | "/"; start: number; end: number }
  | { kind: "open"; start: number; end: number }
  | { kind: "close"; start: number; end: number };

/** Display glyphs an operator can paste back in, mapped onto the ASCII tree. */
const OPERATOR_CHARACTERS: Record<string, "+" | "-" | "*" | "/"> = {
  "+": "+",
  "-": "-",
  "*": "*",
  "/": "/",
  "\u00d7": "*",
  "\u00f7": "/",
  "\u2212": "-",
};

const ALIAS_START = /[a-z_]/;
const ALIAS_BODY = /[a-z0-9_]/;
const DIGIT = /[0-9]/;
const NUMBER = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/;

type LexFailure = { message: string; start: number; end: number };

function lexFormula(source: string): Lexeme[] | LexFailure {
  const lexemes: Lexeme[] = [];
  let index = 0;
  while (index < source.length) {
    const character = source[index]!;
    if (/\s/.test(character)) {
      index += 1;
      continue;
    }
    if (ALIAS_START.test(character)) {
      let end = index + 1;
      while (end < source.length && ALIAS_BODY.test(source[end]!)) end += 1;
      lexemes.push({ kind: "alias", text: source.slice(index, end), start: index, end });
      index = end;
      continue;
    }
    if (DIGIT.test(character) || (character === "." && DIGIT.test(source[index + 1] ?? ""))) {
      const match = NUMBER.exec(source.slice(index))!;
      const end = index + match[0].length;
      const value = Number(match[0]);
      if (!Number.isFinite(value)) {
        return { message: `${match[0]} is not a finite number`, start: index, end };
      }
      lexemes.push({ kind: "number", value, start: index, end });
      index = end;
      continue;
    }
    const operator = OPERATOR_CHARACTERS[character];
    if (operator) {
      lexemes.push({ kind: "operator", op: operator, start: index, end: index + 1 });
      index += 1;
      continue;
    }
    if (character === "(") {
      lexemes.push({ kind: "open", start: index, end: index + 1 });
      index += 1;
      continue;
    }
    if (character === ")") {
      lexemes.push({ kind: "close", start: index, end: index + 1 });
      index += 1;
      continue;
    }
    // Report the whole offending token, not its first character. A capitalised
    // alias is the common mistake, and complaining about `E` while silently
    // lexing `rrors` as an identifier would be actively misleading.
    const wordLike = /[A-Za-z0-9_]/.test(character);
    let end = index + 1;
    while (
      end < source.length
      && (wordLike
        ? /[A-Za-z0-9_]/.test(source[end]!)
        : !/\s/.test(source[end]!)
          && !/[A-Za-z0-9_]/.test(source[end]!)
          && !OPERATOR_CHARACTERS[source[end]!]
          && source[end] !== "("
          && source[end] !== ")")
    ) end += 1;
    return {
      message: `${source.slice(index, end)} is not a value, an operator, or a bracket`,
      start: index,
      end,
    };
  }
  return lexemes;
}

/**
 * Compile visible formula text into the typed AST.
 *
 * Recursive descent with the precedence the renderer assumes: `+`/`-` loosest,
 * `*`/`/` tighter, negation and grouping atomic. The 64-node budget is spent
 * while the tree is built rather than checked afterwards, so a pathological
 * expression is refused instead of constructed and then rejected.
 *
 * Implicit multiplication is deliberately unsupported: `2 errors` is far more
 * likely to be a typo than an intention, and guessing would silently change a
 * published number.
 */
export function compileFormulaExpression(
  expression: string,
  inputs: readonly Pick<DerivedDraftInput, "slot" | "alias">[],
): FormulaTextCompilation {
  if (!expression.trim()) return { ok: false, message: "Enter a formula", start: 0, end: 0 };
  const lexed = lexFormula(expression);
  if (!Array.isArray(lexed)) return { ok: false, ...lexed };
  if (!lexed.length) return { ok: false, message: "Enter a formula", start: 0, end: 0 };

  const slotByAlias = new Map(inputs.map((input) => [input.alias, input.slot]));
  const usedSlots = new Set<number>();
  let position = 0;
  let budget = MAX_DERIVED_FORMULA_NODES;
  let failure: LexFailure | null = null;

  const fail = (message: string, start: number, end: number): null => {
    failure ??= { message, start, end };
    return null;
  };
  const endOfInput = (): LexFailure => ({
    message: "A value is expected here",
    start: expression.length,
    end: expression.length,
  });
  const spend = <T extends DerivedFormulaNode>(node: T): T | null => {
    budget -= 1;
    if (budget < 0) {
      failure ??= {
        message: `A formula holds at most ${MAX_DERIVED_FORMULA_NODES} steps`,
        start: 0,
        end: expression.length,
      };
      return null;
    }
    return node;
  };

  const parseFactor = (): DerivedFormulaNode | null => {
    const token = lexed[position];
    if (!token) {
      failure ??= endOfInput();
      return null;
    }
    switch (token.kind) {
      case "alias": {
        const slot = slotByAlias.get(token.text);
        if (slot === undefined) return fail(`${token.text} is not one of the inputs`, token.start, token.end);
        position += 1;
        usedSlots.add(slot);
        return spend({ kind: "input", slot });
      }
      case "number":
        position += 1;
        return spend({ kind: "constant", value: token.value });
      case "open": {
        position += 1;
        const inner = parseExpression();
        if (!inner) return null;
        const closing = lexed[position];
        if (closing?.kind !== "close") {
          return fail("This group is never closed", token.start, token.end);
        }
        position += 1;
        return inner;
      }
      case "operator": {
        if (token.op !== "-") {
          return fail("A value is expected here, not an operator", token.start, token.end);
        }
        position += 1;
        const next = lexed[position];
        // `-2` with no gap is one negative constant; `- 2` and `-x` are a
        // negation applied to what follows. Keeping them distinct is what lets
        // the renderer round-trip a signed constant without changing its tree.
        if (next?.kind === "number" && next.start === token.end) {
          position += 1;
          return spend({ kind: "constant", value: -next.value });
        }
        const operand = parseFactor();
        return operand && spend({ kind: "negate", operand });
      }
      case "close":
        return fail("This bracket closes a group that was never opened", token.start, token.end);
    }
  };

  const parseBinary = (
    next: () => DerivedFormulaNode | null,
    operators: readonly ("+" | "-" | "*" | "/")[],
  ): DerivedFormulaNode | null => {
    let left = next();
    for (;;) {
      const token = lexed[position];
      if (!left || token?.kind !== "operator" || !operators.includes(token.op)) return left;
      position += 1;
      const right = next();
      if (!right) return null;
      left = spend({ kind: "binary", op: token.op, left, right });
      if (!left) return null;
    }
  };

  const parseTerm = (): DerivedFormulaNode | null => parseBinary(parseFactor, ["*", "/"]);
  const parseExpression = (): DerivedFormulaNode | null => parseBinary(parseTerm, ["+", "-"]);

  const ast = parseExpression();
  if (!ast) {
    const reported = failure ?? endOfInput();
    return { ok: false, ...reported };
  }
  const trailing = lexed[position];
  if (trailing) {
    return {
      ok: false,
      message: trailing.kind === "close"
        ? "This bracket closes a group that was never opened"
        : "An operator is needed before this",
      start: trailing.start,
      end: trailing.end,
    };
  }
  return {
    ok: true,
    ast,
    nodeCount: MAX_DERIVED_FORMULA_NODES - budget,
    usedSlots: [...usedSlots].sort((a, b) => a - b),
  };
}

/**
 * Rewrite exact identifier occurrences of one alias.
 *
 * Maximal-munch over identifier runs, never a substring replace: renaming
 * `errors` must not touch `errors_total`, and it has to work while the text is
 * mid-edit and does not lex, because that is exactly when an operator renames
 * something.
 */
function renameAliasInText(text: string, from: string, to: string): string {
  if (from === to) return text;
  return text.replace(/[A-Za-z0-9_]+/g, (run) => (run === from ? to : run));
}

// ---------------------------------------------------------------------------
// Authoring state
// ---------------------------------------------------------------------------

export type DerivedAuthoringState = {
  draft: DerivedMetricDraft;
  /** The expression as the operator sees it. Browser-only; never transported. */
  formulaText: string;
  /** What `formulaText` compiles to right now, or why it does not. */
  formulaCompilation: FormulaTextCompilation;
  /** Editor-only; never serialized into the draft/API. */
  alignmentMode: "automatic" | "custom";
};

const ZERO: DerivedFormulaNode = { kind: "constant", value: 0 };

function aliasesOf(draft: DerivedMetricDraft): ReadonlyMap<number, string> {
  return new Map(draft.inputs.map((input) => [input.slot, input.alias]));
}

/** Recompile `formulaText`, adopting the tree only when it is whole. */
function recompile(state: DerivedAuthoringState): DerivedAuthoringState {
  const compilation = compileFormulaExpression(state.formulaText, state.draft.inputs);
  return compilation.ok
    ? { ...state, formulaCompilation: compilation, draft: { ...state.draft, formulaAst: compilation.ast } }
    : { ...state, formulaCompilation: compilation };
}

export function blankDerivedState(namespaceId: string): DerivedAuthoringState {
  return {
    draft: {
      namespaceId,
      name: "",
      description: null,
      enabled: true,
      outputUnit: null,
      inputs: [],
      driverSlot: 0,
      outputDimensions: [],
      formulaAst: ZERO,
    },
    formulaText: "",
    alignmentMode: "automatic",
    formulaCompilation: { ok: false, message: "Enter a formula", start: 0, end: 0 },
  };
}

/** Adopt a draft handed back by the server — review-source update, or a reopen. */
export function stateFromDraft(draft: DerivedMetricDraft): DerivedAuthoringState {
  const normalized = normalizeDerivedDraft(draft);
  let text = "";
  try {
    text = renderFormulaText(normalized.formulaAst, aliasesOf(normalized));
  } catch {
    // A formula the catalog cannot name is presented as an empty field rather
    // than as unreadable text the operator cannot repair.
  }
  const driver = normalized.inputs.find(({ slot }) => slot === normalized.driverSlot);
  const automatic = normalized.inputs.length === 1
    && Boolean(driver)
    && normalized.outputDimensions.length === driver?.labelMappings.length
    && normalized.outputDimensions.every((dimension) =>
      dimension.driverMappingConfirmed
      && dimension.name === dimension.driverSourceLabelName
      && driver?.labelMappings.some((mapping) =>
        mapping.outputDimensionId === dimension.id
        && mapping.sourceLabelName === dimension.name));
  return recompile({
    draft: normalized,
    formulaText: text,
    formulaCompilation: { ok: false, message: "", start: 0, end: 0 },
    alignmentMode: automatic ? "automatic" : "custom",
  });
}

/**
 * A published version reopened as an editable draft. Everything already
 * published is confirmed by construction — the operator answered these
 * questions when they published — and broadcast is re-derived from the absence
 * of a mapping, which is exactly how a published row records it.
 */
export function draftFromVersion(
  view: Pick<DerivedMetricAuthoringView, "namespaceId" | "name" | "description" | "enabled" | "currentVersion">,
): DerivedMetricDraft {
  const version = view.currentVersion;
  return normalizeDerivedDraft({
    namespaceId: view.namespaceId,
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

function mapInput(
  state: DerivedAuthoringState,
  slot: number,
  transform: (input: DerivedDraftInput) => DerivedDraftInput,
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

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

/**
 * Everything the input dialog decides, as one value.
 *
 * The dialog is transactional — Cancel mutates nothing — so the model is handed
 * a whole configured input rather than a sequence of setters that would leave
 * the draft half-answered between keystrokes.
 */
export type DerivedInputEditorValue = {
  alias: string;
  source: DerivedSourceVersion;
  aggregation: DerivedAggregation;
  percentileLevel: number | null;
  filters: DerivedStoredFilter[];
  missingPolicy: "omit" | "zero";
};

/** The editor's view of one already-configured input. */
export function inputEditorValue(
  input: DerivedDraftInput,
  source: DerivedSourceVersion,
): DerivedInputEditorValue {
  return {
    alias: input.alias,
    source,
    aggregation: input.aggregation,
    percentileLevel: input.percentileLevel,
    filters: input.filters.map((filter) => ({ ...filter, values: [...filter.values] })),
    missingPolicy: input.missingPolicy,
  };
}

/**
 * Pin one more source. The same source version may be pinned into several
 * slots — an error share over one metric filtered two ways is exactly that —
 * so nothing here deduplicates.
 *
 * The commit *is* the aggregate confirmation: the operator chose it in the
 * dialog and pressed Save. Asking again with a checkbox would be the same
 * question twice.
 */
export function addConfiguredInput(
  state: DerivedAuthoringState,
  value: DerivedInputEditorValue,
): DerivedAuthoringState {
  if (state.draft.inputs.length >= MAX_DERIVED_INPUTS) return state;
  const slot = nextAvailableSlot(state.draft.inputs.map((input) => input.slot));
  const input: DerivedDraftInput = {
    slot,
    alias: value.alias,
    sourceDefinitionId: value.source.definitionId,
    sourceMetricVersionId: value.source.sourceMetricVersionId,
    aggregation: value.aggregation,
    percentileLevel: value.aggregation === "percentile" ? value.percentileLevel : null,
    aggregationConfirmed: true,
    filters: value.filters.map((filter) => ({ ...filter, values: [...filter.values] })),
    labelMappings: [],
    confirmedBroadcastDimensionIds: [],
    missingPolicy: value.missingPolicy,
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
 * Re-configure one input atomically.
 *
 * An alias edit rewrites the formula text so the visible expression keeps
 * meaning what it meant. A *source* edit is a re-pin: a new version can change
 * the value type, the bucket, and the declared labels, so this input's
 * alignment is withdrawn — and if it drives, the whole alignment is.
 */
export function updateConfiguredInput(
  state: DerivedAuthoringState,
  slot: number,
  value: DerivedInputEditorValue,
): DerivedAuthoringState {
  const existing = state.draft.inputs.find((input) => input.slot === slot);
  if (!existing) return state;
  const repinned = existing.sourceMetricVersionId !== value.source.sourceMetricVersionId;

  const updated = mapInput(state, slot, (input) => ({
    ...input,
    alias: value.alias,
    sourceDefinitionId: value.source.definitionId,
    sourceMetricVersionId: value.source.sourceMetricVersionId,
    aggregation: value.aggregation,
    percentileLevel: value.aggregation === "percentile" ? value.percentileLevel : null,
    aggregationConfirmed: true,
    filters: value.filters.map((filter) => ({ ...filter, values: [...filter.values] })),
    labelMappings: repinned ? [] : input.labelMappings,
    confirmedBroadcastDimensionIds: repinned ? [] : input.confirmedBroadcastDimensionIds,
    missingPolicy: value.missingPolicy,
  }));

  const invalidated = repinned && slot === state.draft.driverSlot
    ? withDraft(updated, invalidateDriverAlignment(updated.draft))
    : updated;

  return existing.alias === value.alias
    ? invalidated
    : recompile({ ...invalidated, formulaText: renameAliasInText(invalidated.formulaText, existing.alias, value.alias) });
}

/**
 * Drop one input. Its slot is *not* reused by the survivors, so no other
 * input's identity — and no other formula reference — changes underneath the
 * operator. A formula that named the removed alias cannot be repaired term by
 * term without guessing, so it is cleared rather than left wrong.
 */
export function removeInput(state: DerivedAuthoringState, slot: number): DerivedAuthoringState {
  const removed = state.draft.inputs.find((input) => input.slot === slot);
  if (!removed) return state;
  const inputs = state.draft.inputs.filter((input) => input.slot !== slot);
  const referenced = formulaTextReferences(state.formulaText, removed.alias);
  const dropped = recompile({
    ...state,
    formulaText: referenced ? "" : state.formulaText,
    draft: { ...state.draft, inputs, formulaAst: referenced ? ZERO : state.draft.formulaAst },
  });
  return slot === state.draft.driverSlot && inputs.length ? chooseDriver(dropped, inputs[0]!.slot) : dropped;
}

/** Whether the visible formula names this alias as a whole identifier. */
export function formulaTextReferences(text: string, alias: string): boolean {
  const identifiers: string[] = text.match(/[A-Za-z0-9_]+/g) ?? [];
  return identifiers.includes(alias);
}

/**
 * Hand the row set to a different input.
 *
 * Dimensions are named by the *driver's* labels, so this invalidates every
 * dimension mapping at once — including the non-driver alignments, which were
 * answered against dimensions that may no longer be supplied.
 */
export function chooseDriver(state: DerivedAuthoringState, driverSlot: number): DerivedAuthoringState {
  if (driverSlot === state.draft.driverSlot) return state;
  return withDraft(state, invalidateDriverAlignment({ ...state.draft, driverSlot }));
}

// ---------------------------------------------------------------------------
export function seedBaseMetricDimensions(
  state: DerivedAuthoringState,
  labels: readonly string[],
  makeId: () => string,
): DerivedAuthoringState {
  const driver = state.draft.inputs.find(({ slot }) => slot === state.draft.driverSlot);
  if (!driver) return state;
  const dimensions = labels.map((name) => ({
    id: makeId(),
    name,
    driverSourceLabelName: name,
    driverMappingConfirmed: true,
  }));
  return {
    ...state,
    alignmentMode: "automatic",
    draft: {
      ...state.draft,
      outputDimensions: dimensions,
      inputs: state.draft.inputs.map((input) => input.slot === driver.slot
        ? {
            ...input,
            labelMappings: dimensions.map((dimension) => ({
              outputDimensionId: dimension.id,
              sourceLabelName: dimension.name,
            })),
            confirmedBroadcastDimensionIds: [],
          }
        : input),
    },
  };
}

export function applyExactNameAlignment(
  state: DerivedAuthoringState,
  slot: number,
  labels: readonly string[],
): DerivedAuthoringState {
  const available = new Set(labels);
  const mappings = state.draft.outputDimensions
    .filter((dimension) => available.has(dimension.name))
    .map((dimension) => ({
      outputDimensionId: dimension.id,
      sourceLabelName: dimension.name,
    }));
  return mapInput(state, slot, (input) => ({
    ...input,
    labelMappings: mappings,
    confirmedBroadcastDimensionIds: [],
  }));
}

// Alignment
// ---------------------------------------------------------------------------

/**
 * Connect one driver label to a result dimension.
 *
 * Choosing the label *is* the confirmation — the operator named exactly which
 * of the driver's labels this dimension is — so no separate checkbox exists.
 * A driver label already answering another dimension is *moved*, not
 * duplicated: one label cannot supply two dimensions, so the alternative would
 * be an invalid draft rather than a second answer.
 */
export function connectDriverDimension(
  state: DerivedAuthoringState,
  dimensionId: string,
  sourceLabelName: string,
): DerivedAuthoringState {
  const displaced = state.draft.outputDimensions.find(
    (dimension) => dimension.id !== dimensionId && dimension.driverSourceLabelName === sourceLabelName,
  );
  const withDimensions = withDraft(state, {
    ...state.draft,
    outputDimensions: state.draft.outputDimensions.map((dimension) => {
      if (dimension.id === dimensionId) {
        return { ...dimension, driverSourceLabelName: sourceLabelName, driverMappingConfirmed: true };
      }
      return dimension.id === displaced?.id
        ? { ...dimension, driverSourceLabelName: null, driverMappingConfirmed: false }
        : dimension;
    }),
  });
  return mapInput(withDimensions, state.draft.driverSlot, (input) => ({
    ...input,
    labelMappings: [
      ...input.labelMappings.filter(
        (mapping) => mapping.outputDimensionId !== dimensionId && mapping.sourceLabelName !== sourceLabelName,
      ),
      { outputDimensionId: dimensionId, sourceLabelName },
    ],
  }));
}

/**
 * Declare one canonical output dimension from a driver label. The driver's own
 * mapping is written immediately — a driver that does not supply a dimension
 * cannot label the rows it owns.
 */
export function addDimension(
  state: DerivedAuthoringState,
  driverSourceLabelName: string,
  name: string,
  newId: () => string,
): DerivedAuthoringState {
  const id = newId();
  const declared = withDraft(state, {
    ...state.draft,
    outputDimensions: [
      ...state.draft.outputDimensions,
      { id, name, driverSourceLabelName: null, driverMappingConfirmed: false },
    ],
  });
  return connectDriverDimension(declared, id, driverSourceLabelName);
}

export function renameDimension(state: DerivedAuthoringState, id: string, name: string): DerivedAuthoringState {
  return withDraft(state, {
    ...state.draft,
    outputDimensions: state.draft.outputDimensions.map((dimension) =>
      (dimension.id === id ? { ...dimension, name } : dimension)),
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

/**
 * Answer one non-driver's alignment for one dimension.
 *
 * The answer replaces whatever was there, and a match also releases that source
 * label from any dimension it previously answered — dragging a chip to another
 * target is a move, and the duplicate it would otherwise create is invalid.
 */
export function connectInputDimension(
  state: DerivedAuthoringState,
  slot: number,
  dimensionId: string,
  alignment: { kind: "match"; sourceLabelName: string } | { kind: "broadcast" },
): DerivedAuthoringState {
  if (alignment.kind === "broadcast") {
    return mapInput(state, slot, (input) => ({
      ...input,
      labelMappings: input.labelMappings.filter((mapping) => mapping.outputDimensionId !== dimensionId),
      confirmedBroadcastDimensionIds: [...new Set([...input.confirmedBroadcastDimensionIds, dimensionId])],
    }));
  }
  return mapInput(state, slot, (input) => ({
    ...input,
    labelMappings: [
      ...input.labelMappings.filter(
        (mapping) =>
          mapping.outputDimensionId !== dimensionId && mapping.sourceLabelName !== alignment.sourceLabelName,
      ),
      { outputDimensionId: dimensionId, sourceLabelName: alignment.sourceLabelName },
    ],
    confirmedBroadcastDimensionIds: input.confirmedBroadcastDimensionIds.filter((id) => id !== dimensionId),
  }));
}

/**
 * Withdraw one connection, leaving the dimension itself in place.
 *
 * On the driver this clears the dimension's declared label as well: the driver
 * *is* where a dimension's values come from, so an unmapped driver dimension
 * has no source at all. On a non-driver it only unanswers that one question.
 */
export function clearDimensionAlignment(
  state: DerivedAuthoringState,
  slot: number,
  dimensionId: string,
): DerivedAuthoringState {
  const cleared = mapInput(state, slot, (input) => ({
    ...input,
    labelMappings: input.labelMappings.filter((mapping) => mapping.outputDimensionId !== dimensionId),
    confirmedBroadcastDimensionIds: input.confirmedBroadcastDimensionIds.filter((id) => id !== dimensionId),
  }));
  if (slot !== state.draft.driverSlot) return cleared;
  return withDraft(cleared, {
    ...cleared.draft,
    outputDimensions: cleared.draft.outputDimensions.map((dimension) =>
      (dimension.id === dimensionId
        ? { ...dimension, driverSourceLabelName: null, driverMappingConfirmed: false }
        : dimension)),
  });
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

/** How many of this non-driver's dimension questions have an answer. */
export function answeredDimensions(draft: DerivedMetricDraft, slot: number): number {
  return draft.outputDimensions.filter((dimension) => alignmentOf(draft, slot, dimension.id).kind !== "unanswered").length;
}

// ---------------------------------------------------------------------------
// Formula transitions
// ---------------------------------------------------------------------------

export function setFormulaText(state: DerivedAuthoringState, text: string): DerivedAuthoringState {
  return recompile({ ...state, formulaText: text });
}

/**
 * The draft to execute, or `null` when the visible formula forbids it.
 *
 * This is the guard that keeps "what you see is what runs" true. The last valid
 * tree stays in `draft.formulaAst` so an incomplete edit does not destroy
 * working work, but a calculation preview or a publish built from that hidden
 * tree would run a formula the operator is not looking at. Alignment is exempt
 * because its SQL projection never compiles the formula at all.
 */
export function draftForExecution(
  state: DerivedAuthoringState,
  purpose: "alignment_preview" | "calculation_preview" | "publish",
): DerivedMetricDraft | null {
  if (purpose !== "alignment_preview" && !state.formulaCompilation.ok) return null;
  return normalizeDerivedDraft(state.draft);
}

/** The readable expression, in aliases. Empty while the formula does not render. */
export function readableFormula(draft: DerivedMetricDraft): string {
  try {
    return renderFormulaSummary(draft.formulaAst, aliasesOf(draft));
  } catch {
    return "";
  }
}

/** The glyph-rendered parse of whatever is in the field right now. */
export function readableCompilation(
  compilation: FormulaTextCompilation,
  inputs: readonly Pick<DerivedDraftInput, "slot" | "alias">[],
): string {
  if (!compilation.ok) return "";
  try {
    return renderFormulaSummary(compilation.ast, new Map(inputs.map((input) => [input.slot, input.alias])));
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
  /** The editable text this template writes, given an alias per role. */
  text: (aliasByRole: Readonly<Record<string, string>>) => string;
};

/**
 * `average_from_components` and `error_to_success_ratio` compile to the same
 * `a / b` shape but are not the same tool, and offering only one of them would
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
 *
 * A template writes *text*, not a locked expression: it is a starting point the
 * operator edits, which is the whole reason it is optional.
 */
export const DERIVED_TEMPLATES: readonly DerivedTemplate[] = [
  {
    id: "error_share",
    label: "Error share",
    roles: [{ id: "errors", label: "Errors" }, { id: "successes", label: "Successes" }],
    summary: "100 × errors ÷ (errors + successes)",
    text: ({ errors, successes }) => `100 * ${errors} / (${errors} + ${successes})`,
  },
  {
    id: "error_to_success_ratio",
    label: "Error-to-success ratio",
    roles: [{ id: "errors", label: "Errors" }, { id: "successes", label: "Successes" }],
    summary: "errors ÷ successes",
    text: ({ errors, successes }) => `${errors} / ${successes}`,
  },
  {
    id: "average_from_components",
    label: "Average from components",
    roles: [{ id: "total", label: "Summed total" }, { id: "count", label: "Observation count" }],
    summary: "total ÷ count",
    text: ({ total, count }) => `${total} / ${count}`,
  },
  {
    id: "difference",
    label: "Difference",
    roles: [{ id: "minuend", label: "Starting value" }, { id: "subtrahend", label: "Subtracted value" }],
    summary: "value − subtracted",
    text: ({ minuend, subtrahend }) => `${minuend} - ${subtrahend}`,
  },
];

/**
 * The text one template writes for a chosen set of inputs, or `null` when the
 * roles are not all answered with distinct configured inputs. `null` is a
 * disabled Apply control, never a silent reinterpretation.
 */
export function templateFormulaText(
  draft: DerivedMetricDraft,
  template: DerivedTemplateId,
  slotByRole: Readonly<Record<string, number>>,
): string | null {
  const definition = DERIVED_TEMPLATES.find(({ id }) => id === template)!;
  const chosen = definition.roles.map((role) => slotByRole[role.id]);
  if (chosen.some((slot) => slot === undefined)) return null;
  if (new Set(chosen).size !== chosen.length) return null;
  const aliasByRole: Record<string, string> = {};
  for (const [index, role] of definition.roles.entries()) {
    const input = draft.inputs.find(({ slot }) => slot === chosen[index]);
    if (!input) return null;
    aliasByRole[role.id] = input.alias;
  }
  return definition.text(aliasByRole);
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

export function stepOfField(field: string): DerivedStepId {
  return STEP_OF_FIELD[field] ?? "review";
}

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
 * This mirrors the server; it does not replace it. The mode is explicit for the
 * same reason it is explicit on the server: publish gating and preview
 * readiness are different questions, and answering one with the other's rules
 * is what makes a previewable draft look broken.
 */
export function stepDiagnostics(
  state: DerivedAuthoringState,
  catalog: SourceCatalog,
  mode: DerivedDraftValidationMode,
): Record<DerivedStepId, string[]> {
  const diagnostics: Record<DerivedStepId, string[]> = { inputs: [], align: [], calculate: [], review: [] };
  const draft = normalizeDerivedDraft(state.draft);

  for (const [field, messages] of Object.entries(validateDerivedDraftShape(draft, mode))) {
    diagnostics[stepOfField(field)].push(...messages);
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

  // Alignment never compiles the formula, so an unfinished expression is not a
  // reason to refuse it.
  if (mode !== "alignment_preview" && !state.formulaCompilation.ok) {
    diagnostics.calculate.push(state.formulaCompilation.message);
  }
  return diagnostics;
}

export function blockedReason(
  diagnostics: Record<DerivedStepId, readonly string[]>,
  step: DerivedStepId,
): string | null {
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

export type { DerivedDraftDimension };
