import { describe, expect, test } from "bun:test";
import { getTableName } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import {
  normalizeDerivedDraft,
  validateDerivedDraftShape,
  nextAvailableSlot,
  type DerivedMetricDraft,
} from "../derived/draft";
import { minimumBucketSeconds, renderFormulaSummary } from "../derived/formula";
import { ApplicationError } from "../errors/application-error";
import type { Database, DatabaseTransaction } from "./client";
import {
  aggregationSuitsValueType,
  classifyDependency,
  createDerivedMetricUsing,
  derivedStatusFrom,
  derivedVersionSignature,
  persistedVersionSignature,
  updateDerivedMetricUsing,
  validateDraftAgainstSources,
  type DependencyProbe,
  type SourceMetadata,
} from "./derived";
import type { DerivedFormulaNode } from "./metadata-types";
import {
  derivedMetricDefinitions,
  derivedMetricInputs,
  derivedMetricVersions,
  metricDefinitions,
  namespaces,
} from "./schema";

const SOURCE_A_DEFINITION = "11111111-1111-4111-8111-111111111111";
const SOURCE_A_VERSION = "aaaaaaaa-1111-4111-8111-111111111111";
const SOURCE_B_DEFINITION = "22222222-2222-4222-8222-222222222222";
const SOURCE_B_VERSION = "bbbbbbbb-2222-4222-8222-222222222222";
const REGION = "d0000000-0000-4000-8000-000000000001";
const NAMESPACE_ID = "e0000000-0000-4000-8000-000000000001";
const OTHER_NAMESPACE_ID = "e0000000-0000-4000-8000-000000000002";

/** `100 × errors ÷ (errors + successes)`, the shape every gate uses. */
const ERROR_SHARE: DerivedFormulaNode = {
  kind: "binary",
  op: "/",
  left: { kind: "binary", op: "*", left: { kind: "constant", value: 100 }, right: { kind: "input", slot: 6 } },
  right: { kind: "binary", op: "+", left: { kind: "input", slot: 6 }, right: { kind: "input", slot: 1 } },
};

/**
 * Slots are deliberately sparse and out of order — `[6, 1]` with slot 6 as the
 * driver — because production must address inputs by slot, never by array
 * position, and a draft that survived edits looks exactly like this.
 */
function draft(overrides: Partial<DerivedMetricDraft> = {}): DerivedMetricDraft {
  return {
    namespaceId: NAMESPACE_ID,
    name: "error_share",
    description: null,
    enabled: true,
    outputUnit: "percent",
    driverSlot: 6,
    outputDimensions: [
      { id: REGION, name: "region", driverSourceLabelName: "datacenter", driverMappingConfirmed: true },
    ],
    inputs: [
      {
        slot: 6,
        alias: "errors",
        sourceDefinitionId: SOURCE_A_DEFINITION,
        sourceMetricVersionId: SOURCE_A_VERSION,
        aggregation: "sum",
        percentileLevel: null,
        aggregationConfirmed: true,
        filters: [],
        labelMappings: [{ outputDimensionId: REGION, sourceLabelName: "datacenter" }],
        confirmedBroadcastDimensionIds: [],
        missingPolicy: "zero",
      },
      {
        slot: 1,
        alias: "successes",
        sourceDefinitionId: SOURCE_B_DEFINITION,
        sourceMetricVersionId: SOURCE_B_VERSION,
        aggregation: "sum",
        percentileLevel: null,
        aggregationConfirmed: true,
        filters: [],
        labelMappings: [{ outputDimensionId: REGION, sourceLabelName: "region" }],
        confirmedBroadcastDimensionIds: [],
        missingPolicy: "omit",
      },
    ],
    formulaAst: ERROR_SHARE,
    ...overrides,
  };
}

function sources(overrides: Partial<Record<string, Partial<SourceMetadata>>> = {}): Map<string, SourceMetadata> {
  const base: SourceMetadata[] = [
    {
      metricVersionId: SOURCE_A_VERSION,
      definitionId: SOURCE_A_DEFINITION,
      namespaceId: NAMESPACE_ID,
      version: 1,
      valueType: "numeric",
      granularitySeconds: 30,
      labels: [{ name: "datacenter", path: "payload.dc" }],
      deletedAt: null,
    },
    {
      metricVersionId: SOURCE_B_VERSION,
      definitionId: SOURCE_B_DEFINITION,
      namespaceId: NAMESPACE_ID,
      version: 1,
      valueType: "numeric",
      granularitySeconds: 45,
      labels: [{ name: "region", path: "payload.region" }],
      deletedAt: null,
    },
  ];
  return new Map(base.map((row) => [row.metricVersionId, { ...row, ...overrides[row.metricVersionId] }]));
}

