/** From apps/web: bun --env-file ../../.env ../grafana-datasource/scripts/analysis-live.mjs */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium, expect } from "../../web/node_modules/@playwright/test/index.mjs";
import { FullStackFixture } from "../../web/integration/full-stack-fixture.ts";
const root = path.resolve(import.meta.dirname, "../../..");
const origin = process.env.BAYOU_TEST_GRAFANA_URL ?? "http://127.0.0.1:3001";
const user = process.env.BAYOU_ADMIN_USERNAME ?? "admin", password = process.env.BAYOU_ADMIN_PASSWORD ?? "admin";
const uid = `analysis-${Date.now()}`;
const headers = { authorization: `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`, "content-type": "application/json" };
const api = async (url, body, method = "POST") => {
  const response = await fetch(`${origin}${url}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const result = await response.text(); if (!response.ok) throw new Error(`Grafana ${response.status}: ${result}`); return result ? JSON.parse(result) : null;
};
const fixture = await FullStackFixture.start();
let relay, browser, datasourceCreated = false, dashboardCreated = false;
const evidence = path.join(root, "target/benchmark-results/query-analysis");
const results = [], errors = [], failures = [];
try {
  const cookie = await fixture.login(), namespaceId = await fixture.defaultNamespaceId(cookie);
  const key = await fixture.mutate(cookie, "/api/control/query-keys", { name: "Analysis acceptance" });
  const descriptor = await fixture.mutate(cookie, "/api/control/descriptors", { name: "Analysis fixture", selectors: [{ path: "fixture", expected: { type: "boolean", value: true } }], timestampSource: { kind: "wallClock" } });
  const create = async (name, valueType) => (await fixture.mutate(cookie, "/api/control/definitions", { namespaceId, name, enabled: true, descriptors: [{ descriptorId: descriptor.value.descriptorId }], valueExpression: "value", filterExpression: null, valueType, rowSource: { kind: "event" }, granularitySeconds: 30, labels: [{ name: "region", path: "region", source: "event" }], timestampSource: { kind: "wallClock" } })).value;
  const numeric = await create("analysis_values", "numeric"), strings = await create("analysis_users", "string");
  await fixture.clickhouse(`INSERT INTO metrics_ingest (tenant_id,metric_id,bucket_ts,event_ts,granularity_s,label_hash,labels,value)
    SELECT 'default','${numeric.metricId}',toDateTime('2026-01-01 00:00:00','UTC')+toIntervalSecond(number*30),toDateTime('2026-01-01 00:00:00','UTC')+toIntervalSecond(number*30),30,1,map('region','us'),number+1 FROM numbers(4)`, fixture.clickhouseDatabase);
  await fixture.clickhouse(`INSERT INTO metrics_ingest_strings (tenant_id,metric_id,bucket_ts,granularity_s,label_hash,labels,value)
    SELECT 'default','${strings.metricId}',toDateTime('2026-01-01 00:00:00','UTC')+toIntervalSecond(number*30),30,1,map('region','us'),'customer-a' FROM numbers(4)`, fixture.clickhouseDatabase);
  relay = Bun.serve({ hostname: "0.0.0.0", port: 0, async fetch(request) { const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/query/v1")) return new Response(null, { status: 404 });
    return fetch(`${fixture.controlOrigin}${url.pathname}${url.search}`, { method: request.method, headers: request.headers, body: request.method === "GET" ? undefined : await request.arrayBuffer() });
  } });
  await api("/api/datasources", { uid, name: uid, type: "bayoudb-datasource", access: "proxy", jsonData: { apiUrl: `http://host.docker.internal:${relay.port}` }, secureJsonData: { queryKey: key.key } }); datasourceCreated = true;
  const datasource = { type: "bayoudb-datasource", uid };
  const input = (slot, set = false) => ({ slot, definitionId: set ? strings.definitionId : numeric.definitionId, version: 1, aggregation: { kind: set ? "approx_distinct" : "count" }, filters: [], groupBy: ["region"] });
  const target = operation => ({ refId: "A", namespaceId, sourceKind: "analysis", analysis: { operation, inputs: Array.from({ length: operation.kind === "trend" ? 1 : 2 }, (_, slot) => ({ ...input(slot, operation.kind === "set"), ...(operation.kind === "trend" || operation.kind === "correlation" ? { aggregation: { kind: "avg" } } : {}) })) } });
  const panels = [
    ["Trend", "timeseries", target({ kind: "trend", output: "line" })],
    ["Correlation", "stat", target({ kind: "correlation" })],
    ["SLO", "timeseries", target({ kind: "slo", output: "compliance", objective: .99 })],
    ["Set overlap", "stat", { ...target({ kind: "set", output: "jaccard", identityDomain: "customer_id" }), timeMode: "range" }],
    ["Top values", "stat", { refId: "A", namespaceId, sourceKind: "metric", definitionId: strings.definitionId, timeMode: "range", aggregations: [{ kind: "top_values", limit: 5, groupBy: ["region"] }] }],
  ].map(([title,type,query],index) => ({ id: index+1, title, type, datasource, gridPos: { x: index%2*12, y: Math.floor(index/2)*8, w:12,h:8 }, targets: [query] }));
  await api("/api/dashboards/db", { overwrite: true, dashboard: { id: null, uid, title: "Analysis acceptance", schemaVersion: 42, time: { from: "2026-01-01T00:00:00Z", to: "2026-01-01T00:02:00Z" }, panels } }); dashboardCreated = true;
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
  await page.route("**/public/plugins/bayoudb-datasource/module.js*", route => route.fulfill({ path: path.join(root,"apps/grafana-datasource/dist/module.js"), contentType: "application/javascript" }));
  page.on("pageerror", error => errors.push(error.message));
  page.on("response", async response => { if (!response.url().includes("/bayou/api/query/v1") || response.request().method() !== "POST") return;
    if (!response.ok()) failures.push(await response.text());
    else try { results.push({ request: response.request().postDataJSON(), body: await response.json() }); } catch {}
  });
  await page.goto(`${origin}/login`);
  expect(await page.evaluate(async ({user,password}) => (await fetch("/login", { method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify({user,password}) })).status, {user,password})).toBe(200);
  const url = `${origin}/d/${uid}/analysis-acceptance`;
  await page.goto(url);
  await expect.poll(() => new Set(results.map(r => r.request.operation?.kind ?? r.request.source?.aggregation?.kind)).size, { timeout: 30_000 }).toBe(5);
  for (const result of results) expect(result.body.series.length).toBeGreaterThan(0);
  await mkdir(evidence, { recursive: true }); await page.screenshot({ path: path.join(evidence,"dashboard.png"), fullPage:true });
  const choose = async (label,value) => { const field=page.getByLabel(label,{exact:true}); await field.click(); await field.fill(value); await field.press("Enter"); };
  await page.goto(`${url}?editPanel=1`);
  await expect(page.getByLabel("Analysis",{exact:true})).toBeVisible({ timeout:30_000 });
  await choose("Output","time to threshold");
  await page.getByLabel("Upper threshold",{exact:true}).fill("5");
  await expect.poll(() => results.some(r => r.request.operation?.threshold === 5 && Math.abs(r.body.series[0]?.points[0]?.value - 30) < .001), { timeout:30_000 }).toBe(true);
  await page.screenshot({ path:path.join(evidence,"trend-editor.png") });
  await page.getByRole("button",{name:"Save dashboard",exact:true}).click();
  await page.getByRole("dialog").getByRole("button",{name:/^Save(?: dashboard)?$/}).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.reload(); await expect(page.getByLabel("Upper threshold",{exact:true})).toHaveValue("5",{timeout:30_000});
  await page.goto(`${url}?editPanel=3`); await expect(page.getByLabel("Objective (0–1)",{exact:true})).toBeVisible({timeout:30_000});
  await choose("Output","burn rate");
  await expect.poll(() => results.some(r => r.request.operation?.output === "burn_rate" && r.body.series[0]?.points[0]?.value === 0), {timeout:30_000}).toBe(true);
  await page.screenshot({ path:path.join(evidence,"slo-editor.png") });
  await page.goto(`${url}?editPanel=4`); await expect(page.getByLabel("Shared identity domain",{exact:true})).toHaveValue("customer_id",{timeout:30_000});
  await page.screenshot({ path:path.join(evidence,"set-editor.png") });
  await page.goto(`${url}?editPanel=5`); await page.getByRole("button",{name:"Edit top_values",exact:true}).click(); await choose("Values","2");
  await expect.poll(() => results.some(r => r.request.source?.aggregation?.limit === 2 && r.body.series[0]?.points[0]?.estimate?.total === 4),{timeout:30_000}).toBe(true);
  await page.screenshot({path:path.join(evidence,"top-values-editor.png")});
  expect(errors).toEqual([]); expect(failures).toEqual([]);
  await writeFile(path.join(evidence,"result.json"),JSON.stringify({passed:true,checks:["five rendered modes","threshold automatic update","save and reload","SLO output","set identity","TopK limit and estimates"],errors,failures},null,2));
  console.log("Grafana analysis acceptance passed");
} catch(error) {
  if(browser){ const page=browser.contexts()[0]?.pages()[0]; if(page){await mkdir(evidence,{recursive:true});await page.screenshot({path:path.join(evidence,"failure.png")});console.error((await page.locator("body").innerText()).slice(-5000));} }
  throw error;
} finally {
  await browser?.close();
  if(dashboardCreated) await api(`/api/dashboards/uid/${uid}`,undefined,"DELETE");
  if(datasourceCreated) await api(`/api/datasources/uid/${uid}`,undefined,"DELETE");
  relay?.stop(true); await fixture.stop();
}
