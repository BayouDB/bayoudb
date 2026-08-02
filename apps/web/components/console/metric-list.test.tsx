import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, screen, waitFor } from "@testing-library/react";

import type { Definition } from "@/components/console/api";

mock.module("next/navigation", () => ({ useRouter: () => ({ push: () => {}, refresh: () => {} }) }));

const { MetricList } = await import("@/components/console/metric-list");
const { renderWithClient } = await import("@/components/console/test-utils");

afterEach(cleanup);

const definition: Definition = {
  id: "00000000-0000-4000-8000-000000000001",
  name: "Login latency",
  description: null,
  enabled: true,
  revision: 1,
  metricId: "00000000-0000-4000-8000-0000000000ff",
  version: 1,
  valueExpression: "duration_ms",
  filterExpression: null,
  valueType: "numeric",
  granularitySeconds: 30,
  labels: [],
  timestampSource: "wall_clock",
  timestampPath: null,
  timestampEncoding: null,
  timestampFailurePolicy: null,
  descriptors: [
    {
      id: "00000000-0000-4000-8000-00000000000a",
      name: "By event name",
      enabled: true,
      keyBinding: [{ path: "eventName", values: [{ type: "string", value: "login" }, { type: "string", value: "logout" }] }],
    },
    { id: "00000000-0000-4000-8000-00000000000b", name: "By app", enabled: true },
  ],
  schedulingStatus: "scheduled",
};

test("the list separates a narrowed index from one that fires on every value", () => {
  renderWithClient(<MetricList initialDefinitions={[definition]} canWrite={false} />);
  expect(screen.getByText(/eventName = login \| logout/)).toBeTruthy();
  expect(screen.getByText("By app")).toBeTruthy();
  expect(screen.getByText(/every value/i)).toBeTruthy();
});

test("queries each collection activity once instead of polling the whole list", async () => {
  const originalFetch = globalThis.fetch;
  const fetchMock = mock(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/activity")) {
      return Response.json({ metricId: definition.metricId, hasRows: false, rowCount: 0, latestBucket: null });
    }
    return Response.json({ definitions: [definition] });
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  try {
    renderWithClient(<MetricList initialDefinitions={[definition]} canWrite={false} />);
    await waitFor(() => {
      expect(fetchMock.mock.calls.filter(([input]) => String(input).includes("/activity"))).toHaveLength(1);
    });
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 1_100);
    await promise;
    expect(fetchMock.mock.calls.filter(([input]) => String(input).includes("/activity"))).toHaveLength(1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});