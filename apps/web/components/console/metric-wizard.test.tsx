import { expect, test } from "bun:test";

import type { CatalogEntry, Definition } from "@/components/console/api";
import { catalogEntryForSelection, expressionValidationState, fromDefinition, observedValueType, previewDraftOf } from "@/components/console/metric-wizard";
import { previewSourceKey } from "@/lib/ui/sampling-model";

const definition: Definition = {
  id: "00000000-0000-4000-8000-000000000001",
  namespaceId: "00000000-0000-4000-8000-000000000001",
  namespaceName: "default",
  name: "login_latency",
  description: null,
  enabled: true,
  revision: 3,
  metricId: "00000000-0000-4000-8000-0000000000ff",
  version: 2,
  valueExpression: "duration_ms",
  filterExpression: null,
  valueType: "numeric",
  granularitySeconds: 30,
  labels: [{ name: "region", path: "context.region" }],
  timestampSource: "wall_clock",
  timestampPath: null,
  timestampEncoding: null,
  timestampFailurePolicy: null,
  descriptors: [
    {
      id: "00000000-0000-4000-8000-00000000000a",
      name: "By event name",
      enabled: true,
      keyBinding: [{
        path: "eventName",
        values: [{ type: "string", value: "login" }, { type: "string", value: "logout" }],
      }],
    },
    { id: "00000000-0000-4000-8000-00000000000b", name: "By app", enabled: true },
  ],
  schedulingStatus: "scheduled",
};

test("reopening a bound definition preserves its binding instead of widening it", () => {
  expect(fromDefinition(definition).descriptors).toEqual([
    {
      descriptorId: "00000000-0000-4000-8000-00000000000a",
      keyBinding: [{
        path: "eventName",
        values: [{ type: "string", value: "login" }, { type: "string", value: "logout" }],
      }],
    },
    { descriptorId: "00000000-0000-4000-8000-00000000000b" },
  ]);
});

test("an unbound association reopens with no keyBinding property at all", () => {
  const draft = fromDefinition({ ...definition, descriptors: [definition.descriptors[1]!] });
  expect(draft.descriptors[0]).toEqual({ descriptorId: "00000000-0000-4000-8000-00000000000b" });
  expect("keyBinding" in draft.descriptors[0]!).toBeFalse();
});

test("the draft owns its binding, so editing it cannot mutate the saved definition", () => {
  const draft = fromDefinition(definition);
  draft.descriptors[0]!.keyBinding![0]!.values.push({ type: "string", value: "signup" });
  expect(definition.descriptors[0]!.keyBinding![0]!.values).toHaveLength(2);
});

test("reopening preserves inheritance rather than materializing a descriptor value", () => {
  // A null saved override must stay null. Copying the descriptor's current
  // policy into the draft would turn an untouched reopen-and-save into an
  // override that stops tracking the descriptor.
  expect(fromDefinition({ ...definition, timestampSource: null }).timestampSource).toBeNull();
  expect(fromDefinition(definition).timestampSource).toEqual({ kind: "wallClock" });
  expect(fromDefinition({
    ...definition,
    timestampSource: "field",
    timestampPath: "payload.at",
    timestampEncoding: "epoch_millis",
    timestampFailurePolicy: "reject_output",
  }).timestampSource).toEqual({ kind: "field", path: "payload.at", encoding: "epochMillis", onFailure: "rejectOutput" });
});

test("a binding change keeps a good preview; any extraction change discards it", () => {
  const draft = fromDefinition(definition);
  const key = (model: typeof draft) => previewSourceKey(previewDraftOf(model), "stored", "{}", "1");

  const widened = { ...draft, descriptors: draft.descriptors.map(({ descriptorId }) => ({ descriptorId })) };
  expect(key(widened)).toBe(key(draft));

  expect(key({ ...draft, valueExpression: "latency_ms" })).not.toBe(key(draft));
  expect(key({ ...draft, granularitySeconds: "60" })).not.toBe(key(draft));
  expect(key({ ...draft, descriptors: [] })).not.toBe(key(draft));
});

const catalogEntries: CatalogEntry[] = [
  {
    keyHash: "1",
    keyValues: { eventName: "\"login\"", appName: "\"web\"" },
    lastSeenAt: "2026-07-30T00:00:00Z",
    expiresAt: "2026-07-31T00:00:00Z",
    payloadBytes: 40,
  },
  {
    keyHash: "2",
    keyValues: { eventName: "\"logout\"", appName: "\"web\"" },
    lastSeenAt: "2026-07-30T00:00:00Z",
    expiresAt: "2026-07-31T00:00:00Z",
    payloadBytes: 42,
  },
];

test("a grounding payload is not selected until every descriptor key has a value", () => {
  expect(catalogEntryForSelection(
    catalogEntries,
    ["eventName", "appName"],
    { eventName: ["\"login\""] },
  )).toBeNull();
});

test("index values resolve directly to their retained grounding payload", () => {
  expect(catalogEntryForSelection(
    catalogEntries,
    ["eventName", "appName"],
    { eventName: ["\"logout\""], appName: ["\"web\""] },
  )?.keyHash).toBe("2");
});

test("advanced multi-value bindings still ground on an admitted combination", () => {
  expect(catalogEntryForSelection(
    catalogEntries,
    ["eventName", "appName"],
    { eventName: ["\"login\"", "\"logout\""], appName: ["\"web\""] },
  )?.keyHash).toBe("1");
});

const payload = JSON.stringify({ payload: { amount: 42.5, platform: "web", ok: true, tags: ["a"] } });

test("a plain path infers its metric value type from the grounding payload", () => {
  expect(observedValueType(payload, "payload.amount", null)).toBe("numeric");
  expect(observedValueType(payload, "payload.platform", null)).toBe("string");
});

test("nothing is inferred from a type that is not a metric value", () => {
  expect(observedValueType(payload, "payload.ok", null)).toBeNull();
  expect(observedValueType(payload, "payload.tags", null)).toBeNull();
  expect(observedValueType(payload, "payload.missing", null)).toBeNull();
  expect(observedValueType("", "payload.amount", null)).toBeNull();
  expect(observedValueType(payload, "   ", null)).toBeNull();
});

test("a Zen expression infers from its evaluated readout, not the payload", () => {
  expect(observedValueType(payload, "payload.amount / 100", { state: "value", kind: "number", text: "0.425" })).toBe("numeric");
  expect(observedValueType(payload, "upper(payload.platform)", { state: "value", kind: "string", text: "\"WEB\"" })).toBe("string");
  expect(observedValueType(payload, "payload.amount > 1", { state: "value", kind: "boolean", text: "true" })).toBeNull();
  expect(observedValueType(payload, "payload.amount / 100", { state: "missing" })).toBeNull();
});

test("a locally resolved path outranks a stale evaluated readout", () => {
  expect(observedValueType(payload, "payload.platform", { state: "value", kind: "number", text: "42.5" })).toBe("string");
});

test("a syntactically valid expression is invalid when it is absent from the grounding sample", () => {
  expect(expressionValidationState({
    valueExpression: "someData.field2",
    expression: "someData.field2",
    diagnostics: [],
    readout: { state: "missing" },
    current: true,
    checking: false,
    failed: false,
  })).toBe("invalid");
});
