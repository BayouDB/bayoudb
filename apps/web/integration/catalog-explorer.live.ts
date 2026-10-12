import { afterAll, beforeAll, expect, test } from "bun:test";
import storageSchema from "../lib/storage/schema.json";
import { queryCatalogExplorerUsing } from "../lib/clickhouse/catalog-explorer";
import type { CatalogExplorerRequest } from "../lib/catalog/explorer-contract";
const connection = { url: process.env.BAYOU_TEST_CLICKHOUSE_URL ?? "http://127.0.0.1:8123", database: `bayou_test_catalog_${process.pid}_${Date.now()}`, username: process.env.BAYOU_TEST_CLICKHOUSE_USER ?? "bayoudb", password: process.env.BAYOU_TEST_CLICKHOUSE_PASSWORD ?? "bayoudb_dev_password" };
const descriptors = Array.from({ length: 100 }, (_, n) => ({ id: `00000000-0000-4000-8000-${String(n + 1).padStart(12, "0")}`, name: `Source ${n + 1}` }));
const unmatchedId = "00000000-0000-4000-9000-000000000001";
const access = { descriptors, unmatchedId };
async function sql(query: string, database = connection.database) {
  const url = new URL(connection.url); url.searchParams.set("database", database);
  const response = await fetch(url, { method: "POST", headers: { "X-ClickHouse-User": connection.username, "X-ClickHouse-Key": connection.password }, body: query });
  const text = await response.text(); if (!response.ok) throw new Error(text); return text;
}
const query = (patch: Partial<CatalogExplorerRequest> = {}) => queryCatalogExplorerUsing(fetch, connection, access, { scope: "all", search: "", ...patch }, "default");
beforeAll(async () => {
  await sql(`CREATE DATABASE ${connection.database}`, "default");
  await sql(storageSchema.objects.find(object => object.name === "event_key_samples")!.sql);
  await sql(`INSERT INTO event_key_samples SELECT 'default', 'descriptor', toUUID(concat('00000000-0000-4000-8000-', leftPad(toString(intDiv(number, 500) + 1), 12, '0'))), toUInt128(number + 1), map('eventName', concat('"event.', leftPad(toString(number), 5, '0'), '"'), 'appName', '"web"'), now64(3), generateUUIDv4(), '{"largePayloadNotNeededForBrowsing":true}', now64(3) + INTERVAL 1 DAY FROM numbers(50000)`);
  await sql(`INSERT INTO event_key_samples VALUES
    ('other-tenant','descriptor','${descriptors[0]!.id}',90000,map('eventName','"private-tenant"'),now64(3),generateUUIDv4(),'{}',now64(3)+INTERVAL 1 DAY),
    ('default','descriptor','00000000-0000-4000-9000-000000000099',90001,map('eventName','"private-scope"'),now64(3),generateUUIDv4(),'{}',now64(3)+INTERVAL 1 DAY),
    ('default','unmatched','${unmatchedId}',90002,map('unknown','string','count','number'),now64(3),generateUUIDv4(),'{}',now64(3)+INTERVAL 1 DAY)`);
}, 30000);
afterAll(async () => { await sql(`DROP DATABASE IF EXISTS ${connection.database}`, "default"); });

test("search reaches the end of a 50,000-entry catalog without returning payloads", async () => {
  const start = performance.now();
  const result = await query({ search: "event.49999" });
  expect(result.entries).toHaveLength(1);
  expect(result.entries[0]).toMatchObject({ keyHash: "50000", sourceName: "Source 100", keys: [{ path: "appName", value: '"web"' }, { path: "eventName", value: '"event.49999"' }] });
  expect(result.entries[0]).not.toHaveProperty("payload");
  expect(result.nextCursor).toBeNull();
  console.info(`Catalog search across 50,000 retained identities: ${Math.round(performance.now() - start)} ms`);
});

test("server pages remain bounded and cursors traverse rows without duplicates", async () => {
  const first = await query();
  const next = await query({ cursor: first.nextCursor! });
  expect(first.entries).toHaveLength(50); expect(next.entries).toHaveLength(50);
  expect(first.entries[0]?.keyHash).toBe("1"); expect(next.entries[0]?.keyHash).toBe("51");
  expect(new Set([...first.entries, ...next.entries].map(row => row.keyHash)).size).toBe(100);
  expect((await query({ search: "Source 100" })).entries.every(row => row.scopeId === descriptors[99]!.id)).toBeTrue();
});

test("unauthorized scopes and other tenants stay out; unmatched fields are searchable", async () => {
  expect((await query({ search: "private-" })).entries).toEqual([]);
  const result = await query({ search: "unknown" });
  expect(result.entries).toHaveLength(1); expect(result.entries[0]?.kind).toBe("unmatched");
});

test("search and expiry apply after latest version resolution, including same-time ties", async () => {
  const id = descriptors[0]!.id;
  await sql(`INSERT INTO event_key_samples VALUES
    ('default','descriptor','${id}',70000,map('eventName','"outdated"'),now64(3),toUUID('00000000-0000-0000-0000-000000000001'),'{}',now64(3)+INTERVAL 1 DAY),
    ('default','descriptor','${id}',70000,map('eventName','"replacement"'),now64(3),toUUID('00000000-0000-0000-0000-000000000002'),'{}',now64(3)+INTERVAL 1 DAY),
    ('default','descriptor','${id}',70001,map('eventName','"expired-latest"'),now64(3)-INTERVAL 1 SECOND,generateUUIDv4(),'{}',now64(3)+INTERVAL 1 DAY),
    ('default','descriptor','${id}',70001,map('eventName','"expired-latest"'),now64(3),generateUUIDv4(),'{}',now64(3)-INTERVAL 1 SECOND)`);
  expect((await query({ search: "outdated" })).entries).toEqual([]);
  expect((await query({ search: "expired-latest" })).entries).toEqual([]);
  expect((await query({ search: "replacement" })).entries[0]?.keyHash).toBe("70000");
});

test("oversized identity values have bounded previews and remain searchable", async () => {
  await sql(`INSERT INTO event_key_samples SELECT 'default','descriptor',toUUID('${descriptors[0]!.id}'),toUInt128(80000),map('identity',concat('"',repeat('x',10000),'needle"')),now64(3),generateUUIDv4(),'{}',now64(3)+INTERVAL 1 DAY`);
  const result = await query({ search: "needle" });
  expect(result.entries[0]?.keys[0]?.value.length).toBe(257);
  expect(JSON.stringify(result).length).toBeLessThan(1024);
});

test("malformed cursors are rejected before storage access", async () => {
  let fetched = false;
  await expect(queryCatalogExplorerUsing(async () => { fetched = true; return new Response(); }, connection, access, { scope: "all", search: "", cursor: Buffer.from(JSON.stringify({ kind: "descriptor", scopeId: descriptors[0]!.id, keyHash: "9".repeat(39) })).toString("base64url") }, "default")).rejects.toThrow("Request validation failed");
  expect(fetched).toBeFalse();
});
