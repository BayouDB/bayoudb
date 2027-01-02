import { describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  ensureDemoAuthEnvironment,
  localEngineOrigin,
  selectDemoHost,
  writeProvisioning,
  ingest,
  seedDemoHistory,
  postDemoTick,
  demoHistoryBatches,
} from "./demo.mjs";

import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { GAME, METRICS, EQUATIONS, REGIONS, PLATFORMS, TICK_MS, HISTORY_MS, PLAYER_DAY_MS, gameEvents, metricDraft, equationDraft } from "./demo-game.mjs";
import { buildDemoDashboards } from "./demo-dashboards.mjs";
import { parseDerivedMetricDraft, validateDerivedDraftShape } from "../apps/web/lib/derived/draft.ts";
import { compileChartEquation } from "../apps/grafana-datasource/src/equation.ts";
import { buildAnalysisApiRequest } from "../apps/grafana-datasource/src/analysis.ts";
import { BayouTemplating } from "../apps/grafana-datasource/src/templating.ts";
import { templateService } from "../apps/grafana-datasource/tests/template-service.ts";
const { evaluateExpressionSync } = createRequire(import.meta.url)("../apps/web/node_modules/@gorules/zen-engine");
const namespaceId = randomUUID();
const catalog = {
  metrics: Object.fromEntries(METRICS.map(spec => [spec.name, { id: randomUUID(), metricId: randomUUID(), version: 1 }])),
  equations: Object.fromEntries(EQUATIONS.map(spec => [spec.name, { id: randomUUID(), version: 1 }])),
};

const demoSource = await readFile(new URL("./demo.mjs", import.meta.url), "utf8");

function assignment(text, key) {
  return text.match(new RegExp(`^${key}=(.*)$`, "m"))?.[1];
}

describe("demo Better Auth environment", () => {
  test("does not call removed runtime sampling controls", () => {
    expect(demoSource).not.toContain("/sampling");
    expect(demoSource).not.toContain("samplingEnabled");
    expect(demoSource).not.toContain("samplingTtlHours");
  });

  test("migrates the legacy demo login and derives the public URL", () => {
    const result = ensureDemoAuthEnvironment([
      "BAYOU_CONTROL_PLANE_URL=http://127.0.0.1:4100",
      "BAYOU_PUBLIC_URL=http://127.0.0.1:3000",
      "BAYOU_ADMIN_USERNAME=admin",
      "BAYOU_ADMIN_PASSWORD=admin",
      "BAYOU_SESSION_SECRET=legacy-session-secret",
      "",
    ].join("\n"), "generated-auth-secret-at-least-32-bytes");

    expect(assignment(result, "BAYOU_PUBLIC_URL")).toBe("http://127.0.0.1:4100");
    expect(assignment(result, "BAYOU_AUTH_SECRET")).toBe("generated-auth-secret-at-least-32-bytes");
    expect(assignment(result, "BAYOU_ADMIN_PASSWORD")).toBe("bayoudb-demo-admin");
  });

  test("migrates the previous default origin away from the MCP callback port", () => {
    const result = ensureDemoAuthEnvironment([
      "BAYOU_CONTROL_PLANE_URL=http://127.0.0.1:3000",
      "BAYOU_PUBLIC_URL=http://127.0.0.1:3000",
      "",
    ].join("\n"), "generated-auth-secret-at-least-32-bytes");

    expect(assignment(result, "BAYOU_CONTROL_PLANE_URL")).toBe("http://127.0.0.1:3100");
    expect(assignment(result, "BAYOU_PUBLIC_URL")).toBe("http://127.0.0.1:3100");
  });

  test("provisions complete validation-ingest configuration for missing and placeholder values", () => {
    for (const input of [
      "BAYOU_ENGINE_SYNC_TOKEN=demo-existing-sync-token\n",
      "BAYOU_ENGINE_SYNC_TOKEN=demo-existing-sync-token\nBAYOU_VALIDATION_INGEST_TOKEN=replace-with-a-distinct-high-entropy-development-secret\nBAYOU_VALIDATION_INGEST_URL=replace-with-a-private-validation-route\n",
    ]) {
      const result = ensureDemoAuthEnvironment(input, "generated-auth-secret-at-least-32-bytes");
      const validationToken = assignment(result, "BAYOU_VALIDATION_INGEST_TOKEN");
      expect(validationToken).toStartWith("demo-");
      expect(validationToken).not.toBe(assignment(result, "BAYOU_ENGINE_SYNC_TOKEN"));
      expect(assignment(result, "BAYOU_VALIDATION_INGEST_URL")).toBe("http://127.0.0.1:8080/ingest/validation");
    }
  });

  test("preserves explicit deployment auth settings", () => {
    const result = ensureDemoAuthEnvironment([
      "BAYOU_CONTROL_PLANE_URL=http://127.0.0.1:4100",
      "BAYOU_PUBLIC_URL=https://bayou.example",
      "BAYOU_ADMIN_USERNAME=operator",
      "BAYOU_ADMIN_PASSWORD=a-custom-operator-password",
      "BAYOU_AUTH_SECRET=custom-auth-secret-at-least-32-bytes",
      "BAYOU_ENGINE_SYNC_TOKEN=custom-engine-token",
      "BAYOU_VALIDATION_INGEST_TOKEN=custom-validation-token",
      "BAYOU_VALIDATION_INGEST_URL=https://engine.example/ingest/validation",
      "",
    ].join("\n"), "unused-generated-secret-at-least-32-bytes");

    expect(assignment(result, "BAYOU_PUBLIC_URL")).toBe("https://bayou.example");
    expect(assignment(result, "BAYOU_AUTH_SECRET")).toBe("custom-auth-secret-at-least-32-bytes");
    expect(assignment(result, "BAYOU_ADMIN_USERNAME")).toBe("operator");
    expect(assignment(result, "BAYOU_ADMIN_PASSWORD")).toBe("a-custom-operator-password");
    expect(assignment(result, "BAYOU_ENGINE_SYNC_TOKEN")).toBe("custom-engine-token");
    expect(assignment(result, "BAYOU_VALIDATION_INGEST_TOKEN")).toBe("custom-validation-token");
    expect(assignment(result, "BAYOU_VALIDATION_INGEST_URL")).toBe("https://engine.example/ingest/validation");
  });
});

