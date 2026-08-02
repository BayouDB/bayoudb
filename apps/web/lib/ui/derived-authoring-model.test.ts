import { describe, expect, test } from "bun:test";

import type { Definition } from "@/components/console/api";
import type { DerivedMetricAuthoringView } from "@/lib/db/derived";
import { validateDerivedDraftShape } from "@/lib/derived/draft";

import {
  addDimension,
  addInput,
  alignmentOf,
  applyTemplate,
  appendFormulaToken,
  blankDerivedState,
  blockedReason,
  broadcastDimension,
  buildDerivedPreviewQuery,
  chooseDriver,
  clearFormula,
  compileFormulaTokens,
  confirmAggregation,
  confirmDimension,
  DERIVED_TEMPLATES,
  draftFromVersion,
  formulaTokensOf,
  initialDerivedPreviewQuery,
  matchDimension,
  minimumBucketFor,
  mintsNewVersion,
  omissionText,
  readableFormula,
  removeDimension,
  removeInput,
  renameDimension,
  repinInput,
  rolledUpLabels,
  setAggregation,
  setName,
  sourceVersionsFromDefinitions,
  stateFromDraft,
  stepDiagnostics,
  suggestAlias,
  suggestedSourceLabel,
  type DerivedAuthoringState,
  type DerivedSourceVersion,
} from "./derived-authoring-model";

function definition(overrides: Partial<Definition> & Pick<Definition, "id" | "name" | "metricId" | "version">): Definition {
  return {
    description: null,
    enabled: true,
    revision: 1,
    valueExpression: "value",
    filterExpression: null,
    valueType: "numeric",
    granularitySeconds: 30,
    labels: [{ name: "region", path: "context.region" }],
    timestampSource: "wall_clock",
    timestampPath: null,
    timestampEncoding: null,
    timestampFailurePolicy: null,
    descriptors: [],
    schedulingStatus: "scheduled",
    ...overrides,
  };
}

const ERRORS_V1 = definition({ id: "def-errors", name: "Checkout errors", metricId: "ver-errors-1", version: 1 });
const ERRORS_V2 = definition({
  id: "def-errors",
  name: "Checkout errors",
  metricId: "ver-errors-2",
  version: 2,
  granularitySeconds: 45,
  labels: [{ name: "datacenter", path: "context.dc" }],
});
const SUCCESSES = definition({
  id: "def-successes",
  name: "Checkout successes",
  metricId: "ver-successes-1",
  version: 1,
  labels: [{ name: "region", path: "r" }, { name: "shard", path: "s" }],
});
const PLATFORM = definition({
  id: "def-platform",
  name: "Platform",
  metricId: "ver-platform-1",
  version: 1,
  valueType: "string",
  labels: [],
});

const catalog = sourceVersionsFromDefinitions([ERRORS_V1, ERRORS_V2, SUCCESSES, PLATFORM]);

function source(sourceMetricVersionId: string): DerivedSourceVersion {
  return catalog.find((candidate) => candidate.sourceMetricVersionId === sourceMetricVersionId)!;
}

/** Deterministic dimension IDs; the model never mints one itself. */
function ids(): () => string {
  let next = 0;
  return () => `dimension-${(next += 1)}`;
}

/**
 * The canonical two-input error share: errors drive, successes align on the
 * shared `region` dimension, and the formula is built from chips.
 */
function errorShare(): DerivedAuthoringState {
  const newId = ids();
  let state = addInput(addInput(blankDerivedState(), source("ver-errors-1")), source("ver-successes-1"));
  state = confirmAggregation(confirmAggregation(state, 0), 1);
  state = addDimension(state, "region", "region", newId);
  state = confirmDimension(state, "dimension-1");
  state = matchDimension(state, 1, "dimension-1", "region");
  state = applyTemplate(state, "error_share", { errors: 0, successes: 1 });
  return setName(state, "Checkout error share");
}

describe("source catalog", () => {
  test("a history listing flattens into pinnable versions with the highest marked current", () => {
    const versions = catalog.filter(({ definitionId }) => definitionId === "def-errors");
    expect(versions.map(({ version, isCurrent }) => [version, isCurrent])).toEqual([[2, true], [1, false]]);
  });

  test("aliases are proposed from the source name and never collide", () => {
    expect(suggestAlias("Checkout errors", [])).toBe("checkout_errors");
    expect(suggestAlias("Checkout errors", ["checkout_errors"])).toBe("checkout_errors_2");
    expect(suggestAlias("!!!", ["input"])).toBe("input_2");
  });
});

