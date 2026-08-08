import { describe, expect, test } from "bun:test";

import type { Definition } from "@/components/console/api";
import type { DerivedMetricAuthoringView } from "@/lib/db/derived";
import { MAX_DERIVED_FORMULA_NODES } from "@/lib/db/metadata-types";
import { validateDerivedDraftShape } from "@/lib/derived/draft";

import {
  addConfiguredInput,
  applyExactNameAlignment,
  addDimension,
  alignmentOf,
  answeredDimensions,
  blankDerivedState,
  blockedReason,
  buildDerivedPreviewQuery,
  buildLabelValueDiscoveryQuery,
  chooseDriver,
  clearDimensionAlignment,
  compileFormulaExpression,
  connectDriverDimension,
  connectInputDimension,
  DERIVED_TEMPLATES,
  draftForExecution,
  draftFromVersion,
  initialDerivedPreviewQuery,
  inputEditorValue,
  labelValuesFromQueryResponse,
  minimumBucketFor,
  mintsNewVersion,
  omissionText,
  readableFormula,
  removeDimension,
  removeInput,
  renameDimension,
  rolledUpLabels,
  seedBaseMetricDimensions,
  setFormulaText,
  setName,
  sourceVersionsFromDefinitions,
  stateFromDraft,
  stepDiagnostics,
  suggestAlias,
  suggestedSourceLabel,
  templateFormulaText,
  updateConfiguredInput,
  type DerivedAuthoringState,
  type DerivedInputEditorValue,
  type DerivedSourceVersion,
} from "./derived-authoring-model";

function definition(overrides: Partial<Definition> & Pick<Definition, "id" | "name" | "metricId" | "version">): Definition {
  return {
    namespaceId: "00000000-0000-4000-8000-000000000001",
    namespaceName: "default",
    description: null,
    enabled: true,
    revision: 1,
    valueExpression: "value",
    filterExpression: null,
    valueType: "numeric",
    granularitySeconds: 30,
    rowSource: { kind: "event" },
    labels: [{ name: "region", path: "context.region", source: "event" }],
    timestampSource: "wall_clock",
    timestampPath: null,
    timestampEncoding: null,
    timestampFailurePolicy: null,
    descriptors: [],
    schedulingStatus: "scheduled",
    ...overrides,
  } as Definition;
}

const ERRORS_V1 = definition({ id: "def-errors", name: "checkout_errors", metricId: "ver-errors-1", version: 1 });
const ERRORS_V2 = definition({
  id: "def-errors",
  name: "checkout_errors",
  metricId: "ver-errors-2",
  version: 2,
  granularitySeconds: 45,
  labels: [{ name: "datacenter", path: "context.dc", source: "event" }],
});
const SUCCESSES = definition({
  id: "def-successes",
  name: "checkout_successes",
  metricId: "ver-successes-1",
  version: 1,
  labels: [{ name: "region", path: "r", source: "event" }, { name: "shard", path: "s", source: "event" }],
});
const PLATFORM = definition({
  id: "def-platform",
  name: "platform",
  metricId: "ver-platform-1",
  version: 1,
  valueType: "string",
  labels: [],
});

const catalog = sourceVersionsFromDefinitions([ERRORS_V1, ERRORS_V2, SUCCESSES, PLATFORM]);

function source(sourceMetricVersionId: string): DerivedSourceVersion {
  return catalog.find((candidate) => candidate.sourceMetricVersionId === sourceMetricVersionId)!;
}

/** What the input dialog hands the model when Save is pressed. */
function editorValue(
  sourceMetricVersionId: string,
  overrides: Partial<DerivedInputEditorValue> = {},
): DerivedInputEditorValue {
  const pinned = source(sourceMetricVersionId);
  return {
    alias: suggestAlias(pinned.definitionName, []),
    source: pinned,
    aggregation: "sum",
    percentileLevel: null,
    filters: [],
    missingPolicy: "omit",
    ...overrides,
  };
}

/** Deterministic dimension IDs; the model never mints one itself. */
function ids(): () => string {
  let next = 0;
  return () => `dimension-${(next += 1)}`;
}

/**
 * The canonical two-input error share: errors shape the rows, successes align
 * on the shared `region` dimension, and the formula is typed.
 */
function errorShare(): DerivedAuthoringState {
  const newId = ids();
  let state = addConfiguredInput(blankDerivedState("00000000-0000-4000-8000-000000000001"), editorValue("ver-errors-1", { alias: "errors" }));
  state = addConfiguredInput(state, editorValue("ver-successes-1", { alias: "successes" }));
  state = addDimension(state, "region", "region", newId);
  state = connectInputDimension(state, 1, "dimension-1", { kind: "match", sourceLabelName: "region" });
  state = setFormulaText(state, "100 * errors / (errors + successes)");
  return setName(state, "checkout_error_share");
}

