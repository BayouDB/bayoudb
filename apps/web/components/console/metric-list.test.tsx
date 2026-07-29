import { expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import type { Definition } from "@/components/console/api";

// The list is a routed client view; static rendering only needs the router to
// exist, not to navigate.
mock.module("next/navigation", () => ({ useRouter: () => ({ push: () => {}, refresh: () => {} }) }));

// Dynamic by necessity: `mock.module` is not hoisted, so a static import of
// the component would resolve the real `next/navigation` before the mock
// registers and fail on the missing app-router context.
const { MetricList } = await import("@/components/console/metric-list");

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
  const html = renderToStaticMarkup(<MetricList initialDefinitions={[definition]} canWrite={false} />);
  expect(html).toContain("eventName = login | logout");
  expect(html).toContain("By app");
  expect(html).toContain("every value");
});
