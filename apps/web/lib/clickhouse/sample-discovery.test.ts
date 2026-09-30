import { expect, test } from "bun:test";
import { discoverSamplesQueryUsing, parseDiscoveryRequest } from "./sample-discovery";
const connection = {url:"http://clickhouse.internal:8123", database:"test", username:"reader", password:"secret"};
const scopeId = "00000000-0000-4000-8000-000000000001";
const access = { descriptorIds: [scopeId], unmatchedId:null };
const request = {mode:"groups" as const, paths:["appName","eventName"],search:"",groupBy:"appName",limit:1};
function capture(body = "") {
  const forms: FormData[] = [];
  const fetcher = async (_input: RequestInfo | URL, init?: RequestInit) => {forms.push(init!.body as FormData);return new Response(body);};
  return {forms,fetcher};
}
test("discovery parameterizes all caller data and resolves latest rows before content filters and limits", async () => {
  const {forms,fetcher} = capture();
  await discoverSamplesQueryUsing(fetcher,connection,access,{...request,search:"' OR 1=1 --"}, "default");
  const form = forms[0]!; const sql = String(form.get("query"));
  expect(sql).not.toContain(scopeId); expect(sql).not.toContain("appName"); expect(sql).not.toContain("' OR 1=1 --");
  expect(form.get("param_search")).toBe("' OR 1=1 --");
  expect(sql.indexOf("GROUP BY sample_scope_kind")).toBeLessThan(sql.indexOf("positionCaseInsensitiveUTF8"));
  expect(sql.indexOf("positionCaseInsensitiveUTF8")).toBeLessThan(sql.indexOf("LIMIT"));
  expect(sql).toContain("sample_scope_id IN {descriptors:Array(UUID)}");
  expect(sql).toContain("max_rows_to_read = 100000"); expect(sql).toContain("max_bytes_to_read = 536870912");
  expect(sql).not.toContain("FINAL"); expect(sql).toContain("argMax(payload, tuple(sampled_at, sample_id))");
});
test("group pages use an opaque continuation and keep the extra row out of results", async () => {
  const first = capture('{"group_value":"\\"mobile\\"","entries":"4900"}\n{"group_value":"\\"web\\"","entries":"100"}');
  const page = await discoverSamplesQueryUsing(first.fetcher,connection,access,request, "default");
  expect(page.groups).toEqual([{value:'"mobile"',entries:4900}]); expect(page.nextCursor).toBeTruthy();
  const next = capture();
  await discoverSamplesQueryUsing(next.fetcher,connection,access,{...request,cursor:page.nextCursor!}, "default");
  expect(next.forms[0]?.get("param_after_group")).toBe('"mobile"');
});
test("example pages preserve UInt128 values and do not return payloads", async () => {
  const max = "340282366920938463463374607431768211455";
  const first = capture([max,"1"].map(keyHash=>JSON.stringify({kind:"descriptor",scopeId,keyHash,fields:["appName"],values:{appName:'"web"'},lastSeenAt:"2026-09-05T00:00:00Z",payloadBytes:123})).join("\n"));
  const page = await discoverSamplesQueryUsing(first.fetcher,connection,access,{...request,mode:"examples",groupValue:'"web"'}, "default");
  expect(page.examples[0]?.keyHash).toBe(max); expect(page.examples[0]).not.toHaveProperty("payload");
  const next = capture(); await discoverSamplesQueryUsing(next.fetcher,connection,access,{...request,mode:"examples",cursor:page.nextCursor!}, "default");
  expect(next.forms[0]?.get("param_after_hash")).toBe(max);
});
test("invalid paths, excessive inputs and forged cursors fail before a storage read", async () => {
  const {forms,fetcher} = capture();
  for (const patch of [{paths:["items[0]"]},{paths:Array(17).fill("field")},{search:"x".repeat(161)},{limit:51},{cursor:"broken"},{mode:"examples",cursor:Buffer.from(JSON.stringify({mode:"examples",kind:"descriptor",scopeId,keyHash:"340282366920938463463374607431768211456"})).toString("base64url")}]) {
    await expect(discoverSamplesQueryUsing(fetcher,connection,access,{...request,...patch} as typeof request, "default")).rejects.toThrow("Request validation failed");
  }
  expect(forms).toHaveLength(0);
  expect(parseDiscoveryRequest({...request,paths:["$.appName"," appName "]}).paths).toEqual(["appName"]);
  expect(await discoverSamplesQueryUsing(fetcher,connection,{descriptorIds:[],unmatchedId:null},request, "default")).toEqual({groups:[],examples:[],nextCursor:null});
  expect(forms).toHaveLength(0);
});
