import { afterEach, expect, mock, test } from "bun:test";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { DefinitionDescriptor } from "@/lib/db/metadata-types";
import { newMetricAssociation } from "@/lib/ui/metric-scope";
import { useMetricMatchingExamples } from "./use-metric-matching-examples";
import type { Descriptor } from "./api";

const descriptor: Descriptor = {
  id: "00000000-0000-4000-8000-000000000001",
  name: "Shared events",
  enabled: true,
  revision: 1,
  selectors: [{ path: "appName" }, { path: "eventName" }],
  definitions: [],
  timestampSource: "wall_clock",
  timestampPath: null,
  timestampEncoding: null,
  timestampFailurePolicy: null,
};
const association = (app = "checkout"): DefinitionDescriptor => ({
  descriptorId: descriptor.id,
  keyBinding: [{ path: "appName", values: [{ type: "string", value: app }] }],
});
const payload = (app = "checkout", event = "payment.completed") =>
  JSON.stringify({ appName: app, eventName: event, duration_ms: 42.5 });
const sample = (keyHash = "1", scopeId = descriptor.id) => ({
  kind: "descriptor",
  scopeId,
  keyHash,
  sourceName: "Shared events",
  fields: ["appName", "eventName", "duration_ms"],
  values: {},
  lastSeenAt: "2026-09-07T10:00:00Z",
  payloadBytes: 100,
});
const payloadResponse = (json = payload()) =>
  Response.json({
    keyHash: "1",
    keyValues: {},
    sampledAt: "2026-09-07T10:00:00Z",
    expiresAt: "2099-01-01T00:00:00Z",
    payloadBase64: Buffer.from(json).toString("base64"),
  });
const discovery = (samples = [sample()]) =>
  Response.json({ groups: [], examples: samples, nextCursor: null });
const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

test("specific defaults are incomplete; a partial binding discovers automatically and remains stable on rerender", async () => {
  const requests: { url: string; body: unknown }[] = [];
  globalThis.fetch = mock(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        url: String(input),
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return String(input).endsWith("discover")
        ? discovery()
        : payloadResponse();
    },
  ) as unknown as typeof fetch;
  const hook = renderHook(
    ({ associations }) =>
      useMetricMatchingExamples(associations, [descriptor], true),
    { initialProps: { associations: [newMetricAssociation(descriptor)] } },
  );
  expect(hook.result.current.matching.status).toBe("incomplete");
  expect(requests).toHaveLength(0);
  hook.rerender({ associations: [association()] });
  await waitFor(() => expect(hook.result.current.examples).toHaveLength(1));
  expect(requests[0]?.body).toMatchObject({
    mode: "examples",
    limit: 3,
    descriptorId: descriptor.id,
    keyFilters: [{ path: "appName", values: ['"checkout"'] }],
  });
  expect(hook.result.current.activeId).toBe(
    hook.result.current.examples[0]!.id,
  );
  expect(hook.result.current.examples[0]!.retained?.sampledAt).toBe(
    "2026-09-07T10:00:00Z",
  );
  const loadedExamples = hook.result.current.examples;
  hook.rerender({ associations: [structuredClone(association())] });
  expect(hook.result.current.examples).toBe(loadedExamples);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
  });
  expect(requests).toHaveLength(2);
  act(() => hook.result.current.matching.refresh());
  expect(hook.result.current.examples).toHaveLength(0);
  await waitFor(() => expect(requests).toHaveLength(4));
});