describe("input lifecycle", () => {
  test("the first input drives, and later ones take the lowest free slot", () => {
    const state = addInput(addInput(blankDerivedState(), source("ver-errors-1")), source("ver-successes-1"));
    expect(state.draft.inputs.map(({ slot }) => slot)).toEqual([0, 1]);
    expect(state.draft.driverSlot).toBe(0);
  });

  test("removing an input never renumbers a peer", () => {
    let state = addInput(addInput(addInput(blankDerivedState(), source("ver-errors-1")), source("ver-successes-1")), source("ver-errors-2"));
    state = removeInput(state, 1);
    expect(state.draft.inputs.map(({ slot }) => slot)).toEqual([0, 2]);
    // The freed slot is offered again only because nothing holds it now.
    state = addInput(state, source("ver-successes-1"));
    expect(state.draft.inputs.map(({ slot }) => slot)).toEqual([0, 2, 1]);
  });

  test("one source version may be pinned into several slots", () => {
    const state = addInput(addInput(blankDerivedState(), source("ver-errors-1")), source("ver-errors-1"));
    expect(state.draft.inputs.map(({ sourceMetricVersionId }) => sourceMetricVersionId))
      .toEqual(["ver-errors-1", "ver-errors-1"]);
    expect(state.draft.inputs.map(({ alias }) => alias)).toEqual(["checkout_errors", "checkout_errors_2"]);
  });

  test("removing the driver hands the row set to a survivor and withdraws every alignment", () => {
    const state = removeInput(errorShare(), 0);
    expect(state.draft.driverSlot).toBe(1);
    expect(state.draft.outputDimensions[0]).toMatchObject({ driverSourceLabelName: null, driverMappingConfirmed: false });
    expect(state.draft.inputs[0]!.labelMappings).toEqual([]);
    // The formula named the removed input, so it is gone rather than wrong.
    expect(state.formulaTokens).toEqual([]);
  });

  test("re-pinning withdraws the aggregate, the filters, and the alignment it was answered against", () => {
    const state = repinInput(errorShare(), 0, source("ver-errors-2"));
    expect(state.draft.inputs[0]).toMatchObject({
      sourceMetricVersionId: "ver-errors-2",
      aggregationConfirmed: false,
      filters: [],
      labelMappings: [],
    });
    // Slot 0 drives, so its dimensions are invalidated too.
    expect(state.draft.outputDimensions[0]!.driverMappingConfirmed).toBeFalse();
  });

  test("a changed aggregate has to be confirmed again", () => {
    const state = setAggregation(confirmAggregation(errorShare(), 0), 0, "percentile");
    expect(state.draft.inputs[0]).toMatchObject({ aggregation: "percentile", percentileLevel: 0.99, aggregationConfirmed: false });
  });

  test("a string source offers only approx_distinct, and a mismatch is diagnosed", () => {
    let state = addInput(addInput(blankDerivedState(), source("ver-platform-1")), source("ver-errors-1"));
    expect(state.draft.inputs[0]!.aggregation).toBe("approx_distinct");
    state = setAggregation(state, 0, "sum");
    expect(stepDiagnostics(state, catalog).inputs)
      .toContain("platform is a string metric, which supports approx_distinct only");
  });

  test("choosing a different driver invalidates every dimension answer at once", () => {
    const state = chooseDriver(errorShare(), 1);
    expect(state.draft.driverSlot).toBe(1);
    expect(state.draft.inputs.every(({ labelMappings }) => labelMappings.length === 0)).toBeTrue();
    expect(state.draft.outputDimensions.every(({ driverMappingConfirmed }) => !driverMappingConfirmed)).toBeTrue();
  });
});

