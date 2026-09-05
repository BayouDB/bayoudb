import { afterEach, expect, mock, test } from "bun:test";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { useMetricExamples } from "./metric-test-examples";
import type { Descriptor } from "./api";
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
