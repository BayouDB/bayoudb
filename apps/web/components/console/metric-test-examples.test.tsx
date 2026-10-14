import { afterEach, expect, mock, test } from "bun:test";
import { act, cleanup, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { MetricTestExamples, useMetricExamples } from "./metric-test-examples";
import type { Descriptor, PreviewResult } from "./api";
import type { DefinitionDraftModel } from "@/lib/ui/authoring-model";
const descriptor: Descriptor = {
  id: "00000000-0000-4000-8000-000000000001",
  name: "Events",
  enabled: true,
  revision: 1,
  selectors: [{ path: "eventName" }],
  definitions: [],
  timestampSource: "wall_clock",
  timestampPath: null,
  timestampEncoding: null,
  timestampFailurePolicy: null,
};
const draft: DefinitionDraftModel = {
  namespaceId: descriptor.id,
  name: "",
  description: "",
  enabled: true,
  descriptors: [{ descriptorId: descriptor.id }],
  valueExpression: "amount",
  filterExpression: "",
  valueType: "numeric",
  rowSource: { kind: "event" },
  granularitySeconds: "30",
  labels: [],
  timestampSource: null,
};
const examples = [
  { id: "a", json: '{"eventName":"checkout","amount":2.5}', source: "Pasted" },
  { id: "b", json: '{"unrelated":true}', source: "Pasted" },
];
const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});
test("sample evidence discards late responses after edits and aborts on unmount", async () => {
  const pending: {
    signal?: AbortSignal | null;
    body: Record<string, unknown>;
    resolve: (response: Response) => void;
  }[] = [];
  globalThis.fetch = mock(
    (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((resolve) =>
        pending.push({
          signal: init?.signal,
          body: JSON.parse(String(init?.body)),
          resolve,
        }),
      ),
  ) as unknown as typeof fetch;
  const hook = renderHook(
    ({ model }) => useMetricExamples(model, examples, [descriptor], true, 0),
    { initialProps: { model: draft } },
  );
  await waitFor(() => expect(pending).toHaveLength(1));
  expect(pending[0]!.body).toMatchObject({
    draft: { name: "metric_preview", enabled: false },
    eventJson: examples[0]!.json,
  });
  hook.rerender({ model: { ...draft, valueExpression: "amount / 1000" } });
  expect(pending[0]!.signal?.aborted).toBeTrue();
  await waitFor(() => expect(pending).toHaveLength(2));
  await act(async () => {
    pending[0]!.resolve(
      Response.json({ error: { message: "Stale failure" } }, { status: 500 }),
    );
    pending[1]!.resolve(
      Response.json({ error: { message: "Current failure" } }, { status: 500 }),
    );
  });
  await waitFor(() => expect(hook.result.current.current).toBeTrue());
  expect(hook.result.current.results).toEqual({
    a: { kind: "error", message: "Current failure" },
    b: { kind: "outside" },
  });
  hook.rerender({ model: { ...draft, valueExpression: "amount * 2" } });
  expect(hook.result.current.stale).toBeTrue();
  expect(hook.result.current.results.a).toEqual({
    kind: "error",
    message: "Current failure",
  });
  await waitFor(() => expect(pending).toHaveLength(3));
  hook.unmount();
  expect(pending[2]!.signal?.aborted).toBeTrue();
});

test("syntax rechecking preserves the output panel and does not reopen retained event JSON", () => {
  const preview: PreviewResult = {
    diagnostics: [], filter: { outcome: "passed" }, rowSource: { kind: "event", candidates: 1 },
    summary: { emitted: 1, missed: 0, failed: 0 }, truncated: false,
    items: [{ outcome: "emitted", itemIndex: null, value: { type: "numeric", value: "2.5" }, labels: [] }],
  };
  const props = {
    examples: [{ ...examples[0]!, retained: { scopeKey: "scope", sampledAt: "2026-01-01T00:00:00Z" } }],
    activeId: "a", onSelect: () => {}, onRemove: () => {}, onAdd: () => {}, onTest: () => {},
    results: { a: { kind: "preview" as const, value: preview } }, stale: false, pending: false, ready: true,
    matching: { status: "ready" as const, retainedCount: 1, limited: false, warnings: [], refresh: () => {} },
  };
  const view = render(<MetricTestExamples {...props} />);
  const panel = screen.getByLabelText("Output preview");
  expect(view.container.querySelector("details")?.open).toBeFalse();
  view.rerender(<MetricTestExamples {...props} ready={false} stale />);
  expect(screen.getByLabelText("Output preview")).toBe(panel);
  expect(view.container.querySelector("details")?.open).toBeFalse();
  expect(within(screen.getByLabelText("Extracted measurements")).getByText("2.5")).toBeTruthy();
});