describe("alignment", () => {
  test("a declared dimension is mapped by the driver immediately but still needs confirming", () => {
    const newId = ids();
    let state = addInput(addInput(blankDerivedState(), source("ver-errors-1")), source("ver-successes-1"));
    state = addDimension(state, "region", "region", newId);
    expect(state.draft.outputDimensions[0]).toEqual({
      id: "dimension-1",
      name: "region",
      driverSourceLabelName: "region",
      driverMappingConfirmed: false,
    });
    expect(alignmentOf(state.draft, 0, "dimension-1")).toEqual({ kind: "match", sourceLabelName: "region" });
    expect(validateDerivedDraftShape(state.draft).outputDimensions)
      .toContain("dimension region needs a confirmed driver label");
  });

  test("an exact name is offered as a suggestion, never applied on its own", () => {
    expect(suggestedSourceLabel("region", ["region", "shard"])).toBe("region");
    expect(suggestedSourceLabel("datacenter", ["region"])).toBeNull();
    const state = errorShare();
    // The suggestion for slot 1 was taken explicitly by `errorShare`; nothing
    // else on that input answered itself.
    expect(alignmentOf(state.draft, 1, "dimension-1")).toEqual({ kind: "match", sourceLabelName: "region" });
  });

  test("a non-driver input must answer match or broadcast, exactly once", () => {
    const newId = ids();
    let state = addInput(addInput(blankDerivedState(), source("ver-errors-1")), source("ver-successes-1"));
    state = addDimension(state, "region", "region", newId);
    expect(alignmentOf(state.draft, 1, "dimension-1")).toEqual({ kind: "unanswered" });
    expect(validateDerivedDraftShape(state.draft).labelMappings)
      .toContain("slot 1 must either map or broadcast dimension region");

    state = broadcastDimension(state, 1, "dimension-1");
    expect(alignmentOf(state.draft, 1, "dimension-1")).toEqual({ kind: "broadcast" });
    // Answering again replaces the previous answer rather than accumulating one.
    state = matchDimension(state, 1, "dimension-1", "region");
    expect(state.draft.inputs[1]!.confirmedBroadcastDimensionIds).toEqual([]);
    expect(state.draft.inputs[1]!.labelMappings).toHaveLength(1);
    expect(validateDerivedDraftShape(state.draft).labelMappings).toBeUndefined();
  });

  test("one source label cannot supply two dimensions", () => {
    const newId = ids();
    let state = addInput(addInput(blankDerivedState(), source("ver-errors-1")), source("ver-successes-1"));
    state = addDimension(state, "region", "region", newId);
    state = addDimension(state, "region", "zone", newId);
    state = matchDimension(state, 1, "dimension-1", "region");
    state = matchDimension(state, 1, "dimension-2", "region");
    expect(validateDerivedDraftShape(state.draft).labelMappings)
      .toContain("slot 1 maps source label region to more than one dimension");
  });

  test("removing a dimension takes every mapping and broadcast that named it", () => {
    const state = removeDimension(errorShare(), "dimension-1");
    expect(state.draft.outputDimensions).toEqual([]);
    expect(state.draft.inputs.flatMap(({ labelMappings }) => labelMappings)).toEqual([]);
    expect(state.draft.inputs.flatMap(({ confirmedBroadcastDimensionIds }) => confirmedBroadcastDimensionIds)).toEqual([]);
  });

  test("a duplicated canonical name is rejected", () => {
    const newId = ids();
    let state = addInput(addInput(blankDerivedState(), source("ver-errors-1")), source("ver-successes-1"));
    state = addDimension(state, "region", "region", newId);
    state = addDimension(state, "region", "zone", newId);
    state = renameDimension(state, "dimension-2", "region");
    expect(validateDerivedDraftShape(state.draft).outputDimensions)
      .toContain("dimension name region is duplicated");
  });

  test("a mapping onto a dimension nobody declared is foreign and rejected", () => {
    const state = matchDimension(errorShare(), 1, "dimension-404", "region");
    expect(validateDerivedDraftShape(state.draft).labelMappings).toContain("slot 1 maps an undeclared dimension");
  });

  test("unmapped source labels are reported as rolled up", () => {
    expect(rolledUpLabels(errorShare().draft, 1, ["region", "shard"])).toEqual(["shard"]);
    expect(rolledUpLabels(errorShare().draft, 0, ["region"])).toEqual([]);
  });
});

