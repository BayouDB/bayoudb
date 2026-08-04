import { describe, expect, test } from "bun:test";

import type { Database } from "../db/client";
import type { ResolvedDerivedMetricVersion } from "../db/derived";
import type { DerivedFormulaNode } from "../db/metadata-types";
import { ApplicationError } from "../errors/application-error";
import type { DerivedMetricDraft } from "./draft";
import { mapPreviewRows, parsePreviewJsonEachRow, resolveDraftForPreviewUsing, validateDraftUsing } from "./preview";

const SOURCE_A_DEFINITION = "11111111-1111-4111-8111-111111111111";
const SOURCE_A_VERSION = "aaaaaaaa-1111-4111-8111-111111111111";
const SOURCE_B_DEFINITION = "22222222-2222-4222-8222-222222222222";
const SOURCE_B_VERSION = "bbbbbbbb-2222-4222-8222-222222222222";
const REGION = "d0000000-0000-4000-8000-000000000001";
const NAMESPACE_ID = "e0000000-0000-4000-8000-000000000001";

/** `100 × errors ÷ (errors + successes)` over sparse slots `[6, 1]`. */
const ERROR_SHARE: DerivedFormulaNode = {
  kind: "binary",
  op: "/",
  left: { kind: "binary", op: "*", left: { kind: "constant", value: 100 }, right: { kind: "input", slot: 6 } },
  right: { kind: "binary", op: "+", left: { kind: "input", slot: 6 }, right: { kind: "input", slot: 1 } },
};