describe("source catalog", () => {
  test("a history listing flattens into pinnable versions with the highest marked current", () => {
    const versions = catalog.filter(({ definitionId }) => definitionId === "def-errors");
    expect(versions.map(({ version, isCurrent }) => [version, isCurrent])).toEqual([[2, true], [1, false]]);
  });

  test("aliases are proposed from the source name, never collide, and are always lexable", () => {
    expect(suggestAlias("checkout_errors", [])).toBe("checkout_errors");
    expect(suggestAlias("checkout_errors", ["checkout_errors"])).toBe("checkout_errors_2");
    expect(suggestAlias("!!!", ["input"])).toBe("input_2");
    // A digit-leading name would lex as a number followed by a word.
    expect(suggestAlias("5xx errors", [])).toBe("_5xx_errors");
  });
});

describe("input lifecycle", () => {
  test("the first configured input shapes rows, and later ones take the lowest free slot", () => {
    const state = addConfiguredInput(
      addConfiguredInput(blankDerivedState("00000000-0000-4000-8000-000000000001"), editorValue("ver-errors-1")),
      editorValue("ver-successes-1"),
    );
    expect(state.draft.inputs.map(({ slot }) => slot)).toEqual([0, 1]);
    expect(state.draft.driverSlot).toBe(0);
  });

  test("automatic one-input alignment keeps every Base metric label", () => {
    const newId = ids();
    const added = addConfiguredInput(
      blankDerivedState("00000000-0000-4000-8000-000000000001"),
      editorValue("ver-successes-1"),
    );
    const state = seedBaseMetricDimensions(added, source("ver-successes-1").labels, newId);

    expect(state.alignmentMode).toBe("automatic");
    expect(state.draft.outputDimensions.map(({ name, driverSourceLabelName }) => [name, driverSourceLabelName]))
      .toEqual([["region", "region"], ["shard", "shard"]]);
    expect(state.draft.inputs[0]?.labelMappings).toEqual([
      { outputDimensionId: "dimension-1", sourceLabelName: "region" },
      { outputDimensionId: "dimension-2", sourceLabelName: "shard" },
    ]);
  });

  test("a later input automatically maps only exact-name labels", () => {
    const newId = ids();
    let state = addConfiguredInput(
      blankDerivedState("00000000-0000-4000-8000-000000000001"),
      editorValue("ver-successes-1"),
    );
    state = seedBaseMetricDimensions(state, source("ver-successes-1").labels, newId);
    state = addConfiguredInput(state, editorValue("ver-errors-1"));
    state = applyExactNameAlignment(state, 1, source("ver-errors-1").labels);

    expect(state.draft.inputs[1]?.labelMappings).toEqual([
      { outputDimensionId: "dimension-1", sourceLabelName: "region" },
    ]);
  });

  test("a configured input is confirmed by the act of saving it", () => {
    const state = addConfiguredInput(blankDerivedState("00000000-0000-4000-8000-000000000001"), editorValue("ver-errors-1"));
    expect(state.draft.inputs[0]!.aggregationConfirmed).toBeTrue();
  });

  test("removing an input never renumbers a peer", () => {
    let state = addConfiguredInput(
      addConfiguredInput(
        addConfiguredInput(blankDerivedState("00000000-0000-4000-8000-000000000001"), editorValue("ver-errors-1", { alias: "a" })),
        editorValue("ver-successes-1", { alias: "b" }),
      ),
      editorValue("ver-errors-2", { alias: "c" }),
    );
    state = removeInput(state, 1);
    expect(state.draft.inputs.map(({ slot }) => slot)).toEqual([0, 2]);
    // The freed slot is offered again only because nothing holds it now.
    state = addConfiguredInput(state, editorValue("ver-successes-1", { alias: "d" }));
    expect(state.draft.inputs.map(({ slot }) => slot)).toEqual([0, 2, 1]);
  });

  test("one source version may be pinned into several slots", () => {
    const state = addConfiguredInput(
      addConfiguredInput(blankDerivedState("00000000-0000-4000-8000-000000000001"), editorValue("ver-errors-1", { alias: "raw" })),
      editorValue("ver-errors-1", { alias: "filtered" }),
    );
    expect(state.draft.inputs.map(({ sourceMetricVersionId }) => sourceMetricVersionId))
      .toEqual(["ver-errors-1", "ver-errors-1"]);
  });

  test("exactly one input is primary, and it survives add, switch, and removal", () => {
    let state = errorShare();
    expect(state.draft.driverSlot).toBe(0);

    state = addConfiguredInput(state, editorValue("ver-errors-2", { alias: "third" }));
    expect(state.draft.driverSlot).toBe(0);

    state = chooseDriver(state, 1);
    expect(state.draft.driverSlot).toBe(1);

    state = removeInput(state, 1);
    expect(state.draft.inputs.some(({ slot }) => slot === state.draft.driverSlot)).toBeTrue();
  });

  test("removing the primary hands the row set to a survivor and withdraws every alignment", () => {
    const state = removeInput(errorShare(), 0);
    expect(state.draft.driverSlot).toBe(1);
    expect(state.draft.outputDimensions[0]).toMatchObject({ driverSourceLabelName: null, driverMappingConfirmed: false });
    expect(state.draft.inputs[0]!.labelMappings).toEqual([]);
    // The formula named the removed input, so it is gone rather than wrong.
    expect(state.formulaText).toBe("");
    expect(state.formulaCompilation.ok).toBeFalse();
  });

  test("a source edit withdraws that input's alignment; the whole alignment when it is the primary", () => {
    const base = errorShare();
    const driverRepinned = updateConfiguredInput(base, 0, {
      ...inputEditorValue(base.draft.inputs[0]!, source("ver-errors-1")),
      source: source("ver-errors-2"),
    });
    expect(driverRepinned.draft.inputs.every(({ labelMappings }) => labelMappings.length === 0)).toBeTrue();
    expect(driverRepinned.draft.outputDimensions[0]).toMatchObject({
      driverSourceLabelName: null,
      driverMappingConfirmed: false,
    });
    // The canonical dimension itself survives so the canvas can reconnect it.
    expect(driverRepinned.draft.outputDimensions[0]!.id).toBe("dimension-1");

    const nonDriverRepinned = updateConfiguredInput(base, 1, {
      ...inputEditorValue(base.draft.inputs[1]!, source("ver-successes-1")),
      source: source("ver-errors-2"),
    });
    expect(nonDriverRepinned.draft.inputs[1]!.labelMappings).toEqual([]);
    expect(nonDriverRepinned.draft.inputs[0]!.labelMappings).toHaveLength(1);
    expect(nonDriverRepinned.draft.outputDimensions[0]!.driverMappingConfirmed).toBeTrue();
  });

  test("an alias- or aggregate-only edit preserves the alignment entirely", () => {
    const base = errorShare();
    const value = inputEditorValue(base.draft.inputs[1]!, source("ver-successes-1"));
    const renamed = updateConfiguredInput(base, 1, { ...value, alias: "wins", aggregation: "avg" });
    expect(renamed.draft.inputs[1]!.labelMappings).toEqual([{ outputDimensionId: "dimension-1", sourceLabelName: "region" }]);
    expect(renamed.draft.outputDimensions[0]!.driverMappingConfirmed).toBeTrue();
    expect(renamed.draft.inputs[1]!.aggregationConfirmed).toBeTrue();
  });

  test("choosing a different primary invalidates every dimension answer at once", () => {
    const state = chooseDriver(errorShare(), 1);
    expect(state.draft.driverSlot).toBe(1);
    expect(state.draft.inputs.every(({ labelMappings }) => labelMappings.length === 0)).toBeTrue();
    expect(state.draft.outputDimensions.every(({ driverMappingConfirmed }) => !driverMappingConfirmed)).toBeTrue();
  });

  test("a string source is diagnosed when it carries an aggregate it cannot produce", () => {
    let state = addConfiguredInput(blankDerivedState("00000000-0000-4000-8000-000000000001"), editorValue("ver-platform-1", { alias: "platform", aggregation: "approx_distinct" }));
    state = addConfiguredInput(state, editorValue("ver-errors-1", { alias: "errors" }));
    state = updateConfiguredInput(state, 0, { ...inputEditorValue(state.draft.inputs[0]!, source("ver-platform-1")), aggregation: "sum" });
    expect(stepDiagnostics(state, catalog, "publish").inputs)
      .toContain("platform is a string metric, which supports approx_distinct only");
  });
});