describe("formula", () => {
  test("chips compile with the precedence the renderer assumes", () => {
    const compiled = compileFormulaTokens([
      { kind: "input", slot: 0 },
      { kind: "operator", op: "+" },
      { kind: "input", slot: 1 },
      { kind: "operator", op: "*" },
      { kind: "constant", value: 2 },
    ]);
    expect(compiled).toEqual({
      ok: true,
      ast: {
        kind: "binary",
        op: "+",
        left: { kind: "input", slot: 0 },
        right: { kind: "binary", op: "*", left: { kind: "input", slot: 1 }, right: { kind: "constant", value: 2 } },
      },
    });
  });

  test("grouping and negation are expressible, and round-trip through the tree", () => {
    const tokens = [
      { kind: "negate" as const },
      { kind: "open" as const },
      { kind: "input" as const, slot: 0 },
      { kind: "operator" as const, op: "-" as const },
      { kind: "input" as const, slot: 1 },
      { kind: "close" as const },
    ];
    const compiled = compileFormulaTokens(tokens);
    if (!compiled.ok) throw new Error(compiled.message);
    expect(formulaTokensOf(compiled.ast)).toEqual(tokens);
  });

  test("incomplete and unbalanced sequences are refused with a reason", () => {
    expect(compileFormulaTokens([])).toEqual({ ok: false, message: "add at least one input to the formula" });
    expect(compileFormulaTokens([{ kind: "input", slot: 0 }, { kind: "operator", op: "/" }]))
      .toEqual({ ok: false, message: "the formula ends where a value was expected" });
    expect(compileFormulaTokens([{ kind: "open" }, { kind: "input", slot: 0 }]))
      .toEqual({ ok: false, message: "a group was opened and never closed" });
    expect(compileFormulaTokens([{ kind: "input", slot: 0 }, { kind: "close" }]))
      .toEqual({ ok: false, message: "the formula has a group that was closed but never opened" });
  });

  test("a half-built formula reports itself without destroying the last working one", () => {
    const working = errorShare();
    const half = appendFormulaToken(working, { kind: "operator", op: "+" });
    expect(half.formulaError).toBe("the formula ends where a value was expected");
    expect(half.draft.formulaAst).toEqual(working.draft.formulaAst);
    expect(blockedReason(stepDiagnostics(half, catalog), "calculate"))
      .toBe("the formula ends where a value was expected");
  });

  test("clearing a formula leaves a draft the shape validator still rejects", () => {
    const state = clearFormula(errorShare());
    expect(state.formulaTokens).toEqual([]);
    expect(validateDerivedDraftShape(state.draft).formulaAst).toEqual([
      "does not use configured slot 0",
      "does not use configured slot 1",
    ]);
  });

  test("a formula that references an unconfigured slot is diagnosed", () => {
    const state = appendFormulaToken(clearFormula(errorShare()), { kind: "input", slot: 5 });
    expect(stepDiagnostics(state, catalog).calculate).toContain("references slot 5, which is not configured");
  });

  test("the readable expression names aliases, not slots", () => {
    expect(readableFormula(errorShare().draft)).toBe("100 × checkout_errors ÷ (checkout_errors + checkout_successes)");
  });
});

