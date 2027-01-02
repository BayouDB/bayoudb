/** From apps/web: bun --env-file ../../.env ../grafana-datasource/scripts/game-demo-live.mjs */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium, expect } from "../../web/node_modules/@playwright/test/index.mjs";
import { FullStackFixture } from "../../web/integration/full-stack-fixture.ts";
import { control, ensureDemoCatalog, ensureIngestionKey, seedDemoHistory, verifyDemoCatalog, waitForDemoSnapshot, postDemoTick } from "../../../scripts/demo.mjs";
import { buildDemoDashboards } from "../../../scripts/demo-dashboards.mjs";
import { TICK_MS, PLAYER_DAY_MS, REGIONS, PLATFORMS, gameEvents, metricDraft } from "../../../scripts/demo-game.mjs";
import { buildApiRequest, buildDerivedApiRequest, targetAggregations } from "../src/contract.ts";
import { buildEquationApiRequest } from "../src/equation.ts";
import { buildAnalysisApiRequest } from "../src/analysis.ts";
import { BayouTemplating } from "../src/templating.ts";
import { templateService } from "../tests/template-service.ts";

const root = path.resolve(import.meta.dirname, "../../..");
const evidence = path.join(root, "target/benchmark-results/game-demo");
const grafanaOrigin = process.env.BAYOU_TEST_GRAFANA_URL ?? "http://127.0.0.1:3001";
const user = process.env.BAYOU_ADMIN_USERNAME ?? "admin", password = process.env.BAYOU_ADMIN_PASSWORD ?? "admin";
const auth = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
const grafana = (url, init = {}) => fetch(`${grafanaOrigin}${url}`, { ...init, headers: { authorization: auth, "content-type": "application/json", ...init.headers } });
const uid = `game-demo-${Date.now()}`;
const dashboardIds = [];
let browser, relay, createdDatasource = false;
console.log("Starting isolated game-demo acceptance");
const fixture = await FullStackFixture.start();
try {
  process.env.BAYOU_CONTROL_PLANE_URL = fixture.controlOrigin;
  process.env.BAYOU_PUBLIC_URL = fixture.controlOrigin;
  process.env.BAYOU_INGEST_ENDPOINT = fixture.ingestEndpoint;
  process.env.BAYOU_ENGINE_ADDR = new URL(fixture.engineOrigin).host;
  const cookie = await fixture.login();
  const namespaceId = await fixture.defaultNamespaceId(cookie);
  const catalog = await ensureDemoCatalog(cookie, namespaceId);
  const key = await ensureIngestionKey(cookie, {});
  const queryKey = await fixture.mutate(cookie, "/api/control/query-keys", { name: "Game acceptance" });
  const now = Math.floor(Date.now() / 30_000) * 30_000;
  // One hour covers a complete regional activity cycle and three incidents.
  // Full-day batching itself is covered by scripts/demo.test.mjs.
  const historyMillis = 3_600_000;
  const state = { history: { next: now - historyMillis, end: now, complete: false } };
  const count = await seedDemoHistory(key.apiKey, state, async () => {}, 1, now);
  assert(count > 50_000);
  assert.deepEqual(await ensureDemoCatalog(cookie, namespaceId), catalog, "reseeding must preserve source/version identities");
  assert.equal(await seedDemoHistory(key.apiKey, state, async () => {}, 1, now), 0, "acknowledged history must not replay");
  await verifyDemoCatalog(namespaceId, catalog, queryKey.key, now);
  const from = new Date(now - historyMillis), to = new Date(now);
  const query = async (body, endpoint = "") => {
    const response = await fetch(`${fixture.controlOrigin}/api/query/v1${endpoint ? `/${endpoint}` : ""}`, { method: "POST", headers: { authorization: `Bearer ${queryKey.key}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    assert(result.series.length > 0, "panel must have series");
    assert(result.series.every(series => series.points.length && series.points.every(point => Number.isFinite(point.value))), "panel must have finite points");
    return result;
  };
  const dashboards = buildDemoDashboards(namespaceId, catalog, uid);
  let requestsChecked = 0;
  for (const selection of [
    { region: REGIONS, platform: PLATFORMS, split: "region", granularity: "1m" },
    { region: ["eu-west"], platform: ["mobile"], split: "platform", granularity: "5m" },
  ]) {
    const template = new BayouTemplating(templateService({ namespace: namespaceId, ...selection }));
    for (const dashboard of dashboards) for (const panel of dashboard.panels) for (const raw of panel.targets ?? []) {
      const target = template.query(raw);
      const requests = target.sourceKind === "inline_equation" ? [buildEquationApiRequest(target, from, to)]
        : target.sourceKind === "analysis" ? [buildAnalysisApiRequest(target, from, to)]
        : target.sourceKind === "derived_metric" ? [buildDerivedApiRequest(target, from, to)]
          : targetAggregations(target).map(aggregation => buildApiRequest(target, aggregation, from, to));
      for (const body of requests) { await query(body, target.sourceKind === "analysis" ? "analysis" : target.sourceKind === "inline_equation" ? "equation" : ""); requestsChecked++; }
    }
  }
  // Use the original stream as the oracle, including windows crossing UTC
  // midnight where member turnover can exceed a single day's roster size.
  let sessions = 0, results = 0, crashFree = 0;
  const offers = {};
  const activeByRegion = Object.fromEntries(REGIONS.map(region => [region, new Set()]));
  const activeByPlatform = Object.fromEntries(PLATFORMS.map(platform => [platform, new Set()]));
  const payersByRegion = Object.fromEntries(REGIONS.map(region => [region, new Set()]));
  const activePlayers = new Set();
  for (let at = from.getTime(); at < now; at += TICK_MS) for (const event of gameEvents(at)) {
    if (event.eventName === "session_ended") {
      sessions++; if (!event.session.crashed) crashFree++;
      activePlayers.add(event.player.id);
      activeByRegion[event.region].add(event.player.id);
      activeByPlatform[event.platform].add(event.player.id);
    }
    if (event.eventName === "purchase_attempted" && event.commerce.status === "completed") {
      offers[event.commerce.offer] = (offers[event.commerce.offer] ?? 0) + 1;
      payersByRegion[event.region].add(event.player.id);
    }
    results += event.results?.length ?? 0;
  }
  // Reproduce the Active players regression: keep Region=All and vary Platform.
  const populationCounts = {};
  const activeTarget = dashboards[0].panels.find(panel => panel.title === "Active players").targets[0];
  const readPopulation = async (region, platform, expected) => {
    const template = new BayouTemplating(templateService({ namespace: namespaceId, region, platform }));
    const target = template.query(activeTarget);
    const response = await query(buildApiRequest(target, targetAggregations(target)[0], from, to));
    assert.equal(response.series.length, 1);
    assert.equal(response.series[0].points.length, 1);
    const value = response.series[0].points[0].value;
    assert(Math.abs(value - expected) < expected * 0.05, `${region}/${platform}: expected approximately ${expected} active players, got ${value}`);
    return value;
  };
  for (const [platform, expected] of Object.entries({ all: activePlayers, ...activeByPlatform }).map(([platform, players]) => [platform, players.size])) {
    populationCounts[platform] = await readPopulation(REGIONS, platform === "all" ? PLATFORMS : [platform], expected);
  }
  assert(populationCounts.all > populationCounts.mobile && populationCounts.mobile > populationCounts.pc && populationCounts.pc > populationCounts.console);
  const regionalPopulationCounts = {};
  for (const [region, expected] of Object.entries(activeByRegion).map(([region, players]) => [region, players.size])) {
    regionalPopulationCounts[region] = await readPopulation([region], PLATFORMS, expected);
  }
  const concurrencyTarget = new BayouTemplating(templateService({ namespace: namespaceId, region: REGIONS, platform: PLATFORMS, granularity: "1m" }))
    .query(dashboards[2].panels.find(panel => panel.title === "Concurrent players by shard").targets[0]);
  const concurrency = await query(buildApiRequest(concurrencyTarget, targetAggregations(concurrencyTarget)[0], from, to));
  assert.equal(concurrency.series.length, 9);
  for (const series of concurrency.series) {
    const values = series.points.map(point => point.value);
    assert(Math.max(...values) > Math.min(...values) * 1.5, "every shard must show daily activity variation");
  }
  assert.equal(new Set(concurrency.series.map(series => JSON.stringify(series.points))).size, 9, "shards must not share identical concurrency curves");
  const all = new BayouTemplating(templateService({ namespace: namespaceId, region: REGIONS, platform: PLATFORMS, granularity: "1m" }));
  const readPanel = async (dashboard, id) => {
    const target = all.query(dashboards[dashboard].panels.find(panel => panel.id === id).targets[0]);
    return target.sourceKind === "analysis" ? query(buildAnalysisApiRequest(target, from, to), "analysis")
      : query(buildApiRequest(target, targetAggregations(target)[0], from, to));
  };
  const topOffers = await readPanel(1, 20);
  for (const series of topOffers.series) assert.equal(series.points[0].value, offers[series.measurement.value]);
  assert.equal(topOffers.series.length, Object.keys(offers).length);
  const nonPayers = await readPanel(0, 20), payers = await readPanel(0, 21);
  for (const [region, population] of Object.entries(activeByRegion).map(([region, players]) => [region, players.size])) {
    const value = response => response.series.find(series => series.labels.region === region).points[0].value;
    assert(Math.abs(value(nonPayers) - (population - payersByRegion[region].size)) < population * .02);
    assert(Math.abs(value(payers) - payersByRegion[region].size) < population * .02);
  }
  assert(Math.abs((await readPanel(2, 20)).series[0].points[0].value - crashFree / sessions) < 1e-9);
  assert(Math.abs((await readPanel(2, 21)).series[0].points[0].value - (1 - crashFree / sessions) / .05) < 1e-9);
  const incidentBurn = (await readPanel(2, 23)).series.find(series => series.labels.region === "eu-west" && series.labels.platform === "mobile");
  assert(incidentBurn.points.some(point => point.value > 2), "incident must visibly consume the crash budget");
  for (const [name, expected] of [["session_minutes", sessions], ["hero_damage", results]]) {
    const response = await query({ namespaceId, source: { kind: "metric", definitionId: catalog.metrics[name].id, version: { mode: "current" }, aggregation: { kind: "count" } },
      from: from.toISOString(), to: to.toISOString(), timeMode: "range", groupBy: [], filters: [], seriesLimit: 1000, pointLimit: 50_000 });
    assert.equal(response.series[0].points[0].value, expected);
  }
  console.log(`All ${requestsChecked} generated panel requests passed, including filtered 5m rollups, audience sets, offer counts, and SLO outcomes`);
  // Compare identical hour windows several real days apart through the actual
  // ingestion and analysis paths. The generator's exact sets are the oracle.
  const retention = {};
  for (const day of [1, 3, 7]) {
    const previousEnd = now - day * PLAYER_DAY_MS;
    await seedDemoHistory(key.apiKey, { history: { next: previousEnd - historyMillis, end: previousEnd, complete: false } }, async () => {}, 1, previousEnd);
    const previous = new Set();
    for (let at = previousEnd - historyMillis; at < previousEnd; at += TICK_MS) {
      for (const event of gameEvents(at)) if (event.eventName === "session_ended") previous.add(event.player.id);
    }
    const shared = [...previous].filter(id => activePlayers.has(id)).length;
    const target = { refId: "A", namespaceId, sourceKind: "analysis", timeMode: "range", analysis: {
      operation: { kind: "set", output: "intersection_ratio" },
      inputs: [0, 1].map(slot => ({ slot, definitionId: catalog.metrics.active_players.id, version: catalog.metrics.active_players.version,
        aggregation: { kind: "approx_distinct" }, groupBy: [], filters: [], offsetSeconds: slot * day * 86400 })),
    } };
    const request = buildAnalysisApiRequest(target, from, to);
    const ratio = await query(request, "analysis");
    const intersection = await query({ ...request, operation: { kind: "set", output: "intersection" } }, "analysis");
    assert.equal(ratio.unit, "percentunit");
    assert.equal(ratio.series.length, 1);
    assert.equal(ratio.series[0].points.length, 1);
    const actual = ratio.series[0].points[0].value;
    assert(Math.abs(actual - shared / previous.size) < .02);
    assert(Math.abs(intersection.series[0].points[0].value - shared) < previous.size * .02);
    assert(actual > .05 && actual < .85, `D${day} must show meaningful partial overlap`);
    retention[`D${day}`] = { expected: shared / previous.size, actual, returning: shared, reference: previous.size };
  }
  console.log(`Synthetic return rates: ${JSON.stringify(retention)}`);
  relay = Bun.serve({ hostname: "0.0.0.0", port: 0, async fetch(request) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/query/v1")) return new Response(null, { status: 404 });
    return fetch(`${fixture.controlOrigin}${url.pathname}${url.search}`, { method: request.method, headers: request.headers, body: request.method === "GET" ? undefined : await request.arrayBuffer() });
  } });
  const created = await grafana("/api/datasources", { method: "POST", body: JSON.stringify({ uid, name: uid, type: "bayoudb-datasource", access: "proxy", jsonData: { apiUrl: `http://host.docker.internal:${relay.port}`, excludeInProgress: true }, secureJsonData: { queryKey: queryKey.key } }) });
  assert.equal(created.status, 200, await created.text());
  createdDatasource = true;
  const idMap = new Map(dashboards.map((dashboard, index) => [dashboard.uid, `${uid}-${index}`]));
  for (const dashboard of dashboards) {
    dashboard.uid = idMap.get(dashboard.uid);
    dashboard.time = { from: from.toISOString(), to: to.toISOString() };
    dashboard.refresh = "";
    dashboard.links = dashboard.links.map(link => ({ ...link, url: [...idMap].reduce((url, [before, after]) => url.replace(before, after), link.url) }));
    const response = await grafana("/api/dashboards/db", { method: "POST", body: JSON.stringify({ dashboard, overwrite: true }) });
    assert.equal(response.status, 200, await response.text());
    dashboardIds.push(dashboard.uid);
  }
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1600, height: 1100 } });
  const revealPanel = async panel => {
    // Grafana unmounts off-screen panels. Move the dashboard scroller first;
    // locator scrolling cannot discover a heading that is not mounted yet.
    await page.evaluate(y => window.scrollTo(0, y * 38), panel.gridPos.y);
    const heading = page.getByRole("heading", { name: panel.title.includes("${") ? new RegExp(`^${panel.title.split("${")[0]}`) : panel.title, exact: !panel.title.includes("${") }).first();
    await heading.scrollIntoViewIfNeeded();
    return heading;
  };
  await page.route("**/public/plugins/bayoudb-datasource/module.js*", route => route.fulfill({ path: path.join(root, "apps/grafana-datasource/dist/module.js"), contentType: "application/javascript" }));
  const errors = [], failures = [], responses = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("response", async response => {
    if (!response.url().includes("/bayou/api/query/v1") || response.request().method() !== "POST") return;
    if (response.status() >= 400) failures.push(`${response.status()} ${await response.text()}`);
    else try { responses.push({ request: response.request().postDataJSON(), body: await response.json() }); } catch { /* Navigation cancellation. */ }
  });
  await page.goto(`${grafanaOrigin}/login`);
  assert.equal(await page.evaluate(async ({ user, password }) => (await fetch("/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user, password }) })).status, { user, password }), 200);
  await mkdir(evidence, { recursive: true });
  for (const [index, dashboard] of dashboards.entries()) {
    responses.length = 0;
    await page.goto(`${grafanaOrigin}/d/${dashboard.uid}`);
    for (const panel of dashboard.panels) {
      await revealPanel(panel);
    }
    await expect.poll(() => responses.filter(({ body }) => body.series?.some(series => series.points?.length)).length, { timeout: 30_000 }).toBeGreaterThan(5);
    assert.deepEqual(errors, []); assert.deepEqual(failures, []);
    await revealPanel(dashboard.panels[0]);
    await page.screenshot({ path: path.join(evidence, `${index + 1}-dashboard.png`) });
    await revealPanel(dashboard.panels.find(panel => panel.id === 102));
    await page.screenshot({ path: path.join(evidence, `${index + 1}-insights.png`) });
    if (index === 2) {
      await revealPanel(dashboard.panels.find(panel => panel.id === 9));
      await page.screenshot({ path: path.join(evidence, "concurrency.png") });
    }
    console.log(`Rendered ${dashboard.title}`);
  }
  // Exercise both dropdown variables through real Grafana interpolation.
  for (const { region, platform, expected } of [
    ...Object.entries(populationCounts).map(([platform, expected]) => ({ region: "all", platform, expected })),
    ...Object.entries(regionalPopulationCounts).map(([region, expected]) => ({ region, platform: "all", expected })),
  ]) {
    responses.length = 0;
    await page.goto(`${grafanaOrigin}/d/${dashboards[0].uid}?var-region=${region === "all" ? "$__all" : region}&var-platform=${platform === "all" ? "$__all" : platform}`);
    await revealPanel(dashboards[0].panels.find(panel => panel.id === 1));
    const selectedPlatforms = platform === "all" ? PLATFORMS : [platform];
    const selectedRegions = region === "all" ? REGIONS : [region];
    const activeResponse = () => responses.find(({ request }) => request.source?.definitionId === catalog.metrics.active_players.id
      && request.timeMode === "range" && request.groupBy.length === 0
      && JSON.stringify([...request.filters.find(filter => filter.label === "region").values].sort()) === JSON.stringify([...selectedRegions].sort())
      && JSON.stringify([...request.filters.find(filter => filter.label === "platform").values].sort()) === JSON.stringify([...selectedPlatforms].sort()));
    await expect.poll(() => activeResponse()?.body.series[0]?.points[0]?.value, { timeout: 30_000 }).toBe(expected);
    await expect(page.getByText(String(expected), { exact: true }).first()).toBeVisible();
  }
  assert.deepEqual(errors, []); assert.deepEqual(failures, []);
  console.log(`Active players with Region=All: ${JSON.stringify(populationCounts)}`);
  console.log(`Active players with Platform=All: ${JSON.stringify(regionalPopulationCounts)}`);
  // Real link interpolation must preserve shared filters but reset anchor/split.
  await page.goto(`${grafanaOrigin}/d/${dashboards[0].uid}?var-region=eu-west&var-platform=mobile&var-split=map&var-granularity=5m`);
  await page.getByRole("link", { name: "Starfall Arena · Economy", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(dashboards[1].uid));
  assert.equal(new URL(page.url()).searchParams.get("var-region"), "eu-west");
  assert.equal(new URL(page.url()).searchParams.get("var-platform"), "mobile");
  assert.equal(new URL(page.url()).searchParams.get("var-granularity"), "5m");
  await expect(page.getByRole("heading", { name: "Revenue by region", exact: true })).toBeVisible();
  assert.deepEqual(errors, []); assert.deepEqual(failures, []);
  await page.screenshot({ path: path.join(evidence, "4-filtered-economy.png") });
  // Live authoring uses retained samples and the unchanged generator.
  let samples;
  await expect.poll(async () => {
    samples = await control(cookie, "GET", `/api/control/descriptors/${catalog.descriptorId}/catalog`);
    return samples.entries.length;
  }, { timeout: 30_000 }).toBe(6);
  const recipes = [
    { name: "client_fps", eventName: "session_ended", valueExpression: "device.fps" },
    { name: "quest_attempts", eventName: "quest_completed", valueExpression: "quest.attempts" },
    { name: "hero_healing", eventName: "match_completed", valueExpression: "item.healing", rowSource: { kind: "array", expression: "results" } },
    { name: "coin_sources", eventName: "economy_transaction", valueExpression: "economy.amount", filterExpression: 'economy.direction == "source"' },
  ];
  const fresh = [];
  for (const recipe of recipes) {
    const sample = samples.entries.find(entry => JSON.parse(entry.keyValues.eventName) === recipe.eventName);
    assert(sample, `${recipe.eventName} must have a retained sample`);
    const payload = await control(cookie, "GET", `/api/control/descriptors/${catalog.descriptorId}/catalog/${sample.keyHash}`);
    assert.equal(JSON.parse(Buffer.from(payload.payloadBase64, "base64").toString()).eventName, recipe.eventName);
    const draft = metricDraft({ description: "Live-authoring acceptance", valueType: "numeric", filterExpression: null, rowSource: { kind: "event" },
      labels: ["region", "platform"].map(name => ({ name, path: name, source: "event" })), ...recipe }, namespaceId, catalog.descriptorId);
    const result = await control(cookie, "POST", "/api/control/definitions", draft);
    fresh.push(result.value.definitionId);
  }
  await waitForDemoSnapshot(key.apiKey);
  // Adjacent ticks cover both source/sink directions using ordinary live data.
  const liveAt = Math.floor(Date.now() / TICK_MS) * TICK_MS;
  await postDemoTick(key.apiKey, state, async () => {}, 1, liveAt);
  await postDemoTick(key.apiKey, state, async () => {}, 1, liveAt + TICK_MS);
  for (const definitionId of fresh) {
    const result = await query({ namespaceId, source: { kind: "metric", definitionId, version: { mode: "current" }, aggregation: { kind: "sum" } },
      from: new Date(liveAt - 30_000).toISOString(), to: new Date(liveAt + 2 * TICK_MS).toISOString(), timeMode: "range", groupBy: ["region", "platform"], filters: [], seriesLimit: 1000, pointLimit: 50_000 });
    assert.equal(result.series.length, 9, "newly authored metric must collect in every segment");
  }
  console.log("Four new metrics collected from unchanged traffic using retained catalog samples");
  await writeFile(path.join(evidence, "result.json"), JSON.stringify({ passed: true, events: count, requestsChecked, populationCounts, regionalPopulationCounts, retention, checks: ["all panel requests", "all and filtered rollups", "active player region/platform filtering in API and Grafana", "D1/D3/D7 set counts and ratios", "distinct daily concurrency curves for nine shards", "range equations", "source/version idempotence", "history reuse", "event/array accounting", "three rendered dashboards", "cross-dashboard filter links", "sample-backed live authoring from unchanged events"], errors, failures }, null, 2));
  console.log("Game demo acceptance passed");
} catch (error) {
  if (browser) {
    const page = browser.contexts()[0]?.pages()[0];
    if (page) { await mkdir(evidence, { recursive: true }); await page.screenshot({ path: path.join(evidence, "failure.png") }); console.error((await page.locator("body").innerText()).slice(-4000)); }
  }
  throw error;
} finally {
  await browser?.close();
  for (const id of dashboardIds) await grafana(`/api/dashboards/uid/${id}`, { method: "DELETE" });
  if (createdDatasource) await grafana(`/api/datasources/uid/${uid}`, { method: "DELETE" });
  relay?.stop(true);
  await fixture.stop();
}