describe("alignment", () => {
  test("connecting a driver label declares the dimension and confirms it in one act", () => {
    const newId = ids();
    let state = addConfiguredInput(
      addConfiguredInput(blankDerivedState("00000000-0000-4000-8000-000000000001"), editorValue("ver-errors-1", { alias: "errors" })),
      editorValue("ver-successes-1", { alias: "successes" }),
    );
    state = addDimension(state, "region", "region", newId);
    expect(state.draft.outputDimensions[0]).toEqual({
      id: "dimension-1",
      name: "region",
      driverSourceLabelName: "region",
      driverMappingConfirmed: true,
    });
    expect(alignmentOf(state.draft, 0, "dimension-1")).toEqual({ kind: "match", sourceLabelName: "region" });
    // The only thing left unanswered is the non-driver.
    expect(validateDerivedDraftShape(state.draft, "publish").outputDimensions).toBeUndefined();
    expect(validateDerivedDraftShape(state.draft, "publish").labelMappings)
      .toContain("slot 1 must either map or broadcast dimension region");
  });

  test("connecting a driver label a second dimension already uses is a move, not a duplicate", () => {
    const newId = ids();
    let state = addConfiguredInput(
      addConfiguredInput(blankDerivedState("00000000-0000-4000-8000-000000000001"), editorValue("ver-successes-1", { alias: "successes" })),
      editorValue("ver-errors-1", { alias: "errors" }),
    );
    state = addDimension(state, "region", "region", newId);
    state = addDimension(state, "shard", "shard", newId);
    state = connectDriverDimension(state, "dimension-2", "region");

    // `region` now supplies dimension-2, and dimension-1 is honestly unmapped
    // rather than silently mapped twice.
    expect(state.draft.inputs[0]!.labelMappings).toEqual([{ outputDimensionId: "dimension-2", sourceLabelName: "region" }]);
    expect(state.draft.outputDimensions[0]).toMatchObject({ driverSourceLabelName: null, driverMappingConfirmed: false });
    expect(validateDerivedDraftShape(state.draft, "alignment_preview").labelMappings?.join(" "))
      .not.toContain("more than one dimension");
  });

  test("a preserved empty dimension is repaired in place, keeping its id and name", () => {
    // Exactly the shape source review hands back: dimensions intact, labels gone.
    const reviewed = stateFromDraft({
      ...errorShare().draft,
      inputs: errorShare().draft.inputs.map((input) => ({ ...input, labelMappings: [], confirmedBroadcastDimensionIds: [] })),
      outputDimensions: [{ id: "dimension-1", name: "region", driverSourceLabelName: null, driverMappingConfirmed: false }],
    });
    const repaired = connectDriverDimension(reviewed, "dimension-1", "region");
    expect(repaired.draft.outputDimensions[0]).toEqual({
      id: "dimension-1",
      name: "region",
      driverSourceLabelName: "region",
      driverMappingConfirmed: true,
    });
    expect(repaired.draft.inputs[0]!.labelMappings).toEqual([{ outputDimensionId: "dimension-1", sourceLabelName: "region" }]);
  });

  test("a non-driver answers match or broadcast exactly once, and answering again replaces", () => {
    const newId = ids();
    let state = addConfiguredInput(
      addConfiguredInput(blankDerivedState("00000000-0000-4000-8000-000000000001"), editorValue("ver-errors-1", { alias: "errors" })),
      editorValue("ver-successes-1", { alias: "successes" }),
    );
    state = addDimension(state, "region", "region", newId);
    expect(alignmentOf(state.draft, 1, "dimension-1")).toEqual({ kind: "unanswered" });
    expect(answeredDimensions(state.draft, 1)).toBe(0);

    state = connectInputDimension(state, 1, "dimension-1", { kind: "broadcast" });
    expect(alignmentOf(state.draft, 1, "dimension-1")).toEqual({ kind: "broadcast" });

    state = connectInputDimension(state, 1, "dimension-1", { kind: "match", sourceLabelName: "region" });
    expect(state.draft.inputs[1]!.confirmedBroadcastDimensionIds).toEqual([]);
    expect(state.draft.inputs[1]!.labelMappings).toHaveLength(1);
    expect(answeredDimensions(state.draft, 1)).toBe(1);
    expect(validateDerivedDraftShape(state.draft, "alignment_preview").labelMappings).toBeUndefined();
  });

  test("a non-driver source label cannot end up supplying two dimensions", () => {
    const newId = ids();
    let state = addConfiguredInput(
      addConfiguredInput(blankDerivedState("00000000-0000-4000-8000-000000000001"), editorValue("ver-successes-1", { alias: "successes" })),
      editorValue("ver-successes-1", { alias: "other" }),
    );
    state = addDimension(state, "region", "region", newId);
    state = addDimension(state, "shard", "shard", newId);
    state = connectInputDimension(state, 1, "dimension-1", { kind: "match", sourceLabelName: "region" });
    state = connectInputDimension(state, 1, "dimension-2", { kind: "match", sourceLabelName: "region" });

    expect(state.draft.inputs[1]!.labelMappings).toEqual([{ outputDimensionId: "dimension-2", sourceLabelName: "region" }]);
    expect(validateDerivedDraftShape(state.draft, "alignment_preview").labelMappings?.join(" "))
      .not.toContain("more than one dimension");
  });

  test("clearing on the driver releases the dimension's label; on a non-driver only its answer", () => {
    const base = errorShare();
    const nonDriverCleared = clearDimensionAlignment(base, 1, "dimension-1");
    expect(alignmentOf(nonDriverCleared.draft, 1, "dimension-1")).toEqual({ kind: "unanswered" });
    expect(nonDriverCleared.draft.outputDimensions[0]!.driverSourceLabelName).toBe("region");

    const driverCleared = clearDimensionAlignment(base, 0, "dimension-1");
    expect(driverCleared.draft.outputDimensions[0]).toMatchObject({
      driverSourceLabelName: null,
      driverMappingConfirmed: false,
    });
    expect(driverCleared.draft.inputs[0]!.labelMappings).toEqual([]);
  });

  test("removing a dimension takes every mapping and broadcast that named it", () => {
    const state = removeDimension(errorShare(), "dimension-1");
    expect(state.draft.outputDimensions).toEqual([]);
    expect(state.draft.inputs.flatMap(({ labelMappings }) => labelMappings)).toEqual([]);
    expect(state.draft.inputs.flatMap(({ confirmedBroadcastDimensionIds }) => confirmedBroadcastDimensionIds)).toEqual([]);
  });

  test("a duplicated canonical name is rejected", () => {
    const state = renameDimension(
      addDimension(errorShare(), "shard", "shard", () => "dimension-2"),
      "dimension-2",
      "region",
    );
    expect(validateDerivedDraftShape(state.draft, "alignment_preview").outputDimensions)
      .toContain("dimension name region is duplicated");
  });

  test("exact names are suggestions, and unmapped labels are reported as rolled up", () => {
    expect(suggestedSourceLabel("region", ["region", "shard"])).toBe("region");
    expect(suggestedSourceLabel("datacenter", ["region"])).toBeNull();
    expect(rolledUpLabels(errorShare().draft, 1, ["region", "shard"])).toEqual(["shard"]);
    expect(rolledUpLabels(errorShare().draft, 0, ["region"])).toEqual([]);
  });

  test("zero dimensions is a valid alignment", () => {
    let state = addConfiguredInput(blankDerivedState("00000000-0000-4000-8000-000000000001"), editorValue("ver-platform-1", { alias: "platform", aggregation: "approx_distinct" }));
    state = addConfiguredInput(state, editorValue("ver-errors-1", { alias: "errors" }));
    state = setFormulaText(state, "platform + errors");
    expect(validateDerivedDraftShape(state.draft, "alignment_preview").labelMappings).toBeUndefined();
    expect(validateDerivedDraftShape(state.draft, "alignment_preview").outputDimensions).toBeUndefined();
  });
});