describe("templates", () => {
  test("every template compiles to the shape it advertises", () => {
    const base = errorShare();
    const rendered = (id: (typeof DERIVED_TEMPLATES)[number]["id"], slots: Record<string, number>) =>
      readableFormula(applyTemplate(base, id, slots).draft);
    expect(rendered("error_share", { errors: 0, successes: 1 }))
      .toBe("100 × checkout_errors ÷ (checkout_errors + checkout_successes)");
    expect(rendered("error_to_success_ratio", { errors: 0, successes: 1 }))
      .toBe("checkout_errors ÷ checkout_successes");
    expect(rendered("average_from_components", { total: 0, count: 1 }))
      .toBe("checkout_errors ÷ checkout_successes");
    expect(rendered("difference", { minuend: 0, subtrahend: 1 }))
      .toBe("checkout_errors - checkout_successes");
  });

  test("a template names its operands and is refused when they are not exactly given", () => {
    const base = errorShare();
    expect(applyTemplate(base, "difference", { minuend: 0 }).formulaError)
      .toBe("Difference needs exactly minuend and subtrahend");
    expect(applyTemplate(base, "difference", { minuend: 0, subtrahend: 1, extra: 0 }).formulaError)
      .toBe("Difference needs exactly minuend and subtrahend");
    expect(applyTemplate(base, "difference", { minuend: 0, subtrahend: 0 }).formulaError)
      .toBe("Difference needs a different input for each operand");
    expect(applyTemplate(base, "difference", { minuend: 0, subtrahend: 4 }).formulaError)
      .toBe("Difference names an input that is not configured");
    // A refusal changes nothing else.
    expect(applyTemplate(base, "difference", { minuend: 0 }).draft.formulaAst).toEqual(base.draft.formulaAst);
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
    const diagnostics = stepDiagnostics(errorShare(), catalog);
    expect(diagnostics).toEqual({ inputs: [], align: [], calculate: [], review: [] });
  });

  test("each rejection is reported on the step that owns it", () => {
    const state = setName(errorShare(), "");
    expect(blockedReason(stepDiagnostics(state, catalog), "review")).toBe("must not be empty");

    const unconfirmed = confirmAggregation(errorShare(), 1, false);
    expect(blockedReason(stepDiagnostics(unconfirmed, catalog), "inputs")).toBe("slot 1 has an unconfirmed aggregate");

    const unaligned = broadcastDimension(matchDimension(errorShare(), 1, "dimension-1", "region"), 1, "dimension-1");
    expect(blockedReason(stepDiagnostics(unaligned, catalog), "align")).toBeNull();
    expect(blockedReason(stepDiagnostics(confirmDimension(errorShare(), "dimension-1", false), catalog), "align"))
      .toBe("dimension region needs a confirmed driver label");
  });

  test("a single input is not a derived metric", () => {
    const state = addInput(blankDerivedState(), source("ver-errors-1"));
    expect(stepDiagnostics(state, catalog).inputs).toContain("must contain between 2 and 8 inputs");
  });

  test("the minimum bucket is the least common multiple of every pin", () => {
    expect(minimumBucketFor(errorShare().draft, catalog)).toBe(30);
    expect(minimumBucketFor(repinInput(errorShare(), 0, source("ver-errors-2")).draft, catalog)).toBe(90);
    // An unknown pin has no honest LCM.
    expect(minimumBucketFor({ ...errorShare().draft, inputs: [{ ...errorShare().draft.inputs[0]!, sourceMetricVersionId: "gone" }] }, catalog)).toBe(0);
  });
});

const publishedView: DerivedMetricAuthoringView = {
  definitionId: "derived-1",
  name: "Checkout error share",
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
    expect(validateDerivedDraftShape(draft)).toEqual({});
  });

  test("an untouched reopen mints nothing; a version-bearing edit says it will", () => {
    const draft = draftFromVersion(publishedView);
    expect(mintsNewVersion(publishedView.currentVersion, draft)).toBeFalse();
    expect(mintsNewVersion(publishedView.currentVersion, { ...draft, name: "Renamed", description: "why" })).toBeFalse();
    expect(mintsNewVersion(publishedView.currentVersion, { ...draft, outputUnit: "percent" })).toBeTrue();
    expect(mintsNewVersion(
      publishedView.currentVersion,
      { ...draft, inputs: [{ ...draft.inputs[0]!, alias: "errs" }, draft.inputs[1]!] },
    )).toBeTrue();
  });

  test("a review-source draft arrives unconfirmed and cannot be published as it stands", () => {
    // Exactly the shape `POST /[id]/review-source-update` returns for a
    // re-pinned driver: new version, no mappings, nothing confirmed.
    const reviewed = stateFromDraft({
      ...draftFromVersion(publishedView),
      inputs: draftFromVersion(publishedView).inputs.map((input, index) => (index === 0
        ? { ...input, sourceMetricVersionId: "ver-errors-2", aggregationConfirmed: false, labelMappings: [] }
        : { ...input, confirmedBroadcastDimensionIds: [] })),
      outputDimensions: [{ id: "dimension-1", name: "region", driverSourceLabelName: null, driverMappingConfirmed: false }],
    });
    const diagnostics = stepDiagnostics(reviewed, catalog);
    expect(diagnostics.inputs).toContain("slot 0 has an unconfirmed aggregate");
    expect(diagnostics.align).toContain("dimension region needs a confirmed driver label");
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
});