describe("demo host selection", () => {
  test.each([
    ["demo.lan", "demo.lan"],
    ["192.168.10.25", "192.168.10.25"],
  ])("uses valid explicit host %s before detected addresses", (explicitHost, expected) => {
    expect(selectDemoHost(explicitHost, "192.168.1.20", ["192.168.1.30"])).toBe(expected);
  });

  test.each([
    "http://demo.lan",
    "user@demo.lan",
    "demo.lan:3100",
    "demo.lan/path",
    " demo.lan",
    "demo.lan ",
    "0.0.0.0",
    "127.0.0.1",
    "169.254.1.10",
    "224.0.0.1",
  ])("rejects invalid explicit host %s", (explicitHost) => {
    expect(() => selectDemoHost(explicitHost, "192.168.1.20", [])).toThrow(
      "BAYOU_DEMO_HOST must be a hostname or non-loopback IPv4 address without a scheme, port, or path",
    );
  });

  test("prefers the routed IPv4 address", () => {
    expect(selectDemoHost(undefined, "10.20.30.40", ["192.168.2.20", "192.168.1.10"])).toBe(
      "10.20.30.40",
    );
  });

  test("falls back deterministically to sorted usable interface addresses", () => {
    expect(
      selectDemoHost(undefined, "127.0.0.1", [
        "192.168.2.20",
        "169.254.10.10",
        "192.168.1.10",
      ]),
    ).toBe("192.168.1.10");
  });

  test("fails instead of advertising localhost when no address is usable", () => {
    expect(() => selectDemoHost(undefined, undefined, ["127.0.0.1", "169.254.1.10"])).toThrow(
      "Could not determine a remotely reachable demo host; set BAYOU_DEMO_HOST to this machine's LAN IPv4 or hostname",
    );
  });

  test("maps only the demo wildcard engine listener to loopback", () => {
    expect(localEngineOrigin("0.0.0.0:8080")).toBe("http://127.0.0.1:8080");
    expect(localEngineOrigin("192.168.1.20:9090")).toBe("http://192.168.1.20:9090");
  });
});