describe("formula text", () => {
  const inputs = [{ slot: 0, alias: "errors" }, { slot: 1, alias: "successes" }];

  test("precedence matches the renderer's assumption", () => {
    const compiled = compileFormulaExpression("errors + successes * 2", inputs);
    expect(compiled).toMatchObject({
      ok: true,
      ast: {
        kind: "binary",
        op: "+",
        left: { kind: "input", slot: 0 },
        right: { kind: "binary", op: "*", left: { kind: "input", slot: 1 }, right: { kind: "constant", value: 2 } },
      },
      usedSlots: [0, 1],
    });
  });

  test("display glyphs are accepted alongside ASCII operators", () => {
    const ascii = compileFormulaExpression("errors * 2 / successes - 1", inputs);
    const glyphs = compileFormulaExpression("errors × 2 ÷ successes − 1", inputs);
    if (!ascii.ok || !glyphs.ok) throw new Error("both spellings must compile");
    expect(glyphs.ast).toEqual(ascii.ast);
  });

  test("a signed constant needs no gap; a gap or an alias makes it a negation", () => {
    expect(compileFormulaExpression("errors + -2", inputs)).toMatchObject({
      ok: true,
      ast: { kind: "binary", op: "+", left: { kind: "input", slot: 0 }, right: { kind: "constant", value: -2 } },
    });
    expect(compileFormulaExpression("errors + - 2", inputs)).toMatchObject({
      ok: true,
      ast: { kind: "binary", op: "+", right: { kind: "negate", operand: { kind: "constant", value: 2 } } },
    });
    expect(compileFormulaExpression("-errors", inputs)).toMatchObject({
      ok: true,
      ast: { kind: "negate", operand: { kind: "input", slot: 0 } },
    });
    // A binary minus is still a binary minus.
    expect(compileFormulaExpression("errors -2", inputs)).toMatchObject({
      ok: true,
      ast: { kind: "binary", op: "-", right: { kind: "constant", value: 2 } },
    });
  });

  test.each([
    ["1.5", 1.5],
    [".5", 0.5],
    ["2.", 2],
    ["1e3", 1000],
    ["1.5E-2", 0.015],
  ])("accepts the numeric literal %p", (text, value) => {
    expect(compileFormulaExpression(`errors * ${text}`, inputs)).toMatchObject({
      ok: true,
      ast: { kind: "binary", op: "*", right: { kind: "constant", value } },
    });
  });

  test("an alias that is a prefix of another is matched exactly", () => {
    const prefixed = [{ slot: 0, alias: "errors" }, { slot: 1, alias: "errors_total" }];
    expect(compileFormulaExpression("errors_total / errors", prefixed)).toMatchObject({
      ok: true,
      ast: { kind: "binary", op: "/", left: { kind: "input", slot: 1 }, right: { kind: "input", slot: 0 } },
    });
  });

  test.each([
    ["", "Enter a formula", 0, 0],
    ["   ", "Enter a formula", 0, 0],
    ["errors +", "A value is expected here", 8, 8],
    ["(errors", "This group is never closed", 0, 1],
    ["errors)", "This bracket closes a group that was never opened", 6, 7],
    ["2 errors", "An operator is needed before this", 2, 8],
    ["errors errors", "An operator is needed before this", 7, 13],
    ["errors + missing", "missing is not one of the inputs", 9, 16],
    ["errors + Errors", "Errors is not a value, an operator, or a bracket", 9, 15],
    ["errors $ successes", "$ is not a value, an operator, or a bracket", 7, 8],
    ["* errors", "A value is expected here, not an operator", 0, 1],
  ])("refuses %p with a source range", (text, message, start, end) => {
    expect(compileFormulaExpression(text, inputs)).toEqual({ ok: false, message, start, end });
  });

  test("the node budget is spent while building and stops exactly at the ceiling", () => {
    const chain = (terms: number) => Array.from({ length: terms }, () => "errors").join(" + ");
    // n inputs joined by n-1 operators is 2n-1 nodes.
    expect(compileFormulaExpression(chain(32), inputs)).toMatchObject({ ok: true, nodeCount: 63 });
    expect(compileFormulaExpression(`-${chain(32)}`, inputs)).toMatchObject({ ok: true, nodeCount: MAX_DERIVED_FORMULA_NODES });
    const over = compileFormulaExpression(chain(33), inputs);
    expect(over.ok).toBeFalse();
    expect(over.ok ? "" : over.message).toContain(`at most ${MAX_DERIVED_FORMULA_NODES} steps`);
  });

  test("an incomplete edit keeps the last valid tree but forbids executing it", () => {
    const working = errorShare();
    expect(working.formulaCompilation.ok).toBeTrue();
    const half = setFormulaText(working, "100 * errors /");

    // The tree is retained so the operator can finish the edit…
    expect(half.draft.formulaAst).toEqual(working.draft.formulaAst);
    expect(half.formulaCompilation.ok).toBeFalse();
    // …but nothing may execute a formula that is not on screen.
    expect(draftForExecution(half, "calculation_preview")).toBeNull();
    expect(draftForExecution(half, "publish")).toBeNull();
    // Alignment compiles no formula, so it is unaffected.
    expect(draftForExecution(half, "alignment_preview")).not.toBeNull();

    expect(blockedReason(stepDiagnostics(half, catalog, "publish"), "calculate")).toBe("A value is expected here");
    expect(stepDiagnostics(half, catalog, "alignment_preview").calculate).toEqual([]);
  });

  test("renaming an alias rewrites exact identifiers, including while the text is broken", () => {
    const base = errorShare();
    const value = inputEditorValue(base.draft.inputs[1]!, source("ver-successes-1"));
    const renamed = updateConfiguredInput(base, 1, { ...value, alias: "wins" });
    expect(renamed.formulaText).toBe("100 * errors / (errors + wins)");
    expect(renamed.formulaCompilation.ok).toBeTrue();

    const broken = setFormulaText(base, "100 * errors / (errors + successes");
    const renamedBroken = updateConfiguredInput(broken, 1, { ...value, alias: "wins" });
    expect(renamedBroken.formulaText).toBe("100 * errors / (errors + wins");
    expect(renamedBroken.formulaCompilation.ok).toBeFalse();
  });

  test("renaming never touches an identifier that merely shares a prefix", () => {
    let state = addConfiguredInput(blankDerivedState("00000000-0000-4000-8000-000000000001"), editorValue("ver-errors-1", { alias: "errors" }));
    state = addConfiguredInput(state, editorValue("ver-successes-1", { alias: "errors_total" }));
    state = setFormulaText(state, "errors_total - errors");
    const renamed = updateConfiguredInput(state, 0, {
      ...inputEditorValue(state.draft.inputs[0]!, source("ver-errors-1")),
      alias: "failures",
    });
    expect(renamed.formulaText).toBe("errors_total - failures");
  });

  test("the readable expression names aliases, not slots", () => {
    expect(readableFormula(errorShare().draft)).toBe("100 × errors ÷ (errors + successes)");
  });

  test("a formula that leaves an input unused blocks calculation but not alignment", () => {
    const partial = setFormulaText(errorShare(), "errors + 1");
    expect(stepDiagnostics(partial, catalog, "calculation_preview").calculate)
      .toContain("does not use configured slot 1");
    expect(stepDiagnostics(partial, catalog, "alignment_preview").calculate).toEqual([]);
  });
});

