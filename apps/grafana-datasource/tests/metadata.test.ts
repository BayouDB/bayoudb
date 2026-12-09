import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { compatibleGranularity, selectedVersions, versionsAreCompatible } from "../src/metadata";
import { equationInputMetadata, equationShape } from "../src/equation";
import type { BayouEquationInput, BayouMetricDefinitionMetadata, BayouMetricVersionMetadata } from "../src/types";

function version(number: number, granularitySeconds: number, labels: string[] = [], valueType: "numeric" | "string" = "numeric"): BayouMetricVersionMetadata {
  return { definitionId: "metric", sourceVersionId: `version-${number}`, version: number, valueType, granularitySeconds,
    labels: labels.map((name, index) => ({ name, path: `labels.${index}` })) };
}

function catalog(versions: BayouMetricVersionMetadata[], currentVersion: number): BayouMetricDefinitionMetadata {
  return { kind: "metric", namespaceId: "namespace", definitionId: "metric", name: "Metric", description: null, currentVersion, versions };
}

function leastCommonWidth(widths: number[]): number {
  for (let candidate = 1; ; candidate++) {
    if (widths.every(width => candidate % width === 0)) return candidate;
  }
}

test("version histories choose the first width divisible by every selected stored interval", () =>
  hegel.test(tc => {
    const widths = tc.draw(gs.arrays(gs.integers({ minValue: 1, maxValue: 15 }), { maxSize: 4 }));
    const versions = widths.map((width, i) => version(2 * i + 1, width));
    const current = tc.draw(gs.integers({ minValue: 1, maxValue: 10 }));
    const pinned = tc.draw(gs.integers({ minValue: 1, maxValue: 10 }));
    const definition = catalog(versions, current);
    expect(selectedVersions(definition, { mode: "all" })).toEqual(versions);
    expect(selectedVersions(definition, { mode: "current" })).toEqual(versions.filter(item => item.version === current));
    expect(selectedVersions(definition, { mode: "number", number: pinned })).toEqual(versions.filter(item => item.version === pinned));
    expect(selectedVersions(undefined, { mode: "current" })).toEqual([]);
    expect(compatibleGranularity(versions)).toBe(leastCommonWidth(widths));
  }));

test("history compatibility depends on label names and value types, not order, paths or widths", () =>
  hegel.test(tc => {
    const labels = tc.draw(gs.subsequences(["region", "platform", "zone"]));
    const otherLabels = tc.draw(gs.subsequences(["zone", "platform", "region", "device"]));
    const type = tc.draw(gs.sampledFrom(["numeric", "string"] as const));
    const otherType = tc.draw(gs.sampledFrom(["numeric", "string"] as const));
    const versions = [version(1, 15, labels, type), version(2, 35, otherLabels, otherType)];
    expect(versionsAreCompatible(versions)).toBe(type === otherType && [...labels].sort().join(",") === [...otherLabels].sort().join(","));
  }));

test("formula shape reads the pinned versions and projects the first input's labels", () =>
  hegel.test(tc => {
    const widths = tc.draw(gs.arrays(gs.integers({ minValue: 1, maxValue: 15 }), { minSize: 1, maxSize: 4 }));
    const labels = tc.draw(gs.subsequences(["region", "platform", "zone"]));
    const versions = widths.map((width, index) => version(index + 1, width, index === 0 ? labels : ["platform"]));
    const current = tc.draw(gs.integers({ minValue: 1, maxValue: widths.length }));
    const definitions = [catalog(versions, current)];
    const inputs: BayouEquationInput[] = widths.map((_, slot) => ({ slot, definitionId: "metric", version: slot + 1, aggregation: { kind: "sum" }, groupBy: [], filters: [] }));
    expect(inputs.map(input => equationInputMetadata(input, definitions))).toEqual(versions);
    expect(equationShape(inputs, definitions)).toEqual({ labels, minimum: leastCommonWidth(widths) });
    const badInput = { ...inputs[0]!, version: widths.length + 1 };
    expect(equationInputMetadata(badInput, definitions)).toBeUndefined();
    expect(equationShape([badInput, ...inputs.slice(1)], definitions)).toEqual({ labels: [], minimum: 0 });
  }));
