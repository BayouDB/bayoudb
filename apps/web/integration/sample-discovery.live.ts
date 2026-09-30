import storageSchema from "../lib/storage/schema.json";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { discoverSamplesQueryUsing } from "../lib/clickhouse/sample-discovery";
import type { SampleDiscoveryRequest } from "../lib/catalog/discovery-contract";

const connection = {
  url: process.env.BAYOU_TEST_CLICKHOUSE_URL ?? "http://127.0.0.1:8123",
  database: `bayou_discovery_test_${process.pid}_${Date.now()}`,
  username: process.env.BAYOU_TEST_CLICKHOUSE_USER ?? "bayoudb",
  password: process.env.BAYOU_TEST_CLICKHOUSE_PASSWORD ?? "bayoudb_dev_password",
};
const descriptorId = "00000000-0000-4000-8000-000000000001";
const unmatchedId = "00000000-0000-4000-8000-000000000002";
const unauthorizedId = "00000000-0000-4000-8000-000000000003";
const access = {descriptorIds:[descriptorId],unmatchedId};
async function sql(query: string, database = connection.database) {
  const url=new URL(connection.url); url.searchParams.set("database",database);
  const response=await fetch(url,{method:"POST",headers:{"X-ClickHouse-User":connection.username,"X-ClickHouse-Key":connection.password},body:query});
  const text=await response.text(); if(!response.ok) throw new Error(text); return text;
}
const query = (patch: Partial<SampleDiscoveryRequest> = {}) => discoverSamplesQueryUsing(fetch,connection,access,{mode:"groups",paths:["appName","eventName"],search:"",groupBy:"appName",...patch}, "default");
beforeAll(async()=>{
  await sql(`CREATE DATABASE ${connection.database}`,"default");
  await sql(storageSchema.objects.find((object) => object.name === "event_key_samples")!.sql);
  const schema=await sql("SHOW CREATE TABLE event_key_samples");
  expect(schema).toContain("ReplacingMergeTree(sampled_at)");
  expect(schema).toContain("ORDER BY (tenant_id, sample_scope_kind, sample_scope_id, key_hash)");
  // An empty fresh table is pruned to ReadNothing before loading fixtures.
  expect(await sql(`EXPLAIN indexes = 1 SELECT key_hash FROM event_key_samples WHERE sample_scope_kind='descriptor' AND sample_scope_id='${descriptorId}' LIMIT 20`)).toContain("ReadNothing");
  await sql(`INSERT INTO event_key_samples SELECT 'default', 'descriptor', toUUID('${descriptorId}'), toUInt128(number + 1), map(), now64(3), generateUUIDv4(), concat('{"appName":"', if(number % 2=0,'web','mobile'), '","eventName":"event.',toString(number),'","varying',toString(number),'":true}'), now64(3)+INTERVAL 1 DAY FROM numbers(5000)`);
  expect(await sql(`EXPLAIN indexes = 1 SELECT key_hash FROM event_key_samples WHERE sample_scope_kind='descriptor' AND sample_scope_id='${descriptorId}' LIMIT 20`)).toContain("ReadFromMergeTree");
  const base=Date.now();
  const rows=[
    {kind:"descriptor",scopeId:descriptorId,key:"6001",offset:-1000,payload:{appName:"stale",eventName:"old-only"}},
    {kind:"descriptor",scopeId:descriptorId,key:"6001",offset:0,payload:{other:"replaced"}},
    {kind:"unmatched",scopeId:unmatchedId,key:"7001",offset:0,payload:{appName:"web",eventName:"unmatched.one",nested:{id:null}}},
    {kind:"descriptor",scopeId:unauthorizedId,key:"8001",offset:0,payload:{appName:"secret",eventName:"secret"}},
  ].map(row=>JSON.stringify({tenant_id:"default",sample_scope_kind:row.kind,sample_scope_id:row.scopeId,key_hash:row.key,key_values:{},sampled_at:new Date(base+row.offset).toISOString().replace("T"," ").replace("Z",""),sample_id:crypto.randomUUID(),payload:JSON.stringify(row.payload),expires_at:new Date(base+86400000).toISOString().replace("T"," ").replace("Z","")}));
  await sql(`INSERT INTO event_key_samples FORMAT JSONEachRow\n${rows.join("\n")}`);
},30000);
afterAll(async()=>{await sql(`DROP DATABASE IF EXISTS ${connection.database}`,"default");});