describe("templates", () => {
  test("every template writes text that compiles to the shape it advertises", () => {
    const base = errorShare();
    const rendered = (id: (typeof DERIVED_TEMPLATES)[number]["id"], slots: Record<string, number>) =>
      readableFormula(setFormulaText(base, templateFormulaText(base.draft, id, slots)!).draft);
    expect(rendered("error_share", { errors: 0, successes: 1 })).toBe("100 × errors ÷ (errors + successes)");
    expect(rendered("error_to_success_ratio", { errors: 0, successes: 1 })).toBe("errors ÷ successes");
    expect(rendered("average_from_components", { total: 0, count: 1 })).toBe("errors ÷ successes");
    expect(rendered("difference", { minuend: 0, subtrahend: 1 })).toBe("errors - successes");
  });

  test("a template refuses incomplete or repeated operands rather than reinterpreting them", () => {
    const { draft } = errorShare();
    expect(templateFormulaText(draft, "difference", { minuend: 0 })).toBeNull();
    expect(templateFormulaText(draft, "difference", { minuend: 0, subtrahend: 0 })).toBeNull();
    expect(templateFormulaText(draft, "difference", { minuend: 0, subtrahend: 4 })).toBeNull();
  });

  test("the average template asks for a total and a count, not two populations", () => {
    const average = DERIVED_TEMPLATES.find(({ id }) => id === "average_from_components")!;
    expect(average.roles.map(({ id }) => id)).toEqual(["total", "count"]);
    expect(DERIVED_TEMPLATES.find(({ id }) => id === "error_to_success_ratio")!.roles.map(({ id }) => id))
      .toEqual(["errors", "successes"]);
  });
});

