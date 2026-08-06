import { describe, expect, test } from "bun:test";

import { generateGroundedProposals } from "./generator";
import { groundProposal, proposalFingerprint } from "./grounding";
import { parseExactJson } from "./exact-json";
import { extractShape, hashSampleShapes } from "./shape";
import type { RecommendationContext, RecommendationProvider, RecommendationSample } from "./types";

function sample(id: string, value: Record<string, unknown>): RecommendationSample {
  return { sampleId: id, sampledAt: "2026-07-30T00:00:00.000Z", payloadText: JSON.stringify(value), value, shapeHash: hashSampleShapes([value]) };
}

const samples = [
  sample("00000000-0000-4000-8000-000000000001", { eventName: "login", duration_ms: 42, platform: "pc", nested: { ok: true }, list: [1], "bad.key": 1 }),
  sample("00000000-0000-4000-8000-000000000002", { eventName: "login", duration_ms: 84, platform: "web", nested: { ok: false }, list: [2], "bad.key": 2 }),
];

const context: RecommendationContext = { scopeKey: "unmatched", samples, availableCount: 2, shapeHash: hashSampleShapes(samples.map((item) => item.value)) };

describe("recommendation shape and grounding", () => {
  test("hashes sorted object-only typed leaf paths deterministically", () => {
    expect(extractShape(samples[0]!.value)).toEqual([
      { path: "duration_ms", type: "number" },
      { path: "eventName", type: "string" },
      { path: "nested.ok", type: "boolean" },
      { path: "platform", type: "string" },
    ]);
    expect(hashSampleShapes([samples[0]!.value, samples[1]!.value])).toBe(hashSampleShapes([samples[1]!.value, samples[0]!.value]));
  });

  test("rejects hallucinated paths from a fake provider before surfacing", async () => {
    const provider: RecommendationProvider = {
      async generate() {
        return {
          provider: "fake",
          model: "fake-v1",
          proposals: [
            { kind: "descriptor", name: "Login", selectors: [{ path: "missing.kind", expected: { type: "string", value: "login" } }] },
            { kind: "descriptor", name: "Login", selectors: [{ path: "eventName", expected: { type: "string", value: "login" } }] },
          ],
        };
      },
    };
    const result = await generateGroundedProposals(provider, "descriptor", context);
    expect(result.proposals).toEqual([
      { kind: "descriptor", name: "Login", selectors: [{ path: "eventName", expected: { type: "string", value: "login" } }] },
    ]);
  });

  test("requires compatible definition paths in real evidence", () => {
    expect(groundProposal({ kind: "definition", name: "duration", valuePath: "duration_ms", valueType: "numeric", labels: [{ name: "platform", path: "platform" }] }, samples)).not.toBeNull();
    expect(groundProposal({ kind: "definition", name: "bad", valuePath: "platform", valueType: "numeric", labels: [] }, samples)).toBeNull();
  });

  test("accepts one retained key combination as sufficient evidence", () => {
    expect(groundProposal(
      { kind: "definition", name: "duration", valuePath: "duration_ms", valueType: "numeric", labels: [{ name: "platform", path: "platform" }] },
      samples.slice(0, 1),
    )).not.toBeNull();
  });

  test("drops a provider response containing only invalid definition names", async () => {
    const provider: RecommendationProvider = {
      async generate() {
        return {
          provider: "fake",
          model: "fake-v1",
          proposals: [
            { kind: "definition" as const, name: "Checkout latency", valuePath: "duration_ms", valueType: "numeric" as const, labels: [] },
            { kind: "definition" as const, name: "checkout__latency", valuePath: "duration_ms", valueType: "numeric" as const, labels: [] },
          ],
        };
      },
    };

    const result = await generateGroundedProposals(provider, "definition", context);
    expect(result.proposals).toEqual([]);
  });

  test("grounds exact numeric selectors beyond JavaScript and at Decimal boundaries", () => {
    const values = [
      '{"eventName":"large","amount":9007199254740993,"maximum":79228162514264337593543950335,"fraction":0.0000000000000000000000000001}',
      '{"eventName":"large","amount":9007199254740993,"maximum":79228162514264337593543950335,"fraction":0.0000000000000000000000000001}',
    ].map((payloadText, index) => {
      const value = parseExactJson(payloadText) as Record<string, unknown>;
      return { sampleId: String(index), sampledAt: "2026-07-30T00:00:00.000Z", payloadText, value, shapeHash: hashSampleShapes([value]) };
    });
    expect(groundProposal({ kind: "descriptor", name: "Large", selectors: [
      { path: "amount", expected: { type: "number", value: "9007199254740993" } },
      { path: "maximum", expected: { type: "number", value: "79228162514264337593543950335" } },
      { path: "fraction", expected: { type: "number", value: "0.0000000000000000000000000001" } },
    ] }, values)).not.toBeNull();
    expect(groundProposal({ kind: "descriptor", name: "Rounded", selectors: [
      { path: "amount", expected: { type: "number", value: "9007199254740992" } },
    ] }, values)).toBeNull();

    const beyondDecimal = [
      '{"amount":1e40}',
      '{"amount":1e40}',
    ].map((payloadText, index) => {
      const value = parseExactJson(payloadText) as Record<string, unknown>;
      return { sampleId: `overflow-${index}`, sampledAt: "2026-07-30T00:00:00.000Z", payloadText, value, shapeHash: hashSampleShapes([value]) };
    });
    expect(groundProposal({ kind: "descriptor", name: "Unsaveable", selectors: [
      { path: "amount", expected: { type: "number", value: "10000000000000000000000000000000000000000" } },
    ] }, beyondDecimal)).toBeNull();
  });

  test("fingerprints ignore descriptor prose and selector ordering", () => {
    const a = { kind: "descriptor" as const, name: "A", selectors: [
      { path: "eventName", expected: { type: "string" as const, value: "login" } },
      { path: "nested.ok", expected: { type: "boolean" as const, value: true } },
    ] };
    const b = { ...a, name: "B", selectors: [...a.selectors].reverse() };
    expect(proposalFingerprint("unmatched", a)).toBe(proposalFingerprint("unmatched", b));
  });
});
