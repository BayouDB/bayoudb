import { describe, expect, test } from "bun:test";

import { assertMetricUuid, queryDefinitionActivityUsing } from "./activity";

const connection = {
  url: "http://clickhouse.internal:8123",
  database: "bayou_test",
  username: "reader",
  password: "server-secret",
};

const metricId = "018f47a8-20cf-7af7-8f14-4fe57df0987a";

describe("definition collection activity", () => {
  test("uses a typed ClickHouse parameter and returns the narrow activity shape", async () => {
    let request: { url: URL; init?: RequestInit } | undefined;
    const fetcher = (async (input: URL | RequestInfo, init?: RequestInit) => {
      request = { url: new URL(String(input)), init };
      return new Response('{"row_count":"3","latest_bucket":"2027-01-15T08:00:00Z"}\n');
    });

    await expect(queryDefinitionActivityUsing(fetcher, connection, metricId, "default")).resolves.toEqual({
      hasRows: true,
      rowCount: 3,
      latestBucket: "2027-01-15T08:00:00Z",
    });
    expect(request?.url.searchParams.get("database")).toBe("bayou_test");
    expect(request?.url.searchParams.has("param_metric_id")).toBeFalse();
    const form = request?.init?.body as FormData;
    expect(form.get("database")).toBeNull();
    expect(form.get("param_metric_id")).toBe(metricId);
    expect(form.get("query")).toContain("metric_id = {metric_id:UUID}");
    expect(form.get("query")).not.toContain(metricId);
    expect(request?.init?.cache).toBe("no-store");
  });

  test("reports an empty metric without inventing a latest bucket", async () => {
    const fetcher = async () => new Response('{"row_count":"0","latest_bucket":null}\n');
    await expect(queryDefinitionActivityUsing(fetcher, connection, metricId, "default")).resolves.toEqual({
      hasRows: false,
      rowCount: 0,
      latestBucket: null,
    });
  });

  test("rejects malformed UUIDs before making a request", async () => {
    let called = false;
    const fetcher = async () => { called = true; return new Response(); };
    await expect(queryDefinitionActivityUsing(fetcher, connection, "x' OR 1=1 --", "default")).rejects.toThrow("Invalid metric UUID");
    expect(called).toBeFalse();
    expect(() => assertMetricUuid("00000000-0000-0000-0000-000000000000")).not.toThrow();
  });
});