function probe(overrides: Partial<DependencyProbe> = {}): DependencyProbe {
  return {
    slot: 6,
    alias: "errors",
    aggregation: "sum",
    sourceDefinitionId: SOURCE_A_DEFINITION,
    sourceMetricVersionId: SOURCE_A_VERSION,
    derivedNamespaceId: NAMESPACE_ID,
    pinnedVersion: { definitionId: SOURCE_A_DEFINITION, version: 1, valueType: "numeric" },
    definition: { namespaceId: NAMESPACE_ID, enabled: true, deletedAt: null },
    currentVersionNumber: 1,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Dependency status
// ---------------------------------------------------------------------------

describe("classifyDependency", () => {
  test("an intact, current pin has no issue", () => {
    expect(classifyDependency(probe())).toBeNull();
  });

  test("a missing pinned version row is unavailable", () => {
    expect(classifyDependency(probe({ pinnedVersion: null }))).toMatchObject({
      issue: "unavailable",
      unavailableReason: "missing_version",
    });
  });

  test("a missing logical source is unavailable", () => {
    expect(classifyDependency(probe({ definition: null }))).toMatchObject({
      issue: "unavailable",
      unavailableReason: "missing_definition",
    });
  });

  test("a pin whose version belongs to another definition is unavailable", () => {
    const issue = classifyDependency(
      probe({ pinnedVersion: { definitionId: SOURCE_B_DEFINITION, version: 1, valueType: "numeric" } }),
    );
    expect(issue).toMatchObject({ issue: "unavailable", unavailableReason: "ownership_mismatch" });
  });

  test("a pin on a source that now lives in another namespace is unavailable", () => {
    const issue = classifyDependency(
      probe({ definition: { namespaceId: OTHER_NAMESPACE_ID, enabled: true, deletedAt: null } }),
    );
    expect(issue).toMatchObject({ issue: "unavailable", unavailableReason: "namespace_mismatch" });
  });

  test("ownership outranks namespace, and namespace outranks every queryability reason", () => {
    // A version owned by another definition is the more fundamental corruption;
    // naming the namespace there would send an operator to the wrong fix.
    expect(classifyDependency(probe({
      pinnedVersion: { definitionId: SOURCE_B_DEFINITION, version: 1, valueType: "string" },
      definition: { namespaceId: OTHER_NAMESPACE_ID, enabled: false, deletedAt: new Date() },
      currentVersionNumber: null,
    }))).toMatchObject({ unavailableReason: "ownership_mismatch" });
    // Out of scope whether or not the aggregate happens to suit the value type.
    expect(classifyDependency(probe({
      pinnedVersion: { definitionId: SOURCE_A_DEFINITION, version: 1, valueType: "string" },
      definition: { namespaceId: OTHER_NAMESPACE_ID, enabled: false, deletedAt: new Date() },
      currentVersionNumber: null,
    }))).toMatchObject({ unavailableReason: "namespace_mismatch" });
  });

  test("an aggregate the pinned value type cannot answer is unavailable", () => {
    const issue = classifyDependency(
      probe({ pinnedVersion: { definitionId: SOURCE_A_DEFINITION, version: 1, valueType: "string" } }),
    );
    expect(issue).toMatchObject({ issue: "unavailable", unavailableReason: "non_queryable" });
  });

  test("a source with no current version at all is unavailable", () => {
    expect(classifyDependency(probe({ currentVersionNumber: null }))).toMatchObject({
      issue: "unavailable",
      unavailableReason: "missing_current_version",
    });
  });

  test("an intact pin on a soft-deleted source is deleted, not unavailable", () => {
    expect(classifyDependency(probe({ definition: { namespaceId: NAMESPACE_ID, enabled: true, deletedAt: new Date() } }))).toMatchObject({
      issue: "deleted",
    });
  });

  test("an intact pin on a disabled source is disabled", () => {
    expect(classifyDependency(probe({ definition: { namespaceId: NAMESPACE_ID, enabled: false, deletedAt: null } }))).toMatchObject({
      issue: "disabled",
    });
  });

  test("an intact pin on an older version is superseded", () => {
    expect(classifyDependency(probe({ currentVersionNumber: 4 }))).toMatchObject({ issue: "superseded" });
  });

  test("unavailable outranks deleted, disabled, and superseded together", () => {
    const issue = classifyDependency(
      probe({
        pinnedVersion: null,
        definition: { namespaceId: NAMESPACE_ID, enabled: false, deletedAt: new Date() },
        currentVersionNumber: 9,
      }),
    );
    expect(issue).toMatchObject({ issue: "unavailable", unavailableReason: "missing_version" });
  });

  test("deleted outranks disabled and superseded", () => {
    const issue = classifyDependency(
      probe({ definition: { namespaceId: NAMESPACE_ID, enabled: false, deletedAt: new Date() }, currentVersionNumber: 9 }),
    );
    expect(issue).toMatchObject({ issue: "deleted" });
  });

  test("disabled outranks superseded", () => {
    const issue = classifyDependency(
      probe({ definition: { namespaceId: NAMESPACE_ID, enabled: false, deletedAt: null }, currentVersionNumber: 9 }),
    );
    expect(issue).toMatchObject({ issue: "disabled" });
  });

  test("a string source is only queryable through approx_distinct", () => {
    expect(aggregationSuitsValueType("approx_distinct", "string")).toBe(true);
    expect(aggregationSuitsValueType("sum", "string")).toBe(false);
    expect(aggregationSuitsValueType("approx_distinct", "numeric")).toBe(false);
    expect(aggregationSuitsValueType("percentile", "numeric")).toBe(true);
  });
});

describe("derivedStatusFrom", () => {
  test("an enabled, issue-free definition is current", () => {
    expect(derivedStatusFrom(true, [])).toBe("current");
  });

  test("an enabled definition with any issue needs review", () => {
    expect(derivedStatusFrom(true, [classifyDependency(probe({ currentVersionNumber: 2 }))!])).toBe("needs_review");
  });

  test("a disabled derived definition reads as disabled whatever its pins say", () => {
    expect(derivedStatusFrom(false, [])).toBe("disabled");
    expect(derivedStatusFrom(false, [classifyDependency(probe({ pinnedVersion: null }))!])).toBe("disabled");
  });
});

test("a breaking base-metric edit leaves the pin intact and only flips computed status", () => {
  // The source published version 2; nothing about the derived row changed.
  const stillPinned = probe({ currentVersionNumber: 2 });
  const issue = classifyDependency(stillPinned)!;
  expect(stillPinned.sourceMetricVersionId).toBe(SOURCE_A_VERSION);
  expect(issue).toMatchObject({ issue: "superseded", sourceMetricVersionId: SOURCE_A_VERSION });
  expect(issue.unavailableReason).toBeUndefined();
  expect(derivedStatusFrom(true, [issue])).toBe("needs_review");
});

// ---------------------------------------------------------------------------
// Draft shape
// ---------------------------------------------------------------------------

describe("validateDerivedDraftShape", () => {
  test("accepts the sparse, reordered reference draft", () => {
    expect(validateDerivedDraftShape(normalizeDerivedDraft(draft()), "publish")).toEqual({});
  });

  test("accepts one input and rejects none or more than eight", () => {
    const one = draft({
      inputs: [draft().inputs[0]!],
      formulaAst: { kind: "binary", op: "*", left: { kind: "input", slot: 6 }, right: { kind: "constant", value: 100 } },
    });
    expect(validateDerivedDraftShape(one, "publish")).toEqual({});
    expect(validateDerivedDraftShape(draft({ inputs: [] }), "publish").inputs?.[0]).toContain("between 1 and 8");
    const nine = Array.from({ length: 9 }, (_, index) => ({ ...draft().inputs[0]!, slot: index, alias: `a${index}` }));
    expect(validateDerivedDraftShape(draft({ inputs: nine }), "publish").inputs?.[0]).toContain("between 1 and 8");
  });

  test("rejects duplicate slots and duplicate aliases", () => {
    const inputs = draft().inputs;
    const duplicateSlot = draft({ inputs: [inputs[0]!, { ...inputs[1]!, slot: 6 }] });
    expect(validateDerivedDraftShape(duplicateSlot, "publish").inputs?.join(" ")).toContain("used more than once");
    const duplicateAlias = draft({ inputs: [inputs[0]!, { ...inputs[1]!, alias: "errors" }] });
    expect(validateDerivedDraftShape(duplicateAlias, "publish").inputs?.join(" ")).toContain("alias errors is used more than once");
  });

  test("rejects a driver slot that is not configured", () => {
    expect(validateDerivedDraftShape(draft({ driverSlot: 3 }), "publish").driverSlot).toBeDefined();
  });

  test("rejects a percentile without a level and a level without a percentile", () => {
    const inputs = draft().inputs;
    const missingLevel = draft({ inputs: [{ ...inputs[0]!, aggregation: "percentile", percentileLevel: null }, inputs[1]!] });
    expect(validateDerivedDraftShape(missingLevel, "publish").inputs?.join(" ")).toContain("percentile level");
    const strayLevel = draft({ inputs: [{ ...inputs[0]!, percentileLevel: 0.9 }, inputs[1]!] });
    // `normalizeDerivedDraft` drops a stray level, so the raw draft is what
    // proves the check exists rather than the normalizer hiding it.
    expect(validateDerivedDraftShape(strayLevel, "publish").inputs?.join(" ")).toContain("without the percentile aggregation");
    expect(validateDerivedDraftShape(normalizeDerivedDraft(strayLevel), "publish")).toEqual({});
  });

  test("rejects an unconfirmed aggregate only when publishing", () => {
    const inputs = draft().inputs;
    const unconfirmed = draft({ inputs: [{ ...inputs[0]!, aggregationConfirmed: false }, inputs[1]!] });
    expect(validateDerivedDraftShape(unconfirmed, "publish").inputs?.join(" ")).toContain("unconfirmed aggregate");
    expect(validateDerivedDraftShape(unconfirmed, "calculation_preview").inputs).toBeUndefined();
  });

  test("a dimension with no driver label is refused in every mode; an unconfirmed one only on publish", () => {
    const unlabelled = draft({
      outputDimensions: [{ id: REGION, name: "region", driverSourceLabelName: null, driverMappingConfirmed: false }],
    });
    // Nothing can execute a dimension the driver reads no label for.
    for (const mode of ["publish", "calculation_preview", "alignment_preview"] as const) {
      expect(validateDerivedDraftShape(unlabelled, mode).outputDimensions?.join(" ")).toContain("needs a driver label");
    }

    const unconfirmed = draft({
      outputDimensions: [{ id: REGION, name: "region", driverSourceLabelName: "datacenter", driverMappingConfirmed: false }],
    });
    expect(validateDerivedDraftShape(unconfirmed, "publish").outputDimensions?.join(" ")).toContain("confirmed driver label");
    expect(validateDerivedDraftShape(unconfirmed, "calculation_preview").outputDimensions).toBeUndefined();
    expect(validateDerivedDraftShape(unconfirmed, "alignment_preview").outputDimensions).toBeUndefined();
  });

  test("a blank name is preview-valid but never publishable", () => {
    const unnamed = draft({ name: "" });
    expect(validateDerivedDraftShape(unnamed, "publish").name).toEqual(["the equation needs a name before it can be published"]);
    expect(validateDerivedDraftShape(unnamed, "calculation_preview").name).toBeUndefined();
    expect(validateDerivedDraftShape(unnamed, "alignment_preview").name).toBeUndefined();
  });

  test("alignment preview ignores the formula entirely; calculation preview does not", () => {
    // A zero formula uses no configured slot, which is fatal for a calculation
    // and irrelevant to a join.
    const noFormula = draft({ formulaAst: { kind: "constant", value: 0 } });
    expect(validateDerivedDraftShape(noFormula, "calculation_preview").formulaAst?.join(" ")).toContain("does not use configured slot");
    expect(validateDerivedDraftShape(noFormula, "alignment_preview").formulaAst).toBeUndefined();
  });

  test("an alias the formula field could not lex is rejected", () => {
    const inputs = draft().inputs;
    const shouty = draft({ inputs: [{ ...inputs[0]!, alias: "Errors" }, inputs[1]!] });
    expect(validateDerivedDraftShape(shouty, "alignment_preview").inputs?.join(" ")).toContain("must start with a lowercase letter");
  });

  test("rejects duplicate dimension ids and names", () => {
    const other = "d0000000-0000-4000-8000-000000000002";
    const duplicateName = draft({
      outputDimensions: [
        { id: REGION, name: "region", driverSourceLabelName: "datacenter", driverMappingConfirmed: true },
        { id: other, name: "region", driverSourceLabelName: "datacenter", driverMappingConfirmed: true },
      ],
    });
    expect(validateDerivedDraftShape(duplicateName, "publish").outputDimensions?.join(" ")).toContain("is duplicated");
  });

  test("rejects a non-driver input that neither maps nor broadcasts a dimension", () => {
    const inputs = draft().inputs;
    const neither = draft({ inputs: [inputs[0]!, { ...inputs[1]!, labelMappings: [] }] });
    expect(validateDerivedDraftShape(neither, "publish").labelMappings?.join(" ")).toContain("must either map or broadcast");
  });

  test("rejects a non-driver input that both maps and broadcasts one dimension", () => {
    const inputs = draft().inputs;
    const both = draft({ inputs: [inputs[0]!, { ...inputs[1]!, confirmedBroadcastDimensionIds: [REGION] }] });
    expect(validateDerivedDraftShape(both, "publish").labelMappings?.join(" ")).toContain("both maps and broadcasts");
  });

  test("accepts a confirmed full broadcaster", () => {
    const inputs = draft().inputs;
    const broadcasting = draft({
      inputs: [inputs[0]!, { ...inputs[1]!, labelMappings: [], confirmedBroadcastDimensionIds: [REGION] }],
    });
    expect(validateDerivedDraftShape(broadcasting, "publish")).toEqual({});
  });

  test("rejects a driver that broadcasts a dimension", () => {
    const inputs = draft().inputs;
    const broadcastingDriver = draft({
      inputs: [{ ...inputs[0]!, labelMappings: [] }, inputs[1]!],
    });
    expect(validateDerivedDraftShape(broadcastingDriver, "publish").labelMappings?.join(" ")).toContain("driver must map dimension");
  });

  test("rejects a foreign dimension and a source label mapped twice", () => {
    const inputs = draft().inputs;
    const foreign = draft({
      inputs: [inputs[0]!, { ...inputs[1]!, labelMappings: [{ outputDimensionId: "nope", sourceLabelName: "region" }] }],
    });
    expect(validateDerivedDraftShape(foreign, "publish").labelMappings?.join(" ")).toContain("undeclared dimension");

    const second = "d0000000-0000-4000-8000-000000000002";
    const twice = draft({
      outputDimensions: [
        { id: REGION, name: "region", driverSourceLabelName: "datacenter", driverMappingConfirmed: true },
        { id: second, name: "zone", driverSourceLabelName: "datacenter_zone", driverMappingConfirmed: true },
      ],
      inputs: [
        {
          ...inputs[0]!,
          labelMappings: [
            { outputDimensionId: REGION, sourceLabelName: "datacenter" },
            { outputDimensionId: second, sourceLabelName: "datacenter" },
          ],
        },
        { ...inputs[1]!, confirmedBroadcastDimensionIds: [second] },
      ],
    });
    expect(validateDerivedDraftShape(twice, "publish").labelMappings?.join(" ")).toContain("more than one dimension");
  });

  test("rejects a driver mapping that disagrees with the declared driver label", () => {
    const inputs = draft().inputs;
    const disagreeing = draft({
      inputs: [{ ...inputs[0]!, labelMappings: [{ outputDimensionId: REGION, sourceLabelName: "zone" }] }, inputs[1]!],
    });
    expect(validateDerivedDraftShape(disagreeing, "publish").labelMappings?.join(" ")).toContain("disagrees with its declared source label");
  });

  test("rejects a formula that skips a configured input or names an unknown slot", () => {
    const unused = draft({ formulaAst: { kind: "binary", op: "+", left: { kind: "input", slot: 6 }, right: { kind: "constant", value: 1 } } });
    expect(validateDerivedDraftShape(unused, "publish").formulaAst?.join(" ")).toContain("does not use configured slot 1");
    const unknown = draft({
      formulaAst: { kind: "binary", op: "+", left: { kind: "input", slot: 6 }, right: { kind: "input", slot: 4 } },
    });
    expect(validateDerivedDraftShape(unknown, "publish").formulaAst?.join(" ")).toContain("references slot 4");
  });

  test("rejects a non-finite constant and an oversized formula", () => {
    const infinite = draft({
      formulaAst: { kind: "binary", op: "*", left: { kind: "constant", value: Infinity }, right: ERROR_SHARE },
    });
    expect(validateDerivedDraftShape(infinite, "publish").formulaAst?.join(" ")).toContain("finite");

    let big: DerivedFormulaNode = { kind: "input", slot: 6 };
    for (let index = 0; index < 40; index += 1) {
      big = { kind: "binary", op: "+", left: big, right: { kind: "input", slot: 1 } };
    }
    expect(validateDerivedDraftShape(draft({ formulaAst: big }), "publish").formulaAst?.join(" ")).toContain("exceeds 64 nodes");
  });

  test("rejects a cyclic formula instead of hanging", () => {
    const cyclic = { kind: "negate" } as unknown as { kind: "negate"; operand: DerivedFormulaNode };
    cyclic.operand = cyclic;
    expect(validateDerivedDraftShape(draft({ formulaAst: cyclic }), "publish").formulaAst?.join(" ")).toContain("cycle");
  });

  test("rejects more than twenty filters across every input and oversized value sets", () => {
    const inputs = draft().inputs;
    const many = Array.from({ length: 11 }, (_, index) => ({
      label: `l${index}`,
      op: "in" as const,
      values: ["x"],
    }));
    const overFiltered = draft({ inputs: [{ ...inputs[0]!, filters: many }, { ...inputs[1]!, filters: many }] });
    expect(validateDerivedDraftShape(overFiltered, "publish").filters?.join(" ")).toContain("at most 20 filters");

    const empty = draft({ inputs: [{ ...inputs[0]!, filters: [{ label: "datacenter", op: "in", values: [] }] }, inputs[1]!] });
    expect(validateDerivedDraftShape(empty, "publish").filters?.join(" ")).toContain("1 through 50 unique values");
  });
});

describe("normalizeDerivedDraft", () => {
  test("trims names and collapses a blank output unit and description to null", () => {
    const normalized = normalizeDerivedDraft(draft({ name: "  error_share  ", description: "   ", outputUnit: "" }));
    expect(normalized.name).toBe("error_share");
    expect(normalized.description).toBeNull();
    expect(normalized.outputUnit).toBeNull();
  });

  test("preserves input and dimension order as presentation order", () => {
    expect(normalizeDerivedDraft(draft()).inputs.map((input) => input.slot)).toEqual([6, 1]);
  });
});

test("a new input takes the lowest unused slot, never a renumbering", () => {
  expect(nextAvailableSlot([6, 1])).toBe(0);
  expect(nextAvailableSlot([0, 1, 3])).toBe(2);
  expect(() => nextAvailableSlot([0, 1, 2, 3, 4, 5, 6, 7])).toThrow("at most 8 inputs");
});

// ---------------------------------------------------------------------------
// Source-dependent validation
// ---------------------------------------------------------------------------

describe("validateDraftAgainstSources", () => {
  test("accepts the reference draft against its real sources", () => {
    expect(validateDraftAgainstSources(normalizeDerivedDraft(draft()), sources())).toEqual({});
  });

  test("rejects a pin that names a version owned by another definition", () => {
    const inputs = draft().inputs;
    const mismatched = draft({ inputs: [{ ...inputs[0]!, sourceDefinitionId: SOURCE_B_DEFINITION }, inputs[1]!] });
    expect(validateDraftAgainstSources(mismatched, sources()).inputs?.join(" ")).toContain("different metric definition");
  });

  test("rejects a pin on a base metric in another namespace", () => {
    // Every input of every version pins a base definition in the derived
    // metric's own namespace; a UUID from elsewhere is refused here rather than
    // surfacing much later as a corrupted-looking pin at query time.
    const foreign = sources({ [SOURCE_B_VERSION]: { namespaceId: OTHER_NAMESPACE_ID } });
    expect(validateDraftAgainstSources(normalizeDerivedDraft(draft()), foreign).inputs)
      .toEqual(["slot 1 pins a metric in a different namespace"]);
    expect(validateDraftAgainstSources(normalizeDerivedDraft(draft({ namespaceId: OTHER_NAMESPACE_ID })), sources()).inputs)
      .toEqual(["slot 6 pins a metric in a different namespace", "slot 1 pins a metric in a different namespace"]);
  });

  test("rejects a pin whose source version does not exist", () => {
    expect(validateDraftAgainstSources(draft(), new Map()).inputs?.length).toBe(2);
  });

  test("rejects an aggregate the source value type cannot answer", () => {
    const stringSource = sources({ [SOURCE_A_VERSION]: { valueType: "string" } });
    expect(validateDraftAgainstSources(draft(), stringSource).inputs?.join(" ")).toContain("approx_distinct only");
  });

  test("rejects a filter or mapping on a label the source does not declare", () => {
    const inputs = draft().inputs;
    const unknownFilter = draft({
      inputs: [{ ...inputs[0]!, filters: [{ label: "tier", op: "in", values: ["a"] }] }, inputs[1]!],
    });
    expect(validateDraftAgainstSources(unknownFilter, sources()).filters?.join(" ")).toContain("does not declare");

    const unknownMapping = draft({
      inputs: [inputs[0]!, { ...inputs[1]!, labelMappings: [{ outputDimensionId: REGION, sourceLabelName: "tier" }] }],
    });
    expect(validateDraftAgainstSources(unknownMapping, sources()).labelMappings?.join(" ")).toContain("does not declare");
  });

  test("rejects a combined minimum bucket longer than the maximum query range", () => {
    const huge = sources({
      [SOURCE_A_VERSION]: { granularitySeconds: 2_678_400 },
      [SOURCE_B_VERSION]: { granularitySeconds: 2_678_401 },
    });
    expect(validateDraftAgainstSources(draft(), huge).inputs?.join(" ")).toContain("exceeds the maximum query range");
  });

  test("accepts one source version pinned into two slots", () => {
    const inputs = draft().inputs;
    const shared = draft({
      inputs: [
        inputs[0]!,
        {
          ...inputs[1]!,
          sourceDefinitionId: SOURCE_A_DEFINITION,
          sourceMetricVersionId: SOURCE_A_VERSION,
          aggregation: "count",
          labelMappings: [{ outputDimensionId: REGION, sourceLabelName: "datacenter" }],
        },
      ],
    });
    expect(validateDerivedDraftShape(shared, "publish")).toEqual({});
    expect(validateDraftAgainstSources(shared, sources())).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// Version-bearing comparison
// ---------------------------------------------------------------------------

const PERSISTED = {
  driverSlot: 6,
  outputDimensions: [{ id: REGION, name: "region", driverSourceLabelName: "datacenter" }],
  formulaAst: ERROR_SHARE,
  outputUnit: "percent",
  inputs: draft().inputs.map(({ aggregationConfirmed, confirmedBroadcastDimensionIds, ...input }) => {
    void aggregationConfirmed;
    void confirmedBroadcastDimensionIds;
    return { ...input, sourceDefinitionName: null, sourceMetricVersion: null };
  }),
};

describe("version-bearing comparison", () => {
  test("an unchanged draft matches its persisted version", () => {
    expect(derivedVersionSignature(normalizeDerivedDraft(draft()))).toBe(persistedVersionSignature(PERSISTED));
  });

  test("name, description, and enabled are metadata-only", () => {
    const edited = normalizeDerivedDraft(draft({ name: "failure_share", description: "why", enabled: false }));
    expect(derivedVersionSignature(edited)).toBe(persistedVersionSignature(PERSISTED));
  });

  test.each([
    ["alias", draft({ inputs: [{ ...draft().inputs[0]!, alias: "failures" }, draft().inputs[1]!] })],
    ["source pin", draft({ inputs: [{ ...draft().inputs[0]!, sourceMetricVersionId: SOURCE_B_VERSION }, draft().inputs[1]!] })],
    ["aggregation", draft({ inputs: [{ ...draft().inputs[0]!, aggregation: "count" }, draft().inputs[1]!] })],
    ["input filter", draft({ inputs: [{ ...draft().inputs[0]!, filters: [{ label: "datacenter", op: "in", values: ["a"] }] }, draft().inputs[1]!] })],
    ["missing policy", draft({ inputs: [{ ...draft().inputs[0]!, missingPolicy: "omit" }, draft().inputs[1]!] })],
    ["driver", draft({ driverSlot: 1 })],
    ["dimension name", draft({ outputDimensions: [{ id: REGION, name: "zone", driverSourceLabelName: "datacenter", driverMappingConfirmed: true }] })],
    ["mapping", draft({ inputs: [draft().inputs[0]!, { ...draft().inputs[1]!, labelMappings: [], confirmedBroadcastDimensionIds: [REGION] }] })],
    ["formula", draft({ formulaAst: { kind: "binary", op: "+", left: { kind: "input", slot: 6 }, right: { kind: "input", slot: 1 } } })],
    ["output unit", draft({ outputUnit: "ratio" })],
  ])("a changed %s mints a new version", (_label, changed) => {
    expect(derivedVersionSignature(normalizeDerivedDraft(changed))).not.toBe(persistedVersionSignature(PERSISTED));
  });

  test("presentation order alone does not mint", () => {
    const reordered = draft({ inputs: [draft().inputs[1]!, draft().inputs[0]!] });
    expect(derivedVersionSignature(normalizeDerivedDraft(reordered))).toBe(persistedVersionSignature(PERSISTED));
  });
});

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

type InsertedVersion = {
  id: string;
  version: number;
  isCurrent: boolean;
  driverInputId: string;
  outputUnit: string | null;
};
type InsertedInput = { id: string; derivedVersionId: string; slot: number; alias: string };
type Recorded = {
  tables: string[];
  definitionRow: Record<string, unknown> | null;
  versionRow: InsertedVersion | null;
  inputRows: InsertedInput[] | null;
  updates: Array<Record<string, unknown>>;
  committed: boolean;
};

/**
 * A Drizzle-shaped fake driven by an ordered queue of `select` results. The
 * mutations under test issue their reads and writes in a fixed order, so this
 * proves *what* was written and in which order without a live database; the
 * commit-time triggers are proven by the live integration case instead.
 *
 * The shared lock protocol's own reads — namespace rows and pinned base rows,
 * both taken `FOR UPDATE` — are answered by table rather than from the queue,
 * so a case stays a list of the reads it actually cares about. `namespaceLive`
 * is what a soft-deleted scope looks like to the liveness assertion.
 */
function fakeDatabase(
  selects: unknown[][],
  recorded: Recorded,
  failAfter?: number,
  options: { namespaceLive?: boolean } = {},
): Database {
  let selectIndex = 0;
  let insertIndex = 0;
  const namespaceRows = options.namespaceLive === false ? [] : [{ id: NAMESPACE_ID }];
  const builder = (rows: unknown[]) => {
    const self: Record<string, unknown> = {};
    for (const method of ["where", "orderBy", "innerJoin", "leftJoin", "for", "as"]) {
      self[method] = () => self;
    }
    self.from = (table: PgTable) => {
      if (table === namespaces) return builder(namespaceRows);
      if (table === metricDefinitions) return builder([]);
      const queued = selects[selectIndex] ?? [];
      selectIndex += 1;
      return builder(queued);
    };
    self.then = (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve);
    return self;
  };
  const tx = {
    // Advisory lock IDs; the protocol sorts them, nothing here reads them.
    execute: async () => [],
    select: () => builder([]),
    insert: (table: PgTable) => ({
      // The production code is what types these payloads; recording them
      // through the same table objects keeps this fake honest about which
      // insert it saw without asserting a shape the compiler never checked.
      values: (value: InsertedVersion | InsertedInput[] | Record<string, unknown>) => {
        insertIndex += 1;
        const name = getTableName(table);
        recorded.tables.push(name);
        if (table === derivedMetricVersions && !Array.isArray(value)) {
          recorded.versionRow = value as InsertedVersion;
        }
        if (table === derivedMetricDefinitions && !Array.isArray(value)) {
          recorded.definitionRow = value as Record<string, unknown>;
        }
        if (table === derivedMetricInputs && Array.isArray(value)) recorded.inputRows = value;
        if (failAfter !== undefined && insertIndex > failAfter) throw new Error("write failed");
        return {
          returning: async () => [{ id: `${name}-id`, revision: 1 }],
          then: (resolve: (value: unknown) => unknown) => Promise.resolve(undefined).then(resolve),
        };
      },
    }),
    update: (table: PgTable) => ({
      set: (value: Record<string, unknown>) => {
        recorded.tables.push(`update:${getTableName(table)}`);
        recorded.updates.push(value);
        return {
          where: () => ({
            returning: async () => [{ revision: 2 }],
            then: (resolve: (value: unknown) => unknown) => Promise.resolve(undefined).then(resolve),
          }),
        };
      },
    }),
  } as unknown as DatabaseTransaction;
  return {
    transaction: async (callback: (value: DatabaseTransaction) => Promise<unknown>) => {
      const result = await callback(tx);
      recorded.committed = true;
      return result;
    },
  } as unknown as Database;
}

function recorder(): Recorded {
  return { tables: [], definitionRow: null, versionRow: null, inputRows: null, updates: [], committed: false };
}

const SOURCE_ROWS = [...sources().values()];

describe("createDerivedMetricUsing", () => {
  test("writes the definition, then the version, then every input, and never the snapshot", async () => {
    const recorded = recorder();
    const database = fakeDatabase([SOURCE_ROWS], recorded);
    const result = await createDerivedMetricUsing(database, draft());

    expect(result).toMatchObject({ version: 1, revision: 1, versionCreated: true });
    expect(recorded.tables).toEqual([
      "derived_metric_definitions",
      "derived_metric_versions",
      "derived_metric_inputs",
    ]);
    expect(recorded.tables.some((table) => table.includes("snapshot"))).toBe(false);
    expect(recorded.committed).toBe(true);

    // The version row names a driver input id that one of the input rows carries,
    // which is the only ordering the deferred composite driver key permits.
    const version = recorded.versionRow!;
    const inputs = recorded.inputRows!;
    expect(inputs.map((input) => input.slot)).toEqual([6, 1]);
    expect(inputs.find((input) => input.id === version.driverInputId)?.slot).toBe(6);
    expect(new Set(inputs.map((input) => input.derivedVersionId))).toEqual(new Set([version.id]));
    expect(result.sourceVersionId).toBe(version.id);
  });

  test("rejects an invalid draft before any write", async () => {
    const recorded = recorder();
    const database = fakeDatabase([SOURCE_ROWS], recorded);
    await expect(createDerivedMetricUsing(database, draft({ driverSlot: 3 }))).rejects.toBeInstanceOf(ApplicationError);
    expect(recorded.tables).toEqual([]);
  });

  test("a failed input write aborts the transaction rather than leaving a driverless version", async () => {
    const recorded = recorder();
    const database = fakeDatabase([SOURCE_ROWS], recorded, 2);
    await expect(createDerivedMetricUsing(database, draft())).rejects.toThrow("write failed");
    expect(recorded.committed).toBe(false);
  });

  test("persists the draft namespace on the logical definition", async () => {
    const recorded = recorder();
    await createDerivedMetricUsing(fakeDatabase([SOURCE_ROWS], recorded), draft());
    // Namespace is catalog identity: it belongs on the logical row and never
    // on the immutable version, which is what a stored point means.
    expect(recorded.definitionRow).toMatchObject({ namespaceId: NAMESPACE_ID, name: "error_share" });
    expect(recorded.versionRow).not.toHaveProperty("namespaceId");
  });

  test("a cross-namespace pin is refused and nothing is written", async () => {
    const recorded = recorder();
    const foreign = [...sources({ [SOURCE_B_VERSION]: { namespaceId: OTHER_NAMESPACE_ID } }).values()];
    const error = await createDerivedMetricUsing(fakeDatabase([foreign], recorded), draft())
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApplicationError);
    expect((error as ApplicationError).fieldErrors?.inputs).toEqual([
      "slot 1 pins a metric in a different namespace",
    ]);
    expect(recorded.tables).toEqual([]);
  });

  test("a namespace soft-deleted before the write is a not-found, never a fallback", async () => {
    const recorded = recorder();
    const database = fakeDatabase([SOURCE_ROWS], recorded, undefined, { namespaceLive: false });
    await expect(createDerivedMetricUsing(database, draft())).rejects.toMatchObject({ code: "not_found" });
    expect(recorded.tables).toEqual([]);
  });
});

describe("updateDerivedMetricUsing", () => {
  const currentVersionRow = {
    id: "version-1",
    definitionId: "derived-1",
    version: 3,
    isCurrent: true,
    driverInputId: "input-6",
    outputDimensions: PERSISTED.outputDimensions,
    formulaAst: ERROR_SHARE,
    outputUnit: "percent",
  };
  const currentInputRows = PERSISTED.inputs.map((input) => ({
    ...input,
    id: `input-${input.slot}`,
    derivedVersionId: "version-1",
  }));
  /** The persisted owner row that decides which name lock the edit takes. */
  const ownerRows = [{ namespaceId: NAMESPACE_ID, name: "error_share" }];
  /** The edited row itself, locked `FOR UPDATE` by the shared lock protocol. */
  const lockedRow = [{ id: "derived-1" }];

  test("a metadata-only edit bumps the revision without minting", async () => {
    const recorded = recorder();
    const database = fakeDatabase([ownerRows, lockedRow, SOURCE_ROWS, [currentVersionRow], currentInputRows], recorded);
    const result = await updateDerivedMetricUsing(database, "derived-1", 1, draft({ name: "renamed", enabled: false }));

    expect(result).toMatchObject({ version: 3, revision: 2, versionCreated: false, sourceVersionId: "version-1" });
    expect(recorded.tables).toEqual(["update:derived_metric_definitions"]);
    expect(recorded.updates[0]).toMatchObject({ name: "renamed", enabled: false });
  });

  test("a version-bearing edit flips the old current row and inserts a complete new version", async () => {
    const recorded = recorder();
    const database = fakeDatabase([ownerRows, lockedRow, SOURCE_ROWS, [currentVersionRow], currentInputRows], recorded);
    const result = await updateDerivedMetricUsing(database, "derived-1", 1, draft({ outputUnit: "ratio" }));

    expect(result).toMatchObject({ version: 4, revision: 2, versionCreated: true });
    expect(recorded.tables).toEqual([
      "update:derived_metric_definitions",
      "update:derived_metric_versions",
      "derived_metric_versions",
      "derived_metric_inputs",
    ]);
    expect(recorded.updates[1]).toEqual({ isCurrent: false });
    expect(recorded.versionRow).toMatchObject({ version: 4, outputUnit: "ratio", isCurrent: true });
    expect(recorded.inputRows?.length).toBe(2);
  });

  test("a stale revision conflicts and writes nothing", async () => {
    const recorded = recorder();
    const database = fakeDatabase([ownerRows, lockedRow, SOURCE_ROWS, [], [{ id: "derived-1" }]], recorded);
    await expect(updateDerivedMetricUsing(database, "derived-1", 1, draft())).rejects.toMatchObject({ code: "conflict" });
    expect(recorded.tables).toEqual([]);
  });

  test("an unknown definition is not found before any lock is taken", async () => {
    const recorded = recorder();
    const database = fakeDatabase([[]], recorded);
    await expect(updateDerivedMetricUsing(database, "derived-1", 1, draft())).rejects.toMatchObject({ code: "not_found" });
    expect(recorded.tables).toEqual([]);
  });

  test("a namespace move on a published equation is a lifecycle conflict", async () => {
    // Its retained versions pin base versions in the old namespace, and the
    // accepted policy neither rewrites pins nor cascades, so there is no legal
    // one-object move to perform.
    const recorded = recorder();
    const database = fakeDatabase([ownerRows, lockedRow, SOURCE_ROWS, [currentVersionRow], currentInputRows], recorded);
    const error = await updateDerivedMetricUsing(database, "derived-1", 1, draft({ namespaceId: OTHER_NAMESPACE_ID }))
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      code: "lifecycle_conflict",
      message: "Published derived metrics cannot move between namespaces",
    });
    expect(recorded.tables).toEqual([]);
    expect(recorded.committed).toBe(false);
  });

  test("a failed version insert aborts before commit", async () => {
    const recorded = recorder();
    const database = fakeDatabase([ownerRows, lockedRow, SOURCE_ROWS, [currentVersionRow], currentInputRows], recorded, 0);
    await expect(updateDerivedMetricUsing(database, "derived-1", 1, draft({ outputUnit: "ratio" }))).rejects.toThrow("write failed");
    expect(recorded.committed).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Shared arithmetic
// ---------------------------------------------------------------------------

describe("derived arithmetic", () => {
  test("the minimum bucket is the least common multiple of every pinned granularity", () => {
    expect(minimumBucketSeconds([30, 45])).toBe(90);
    expect(minimumBucketSeconds([60, 60])).toBe(60);
    expect(minimumBucketSeconds([5, 60])).toBe(60);
  });

  test("the readable formula uses aliases and only the parentheses it needs", () => {
    const aliases = new Map([
      [6, "errors"],
      [1, "successes"],
    ]);
    expect(renderFormulaSummary(ERROR_SHARE, aliases)).toBe("100 × errors ÷ (errors + successes)");
    expect(
      renderFormulaSummary(
        { kind: "binary", op: "-", left: { kind: "input", slot: 6 }, right: { kind: "binary", op: "-", left: { kind: "input", slot: 1 }, right: { kind: "constant", value: 2 } } },
        aliases,
      ),
    ).toBe("errors - (successes - 2)");
    expect(renderFormulaSummary({ kind: "negate", operand: { kind: "input", slot: 6 } }, aliases)).toBe("-errors");
  });
});

test("saved offsets are version-bearing and zero equals an omitted offset", () => {
  const original = draft();
  const zero = { ...original, inputs: original.inputs.map((input) => ({ ...input, offsetSeconds: 0 })) };
  const yesterday = { ...original, inputs: original.inputs.map((input) => ({ ...input, offsetSeconds: 86400 })) };
  expect(derivedVersionSignature(zero)).toBe(derivedVersionSignature(original));
  expect(derivedVersionSignature(yesterday)).not.toBe(derivedVersionSignature(original));
  expect(validateDerivedDraftShape(yesterday, "publish")).toEqual({});
  expect(validateDerivedDraftShape({ ...original, inputs: original.inputs.map((input) => ({ ...input, offsetSeconds: -1 })) }, "publish").inputs).toBeDefined();
});