describe("diagnostics and publication", () => {
  test("a complete error share blocks no step", () => {
    expect(stepDiagnostics(errorShare(), catalog, "publish")).toEqual({ inputs: [], align: [], calculate: [], review: [] });
  });

  test("a blank name blocks publishing only", () => {
    const unnamed = setName(errorShare(), "");
    expect(blockedReason(stepDiagnostics(unnamed, catalog, "publish"), "review")).toBe("the equation needs a name before it can be published");
    expect(stepDiagnostics(unnamed, catalog, "calculation_preview").review).toEqual([]);
    expect(stepDiagnostics(unnamed, catalog, "alignment_preview").review).toEqual([]);
    // It is still a previewable draft.
    expect(draftForExecution(unnamed, "calculation_preview")).not.toBeNull();
  });

  test("an unanswered alignment is reported on the step that owns it", () => {
    const unanswered = clearDimensionAlignment(errorShare(), 1, "dimension-1");
    expect(blockedReason(stepDiagnostics(unanswered, catalog, "alignment_preview"), "align"))
      .toBe("slot 1 must either map or broadcast dimension region");
  });

  test("one pinned input scaled by a constant blocks no step", () => {
    let state = addConfiguredInput(blankDerivedState("00000000-0000-4000-8000-000000000001"), editorValue("ver-errors-1", { alias: "requests" }));
    state = setFormulaText(state, "requests * 100");
    state = setName(state, "requests_per_hundred");
    expect(stepDiagnostics(state, catalog, "publish")).toEqual({ inputs: [], align: [], calculate: [], review: [] });
  });

  test("no inputs at all is not a derived metric", () => {
    expect(stepDiagnostics(blankDerivedState("00000000-0000-4000-8000-000000000001"), catalog, "publish").inputs).toContain("must contain between 1 and 8 inputs");
  });

  test("the minimum bucket is the least common multiple of every pin", () => {
    const base = errorShare();
    expect(minimumBucketFor(base.draft, catalog)).toBe(30);
    const repinned = updateConfiguredInput(base, 0, {
      ...inputEditorValue(base.draft.inputs[0]!, source("ver-errors-1")),
      source: source("ver-errors-2"),
    });
    expect(minimumBucketFor(repinned.draft, catalog)).toBe(90);
    // An unknown pin has no honest LCM.
    expect(minimumBucketFor({ ...base.draft, inputs: [{ ...base.draft.inputs[0]!, sourceMetricVersionId: "gone" }] }, catalog)).toBe(0);
  });
});

