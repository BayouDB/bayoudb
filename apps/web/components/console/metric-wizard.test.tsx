import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import type { CatalogEntry, Definition } from "@/components/console/api";
import { renderWithClient } from "@/components/console/test-utils";
import { previewSourceKey } from "@/lib/ui/sampling-model";

// MetricWizard imports next/navigation at module load, so mock the router before
// loading it to keep this component contract test independent of a Next runtime.
mock.module("next/navigation", () => ({
  useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {} }),
}));

const {
  catalogEntryForSelection,
  expressionValidationState,
  fromDefinition,
  observedValueType,
  previewDraftOf,
  MetricWizard,
} = await import("@/components/console/metric-wizard");

afterEach(cleanup);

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
  rowSource: { kind: "event" },
  labels: [{ name: "region", path: "context.region", source: "event" }],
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
  expect(key({ ...draft, rowSource: { kind: "array", path: "data" } })).not.toBe(key(draft));
  expect(key({ ...draft, labels: draft.labels.map((label) => ({ ...label, source: "item" as const })) })).not.toBe(key(draft));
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
test("array value inference requires one common successful scalar kind", () => {
  expect(observedValueType(
    '{"data":[{"value":5},{"value":12}]}',
    "item.value",
    { state: "values", kind: "number", text: "2 numeric values · 5, 12", candidates: 2, evaluated: 2, missing: 0, failed: 0 },
    {
      eventPaths: [],
      itemPaths: [{
        path: "item.value",
        relativePath: "value",
        scope: "item",
        kind: "number",
        preview: "2 numeric values · 5, 12",
        leaf: true,
        depth: 1,
        sampleCount: 2,
        missingCount: 0,
        failedCount: 0,
        successfulKind: "number",
        examples: ["5", "12"],
      }],
      arrayPaths: [],
      sourceState: "array",
      candidates: 2,
      itemObjects: 2,
      error: null,
    },
  )).toBe("numeric");
  expect(observedValueType("", "item.value", { state: "values", kind: "mixed", text: "2 values", candidates: 2, evaluated: 2, missing: 0, failed: 0 }, null)).toBeNull();
});
test("row-source trigger controls a stable region in scalar and array states", async () => {
  const originalFetch = globalThis.fetch;
  const payloadJson = '{"eventName":"login","duration_ms":50,"data":[{"value":5},{"value":12}]}';
  const fetchMock = mock(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/catalog?limit=200")) {
      return Response.json({
        entries: [{
          keyHash: "sample",
          keyValues: { eventName: "\"login\"" },
          lastSeenAt: "2026-08-07T00:00:00Z",
          expiresAt: "2026-08-08T00:00:00Z",
          payloadBytes: payloadJson.length,
        }],
        facets: [],
        limit: 200,
        truncated: false,
      });
    }
    if (url.endsWith("/catalog/sample")) {
      return Response.json({
        keyHash: "sample",
        keyValues: { eventName: "\"login\"" },
        sampledAt: "2026-08-07T00:00:00Z",
        expiresAt: "2026-08-08T00:00:00Z",
        payloadBase64: Buffer.from(payloadJson).toString("base64"),
      });
    }
    return Response.json({ diagnostics: [] });
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;

  try {
    const user = userEvent.setup();
    renderWithClient(
      <MetricWizard
        descriptors={[{
          id: definition.descriptors[0]!.id,
          name: "By event name",
          selectors: [{ path: "eventName" }],
          enabled: true,
          samplingEnabled: true,
          samplingTtlHours: 168,
          revision: 1,
          timestampSource: "wall_clock",
          timestampPath: null,
          timestampEncoding: null,
          timestampFailurePolicy: null,
          definitions: [],
        }]}
        namespaces={[{
          id: definition.namespaceId,
          name: "default",
          isDefault: true,
          revision: 1,
          metricCount: 0,
          derivedMetricCount: 0,
        }]}
        initialNamespaceId={definition.namespaceId}
        returnTo={null}
        definition={definition}
        canReadSamples
      />,
    );

    await user.click(screen.getByRole("button", { name: /1 Choose/ }));
    await waitFor(() => expect(screen.getByText("Grounding payload ready.")).toBeTruthy());
    expect(screen.getByRole("heading", { name: "What should this metric measure?" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "How should people use it?" })).toBeNull();

    const fieldSearch = screen.getByRole("textbox", { name: "Find an event field" });
    await user.type(fieldSearch, "eventName");
    await user.click(screen.getByRole("option", { name: /eventName/ }));
    const addLabel = screen.getByRole("button", { name: "Add eventName as label" });
    await user.click(addLabel);
    expect(screen.getByRole("button", { name: "Remove eventName label" })).toBeTruthy();
    expect(screen.getAllByText("Label")).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Remove eventName label" }));
    expect(screen.getByRole("button", { name: "Add eventName as label" })).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Expression" }));
    expect(screen.getByRole("combobox", { name: "Value expression" })).toHaveProperty("value", "duration_ms");
    expect(screen.queryByRole("listbox", { name: "Event fields" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Basic" }));
    expect(screen.getByRole("listbox", { name: "Event fields" })).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Continue" }));
    await user.click(screen.getByRole("button", { name: "Advanced" }));
    expect(screen.getByRole("heading", { name: "Define the advanced extraction" })).toBeTruthy();
    const valuePath = screen.getByRole("combobox", { name: "Value path" });
    await user.clear(valuePath);
    await user.type(valuePath, "duration_ms");
    expect(valuePath).toHaveProperty("value", "duration_ms");

    const trigger = screen.getByRole("button", { name: "For each item in an array…" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.getAttribute("aria-controls")).toBe("row-source-controls");
    const controls = document.getElementById("row-source-controls");
    expect(controls).toBeTruthy();
    expect(controls?.hasAttribute("hidden")).toBeTrue();

    await user.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(trigger.getAttribute("aria-controls")).toBe("row-source-controls");
    expect(document.getElementById("row-source-controls")?.hasAttribute("hidden")).toBeFalse();
  } finally {
    globalThis.fetch = originalFetch;
  }
});