test("5,000 different payload shapes collapse into shared-field groups across authorized scopes",async()=>{
  const page=await query();
  expect(page.groups).toEqual([{value:'"mobile"',entries:2500},{value:'"web"',entries:2501}]);
  expect(page.nextCursor).toBeNull();
});
test("search finds a retained event beyond the first page, before pagination",async()=>{
  const page=await query({mode:"examples",search:'event.4999"'});
  expect(page.examples).toHaveLength(1);
  expect(page.examples[0]?.keyHash).toBe("5000");
  expect(page.examples[0]?.values.eventName).toBe('"event.4999"');
  expect(page.examples[0]).not.toHaveProperty("payload");
});
test("group and example cursors do not repeat entries, including across kinds",async()=>{
  const first=await query({limit:1});
  const second=await query({limit:1,cursor:first.nextCursor!});
  expect(second.groups).toEqual([{value:'"web"',entries:2501}]); expect(second.nextCursor).toBeNull();
  const examples=await query({mode:"examples",groupValue:'"web"',limit:2});
  expect(examples.examples.map(row=>row.keyHash)).toEqual(["1","3"]);
  const next=await query({mode:"examples",groupValue:'"web"',limit:2,cursor:examples.nextCursor!});
  expect(next.examples.map(row=>row.keyHash)).toEqual(["5","7"]);
});
test("old matching payloads never reappear and nested null remains a discoverable scalar",async()=>{
  expect((await query({search:"old-only"})).groups).toEqual([]);
  expect((await query({paths:["nested.id"],groupBy:"nested.id"})).groups).toEqual([{value:"null",entries:1}]);
  expect((await query({paths:["nested.id"],groupBy:""})).groups[0]?.value).toBe('["appName","eventName","nested"]');
});


test("long grouping values keep bounded labels and remain independently addressable", async () => {
  const prefix = "x".repeat(5000);
  const rows = ["a", "b"].map((suffix, index) => JSON.stringify({tenant_id:"default",sample_scope_kind:"descriptor",sample_scope_id:descriptorId,key_hash:String(9001+index),key_values:{},sampled_at:new Date().toISOString().replace("T"," ").replace("Z",""),sample_id:crypto.randomUUID(),payload:JSON.stringify({appName:prefix+suffix,eventName:"large-group"}),expires_at:new Date(Date.now()+86400000).toISOString().replace("T"," ").replace("Z","")}));
  await sql(`INSERT INTO event_key_samples FORMAT JSONEachRow\n${rows.join("\n")}`);
  const first = await query({search:"large-group",limit:1});
  expect(first.groups[0]?.value.length).toBeLessThan(100);
  expect(first.groups[0]?.label?.length).toBeLessThan(300);
  const second = await query({search:"large-group",limit:1,cursor:first.nextCursor!});
  expect(second.groups[0]?.value).not.toBe(first.groups[0]?.value);
  const examples = await query({mode:"examples",search:"large-group",groupValue:second.groups[0]!.value});
  expect(examples.examples).toHaveLength(1);
});

test("descriptor key discovery searches beyond 200 values and applies typed sibling filters after latest state", async () => {
  // The production catalog stores canonical, typed keys independently of raw
  // JSON formatting. Search and selection must use those same key values.
  await sql(`INSERT INTO event_key_samples SELECT 'default', 'descriptor', toUUID('${descriptorId}'), toUInt128(number + 20000), map('appName', if(number % 2 = 0, '1', '"1"'), 'eventName', concat('"typed.', toString(number), '"')), now64(3), generateUUIDv4(), concat('{"appName":', if(number % 2 = 0, '1.0', '"1"'), ',"eventName":"typed.',toString(number),'"}'), now64(3)+INTERVAL 1 DAY FROM numbers(300)`);
  const scopedAccess = { descriptorIds: [descriptorId], unmatchedId: null };
  const scoped = (patch: Partial<SampleDiscoveryRequest>) => discoverSamplesQueryUsing(fetch, connection, scopedAccess, { mode: "groups", paths: [], groupBy: "eventName", searchIn: "group", descriptorId, search: "typed.", ...patch }, "default");
  expect((await scoped({ search: "typed.299", keyFilters: [{ path: "appName", values: ['"1"'] }] })).groups).toEqual([{ value: '"typed.299"', entries: 1 }]);
  expect((await scoped({ search: "typed.299", keyFilters: [{ path: "appName", values: ['1'] }] })).groups).toEqual([]);
  const first = await scoped({ limit: 20, keyFilters: [{ path: "appName", values: ['1'] }] });
  const next = await scoped({ limit: 20, cursor: first.nextCursor!, keyFilters: [{ path: "appName", values: ['1'] }] });
  expect(next.groups).toHaveLength(20);
  expect(next.groups.some(group => first.groups.some(previous => previous.value === group.value))).toBeFalse();
  await sql(`INSERT INTO event_key_samples VALUES ('default','descriptor','${descriptorId}',20299,map('appName','1','eventName','"replaced"'),now64(3)+INTERVAL 1 SECOND,generateUUIDv4(),'{"appName":1,"eventName":"replaced"}',now64(3)+INTERVAL 1 DAY)`);
  expect((await scoped({ search: "typed.299" })).groups).toEqual([]);
});
