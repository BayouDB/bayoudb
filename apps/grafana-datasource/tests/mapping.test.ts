import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { rankedFrames, responseToFrames } from "../src/mapping";
import type { BayouApiPoint, BayouApiResponse, BayouMeasurement } from "../src/types";

const epoch = Date.parse("2026-01-01T00:00:00Z");

function envelope(measurement: BayouMeasurement, points: BayouApiPoint[]): BayouApiResponse {
  return { apiVersion: "v1", source: { namespaceId: "namespace", definitionId: "metric", kind: "metric" },
    from: new Date(epoch).toISOString(), to: new Date(epoch + 86_400_000).toISOString(), unit: "milliseconds",
    series: [{ version: 1, sourceVersionId: "version", measurement, points, labels: { region: "eu" } }] };
}

test("sampled catalog frames insert nulls only at marked gaps and preserve ranking and sampling metadata", () =>
  hegel.test(tc => {
    const input = tc.draw(gs.arrays(gs.record({ value: gs.integers({ minValue: -100_000, maxValue: 100_000 }), gap: gs.booleans(), spacing: gs.integers({ minValue: 1, maxValue: 30 }) }), { minSize: 1, maxSize: 20 }));
    let time = epoch;
    const points = input.map(({ value, gap, spacing }) => ({ bucket: new Date(time += spacing * 1000).toISOString(), value, breakBefore: gap }));
    const response = envelope({ kind: "percentile", level: .99 }, points);
    const sampling = { method: "lttb" as const, applied: true, originalPoints: 100, returnedPoints: points.length, requestedMaxPoints: 100, effectiveMaxPoints: 50 };
    response.series[0]!.sampling = sampling;
    const ranking = { direction: tc.draw(gs.sampledFrom(["top", "bottom"] as const)), limit: 10, by: "latest" as const, percentile: .99 };
    const [frame] = rankedFrames(responseToFrames(response, "A"), ranking);
    const times = points.map(point => Date.parse(point.bucket));
    const expectedTimes = times.flatMap((time, index) => index && input[index]!.gap ? [(times[index - 1]! + time) / 2, time] : [time]);
    expect(frame!.fields[0]!.values).toEqual(expectedTimes);
    expect(frame!.fields[1]).toEqual({ name: "p99", type: "number", values: input.flatMap(({ value, gap }, index) => index && gap ? [null, value] : [value]),
      labels: { region: "eu" }, config: { displayName: "p99 v1 region=eu", unit: "milliseconds" } });
    expect(frame!.length).toBe(expectedTimes.length);
    expect(frame!.meta!.custom).toEqual({ sampling, ranking });
    expect(frame!.meta!.notices.map(({ text }) => text)).toEqual([expect.stringContaining("Chart sampled:"), expect.stringContaining("budget reduced"), expect.stringContaining(`${ranking.direction === "top" ? "Top" : "Bottom"} 10`)]);
  }));

test("TopK range frames preserve literal category and count bounds, and reject invalid bounds", () =>
  hegel.test(tc => {
    const category = tc.draw(gs.text({ maxSize: 32 }));
    const value = tc.draw(gs.integers({ minValue: 1, maxValue: Number.MAX_SAFE_INTEGER - 1000 }));
    const error = tc.draw(gs.integers({ minValue: 0, maxValue: Math.min(1000, value) }));
    const total = value + tc.draw(gs.integers({ minValue: 0, maxValue: 1000 }));
    const point = { bucket: new Date(epoch).toISOString(), value, estimate: { error, total } };
    const measurement = { kind: "top_values" as const, value: category };
    const [frame] = responseToFrames(envelope(measurement, [point]), "A", "range");
    expect(frame!.fields).toEqual([{ name: `top_values ${category}`, type: "number", values: [value], labels: { region: "eu", bayou_category: category },
      config: { displayName: `top_values ${category} v1 region=eu`, unit: "milliseconds" } }]);
    expect(frame!.meta?.custom.estimates).toEqual([{ bucket: point.bucket, error, total }]);
    const invalidEstimate = tc.draw(gs.sampledFrom([undefined, { error: value + 1, total }, { error, total: value - 1 }, { error: -1, total }, { error, total: Infinity }]));
    expect(() => responseToFrames(envelope(measurement, [{ ...point, estimate: invalidEstimate }]), "A", "range")).toThrow("invalid TopK estimate");
  }));

test("range frame mapping rejects anything other than one finite point per returned series", () =>
  hegel.test(tc => {
    const count = tc.draw(gs.integers({ minValue: 0, maxValue: 10 }));
    const value = tc.draw(gs.floats({ allowNan: false, allowInfinity: false }));
    const point = { bucket: new Date(epoch).toISOString(), value };
    const points = Array.from({ length: count }, (_, index) => ({ ...point, bucket: new Date(epoch + index * 1000).toISOString() }));
    const response = envelope({ kind: "derived" }, points);
    if (count === 1) expect(responseToFrames(response, "A", "range")[0]!.fields[0]!.values).toEqual([value]);
    else expect(() => responseToFrames(response, "A", "range")).toThrow("invalid range stat");
    const invalid = tc.draw(gs.sampledFrom([{ bucket: "invalid-date", value: 0 }, { ...point, value: NaN }, { ...point, value: Infinity }]));
    expect(() => responseToFrames(envelope({ kind: "derived" }, [invalid]), "A", "range")).toThrow("non-finite point");
  }));
