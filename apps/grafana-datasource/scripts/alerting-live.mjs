/** From apps/web: GRAFANA_HOME=/path/to/grafana bun ../grafana-datasource/scripts/alerting-live.mjs
 * Uses isolated Grafana data/config plus FullStackFixture databases. No shared
 * Grafana configuration or Docker restart is needed. Build the plugin first.
 * Set BAYOUQL_BROWSER=1 to author the scheduled target in Grafana using Chromium.
 */
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { expect } from "bun:test";
import { rpcRequest, rpcResponse } from "../src/grpc.ts";
import { buildAnalysisApiRequest } from "../src/analysis.ts";
import { buildEquationApiRequest } from "../src/equation.ts";
import { buildApiRequest } from "../src/contract.ts";
import { FullStackFixture } from "../../web/integration/full-stack-fixture.ts";
const root = path.resolve(import.meta.dirname, "../../..");
const home = process.env.GRAFANA_HOME;
if (!home) throw new Error("GRAFANA_HOME must point to an unpacked Grafana 12.4.6 distribution");
const directory = await mkdtemp(path.join(tmpdir(), "bayou-grafana-alerting-"));
const net = createServer();
await new Promise(resolve => net.listen(0, "127.0.0.1", resolve));
const port = net.address().port;
await new Promise(resolve => net.close(resolve));
const origin = `http://127.0.0.1:${port}`;
const headers = { authorization: `Basic ${Buffer.from("admin:alerting-acceptance-password").toString("base64")}`, "content-type": "application/json" };
const notifications = [];
const sink = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) { notifications.push(await request.json()); return new Response("ok"); } });
let fixture, grafana;
const logs = [];
const checks = [];
const evidence = path.join(root, "target/benchmark-results/grafana-alerting.json");
async function api(url, body, method = "POST") {
  const response = await fetch(`${origin}${url}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${url}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
}
async function until(check, label, timeout = 60_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (grafana && grafana.exitCode !== null) throw new Error(`Grafana exited (${grafana.exitCode})`);
    if (await check()) return;
    await Bun.sleep(500);
  }
  throw new Error(`Timed out: ${label}`);
}
try {
  console.log("Starting isolated BayouDB fixture");
  fixture = await FullStackFixture.start();
  const grpcUrl = "http://" + await fixture.startQueryGrpc();
  const cookie = await fixture.login();
  const namespaceId = await fixture.defaultNamespaceId(cookie);
  const key = await fixture.mutate(cookie, "/api/control/query-keys", { name: "Grafana alerting acceptance" });
  const descriptor = await fixture.mutate(cookie, "/api/control/descriptors", { name: "Alerting fixture", selectors: [{ path: "alerting", expected: { type: "boolean", value: true } }], timestampSource: { kind: "wallClock" } });
  const metric = (await fixture.mutate(cookie, "/api/control/definitions", { namespaceId, name: "alerting_value", enabled: true, descriptors: [{ descriptorId: descriptor.value.descriptorId }],
    valueExpression: "value", filterExpression: null, valueType: "numeric", rowSource: { kind: "event" }, granularitySeconds: 30,
    labels: [{ name: "region", path: "region", source: "event" }], timestampSource: { kind: "wallClock" } })).value;
  const insert = async (value, age) => fixture.clickhouse(`INSERT INTO metrics_ingest (tenant_id, metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value) VALUES
    ('default','${metric.metricId}',toStartOfInterval(now() - INTERVAL ${age} SECOND, INTERVAL 30 SECOND),now() - INTERVAL ${age} SECOND,30,11,map('region','us'),${value}),
    ('default','${metric.metricId}',toStartOfInterval(now() - INTERVAL ${age} SECOND, INTERVAL 30 SECOND),now() - INTERVAL ${age} SECOND,30,12,map('region','eu'),5)`, fixture.clickhouseDatabase);
  await insert(20, 150);
  await insert(20, 120);
  await insert(20, 90);
  for (const section of ["dashboards", "datasources", "plugins", "alerting"]) await mkdir(path.join(directory, "provisioning", section), { recursive: true });
  await cp(path.join(root, "apps/grafana-datasource/dist"), path.join(directory, "plugins/bayoudb-datasource"), { recursive: true });
  grafana = Bun.spawn([path.join(home, "bin/grafana"), "server", "--homepath", home], { env: { ...process.env,
    GF_PATHS_DATA: path.join(directory, "data"), GF_PATHS_LOGS: path.join(directory, "logs"), GF_PATHS_PLUGINS: path.join(directory, "plugins"), GF_PATHS_PROVISIONING: path.join(directory, "provisioning"),
    GF_SERVER_HTTP_ADDR: "127.0.0.1", GF_SERVER_HTTP_PORT: String(port), GF_SECURITY_ADMIN_PASSWORD: "alerting-acceptance-password",
    GF_PLUGINS_ALLOW_LOADING_UNSIGNED_PLUGINS: "bayoudb-datasource", GF_PLUGINS_PREINSTALL_DISABLED: "true", GF_ANALYTICS_REPORTING_ENABLED: "false", GF_ANALYTICS_CHECK_FOR_UPDATES: "false",
    GF_UNIFIED_ALERTING_MIN_INTERVAL: "10s", GF_UNIFIED_ALERTING_ALERTMANAGER_CONFIG_POLL_INTERVAL: "1s", GF_LOG_LEVEL: "warn",
  }, stdout: "pipe", stderr: "pipe" });
  const capture = async stream => { for await (const chunk of stream) { logs.push(Buffer.from(chunk).toString()); } };
  void capture(grafana.stdout); void capture(grafana.stderr);
  console.log("Starting isolated Grafana");
  await until(async () => { try { return (await fetch(`${origin}/api/health`)).ok; } catch { return false; } }, "Grafana startup");
  const health = await api("/api/health", undefined, "GET");
  expect(health.version).toBe("12.4.6");
  const uid = "bayou-alerting-acceptance";
  await api("/api/datasources", { name: "Bayou alerting acceptance", uid, type: "bayoudb-datasource", access: "proxy", jsonData: { apiUrl: fixture.controlOrigin, grpcUrl }, secureJsonData: { queryKey: key.key } });
  expect(JSON.stringify(await api(`/api/datasources/uid/${uid}`, undefined, "GET"))).not.toContain(key.key);
  expect((await api(`/api/datasources/uid/${uid}/health`, undefined, "GET")).status).toBe("OK");
  checks.push("native backend loads; encrypted credential; authenticated backend health");
  const target = { refId: "A", datasource: { type: "bayoudb-datasource", uid }, namespaceId, definitionId: metric.definitionId, timeMode: "range", aggregations: [{ kind: "last", groupBy: ["region"] }] };
  const from = new Date(Date.now() - 600_000), to = new Date();
  const panelValues = async (path, request) => {
    const events = await api(`/api/datasources/uid/${uid}/resources/${path}`, rpcRequest(request));
    return rpcResponse(request, events).series.map(series => series.points[0].value).sort((a,b) => a-b);
  };
  expect(await panelValues("query", buildApiRequest(target, target.aggregations[0], from, to))).toEqual([5, 20]);
  const input = { slot: 0, definitionId: metric.definitionId, version: 1, aggregation: { kind: "last" }, groupBy: ["region"], filters: [] };
  const equation = { expression: "A * 2", inputs: [input] };
  expect(await panelValues("equation", buildEquationApiRequest({ ...target, equation }, from, to))).toEqual([10, 40]);
  const analysis = { operation: { kind: "trend", output: "slope" }, inputs: [input] };
  expect(await panelValues("analysis", buildAnalysisApiRequest({ ...target, timeMode: "series", analysis }, from, to))).toEqual([0, 0]);
  checks.push("gRPC panel resources for metrics, equations and analyses");
  const query = async model => (await api("/api/ds/query", { from: String(Date.now() - 600_000), to: String(Date.now()), queries: [{ ...model, maxDataPoints: 1, intervalMs: 1000 }] })).results.A;
  const values = result => result.frames.map(frame => frame.data.values.at(-1)[0]);
  const initial = await query(target);
  expect(values(initial).sort((a,b) => a-b)).toEqual([5, 20]);
  for (const frame of initial.frames) expect(frame.schema.fields.at(-1).labels).toMatchObject({ bayou_measurement: "last", bayou_version: "1" });
  const percentiles = await query({ ...target, aggregations: [{ kind: "sum" }, { kind: "percentiles", values: [0.5, 0.99] }] });
  expect(percentiles.frames).toHaveLength(3);
  expect(new Set(percentiles.frames.map(frame => JSON.stringify(frame.schema.fields.at(-1).labels))).size).toBe(3);
  const formula = await query({ ...target, sourceKind: "inline_equation", equation });
  expect(values(formula).sort((a,b)=>a-b)).toEqual([10, 40]);
  const dimensionId = "33333333-3333-4333-8333-333333333333";
  const saved = await fixture.mutate(cookie, "/api/control/derived", { namespaceId, name: "alerting_saved_equation", enabled: true, description: null, outputUnit: null, driverSlot: 0,
    outputDimensions: [{ id: dimensionId, name: "region", driverSourceLabelName: "region", driverMappingConfirmed: true }],
    formulaAst: { kind: "binary", op: "*", left: { kind: "input", slot: 0 }, right: { kind: "constant", value: 2 } },
    inputs: [{ slot: 0, alias: "reading", sourceDefinitionId: metric.definitionId, sourceMetricVersionId: metric.metricId, aggregation: "last", percentileLevel: null,
      aggregationConfirmed: true, filters: [], labelMappings: [{ outputDimensionId: dimensionId, sourceLabelName: "region" }], confirmedBroadcastDimensionIds: [], missingPolicy: "omit" }],
  });
  expect(values(await query({ ...target, definitionId: saved.definitionId, sourceKind: "derived_metric", groupBy: ["region"] })).sort((a,b)=>a-b)).toEqual([10, 40]);
  const fullSeries = await query({ ...target, timeMode: "series", sampling: "auto", aggregations: [{ kind: "sum", groupBy: ["region"] }] });
  expect(fullSeries.frames[0].schema.fields[0].type).toBe("time");
  expect(fullSeries.frames[0].data.values[0]).toHaveLength(3);
  checks.push("range values; unique function/percentile labels; formula and saved-equation values; unsampled time series");
  let alertTarget = target;
  if (process.env.BAYOUQL_BROWSER === "1") {
    const { checkBayouQL } = await import("./bayouql-live.mjs");
    const httpUid = "bayou-http-acceptance";
    await api("/api/datasources", { name: "Bayou HTTP acceptance", uid: httpUid, type: "bayoudb-datasource", access: "proxy", jsonData: { apiUrl: fixture.controlOrigin }, secureJsonData: { queryKey: key.key } });
    alertTarget = await checkBayouQL({ api, origin, target, httpUid });
    checks.push("BayouQL HTTP and gRPC: Builder, invalid draft, Apply & Run, save and reload");
  }
  console.log("Backend query checks passed; testing scheduled alert");
  await api("/api/folders", { uid: "alerting-acceptance", title: "Alerting acceptance" });
  await api("/api/v1/provisioning/contact-points", { uid: "local-sink", name: "local-sink", type: "webhook", settings: { url: `http://127.0.0.1:${sink.port}`, httpMethod: "POST" }, disableResolveMessage: false });
  await api("/api/v1/provisioning/policies", { receiver: "local-sink", group_by: ["alertname"], group_wait: "0s", group_interval: "1s", repeat_interval: "1h" }, "PUT");
  const rule = await api("/api/v1/provisioning/alert-rules", { uid: "bayou-acceptance-rule", title: "Bayou value above ten", folderUID: "alerting-acceptance", ruleGroup: "bayou", condition: "C", for: "0s", noDataState: "NoData", execErrState: "Error", isPaused: false,
    data: [{ refId: "A", datasourceUid: uid, relativeTimeRange: { from: 600, to: 0 }, model: alertTarget },
      { refId: "B", datasourceUid: "__expr__", relativeTimeRange: { from: 0, to: 0 }, model: { refId: "B", type: "reduce", expression: "A", reducer: "last", settings: { mode: "dropNN" } } },
      { refId: "C", datasourceUid: "__expr__", relativeTimeRange: { from: 0, to: 0 }, model: { refId: "C", type: "threshold", expression: "B", conditions: [{ evaluator: { type: "gt", params: [10] } }] } }],
  });
  await api("/api/v1/provisioning/folder/alerting-acceptance/rule-groups/bayou", { title: "bayou", folderUid: "alerting-acceptance", interval: 10, rules: [rule] }, "PUT");
  const ruleHealth = async () => {
    const state = await api("/api/prometheus/grafana/api/v1/rules", undefined, "GET");
    const evaluated = state.data.groups.flatMap(group => group.rules).find(item => item.uid === "bayou-acceptance-rule");
    if (evaluated?.health === "error") throw new Error(`Scheduled evaluation failed: ${evaluated.lastError}`);
  };
  await until(async () => { await ruleHealth(); return notifications.some(n => n.alerts?.some(a => a.status === "firing" && a.labels.region === "us")); }, "scheduled firing notification", 90_000);
  expect(notifications.flatMap(n => n.alerts ?? []).filter(a => a.status === "firing").every(a => a.labels.region === "us")).toBe(true);
  console.log("Firing notification received; checking recovery");
  await insert(2, 30);
  await until(async () => notifications.some(n => n.alerts?.some(a => a.status === "resolved" && a.labels.region === "us")), "scheduled recovery notification", 90_000);
  checks.push("Grafana scheduler fires only us; local webhook receives firing and recovery");
  const empty = await query({ ...target, filters: [{ label: "region", op: "in", values: ["missing"] }] });
  expect(empty.frames).toEqual([]);
  // Revoke the machine key: subsequent backend reads must be errors, not No Data.
  const revocation = await fetch(`${fixture.controlOrigin}/api/control/query-keys`, { method: "DELETE",
    headers: { cookie, origin: fixture.controlOrigin, "content-type": "application/json" }, body: JSON.stringify({ id: key.id }) });
  expect(revocation.status).toBe(200);
  const revoked = await fetch(`${origin}/api/ds/query`, { method: "POST", headers, body: JSON.stringify({ from: String(Date.now()-600_000), to: String(Date.now()), queries: [target] }) });
  const revokedBody = await revoked.json();
  expect(revokedBody.results.A.error).toContain("Unauthenticated");
  checks.push("empty selection is No Data; revoked credential is Error");
  await mkdir(path.dirname(evidence), { recursive: true });
  await writeFile(evidence, JSON.stringify({ passed: true, grafanaVersion: health.version, checks, notifications: notifications.map(n => ({ status: n.status, alerts: n.alerts.map(a => ({ status: a.status, region: a.labels.region })) })) }, null, 2));
  console.log(`Grafana alerting acceptance passed: ${checks.join("; ")}`);
} catch (error) { console.error(logs.join("").slice(-6000)); if (fixture) console.error(fixture.logs().slice(-4000)); throw error; }
finally {
  if (grafana) { grafana.kill(); await grafana.exited; }
  sink.stop(true);
  await fixture?.stop();
  if (fixture) {
    // Next adds its per-fixture generated type directories to the app config.
    const configPath = path.join(root, "apps/web/tsconfig.json");
    const config = JSON.parse(await readFile(configPath, "utf8"));
    const prefix = `.next-test-${fixture.databaseName.replace("bayou_test_p4_", "")}/`;
    config.include = config.include.filter(entry => !entry.startsWith(prefix));
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  }
  await rm(directory, { recursive: true, force: true });
}
