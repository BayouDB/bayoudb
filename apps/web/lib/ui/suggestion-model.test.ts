import { describe, expect, test } from "bun:test";

import { definitionDraftFromSuggestion, descriptorDraftFromSuggestion, suggestionCounts, type SuggestionView } from "./suggestion-model";

const namespaceId = "00000000-0000-4000-8000-000000000001";

function suggestion(overrides: Partial<SuggestionView> = {}): SuggestionView {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    kind: "descriptor",
    scopeKey: "unmatched",
    descriptorId: null,
    proposal: { kind: "descriptor", name: "Login", selectors: [{ path: "eventName", expected: { type: "string", value: "login" } }] },
    evidenceSampleIds: ["one", "two"],
    evidenceShapeHash: "a".repeat(64), evidenceAvailable: true, evidenceStatus: "available", provider: "openrouter", model: "model", promptVersion: "v1",
    status: "suggested", createdAt: "2026-07-30T00:00:00.000Z", acceptedAt: null, dismissedAt: null,
    ...overrides,
  };
}

describe("suggestion authoring model", () => {
  test("opens descriptor recommendations as mutable drafts without changing lifecycle", () => {
    const source = suggestion();
    const result = descriptorDraftFromSuggestion(source);
    expect(result).toEqual({ suggestionId: source.id, draft: { name: "Login", selectors: [{ path: "eventName", expected: { type: "string", value: "login" } }], timestampSource: { kind: "wallClock" } } });
    result!.draft.selectors[0]!.path = "kind";
    expect(source.proposal.kind === "descriptor" && source.proposal.selectors[0]!.path).toBe("eventName");
    expect(source.status).toBe("suggested");
  });

  test("prefills an enabled definition draft, unbound and with no generated filter", () => {
    const source = suggestion({
      kind: "definition", scopeKey: "00000000-0000-4000-8000-000000000002", descriptorId: "00000000-0000-4000-8000-000000000002",
      proposal: { kind: "definition", name: "latency", valuePath: "duration_ms", valueType: "numeric", labels: [{ name: "region", path: "region" }], timestamp: { path: "at", encoding: "epochMillis" } },
    });
    const draft = definitionDraftFromSuggestion(source, namespaceId)?.draft;
    expect(draft).toMatchObject({
      enabled: true,
      valueExpression: "duration_ms",
      filterExpression: "",
      granularitySeconds: "30",
      rowSource: { kind: "event" },
      labels: [{ name: "region", path: "region", source: "event" }],
      timestampSource: { kind: "field", path: "at", encoding: "epochMillis", onFailure: "wallClockFallback" },
    });
    // Descriptor-wide evidence cannot justify narrowing to one key value.
    expect(draft?.descriptors).toEqual([{ descriptorId: source.descriptorId! }]);
  });

  test("opens a definition suggestion without a proposed timestamp as inheriting", () => {
    const source = suggestion({
      kind: "definition", scopeKey: "00000000-0000-4000-8000-000000000002", descriptorId: "00000000-0000-4000-8000-000000000002",
      proposal: { kind: "definition", name: "latency", valuePath: "duration_ms", valueType: "numeric", labels: [] },
    });
    // No proposal means no assertion about timestamps, so the metric takes its
    // descriptor's default rather than silently pinning arrival time.
    expect(definitionDraftFromSuggestion(source, namespaceId)?.draft.timestampSource).toBeNull();
  });

  test("does not reopen terminal suggestions and counts every lifecycle state", () => {
    expect(descriptorDraftFromSuggestion(suggestion({ status: "dismissed" }))).toBeNull();
    expect(suggestionCounts([suggestion(), suggestion({ status: "accepted" }), suggestion({ status: "dismissed" })])).toEqual({ suggested: 1, accepted: 1, dismissed: 1 });
  });
});