test("scope changes cancel old payloads, immediately remove old automatic evidence, and preserve custom cases", async () => {
  const reads: {
    signal: AbortSignal;
    resolve: (response: Response) => void;
  }[] = [];
  globalThis.fetch = mock(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("discover")) return discovery();
      return new Promise<Response>((resolve) =>
        reads.push({ signal: init!.signal!, resolve }),
      );
    },
  ) as unknown as typeof fetch;
  const hook = renderHook(
    ({ associations }) =>
      useMetricMatchingExamples(associations, [descriptor], true),
    { initialProps: { associations: [association()] } },
  );
  await waitFor(() => expect(reads).toHaveLength(1));
  act(() => hook.result.current.add([payload("custom")], "Pasted JSON"));
  hook.rerender({ associations: [association("billing")] });
  expect(reads[0]!.signal.aborted).toBeTrue();
  await waitFor(() => expect(reads).toHaveLength(2));
  await act(async () => {
    reads[1]!.resolve(payloadResponse(payload("billing")));
  });
  await waitFor(() =>
    expect(hook.result.current.matching.status).toBe("ready"),
  );
  await act(async () => {
    reads[0]!.resolve(payloadResponse());
  });
  expect(
    hook.result.current.examples.map(
      (example) => JSON.parse(example.json).appName,
    ),
  ).toEqual(["custom", "billing"]);
  hook.rerender({ associations: [newMetricAssociation(descriptor)] });
  expect(
    hook.result.current.examples.map(
      (example) => JSON.parse(example.json).appName,
    ),
  ).toEqual(["custom"]);
  hook.rerender({ associations: [association()] });
  await waitFor(() => expect(reads).toHaveLength(3));
  hook.unmount();
  expect(reads[2]!.signal.aborted).toBeTrue();
});

test("payload replacement is rechecked against the typed scope; errors never masquerade as an empty catalog", async () => {
  globalThis.fetch = mock(async (input: RequestInfo | URL) =>
    String(input).endsWith("discover")
      ? discovery()
      : payloadResponse(payload("billing")),
  ) as unknown as typeof fetch;
  const hook = renderHook(() =>
    useMetricMatchingExamples([association()], [descriptor], true),
  );
  await waitFor(() =>
    expect(hook.result.current.matching.status).toBe("error"),
  );
  expect(hook.result.current.examples).toHaveLength(0);
  expect(hook.result.current.matching.warnings.join(" ")).toContain(
    "no longer matches",
  );
});

test("sample permission is independent; revocation excludes retained data and custom JSON stays usable", async () => {
  const fetchMock = mock(async (input: RequestInfo | URL) =>
    String(input).endsWith("discover") ? discovery() : payloadResponse(),
  );
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const hook = renderHook(
    ({ allowed }) =>
      useMetricMatchingExamples([association()], [descriptor], allowed),
    { initialProps: { allowed: false } },
  );
  expect(hook.result.current.matching.status).toBe("unavailable");
  act(() => hook.result.current.add([payload("custom")], "Pasted JSON"));
  expect(fetchMock).toHaveBeenCalledTimes(0);
  hook.rerender({ allowed: true });
  await waitFor(() => expect(hook.result.current.examples).toHaveLength(2));
  hook.rerender({ allowed: false });
  expect(hook.result.current.examples).toHaveLength(1);
  expect(hook.result.current.examples[0]!.retained).toBeUndefined();
});

test("automatic examples are capped and shared fairly across descriptors; custom cases own the bounded space", async () => {
  const second = {
    ...descriptor,
    id: "00000000-0000-4000-8000-000000000002",
    name: "Second",
  };
  const reads: string[] = [];
  globalThis.fetch = mock(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("discover")) {
        const scope = JSON.parse(String(init!.body)).descriptorId;
        return discovery([
          sample("1", scope),
          sample("2", scope),
          sample("3", scope),
        ]);
      }
      reads.push(String(input));
      return payloadResponse(payload("checkout", String(input)));
    },
  ) as unknown as typeof fetch;
  const hook = renderHook(() =>
    useMetricMatchingExamples(
      [association(), { descriptorId: second.id }],
      [descriptor, second],
      true,
    ),
  );
  await waitFor(() => expect(hook.result.current.examples).toHaveLength(3));
  expect(reads).toHaveLength(3);
  expect(reads[0]).toContain(descriptor.id);
  expect(reads[1]).toContain(second.id);
  const custom = Array.from(
    { length: 20 },
    (_, i) => `{"case":${i},"data":"${"x".repeat(200_000)}"}`,
  );
  act(() => hook.result.current.add(custom, "Pasted JSON"));
  expect(hook.result.current.examples).toHaveLength(20);
  expect(
    hook.result.current.examples.every((example) => !example.retained),
  ).toBeTrue();
  expect(hook.result.current.matching.limited).toBeTrue();
  expect(() =>
    hook.result.current.add(['{"oneMore":true}'], "Pasted JSON"),
  ).toThrow("20 custom examples");
});
