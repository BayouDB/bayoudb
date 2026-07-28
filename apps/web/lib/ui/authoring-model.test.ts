import { describe, expect, test } from "bun:test";

import {
  GRANULARITY_PRESETS,
  granularityPreset,
  isBreakingDefinitionEdit,
  moveItem,
  validateDefinitionDraft,
  validateDescriptorDraft,
  type DefinitionDraftModel,
} from "./authoring-model";

const definition: DefinitionDraftModel = {
  name: "Latency",
  description: "",
  enabled: true,
  descriptorIds: ["descriptor"],
  valueExpression: "duration_ms",
  filterExpression: "",
  valueType: "numeric",
  granularitySeconds: "30",
  labels: [{ name: "region", path: "context.region" }],
  timestampSource: { kind: "wallClock" },
};

describe("authoring form model", () => {
  test("preserves selector and label order when moving items", () => {
    expect(moveItem(["first", "second", "third"], 2, 0)).toEqual(["third", "first", "second"]);
    expect(moveItem(["first"], 0, 2)).toEqual(["first"]);
  });

  test("accepts canonical decimal strings without coercing unsafe integers", () => {
    expect(validateDescriptorDraft({
      name: "Checkout",
      selectors: [{ path: "payload.amount", expected: { type: "number", value: "9007199254740993" } }],
    })).toEqual({});
  });

  test("accepts JSON object keys beyond JavaScript identifiers", () => {
    expect(validateDescriptorDraft({
      name: "Checkout",
      selectors: [{ path: "$.payload.event-name", expected: { type: "string", value: "paid" } }],
    })).toEqual({});
  });

  test("rejects lossy decimal forms and unsupported paths", () => {
    expect(validateDescriptorDraft({
      name: "Checkout",
      selectors: [{ path: "items[0].amount", expected: { type: "number", value: "1.0" } }],
    })).toEqual({
      "selectors.0.path": "Use a dotted object path without arrays or wildcards.",
      "selectors.0.value": "Use a canonical decimal without an exponent, trailing zero, or unsafe rounding.",
    });
  });

  test("defines and recognizes all granularity presets", () => {
    expect(GRANULARITY_PRESETS.map(({ seconds }) => seconds)).toEqual([5, 30, 60]);
    expect(granularityPreset("30")).toBe("Bayou");
    expect(granularityPreset("17")).toBe("Custom");
  });

  test("shows refinement and identity edits as breaking but coarsening as continuous", () => {
    const current = {
      valueExpression: "duration_ms", valueType: "numeric" as const,
      labels: [{ name: "region", path: "context.region" }], granularitySeconds: 30,
      timestampSource: "wall_clock" as const, timestampPath: null, timestampEncoding: null,
    };
    expect(isBreakingDefinitionEdit(current, { ...definition, granularitySeconds: "60" })).toBeFalse();
    expect(isBreakingDefinitionEdit(current, { ...definition, granularitySeconds: "5" })).toBeTrue();
    expect(isBreakingDefinitionEdit(current, { ...definition, valueExpression: "latency_ms" })).toBeTrue();
    expect(isBreakingDefinitionEdit(current, { ...definition, labels: [{ name: "zone", path: "context.zone" }] })).toBeTrue();
  });

  test("validates ordered unique labels, custom granularity, timestamp path, and scheduling", () => {
    const errors = validateDefinitionDraft({
      ...definition,
      descriptorIds: [],
      granularitySeconds: "2.5",
      labels: [{ name: "region", path: "region" }, { name: "region", path: "items[*]" }],
      timestampSource: { kind: "field", path: "events[0].at", encoding: "iso8601", onFailure: "rejectOutput" },
    });
    expect(errors.descriptorIds).toContain("active descriptor");
    expect(errors.granularitySeconds).toContain("whole number");
    expect(errors["labels.1.name"]).toContain("unique");
    expect(errors["labels.1.path"]).toContain("dotted");
    expect(errors["timestampSource.path"]).toContain("dotted");
  });
});
