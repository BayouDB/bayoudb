import { expect, test } from "bun:test";
import { EMPTY_COUNTERS, queryOverviewUsing } from "./overview";
const connection = { url: "http://localhost:8123", database: "test", username: "test", password: "test" };
const id = "00000000-0000-0000-0000-000000000001";

test("overview binds tenant and permitted metric IDs and merges aggregate states", async () => {
  const forms: FormData[] = [];
  const result = await queryOverviewUsing(async (_url, init) => {
    const form = init!.body as FormData; forms.push(form);
    return new Response(String(form.get("query")).includes("FROM ingest_summary")
      ? JSON.stringify({ metricId: id, ...EMPTY_COUNTERS, evaluated: "7", emitted: "10" })
      : JSON.stringify({ metricId: id, observations: "10", series: "2", lastSeen: "2026-10-02T12:00:00Z" }));
  }, connection, "tenant-secret", [id], false, "day", new Date("2026-10-02T12:00:30Z"));
  expect(result.traffic).toBeNull();
  expect(result.summaries.get(id)).toMatchObject({ evaluated: 7, emitted: 10, observations: 10, series: 2 });
  for (const form of forms) {
    expect(form.get("param_tenant")).toBe("tenant-secret");
    expect(form.get("param_ids")).toBe(`['${id}']`);
    expect(form.get("query")).toContain("tenant_id = {tenant:String}");
    expect(form.get("query")).toContain("max_rows_to_read");
    expect(form.get("query")).not.toContain("tenant-secret");
  }
  expect(forms[1]!.get("query")).toContain("uniqCombined64Merge(14)(series)");
});

test("empty storage differs from failed storage", async () => {
  const result = await queryOverviewUsing(async () => new Response(""), connection, "one", [id], true, "hour");
  expect(result.traffic?.received).toBe(0);
  expect(result.summaries.get(id)?.lastSeen).toBeNull();
  await expect(queryOverviewUsing(async () => new Response("", { status: 503 }), connection, "one", [id], true, "hour")).rejects.toThrow();
});

test("invalid IDs cannot enter SQL and inaccessible scope causes no analytical reads", async () => {
  let calls = 0;
  const fetcher = async () => { calls++; return new Response(""); };
  await expect(queryOverviewUsing(fetcher, connection, "one", ["' OR 1=1"], false, "hour")).rejects.toThrow();
  await queryOverviewUsing(fetcher, connection, "one", [], false, "day");
  expect(calls).toBe(0);
});

for (const [window, from] of [["hour", "2026-10-02T11:01:00.000Z"], ["day", "2026-10-01T12:01:00.000Z"]] as const) {
  test(`${window} overview binds the selected minute-aligned window to both rollups`, async () => {
    const forms: FormData[] = [];
    const result = await queryOverviewUsing(async (_url, init) => {
      forms.push(init!.body as FormData);
      return new Response("");
    }, connection, "tenant", [id], true, window, new Date("2026-10-02T12:00:30Z"));
    expect(result).toMatchObject({ window, from, to: "2026-10-02T12:01:00.000Z" });
    expect(forms).toHaveLength(2);
    for (const form of forms) {
      expect(form.get("param_start")).toBe(String(Date.parse(from) / 1000));
      expect(form.get("param_end")).toBe(String(Date.parse(result.to) / 1000));
    }
  });
}