const publishedView: DerivedMetricAuthoringView = {
  namespaceId: "00000000-0000-4000-8000-000000000001",
  namespaceName: "default",
  definitionId: "derived-1",
  name: "checkout_error_share",
  description: null,
  enabled: true,
  revision: 4,
  deletedAt: null,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-02T00:00:00Z"),
  status: "needs_review",
  dependencyIssues: [
    { slot: 0, alias: "checkout_errors", sourceDefinitionId: "def-errors", sourceMetricVersionId: "ver-errors-1", issue: "superseded" },
  ],
  currentVersion: {
    sourceVersionId: "derived-version-1",
    version: 3,
    isCurrent: true,
    driverSlot: 0,
    outputDimensions: [{ id: "dimension-1", name: "region", driverSourceLabelName: "region" }],
    formulaAst: {
      kind: "binary",
      op: "/",
      left: { kind: "input", slot: 0 },
      right: { kind: "input", slot: 1 },
    },
    formulaSummary: "checkout_errors ÷ checkout_successes",
    outputUnit: "ratio",
    minimumGranularitySeconds: 30,
    inputs: [
      {
        slot: 0,
        alias: "checkout_errors",
        sourceDefinitionId: "def-errors",
        sourceMetricVersionId: "ver-errors-1",
        sourceDefinitionName: "checkout_errors",
        sourceMetricVersion: 1,
        aggregation: "sum",
        percentileLevel: null,
        filters: [],
        labelMappings: [{ outputDimensionId: "dimension-1", sourceLabelName: "region" }],
        missingPolicy: "zero",
      },
      {
        slot: 1,
        alias: "checkout_successes",
        sourceDefinitionId: "def-successes",
        sourceMetricVersionId: "ver-successes-1",
        sourceDefinitionName: "checkout_successes",
        sourceMetricVersion: 1,
        aggregation: "sum",
        percentileLevel: null,
        labelMappings: [],
        filters: [],
        missingPolicy: "omit",
      },
    ],
  },
};