function draft(overrides: Partial<DerivedMetricDraft> = {}): DerivedMetricDraft {
  return {
    namespaceId: NAMESPACE_ID,
    name: "Error share",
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

const SOURCE_ROWS = [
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

/** A Drizzle-shaped fake that answers every `select` with the same source rows. */
function fakeDatabase(rows: unknown[]): Database {
  const builder: Record<string, unknown> = {};
  for (const method of ["from", "where", "innerJoin", "leftJoin", "orderBy"]) builder[method] = () => builder;
  builder.then = (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve);
  return { select: () => builder } as unknown as Database;
}

describe("validateDraftUsing", () => {
  test("a sound draft reports no diagnostics, a readable formula, and the LCM minimum", async () => {
    const result = await validateDraftUsing(fakeDatabase(SOURCE_ROWS), draft(), "publish");
    expect(result.diagnostics).toEqual([]);
    expect(result.formulaSummary).toBe("100 × errors ÷ (errors + successes)");
    // 30s and 45s only align every 90s, so no shorter derived bucket is honest.
    expect(result.minimumGranularitySeconds).toBe(90);
  });

  test("merges shape diagnostics with source diagnostics in one list", async () => {
    // Unconfirmed aggregate is a pure shape problem; the string value type is
    // only knowable from the pinned source.
    const stringSource = SOURCE_ROWS.map((row) =>
      row.metricVersionId === SOURCE_A_VERSION ? { ...row, valueType: "string" } : row,
    );
    const edited = draft();
    edited.inputs[1]!.aggregationConfirmed = false;
    const { diagnostics } = await validateDraftUsing(fakeDatabase(stringSource), edited, "publish");

    expect(diagnostics.some((entry) => entry.field === "inputs" && entry.message.includes("unconfirmed aggregate"))).toBe(true);
    expect(diagnostics.some((entry) => entry.field === "inputs" && entry.message.includes("approx_distinct only"))).toBe(true);
  });

  test("the source-dependent half is identical in every mode; only the draft-local half moves", async () => {
    const stringSource = SOURCE_ROWS.map((row) =>
      row.metricVersionId === SOURCE_A_VERSION ? { ...row, valueType: "string" } : row,
    );
    const unnamed = draft({ name: "" });
    unnamed.inputs[1]!.aggregationConfirmed = false;

    for (const mode of ["alignment_preview", "calculation_preview"] as const) {
      const { diagnostics } = await validateDraftUsing(fakeDatabase(stringSource), unnamed, mode);
      // The pinned source still says a string metric has no arithmetic…
      expect(diagnostics.some((entry) => entry.message.includes("approx_distinct only"))).toBe(true);
      // …but a preview is asked before the metric is named or confirmed.
      expect(diagnostics.some((entry) => entry.field === "name")).toBe(false);
      expect(diagnostics.some((entry) => entry.message.includes("unconfirmed aggregate"))).toBe(false);
    }
  });

  test("alignment preview accepts a draft with no usable formula; calculation preview does not", async () => {
    const formulaless = draft({ name: "", formulaAst: { kind: "constant", value: 0 } });
    expect((await validateDraftUsing(fakeDatabase(SOURCE_ROWS), formulaless, "alignment_preview")).diagnostics).toEqual([]);
    expect((await validateDraftUsing(fakeDatabase(SOURCE_ROWS), formulaless, "calculation_preview")).diagnostics
      .some((entry) => entry.field === "formulaAst")).toBe(true);
  });

  test("an unusable draft returns diagnostics instead of throwing", async () => {
    const broken = draft({ inputs: [], driverSlot: 9, outputDimensions: [] });
    const result = await validateDraftUsing(fakeDatabase([]), broken, "publish");
    expect(result.diagnostics.length).toBeGreaterThan(0);
    expect(result.minimumGranularitySeconds).toBe(0);
  });

  test("a pin the catalog cannot resolve leaves the minimum at zero", async () => {
    const result = await validateDraftUsing(fakeDatabase([SOURCE_ROWS[0]]), draft(), "publish");
    expect(result.minimumGranularitySeconds).toBe(0);
    expect(result.diagnostics.some((entry) => entry.message.includes("does not exist"))).toBe(true);
  });
});

describe("resolveDraftForPreviewUsing", () => {
  test("resolves an unpersisted draft with the nil identity and its sources' metadata", async () => {
    const version = await resolveDraftForPreviewUsing(fakeDatabase(SOURCE_ROWS), draft());
    expect(version.definitionId).toBe("00000000-0000-0000-0000-000000000000");
    expect(version.sourceVersionId).toBe("00000000-0000-0000-0000-000000000000");
    expect(version.version).toBe(0);
    expect(version.driverSlot).toBe(6);
    expect(version.minimumGranularitySeconds).toBe(90);
    expect(version.dependencyStatus).toEqual({ status: "current", issues: [] });
    expect(version.inputs.map((input) => [input.slot, input.granularitySeconds])).toEqual([[6, 30], [1, 45]]);
    expect(version.outputDimensions).toEqual([{ id: REGION, name: "region", driverSourceLabelName: "datacenter" }]);
  });

  test("refuses a dimension whose driver label is still unanswered", async () => {
    const unmapped = draft();
    unmapped.outputDimensions[0]!.driverSourceLabelName = null;
    await expect(resolveDraftForPreviewUsing(fakeDatabase(SOURCE_ROWS), unmapped)).rejects.toBeInstanceOf(ApplicationError);
  });
});

// ---------------------------------------------------------------------------
// Preview row mapping
// ---------------------------------------------------------------------------

const VERSION = {
  definitionId: "00000000-0000-0000-0000-000000000000",
  sourceVersionId: "00000000-0000-0000-0000-000000000000",
  version: 0,
  driverSlot: 6,
  outputDimensions: [{ id: REGION, name: "region", driverSourceLabelName: "datacenter" }],
  formulaAst: ERROR_SHARE,
  outputUnit: "percent",
  minimumGranularitySeconds: 90,
  dependencyStatus: { status: "current" as const, issues: [] },
  inputs: [
    { slot: 6, granularitySeconds: 30 },
    { slot: 1, granularitySeconds: 45 },
  ],
} as unknown as ResolvedDerivedMetricVersion;

function previewRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    bucket: "2026-01-01T00:00:00Z",
    labels: { region: "iad" },
    input_6_value: 2,
    input_1_value: 8,
    value: 20,
    missing_input: 0,
    ...overrides,
  };
}

describe("mapPreviewRows", () => {
  test("a produced value carries no omission reason and every raw input", () => {
    const [row] = mapPreviewRows(VERSION, [previewRow()], "calculation");
    expect(row).toEqual({
      bucket: "2026-01-01T00:00:00Z",
      labels: { region: "iad" },
      inputs: [{ slot: 1, value: 8 }, { slot: 6, value: 2 }],
      value: 20,
      omissionReason: null,
    });
  });

  test("the alignment stage reports aligned inputs and nothing it did not compute", () => {
    // The alignment projection emits no `value` column, so inventing one —
    // even as null — would be indistinguishable from a real omission.
    const [row] = mapPreviewRows(VERSION, [{ bucket: "b", labels: { region: "iad" }, input_6_value: 2, input_1_value: null }], "alignment");
    expect(row).toEqual({
      bucket: "b",
      labels: { region: "iad" },
      inputs: [{ slot: 1, value: null }, { slot: 6, value: 2 }],
    });
  });

  test("a missing input wins over a divide-by-zero reading of the same null", () => {
    const [row] = mapPreviewRows(VERSION, [previewRow({ input_1_value: null, value: null, missing_input: 1 })], "calculation");
    expect(row!.omissionReason).toBe("missing_input");
  });

  test("a null value with no missing input reads as division by zero when the formula divides", () => {
    const [row] = mapPreviewRows(VERSION, [previewRow({ input_6_value: 0, input_1_value: 0, value: null })], "calculation");
    expect(row!.omissionReason).toBe("division_by_zero");
  });

  test("a null value stays a row rather than being dropped", () => {
    const rows = mapPreviewRows(VERSION, [previewRow(), previewRow({ value: null, missing_input: 1 })], "calculation");
    expect(rows).toHaveLength(2);
    expect(rows[1]!.value).toBeNull();
  });

  test("a division-free formula never invents a divide-by-zero reason", () => {
    const additive = { ...VERSION, formulaAst: { kind: "binary", op: "+", left: { kind: "input", slot: 6 }, right: { kind: "input", slot: 1 } } } as ResolvedDerivedMetricVersion;
    const [row] = mapPreviewRows(additive, [previewRow({ value: null, missing_input: 0 })], "calculation");
    expect(row!.omissionReason).toBeNull();
  });

  test("non-finite upstream values become null rather than Infinity or NaN", () => {
    const [row] = mapPreviewRows(VERSION, [previewRow({ value: "inf", input_6_value: "nan" })], "calculation");
    expect(row!.value).toBeNull();
    expect(row!.inputs.find((input) => input.slot === 6)!.value).toBeNull();
  });
});

describe("parsePreviewJsonEachRow", () => {
  test("reads one object per non-blank line", () => {
    expect(parsePreviewJsonEachRow('{"bucket":"a"}\n{"bucket":"b"}\n\n')).toEqual([{ bucket: "a" }, { bucket: "b" }]);
    expect(parsePreviewJsonEachRow("")).toEqual([]);
  });
});