describe("demo Grafana provisioning", () => {
  test("is readable by non-root Grafana without exposing the query key", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bayoudb-demo-"));
    const datasourceDir = path.join(root, "datasources");
    const datasourcePath = path.join(datasourceDir, "bayoudb.yaml");
    try {
      await mkdir(datasourceDir, { recursive: true });
      await writeFile(datasourcePath, "legacy provisioning with a credential\n", { mode: 0o600 });

      await writeProvisioning(namespaceId, catalog, root);
      for (const file of ["bayoudb-demo", "bayoudb-demo-economy", "bayoudb-demo-live-ops"]) {
        const dashboard = JSON.parse(await readFile(path.join(root, "dashboards", `${file}.json`), "utf8"));
        expect(dashboard.panels.length).toBeGreaterThan(8);
      }

      const provisioning = await readFile(datasourcePath, "utf8");
      expect(provisioning).toContain("queryKey: $__env{BAYOU_DEMO_QUERY_KEY}");
      expect(provisioning).toContain("apiUrl: $__env{BAYOU_GRAFANA_API_URL}");
      expect(provisioning).not.toContain("byq_");
      expect((await stat(datasourcePath)).mode & 0o777).toBe(0o644);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});


describe("Starfall Arena workload", () => {
  const start = 1_800_000_000_000; // On a 20-minute cycle boundary.
  test("history and live ticks are deterministic and contain every catalog event plus an unmatched shape", () => {
    const events = gameEvents(start);
    expect(gameEvents(start + 1)).toEqual(events);
    expect(new Set(events.filter(event => event.game === GAME).map(event => event.eventName)).size).toBe(6);
    expect(events.some(event => event.telemetry === "player_feedback" && !event.eventName && !event.game)).toBe(true);
    expect(new Set(events.filter(event => event.game).map(event => `${event.region}/${event.platform}`)).size).toBe(9);
    expect(events.every(event => event.timestamp === start)).toBe(true);
  });

  test("the regional incident correlates queue delay, server pressure, and crashes; festival increases sessions", () => {
    const baseline = gameEvents(start), incident = gameEvents(start + 6 * 60_000), festival = gameEvents(start + 12 * 60_000);
    const affected = events => events.filter(event => event.region === "eu-west" && event.platform === "mobile");
    const event = (events, name) => affected(events).find(event => event.eventName === name);
    expect(event(incident, "match_completed").matchmaking.wait_ms).toBeGreaterThan(20_000);
    expect(event(baseline, "match_completed").matchmaking.wait_ms).toBeLessThan(10_000);
    expect(event(incident, "server_heartbeat").server.cpu_percent).toBeGreaterThan(85);
    const server = event(incident, "server_heartbeat").server;
    expect(server.errors / server.requests).toBeGreaterThan(0.05);
    expect(festival.filter(event => event.eventName === "session_ended").length).toBeGreaterThan(baseline.filter(event => event.eventName === "session_ended").length);
    const scaled = gameEvents(start, 3).find(event => event.eventName === "match_completed");
    expect(scaled.matchmaking.wait_ms).toBeCloseTo(baseline.find(event => event.eventName === "match_completed").matchmaking.wait_ms * 3, 1);
  });

  test("every declared metric extracts typed finite values and valid scoped labels using the real Zen evaluator", () => {
    const exercised = new Set(), skipped = new Set();
    for (let at = start; at < start + 20 * 60_000; at += 30_000) {
      const events = gameEvents(at);
      for (const spec of METRICS) for (const event of events.filter(event => event.eventName === spec.eventName)) {
        if (spec.filterExpression && !evaluateExpressionSync(spec.filterExpression, event)) { skipped.add(spec.name); continue; }
        const rows = spec.rowSource.kind === "array" ? evaluateExpressionSync(spec.rowSource.expression, event).map(item => ({ event, item })) : [event];
        for (const row of rows) {
          const value = evaluateExpressionSync(spec.valueExpression, row);
          expect(typeof value, spec.name).toBe(spec.valueType === "numeric" ? "number" : "string");
          if (spec.valueType === "numeric") expect(Number.isFinite(value), spec.name).toBe(true);
          for (const label of spec.labels) {
            const source = label.source === "item" ? row.item : event;
            expect(["string", "number", "boolean"]).toContain(typeof label.path.split(".").reduce((value, key) => value[key], source));
          }
          exercised.add(spec.name);
        }
      }
    }
    expect(exercised.size).toBe(METRICS.length);
    // Additional purchase attempts include failures while the first succeeds.
    for (let at = start + TICK_MS; at < start + 60_000; at += TICK_MS) {
      for (const event of gameEvents(at).filter(event => event.eventName === "purchase_attempted" && event.commerce.status === "declined")) {
        expect(evaluateExpressionSync(METRICS.find(spec => spec.name === "net_revenue_usd").filterExpression, event)).toBe(false);
        skipped.add("net_revenue_usd");
      }
    }
    expect(skipped.has("net_revenue_usd")).toBe(true);
  });

  test("payers belong to the active population and array players match the emitting sessions", () => {
    for (const at of [start, start + 6 * 60_000, start + 12 * 60_000]) {
      const events = gameEvents(at);
      const players = new Set(events.filter(event => event.eventName === "session_ended").map(event => event.player.id));
      for (const event of events) {
        if (event.eventName === "purchase_attempted") expect(players.has(event.player.id)).toBe(true);
        for (const row of event.results ?? []) expect(players.has(row.player_id)).toBe(true);
      }
    }
  });

  test.each([0, 23 * 60_000])("regional and platform populations remain distinct within a day's roster, shifted by %i ms", shift => {
    const active = Object.fromEntries(PLATFORMS.map(platform => [platform, new Set()]));
    const payers = Object.fromEntries(PLATFORMS.map(platform => [platform, new Set()]));
    const regions = Object.fromEntries(REGIONS.map(region => [region, new Set()]));
    for (let at = start + shift; at < start + shift + 3_600_000; at += TICK_MS) for (const event of gameEvents(at)) {
      if (event.eventName === "session_ended") {
        active[event.platform].add(event.player.id);
        regions[event.region].add(event.player.id);
      }
      if (event.eventName === "purchase_attempted" && event.commerce.status === "completed") payers[event.platform].add(event.player.id);
    }
    const union = new Set(Object.values(active).flatMap(players => [...players]));
    expect(union.size).toBe(1720);
    expect(Object.fromEntries(REGIONS.map(region => [region, regions[region].size]))).toEqual({ "us-east": 560, "eu-west": 360, "ap-south": 800 });
    expect(Object.fromEntries(PLATFORMS.map(platform => [platform, active[platform].size]))).toEqual({ pc: 690, console: 460, mobile: 830 });
    for (const [index, platform] of PLATFORMS.entries()) {
      expect(payers[platform].size).toBe(active[platform].size * 0.2);
      expect([...payers[platform]].every(id => active[platform].has(id))).toBe(true);
      for (const other of PLATFORMS.slice(index + 1)) {
        expect([...active[platform]].filter(id => active[other].has(id)).length).toBe(130);
      }
    }
  });

  function populationAt(at, duration = 3_600_000) {
    const players = new Map(), payers = new Set();
    for (let timestamp = at; timestamp < at + duration; timestamp += TICK_MS) for (const event of gameEvents(timestamp)) {
      if (event.eventName === "session_ended") players.set(event.player.id, event.player);
      if (event.eventName === "purchase_attempted" && event.commerce.status === "completed") payers.add(event.player.id);
    }
    return { players, payers };
  }

  test.each([Date.UTC(2026, 9, 10), Date.UTC(2026, 11, 31), Date.UTC(2028, 1, 28)])("daily membership has declining multi-day overlap and returning lapsed players from %i", at => {
    const base = populationAt(at);
    const overlap = (reference, current) => [...reference.keys()].filter(id => current.has(id)).length / reference.size;
    const rates = [];
    const populations = new Map();
    for (const day of [1, 3, 7, 14]) {
      const next = populationAt(at + day * PLAYER_DAY_MS);
      populations.set(day, next);
      expect(next.players.size).toBe(1720);
      expect(next.payers.size).toBe(344);
      const rate = overlap(base.players, next.players);
      rates.push(rate);
      expect(overlap(base.payers, next.payers)).toBeGreaterThan(rate);
    }
    expect(rates[0]).toBeGreaterThan(0.4);
    expect(rates[0]).toBeLessThan(0.7);
    expect(rates[1]).toBeLessThan(rates[0]);
    expect(rates[2]).toBeLessThan(rates[1]);
    expect(rates[2]).toBeGreaterThan(0.15);
    expect(rates[2]).toBeLessThan(0.35);
    expect(rates[3]).toBeLessThan(rates[2]);
    expect([...base.players.keys()].some(id => !populations.get(1).players.has(id) && populations.get(7).players.has(id))).toBe(true);
    for (const [id, player] of base.players) {
      const returned = populations.get(1).players.get(id);
      if (!returned) continue;
      expect(returned.acquisition).toBe(player.acquisition);
      expect(returned.battle_pass).toBe(player.battle_pass);
      expect(returned.level).toBeGreaterThanOrEqual(player.level);
      if (player.cohort === "new") expect(returned.cohort).toBe("returning");
    }
  });

  test("membership follows UTC days, not accelerated activity cycles, and is independent of replay order", () => {
    const at = Date.UTC(2026, 9, 10);
    const morning = populationAt(at), evening = populationAt(at + 12 * 3_600_000);
    expect([...morning.players].sort()).toEqual([...evening.players].sort());
    // The full day must have the same identities as its complete hourly roster.
    expect([...populationAt(at, PLAYER_DAY_MS).players].sort()).toEqual([...morning.players].sort());
    const previous = populationAt(at - PLAYER_DAY_MS);
    const crossingMidnight = populationAt(at - 3_600_000, 2 * 3_600_000);
    const union = new Set([...previous.players.keys(), ...morning.players.keys()]);
    expect([...crossingMidnight.players.keys()].sort()).toEqual([...union].sort());
    expect(union.size).toBeGreaterThan(morning.players.size);
    const original = gameEvents(at);
    gameEvents(at + 7 * PLAYER_DAY_MS);
    expect(gameEvents(at)).toEqual(original);
    const mutated = gameEvents(at);
    mutated.find(event => event.eventName === "session_ended").player.id = "changed-by-caller";
    expect(gameEvents(at)).toEqual(original);
  }, 30_000); // This scale case materializes a full day of events.

  test("regional evening peaks drive concurrency, sessions, requests, and CPU at different times", () => {
    for (const [region, peak, trough] of [["us-east", 2.5, 32.5], ["eu-west", 47.5, 17.5], ["ap-south", 36.25, 6.25]]) {
      const traffic = minute => {
        const events = gameEvents(start + minute * 60_000).filter(event => event.region === region && event.platform === "pc");
        return { server: events.find(event => event.eventName === "server_heartbeat").server, sessions: events.filter(event => event.eventName === "session_ended").length };
      };
      const busy = traffic(peak), quiet = traffic(trough);
      expect(busy.server.concurrent_players).toBeGreaterThan(quiet.server.concurrent_players * 1.3);
      expect(busy.sessions).toBeGreaterThan(quiet.sessions);
      expect(busy.server.requests).toBeGreaterThan(quiet.server.requests);
      expect(busy.server.cpu_percent).toBeGreaterThan(quiet.server.cpu_percent);
      expect(busy.server.capacity).toBe(quiet.server.capacity);
    }
  });

  test("variable traffic stays within capacity, keeps session and match identities unique, and fits history batches", () => {
    let batch = [];
    for (let at = start; at < start + HISTORY_MS; at += TICK_MS) {
      const events = gameEvents(at);
      batch.push(...events);
      const sessions = events.filter(event => event.eventName === "session_ended").map(event => `${event.region}/${event.platform}/${event.player.id}`);
      const matches = events.filter(event => event.eventName === "match_completed");
      const results = matches.flatMap(event => event.results.map(row => `${event.region}/${event.platform}/${row.player_id}`));
      expect(new Set(sessions).size).toBe(sessions.length);
      expect(new Set(matches.map(event => event.match.id)).size).toBe(matches.length);
      expect(results.sort()).toEqual(sessions.sort());
      for (const { server } of events.filter(event => event.eventName === "server_heartbeat")) {
        expect(server.concurrent_players).toBeGreaterThan(0);
        expect(server.concurrent_players).toBeLessThanOrEqual(server.capacity);
        expect(server.cpu_percent).toBeLessThanOrEqual(100);
        expect(server.errors).toBeLessThanOrEqual(server.requests);
      }
      if ((at - start + TICK_MS) % 60_000 === 0) {
        expect(Buffer.byteLength(JSON.stringify(batch))).toBeLessThan(2 * 1024 * 1024);
        batch = [];
      }
    }
  }, 60_000);

  test("leaves live-authoring material unseeded and inherits the descriptor timestamp", () => {
    expect(METRICS.some(spec => ["quest_completed", "economy_transaction"].includes(spec.eventName))).toBe(false);
    for (const field of ["device.fps", "network.packet_loss_pct", "item.healing", "matchmaking.skill_spread"]) {
      expect(METRICS.some(spec => spec.valueExpression === field)).toBe(false);
    }
    for (const spec of METRICS) expect(metricDraft(spec, namespaceId, randomUUID()).timestampSource).toBeNull();
  });

  test("saved equations satisfy the actual publish contract and pin current source versions", () => {
    for (const spec of EQUATIONS) {
      const draft = parseDerivedMetricDraft(equationDraft(spec, namespaceId, catalog.metrics));
      expect(validateDerivedDraftShape(draft, "publish")).toEqual({});
      for (const input of draft.inputs) expect(Object.values(catalog.metrics).some(metric => metric.metricId === input.sourceMetricVersionId)).toBe(true);
    }
  });

  test("all dashboard targets reference seeded sources, valid labels, and compilable formulas", () => {
    const specs = new Map(METRICS.map(spec => [catalog.metrics[spec.name].id, spec]));
    const kinds = new Set();
    for (const dashboard of buildDemoDashboards(namespaceId, catalog)) {
      const ids = dashboard.panels.map(panel => panel.id);
      expect(new Set(ids).size).toBe(ids.length);
      for (const panel of dashboard.panels) for (const target of panel.targets ?? []) {
        kinds.add(target.sourceKind);
        if (panel.type === "stat") {
          if (target.analysis?.operation.kind === "correlation") {
            expect(target.timeMode).not.toBe("range");
            expect(target.analysis.bucketSeconds).toBe("$granularity");
            expect(panel.fieldConfig.defaults.min).toBe(-1);
          } else {
            expect(target.timeMode).toBe("range");
            expect(target.bucketSeconds).toBeUndefined();
            expect(target.equation?.bucketSeconds).toBeUndefined();
            expect(target.analysis?.bucketSeconds).toBeUndefined();
          }
        }
        if (target.sourceKind === "analysis") {
          const resolved = new BayouTemplating(templateService({ namespace: namespaceId, region: REGIONS, platform: PLATFORMS, granularity: "1m" })).query(target);
          const request = buildAnalysisApiRequest(resolved, new Date(start), new Date(start + 3_600_000));
          for (const input of request.inputs) {
            const spec = specs.get(input.definitionId);
            expect(spec).toBeDefined();
            expect(input.version).toEqual({ mode: "number", number: 1 });
            const labels = spec.labels.map(label => label.name);
            for (const label of [...input.groupBy, ...input.filters.map(filter => filter.label)]) expect(labels).toContain(label);
            expect(input.filters).toEqual([{ label: "region", op: "in", values: REGIONS }, { label: "platform", op: "in", values: PLATFORMS }]);
          }
          if (request.operation.kind === "slo") {
            expect(request.inputs.map(input => input.definitionId)).toEqual([catalog.metrics.crash_free_sessions.id, catalog.metrics.crash_free_sessions.id]);
            expect(request.inputs.map(input => input.aggregation.kind)).toEqual(["sum", "count"]);
          }
        } else if (target.sourceKind === "inline_equation") {
          expect(compileChartEquation(target.equation).error).toBeUndefined();
          for (const input of target.equation.inputs) {
            const labels = specs.get(input.definitionId).labels.map(label => label.name);
            for (const label of [...input.groupBy, ...input.filters.map(filter => filter.label)]) expect(labels).toContain(label);
          }
        } else if (target.sourceKind === "metric") {
          const spec = specs.get(target.definitionId);
          if (spec.valueType === "string") expect(target.aggregations.every(aggregation => ["approx_distinct", "top_values"].includes(aggregation.kind))).toBe(true);
          const labels = spec.labels.map(label => label.name);
          for (const label of [...target.aggregations.flatMap(aggregation => aggregation.groupBy), ...target.filters.map(filter => filter.label)]) {
            if (label !== "$split") expect(labels).toContain(label);
          }
        } else expect(Object.values(catalog.equations).some(equation => equation.id === target.definitionId)).toBe(true);
      }
    }
    expect([...kinds].sort()).toEqual(["analysis", "derived_metric", "inline_equation", "metric"]);
  });
});

describe("demo delivery", () => {
  const start = 1_800_000_000_000;
  test("rejects partial acknowledgements and never retries a data POST", async () => {
    const original = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => { calls++; return Response.json({ accepted: 1, rejected: [], groups: [{ committed: true }, { committed: false, error_kind: "transport" }] }, { status: 207 }); };
    try {
      await expect(ingest("test", [{}])).rejects.toThrow("partially rejected");
      expect(calls).toBe(1);
    } finally { globalThis.fetch = original; }
  });

  async function withProducer(publishMany, run, flush = async () => {}) {
    const original = globalThis.fetch;
    let opened = 0, closed = 0;
    globalThis.fetch = async (url, options) => {
      expect(url.endsWith("?diagnostics=summary")).toBe(true);
      expect(JSON.parse(options.body)).toEqual([]);
      return Response.json({ diagnostics: { snapshot_version: "999999" } });
    };
    const open = apiKey => {
      expect(apiKey).toBe("test");
      opened++;
      return { publishMany, flush, close: async () => { closed++; } };
    };
    try {
      await run((state, save = async () => {}, now = state.history?.end, historyMs) =>
        seedDemoHistory("test", state, save, 1, now, historyMs, open, 4));
      expect(closed).toBe(opened);
    } finally { globalThis.fetch = original; }
  }
  const committed = events => events.map(() => ({ status: "committed" }));

  test("resumes bounded gRPC history batches and skips completed backfill", async () => {
    let events = 0, batches = 0;
    const state = { history: { next: 0, end: 2 * 60_000, complete: false } };
    await withProducer(async body => {
      events += body.length; batches++;
      expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThanOrEqual(8 * 1024 * 1024);
      return committed(body);
    }, async seed => {
      expect(await seed(state, undefined, 120_000)).toBe(events);
      expect(batches).toBe(1);
      expect(state.history.complete).toBe(true);
      expect(await seed(state, undefined, 120_000)).toBe(0);
      expect(batches).toBe(1);
      state.lastTick = 120_000;
      const previousEvents = events;
      await seed(state, undefined, 130_000);
      expect(events - previousEvents).toBe(gameEvents(125_000).length);
      expect(HISTORY_MS / TICK_MS).toBe(17_280);
    });
  });
  test("the shorter Docker demo window bounds both first seed and long restarts", async () => {
    const state = {};
    const starts = [];
    await withProducer(async body => {
      starts.push(body[0].timestamp);
      return committed(body);
    }, async seed => {
      for (const end of [HISTORY_MS, 2 * HISTORY_MS]) {
        await seed(state, undefined, end, 2 * TICK_MS);
        expect(state.history.complete).toBe(true);
      }
      expect(starts).toEqual([HISTORY_MS - 2 * TICK_MS, 2 * HISTORY_MS - 2 * TICK_MS]);
    });
  });

  test("resumes an interrupted wave at the first unattempted tick and persists recovery before publishing", async () => {
    const next = start + 2 * TICK_MS;
    const end = next + TICK_MS;
    const state = { history: { next: start, end, pending: { end: next }, complete: false } };
    const saved = [];
    await withProducer(events => {
      expect(saved[0]).toEqual({ next, end, complete: false });
      expect(saved.at(-1).pending).toEqual({ end });
      expect(events).toEqual(gameEvents(next));
      return committed(events);
    }, async seed => {
      expect(await seed(state, async () => saved.push(structuredClone(state.history)), end)).toBe(gameEvents(next).length);
      expect(saved.at(-1)).toEqual({ next: end, end, complete: true });
      expect(await seed(state, undefined, end)).toBe(0);
    });
  });

  test("restart includes downtime after the interrupted window and respects the history cap", async () => {
    const end = start + 10 * TICK_MS;
    for (const next of [start, end - TICK_MS]) {
      const state = { history: { next, end, complete: false } };
      const now = end + TICK_MS;
      const expected = [...gameEvents(end - TICK_MS), ...gameEvents(end)];
      await withProducer(events => {
        expect(events).toEqual(expected);
        return committed(events);
      }, async seed => {
        expect(await seed(state, undefined, now, 2 * TICK_MS)).toBe(expected.length);
        expect(state.history).toEqual({ next: now, end: now, complete: true });
      });
    }
  });

  test("an interrupted final wave is never replayed and malformed ranges fail closed", async () => {
    const end = start + TICK_MS;
    await withProducer(() => { throw new Error("unexpected publish"); }, async seed => {
      for (const pending of [true, null, {}, { end: start }, { end: end + TICK_MS }, { end: end - 1 }]) {
        const state = { history: { next: start, end, pending, complete: false } };
        await expect(seed(state, undefined, end)).rejects.toThrow("Invalid demo history checkpoint");
      }
      const state = { history: { next: start, end, pending: { end }, complete: false } };
      expect(await seed(state, undefined, start)).toBe(0);
      await postDemoTick("key", state, async () => { throw new Error("overlapping tick"); }, 1, start);
      expect(state.lastTick).toBeUndefined();
      expect(state.history).toEqual({ next: end, end, complete: true });
    });
  });

  test("Ctrl-C drains active requests and stops before the next publish", async () => {
    const end = start + 60 * 60_000;
    const state = { history: { next: start, end, complete: false } };
    let saved, calls = 0;
    const save = async () => { saved = structuredClone(state.history); };
    const listeners = process.listenerCount("SIGINT");
    await withProducer(events => {
      if (++calls === 1) process.emit("SIGINT", "SIGINT");
      return committed(events);
    }, async seed => {
      await expect(seed(state, save, end)).rejects.toThrow("Demo backfill interrupted");
      expect(calls).toBe(1);
      expect(saved.next).toBeGreaterThan(start);
      expect(saved.next).toBeLessThan(end);
      expect(saved.pending).toBeUndefined();
      expect(saved.complete).toBe(false);
      expect(process.listenerCount("SIGINT")).toBe(listeners);
    });
  });

  test("termination before dispatch rolls back intent, while a lost reply leaves a resumable interval", async () => {
    for (const beforeDispatch of [true, false]) {
      const end = start + TICK_MS;
      const state = { history: { next: start, end, complete: false } };
      let saved, calls = 0;
      const save = async () => {
        saved = structuredClone(state.history);
        if (beforeDispatch && saved.pending) process.emit("SIGTERM", "SIGTERM");
      };
      await withProducer(() => {
        calls++;
        process.emit("SIGTERM", "SIGTERM");
        throw new Error("engine closed");
      }, async seed => {
        await expect(seed(state, save, end)).rejects.toThrow("Demo backfill interrupted");
        expect(calls).toBe(beforeDispatch ? 0 : 1);
        expect(saved.next).toBe(start);
        expect(saved.pending).toEqual(beforeDispatch ? undefined : { end });
      });
    }
  });

  test("failed receipts before shutdown remain failures even when flush is blocked", async () => {
    const state = { history: { next: start, end: start + 30 * 60_000, complete: false } };
    const barrier = Promise.withResolvers();
    let calls = 0;
    await withProducer(async events => {
      if (++calls === 2) return events.map(() => ({ status: "failed" }));
      await barrier.promise;
      return committed(events);
    }, async seed => {
      const result = seed(state);
      await Bun.sleep(1);
      expect(calls).toBeGreaterThanOrEqual(2);
      process.emit("SIGTERM", "SIGTERM");
      barrier.resolve();
      await expect(result).rejects.toThrow("committed acknowledgements");
      expect(state.history.pending.failed).toBe(true);
    }, () => barrier.promise);
  });

  test("the first signal determines the exit code and delivery failure cutoff", async () => {
    const state = { history: { next: start, end: start + TICK_MS, complete: false } };
    await withProducer(async () => {
      process.emit("SIGINT", "SIGINT");
      await Bun.sleep(1);
      process.emit("SIGTERM", "SIGTERM");
      throw new Error("engine stopped");
    }, async seed => {
      await expect(seed(state)).rejects.toMatchObject({ exitCode: 130 });
      expect(state.history.pending.failed).toBeUndefined();
    });
  });

  test("a crashed Node worker blocks replay while surviving writes drain", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "demo-worker-exit-"));
    try {
      await mkdir(path.join(cwd, "scripts"));
      for (const file of ["demo.mjs", "demo-history-worker.mjs", "demo-game.mjs", "demo-dashboards.mjs"]) {
        await copyFile(new URL(file, import.meta.url), path.join(cwd, "scripts", file));
      }
      // Use the real Node worker boundary. The first request cannot finish
      // until the coordinator has persisted the second worker's failure.
      await mkdir(path.join(cwd, "sdks/typescript/dist"), { recursive: true });
      await writeFile(path.join(cwd, "sdks/typescript/dist/index.js"), `
        const { existsSync } = require("node:fs");
        exports.IngestClient = class {
          async publishMany(events) {
            if (events[0].timestamp !== 0) process.exit(17);
            while (!existsSync("failed")) await new Promise(resolve => setTimeout(resolve, 10));
            return events.map(() => ({ status: "committed" }));
          }
          async flush() {}
          async close() {}
        };
      `);
      await writeFile(path.join(cwd, "run.mjs"), `
        import assert from "node:assert/strict";
        import { writeFile } from "node:fs/promises";
        import { syncBuiltinESMExports } from "node:module";
        import os from "node:os";
        os.availableParallelism = () => 2;
        syncBuiltinESMExports();
        const { seedDemoHistory } = await import("./scripts/demo.mjs");
        process.env.BAYOU_INGEST_ENDPOINT = "127.0.0.1:9090";
        globalThis.fetch = async () => Response.json({ diagnostics: { snapshot_version: "999999" } });
        const state = { history: { next: 0, end: 400000, complete: false } };
        const save = async () => {
          if (state.history.pending?.failed) await writeFile("failed", JSON.stringify(state));
        };
        const seed = () => seedDemoHistory("test", state, save, 1, 400000, 400000, undefined, 2);
        await assert.rejects(seed(), /worker exited with code 17/);
        assert.deepEqual(state.history, { next: 200000, end: 400000, complete: false,
          pending: { end: 400000, failed: true } });
        await assert.rejects(seed(), /refusing to replay/);
      `);
      await promisify(execFile)("node", ["run.mjs"], { cwd, timeout: 10000, killSignal: "SIGKILL" });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }, 15000);

  test("a failed flush cannot be silently replayed", async () => {
    let publishes = 0;
    const state = { history: { next: 0, end: 60_000, complete: false } };
    await withProducer(events => { publishes++; return committed(events); }, async seed => {
      await expect(seed(state)).rejects.toThrow("response lost");
      expect(state.history.pending).toEqual({ end: 60_000, failed: true });
      await expect(seed(state)).rejects.toThrow("refusing to replay");
      expect(publishes).toBe(1);
    }, async () => { throw new Error("response lost after possible commit"); });
  });

  test("unmatched events are valid but incomplete or uncommitted receipts block advancement", async () => {
    for (const status of ["nothing_to_write", "buffered", "partial", "unknown", "rejected", "failed", "missing"]) {
      const state = { history: { next: start, end: start + TICK_MS, complete: false } };
      await withProducer(events => status === "missing" ? [] : events.map(() => ({ status })), async seed => {
        if (status === "nothing_to_write") expect(await seed(state)).toBeGreaterThan(0);
        else {
          await expect(seed(state)).rejects.toThrow("committed acknowledgements");
          expect(state.history.next).toBe(start);
          expect(state.history.pending).toBeDefined();
        }
      });
    }
  });

  test("history batching preserves every tick and bounds requests across a full day", () => {
    let next = start, count = 0, requests = 0;
    for (const batch of demoHistoryBatches(start, start + HISTORY_MS, 3)) {
      expect(batch.events.length).toBeLessThanOrEqual(8_000);
      expect(Buffer.byteLength(JSON.stringify(batch.events))).toBeLessThanOrEqual(8 * 1024 * 1024);
      const expected = [];
      for (let at = next; at < batch.next; at += TICK_MS) expected.push(...gameEvents(at, 3));
      expect(batch.events).toEqual(expected);
      next = batch.next;
      count += batch.events.length;
      requests++;
    }
    expect(next).toBe(start + HISTORY_MS);
    expect(count).toBeGreaterThan(2_000_000);
    expect(requests).toBeLessThan(450);
  }, 60_000);

  test("refills free slots while only checkpointing the contiguous prefix", async () => {
    const state = { history: { next: start, end: start + 60 * 60_000, complete: false } };
    const pending = [];
    let saved;
    const save = async () => { saved = structuredClone(state.history); };
    await withProducer(events => {
      const request = Promise.withResolvers();
      pending.push({ start: events[0].timestamp, finish: () => request.resolve(committed(events)) });
      return request.promise;
    }, async seed => {
      const result = seed(state, save);
      await Bun.sleep(1);
      expect(pending).toHaveLength(4);
      pending[1].finish();
      await Bun.sleep(1);
      expect(pending).toHaveLength(5);
      expect(saved.next).toBe(start);
      expect(saved.pending.end).toBeGreaterThan(pending[4].start);
      pending[0].finish();
      await Bun.sleep(1);
      expect(pending).toHaveLength(6);
      expect(saved.next).toBe(pending[2].start);
      process.emit("SIGINT", "SIGINT");
      for (const request of pending.slice(2)) request.finish();
      await expect(result).rejects.toThrow("Demo backfill interrupted");
      expect(saved.pending).toBeUndefined();
      expect(saved.next).toBeGreaterThan(pending[5].start);
    });
  });

  test("a stalled first request bounds the entire uncertain interval", async () => {
    const state = { history: { next: start, end: start + 60 * 60_000, complete: false } };
    const blocked = Promise.withResolvers();
    let calls = 0;
    await withProducer(async events => {
      if (++calls === 1) await blocked.promise;
      return committed(events);
    }, async seed => {
      const result = seed(state);
      await Bun.sleep(1);
      expect(calls).toBe(8);
      expect(state.history.next).toBe(start);
      expect(state.history.pending.end).toBe(start + 8 * 40 * TICK_MS);
      blocked.resolve();
      expect(await result).toBeGreaterThan(0);
      expect(state.history.complete).toBe(true);
      expect(state.history.pending).toBeUndefined();
    });
  });

  test("rejects invalid concurrency before touching the checkpoint", async () => {
    for (const width of [0, -1, 0.5, NaN, 65]) {
      const state = {};
      await expect(seedDemoHistory("test", state, async () => {}, 1, start, TICK_MS, undefined, width))
        .rejects.toThrow("BAYOU_DEMO_BACKFILL_CONCURRENCY");
      expect(state).toEqual({});
    }
  });

  test("drains active requests after failure and keeps its durable uncertain interval", async () => {
    const state = { history: { next: start, end: start + 30 * 60_000, complete: false } };
    const pending = [];
    const batches = demoHistoryBatches(start, state.history.end);
    let buffered = [];
    let saved;
    const save = async () => { saved = structuredClone(state); };
    await withProducer(events => {
      expect(saved.history.pending.end).toBeGreaterThan(start);
      buffered.push(...events);
      return committed(events);
    }, async seed => {
      let settled = false;
      const result = seed(state, save).then(
        () => { settled = true; return undefined; },
        error => { settled = true; return error; },
      );
      await Bun.sleep(1);
      expect(pending.length).toBe(4);
      expect(buffered).toHaveLength(0);
      for (const request of pending) expect(request.events).toEqual(batches.next().value.events);
      pending[1].reject(new Error("response lost"));
      pending[3].resolve();
      await Bun.sleep(1);
      expect(settled).toBe(false);
      expect(saved.history.next).toBe(start);
      expect(saved.history.pending.failed).toBe(true);
      await expect(seed(structuredClone(saved))).rejects.toThrow("refusing to replay");
      process.emit("SIGINT", "SIGINT");
      pending[0].resolve();
      pending[2].resolve();
      expect((await result).message).toBe("response lost");
      expect(state).toEqual(saved);
      expect(state.history.complete).toBe(false);
      await expect(seed(saved, save)).rejects.toThrow("refusing to replay");
      expect(pending.length).toBe(4);
    }, () => {
      const events = buffered;
      buffered = [];
      return new Promise((resolve, reject) => pending.push({ events, resolve, reject }));
    });
  });

  test("does not send a request when its pending checkpoint cannot be saved", async () => {
    let publishes = 0;
    const state = { history: { next: start, end: start + 60_000, complete: false } };
    await withProducer(events => { publishes++; return committed(events); }, async seed => {
      await expect(seed(state, async () => {
        if (state.history.pending) throw new Error("disk full");
      })).rejects.toThrow("disk full");
      expect(publishes).toBe(0);
    });
  });
});