describe("reopening a published version", () => {
  test("published answers reopen confirmed, and an absent mapping reopens as broadcast", () => {
    const draft = draftFromVersion(publishedView);
    expect(draft.outputDimensions[0]).toEqual({
      id: "dimension-1",
      name: "region",
      driverSourceLabelName: "region",
      driverMappingConfirmed: true,
    });
    expect(draft.inputs[1]!.confirmedBroadcastDimensionIds).toEqual(["dimension-1"]);
    expect(draft.inputs.every(({ aggregationConfirmed }) => aggregationConfirmed)).toBeTrue();
    // The driver records mappings, never broadcasts: it owns the row set.
    expect(draft.inputs[0]!.confirmedBroadcastDimensionIds).toEqual([]);
    expect(validateDerivedDraftShape(draft, "publish")).toEqual({});
  });

  test("reopening initializes editable text that compiles back to the same tree", () => {
    const state = stateFromDraft(draftFromVersion(publishedView));
    expect(state.formulaText).toBe("checkout_errors / checkout_successes");
    expect(state.formulaCompilation.ok).toBeTrue();
    expect(state.draft.formulaAst).toEqual(publishedView.currentVersion.formulaAst);
  });

  test("an untouched reopen mints nothing; a version-bearing edit says it will", () => {
    const draft = draftFromVersion(publishedView);
    expect(mintsNewVersion(publishedView.currentVersion, draft)).toBeFalse();
    expect(mintsNewVersion(publishedView.currentVersion, { ...draft, name: "renamed", description: "why" })).toBeFalse();
    expect(mintsNewVersion(publishedView.currentVersion, { ...draft, outputUnit: "percent" })).toBeTrue();
    expect(mintsNewVersion(
      publishedView.currentVersion,
      { ...draft, inputs: [{ ...draft.inputs[0]!, alias: "errs" }, draft.inputs[1]!] },
    )).toBeTrue();
  });

  test("a review-source draft arrives unconfirmed and cannot be published as it stands", () => {
    const reviewed = stateFromDraft({
      ...draftFromVersion(publishedView),
      inputs: draftFromVersion(publishedView).inputs.map((input, index) => (index === 0
        ? { ...input, sourceMetricVersionId: "ver-errors-2", aggregationConfirmed: false, labelMappings: [] }
        : { ...input, labelMappings: [], confirmedBroadcastDimensionIds: [] })),
      outputDimensions: [{ id: "dimension-1", name: "region", driverSourceLabelName: null, driverMappingConfirmed: false }],
    });
    const diagnostics = stepDiagnostics(reviewed, catalog, "publish");
    expect(diagnostics.inputs).toContain("slot 0 has an unconfirmed aggregate");
    expect(diagnostics.align).toContain("dimension region needs a driver label");
    expect(diagnostics.align).toContain("the driver must map dimension region");
    expect(diagnostics.align).toContain("slot 1 must either map or broadcast dimension region");
    // The formula survives re-pinning: slots, not sources, are what it names.
    expect(readableFormula(reviewed.draft)).toBe("checkout_errors ÷ checkout_successes");
    expect(diagnostics.calculate).toEqual([]);
  });
});

describe("preview query", () => {
  const now = new Date("2026-03-01T12:00:00.000Z");

  test("the first preview asks for the last hour at the derived minimum bucket, grouped by everything", () => {
    const query = initialDerivedPreviewQuery(errorShare().draft, catalog, now);
    expect(query.groupBy).toEqual(["region"]);
    expect(query.bucketSeconds).toBe("30");
    expect(query.filters).toEqual([]);
    expect(new Date(query.toLocal).getTime() - new Date(query.fromLocal).getTime()).toBe(60 * 60_000);
  });

  test("the built query carries the shared limits and drops an empty filter", () => {
    const built = buildDerivedPreviewQuery({
      fromLocal: "2026-03-01T11:00",
      toLocal: "2026-03-01T12:00",
      bucketSeconds: "60",
      groupBy: ["region"],
      filters: [{ label: "region", op: "in", values: "us, eu , us" }, { label: "shard", op: "in", values: "  " }],
    });
    expect(built.filters).toEqual([{ label: "region", op: "in", values: ["us", "eu"] }]);
    expect(built).toMatchObject({ bucketSeconds: 60, seriesLimit: 100, pointLimit: 50_000, excludeInProgress: false });
    expect(built.from).toMatch(/Z$/);
  });

  test("an omitted row explains itself instead of failing", () => {
    expect(omissionText("missing_input")).toBe("omitted (missing input)");
    expect(omissionText("division_by_zero")).toBe("omitted (division by zero)");
    expect(omissionText(null)).toBeNull();
  });

  test("label discovery pins the explicit source version and excludes its edited filter", () => {
    const source = catalog[0]!;
    const query = buildLabelValueDiscoveryQuery(
      source,
      "region",
      [{ label: "region", op: "in", values: ["us"] }, { label: "service", op: "not_in", values: ["admin"] }],
      { fromLocal: "2026-03-01T11:00", toLocal: "2026-03-01T12:00" },
    );
    expect(query.source).toEqual({
      kind: "metric",
      definitionId: source.definitionId,
      version: { mode: "number", number: source.version },
      aggregation: { kind: "count" },
    });
    expect(query.groupBy).toEqual(["region"]);
    expect(query.filters).toEqual([{ label: "service", op: "not_in", values: ["admin"] }]);
    expect(query.bucketSeconds).toBe(3_600);
    expect(labelValuesFromQueryResponse({
      apiVersion: "v1",
      source: { namespaceId: source.namespaceId, kind: "metric", definitionId: source.definitionId },
      from: query.from,
      to: query.to,
      series: [
        { sourceVersionId: "a", version: 1, measurement: { kind: "aggregate", aggregation: "count" }, labels: { region: "eu" }, points: [] },
        { sourceVersionId: "a", version: 1, measurement: { kind: "aggregate", aggregation: "count" }, labels: { region: "us" }, points: [] },
        { sourceVersionId: "a", version: 1, measurement: { kind: "aggregate", aggregation: "count" }, labels: { region: "eu" }, points: [] },
      ],
    }, "region")).toEqual(["eu", "us"]);
  });
});
