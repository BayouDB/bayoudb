#!/usr/bin/env node
// Support script for `just demo` — the one-command demonstration stack.
//
//   node scripts/demo.mjs env      ensure .env holds working demo credentials
//   node scripts/demo.mjs host     print the advertised hostname or LAN IPv4
//   node scripts/demo.mjs seed     author the demo metric, backfill an hour of
//                                  events, and write Grafana provisioning
//   node scripts/demo.mjs traffic  keep posting live events until killed
//
// Everything it writes outside .env lands in git-ignored paths: the demo query
// key is a real credential for the running deployment, so it never becomes a
// committed constant.

import { randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const envPath = path.join(root, ".env");
const statePath = path.join(root, ".demo/state.json");
const provisioningRoot = path.join(root, "docker/grafana/provisioning");

const DEMO_EVENT_NAME = "login";
const DESCRIPTOR_NAME = "Demo Descriptor";
const PREVIOUS_DESCRIPTOR_NAME = "Demo login events";
const DEFINITION_NAME = "demo_login_duration";
const DATASOURCE_UID = "bayoudb-demo";
const GRANULARITY_SECONDS = 30;
const BACKFILL_MINUTES = 60;
const DEMO_TIMESTAMP_SOURCE = { kind: "field", path: "timestamp", encoding: "epochMillis", onFailure: "wallClockFallback" };
const DEMO_DESCRIPTOR_SELECTORS = [{ path: "eventName" }];
const DEMO_LOGIN_BINDING = [{
  path: "eventName",
  values: [{ type: "string", value: DEMO_EVENT_NAME }],
}];


const SERIES = [
  { region: "us", platform: "pc", base: 40 },
  { region: "us", platform: "mobile", base: 75 },
  { region: "eu", platform: "pc", base: 55 },
  { region: "eu", platform: "mobile", base: 95 },
];

const INVALID_DEMO_HOST =
  "BAYOU_DEMO_HOST must be a hostname or non-loopback IPv4 address without a scheme, port, or path";
const MISSING_DEMO_HOST =
  "Could not determine a remotely reachable demo host; set BAYOU_DEMO_HOST to this machine's LAN IPv4 or hostname";

function isUsableIpv4(value) {
  if (!isIPv4(value)) return false;
  const [first, second] = value.split(".").map(Number);
  return value !== "0.0.0.0"
    && first !== 127
    && !(first === 169 && second === 254)
    && !(first >= 224 && first <= 239);
}

function isDnsHostname(value) {
  if (value.length > 253 || value.toLowerCase() === "localhost" || value.toLowerCase().endsWith(".localhost")) {
    return false;
  }
  if (/^[0-9.]+$/.test(value)) return false;
  return value.split(".").every(
    (label) => label.length > 0
      && label.length <= 63
      && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label),
  );
}

function validateExplicitDemoHost(value) {
  if (value !== value.trim() || /\s/.test(value) || (!isUsableIpv4(value) && !isDnsHostname(value))) {
    throw new Error(INVALID_DEMO_HOST);
  }
  return value;
}

export function selectDemoHost(explicitHost, routedIpv4, interfaceIpv4s) {
  if (explicitHost !== undefined && explicitHost !== "") return validateExplicitDemoHost(explicitHost);
  if (routedIpv4 !== undefined && isUsableIpv4(routedIpv4)) return routedIpv4;
  const fallback = interfaceIpv4s.filter(isUsableIpv4).sort()[0];
  if (fallback) return fallback;
  throw new Error(MISSING_DEMO_HOST);
}

async function routedDemoIpv4() {
  return new Promise((resolve) => {
    const socket = createSocket("udp4");
    let settled = false;
    const finish = (address) => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners("error");
      try {
        socket.close(() => resolve(address));
      } catch {
        resolve(address);
      }
    };

    socket.once("error", () => finish(undefined));
    socket.connect(53, "1.1.1.1", () => {
      const address = socket.address();
      finish(typeof address === "object" ? address.address : undefined);
    });
  });
}

export async function detectDemoHost(explicitHost = process.env.BAYOU_DEMO_HOST) {
  if (explicitHost !== undefined && explicitHost !== "") {
    return selectDemoHost(explicitHost, undefined, []);
  }
  const routedIpv4 = await routedDemoIpv4();
  const interfaceIpv4s = Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .filter((entry) => entry.family === "IPv4" && !entry.internal)
    .map((entry) => entry.address);
  return selectDemoHost(undefined, routedIpv4, interfaceIpv4s);
}

// ---------------------------------------------------------------------------
// .env
// ---------------------------------------------------------------------------

/** A value the deployment cannot actually use — .env.example ships these. */
function isPlaceholder(value) {
  return value === undefined || value === "" || value.startsWith("replace-with-");
}

function readAssignment(text, key) {
  const match = text.match(new RegExp(`^${key}=(.*)$`, "m"));
  return match?.[1]?.trim();
}

function setAssignment(text, key, value) {
  const line = `${key}=${value}`;
  const pattern = new RegExp(`^${key}=.*$`, "m");
  return pattern.test(text) ? text.replace(pattern, line) : `${text.replace(/\n*$/, "\n")}${line}\n`;
}

function queryKey() {
  return `byq_${randomBytes(32).toString("base64url")}`;
}

export function ensureDemoAuthEnvironment(text, generatedAuthSecret) {
  const configuredControlPlaneUrl = readAssignment(text, "BAYOU_CONTROL_PLANE_URL");
  const configuredPublicUrl = readAssignment(text, "BAYOU_PUBLIC_URL");
  const legacyDefaultOrigin = "http://127.0.0.1:3000";
  const defaultControlPlaneUrl = "http://127.0.0.1:3100";
  const migrateLegacyDefault =
    configuredControlPlaneUrl === legacyDefaultOrigin
    && (configuredPublicUrl === undefined || configuredPublicUrl === legacyDefaultOrigin);
  const controlPlaneUrl = migrateLegacyDefault
    ? defaultControlPlaneUrl
    : configuredControlPlaneUrl ?? defaultControlPlaneUrl;
  if (migrateLegacyDefault) {
    text = setAssignment(text, "BAYOU_CONTROL_PLANE_URL", controlPlaneUrl);
  }
  const demoValues = {
    BAYOU_ADMIN_USERNAME: "admin",
    BAYOU_ADMIN_PASSWORD: "bayoudb-demo-admin",
    BAYOU_AUTH_SECRET: generatedAuthSecret,
    BAYOU_PUBLIC_URL: controlPlaneUrl,
    BAYOU_ENGINE_SYNC_TOKEN: `demo-${randomBytes(24).toString("base64url")}`,
    BAYOU_VALIDATION_INGEST_TOKEN: `demo-${randomBytes(24).toString("base64url")}`,
    BAYOU_VALIDATION_INGEST_URL: "http://127.0.0.1:8080/ingest/validation",
  };
  for (const [key, value] of Object.entries(demoValues)) {
    const current = readAssignment(text, key);
    const legacyDemoPassword = key === "BAYOU_ADMIN_PASSWORD" && current === "admin";
    const legacyDefaultPublicOrigin = key === "BAYOU_PUBLIC_URL"
      && current === legacyDefaultOrigin
      && current !== controlPlaneUrl;
    if (isPlaceholder(current) || legacyDemoPassword || legacyDefaultPublicOrigin) {
      text = setAssignment(text, key, value);
    }
  }
  return text;
}

async function ensureEnv() {
  const existing = await readFile(envPath, "utf8").catch(() => null);
  let text = existing ?? `${await readFile(path.join(root, ".env.example"), "utf8")}`;
  const created = existing === null;

  // Migrate the known legacy demo password because Better Auth refuses to
  // bootstrap a new account with it. Custom non-placeholder credentials remain
  // untouched.
  text = ensureDemoAuthEnvironment(text, randomBytes(32).toString("base64url"));

  // The raw query key lives here rather than in .demo/ so that it and the
  // bootstrap inserts into the default organization can never drift apart.
  if (isPlaceholder(readAssignment(text, "BAYOU_DEMO_QUERY_KEY"))) {
    text = text.includes("BAYOU_DEMO_QUERY_KEY")
      ? text
      : `${text.replace(/\n*$/, "\n")}\n# Written by 'just demo'. Machine Query API credential provisioned into the\n# local Grafana datasource; revoke it in the console and delete this line to replace it. Demo-only — production keys are minted per consumer.\n`;
    text = setAssignment(text, "BAYOU_DEMO_QUERY_KEY", queryKey());
  }
  if (isPlaceholder(readAssignment(text, "BAYOU_STORAGE_ENCRYPTION_KEY"))) {
    const localKey = await readFile(path.join(root, ".local/storage-encryption-key"), "utf8").catch(() => "");
    text = setAssignment(text, "BAYOU_STORAGE_ENCRYPTION_KEY", /^[A-Za-z0-9+/]{43}=$/.test(localKey) ? localKey : randomBytes(32).toString("base64"));
  }

  await writeFile(envPath, text, { mode: 0o600 });
  console.log(created
    ? "==> Wrote .env with demo credentials"
    : "==> Reused .env (filled placeholders and migrated known legacy demo defaults)");
}

// ---------------------------------------------------------------------------
// Control plane
// ---------------------------------------------------------------------------

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} must be set — run 'just demo' rather than this script directly`);
  return value;
}

const controlOrigin = () => required("BAYOU_CONTROL_PLANE_URL").replace(/\/$/, "");
const publicControlOrigin = () => required("BAYOU_PUBLIC_URL").replace(/\/$/, "");
export function localEngineOrigin(bindAddress) {
  const origin = new URL(`http://${bindAddress}`);
  if (origin.hostname === "0.0.0.0") origin.hostname = "127.0.0.1";
  return origin.origin;
}

const engineOrigin = () => localEngineOrigin(process.env.BAYOU_ENGINE_ADDR ?? "127.0.0.1:8080");

export async function control(cookie, method, pathname, body) {
  const targetOrigin = controlOrigin();
  const origin = publicControlOrigin();
  const response = await fetch(`${targetOrigin}${pathname}`, {
    method,
    headers: { "content-type": "application/json", origin, ...(cookie ? { cookie } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const error = new Error(`${method} ${pathname} failed (${response.status}): ${await response.text()}`);
    error.status = response.status;
    throw error;
  }
  return response.json();
}

export async function login(identifier = required("BAYOU_ADMIN_USERNAME"), password = required("BAYOU_ADMIN_PASSWORD")) {
  const targetOrigin = controlOrigin();
  const origin = publicControlOrigin();
  const response = await fetch(`${targetOrigin}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ identifier, password }),
  });
  if (!response.ok) throw new Error(`Demo login failed (${response.status}): ${await response.text()}`);
  const cookie = response.headers.get("set-cookie")?.split(";", 1)[0];
  if (!cookie) throw new Error("Demo login did not set a session cookie");
  return cookie;
}

async function readState() {
  return JSON.parse(await readFile(statePath, "utf8").catch(() => "{}"));
}

async function writeState(state) {
  await mkdir(path.dirname(statePath), { recursive: true });
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

/**
 * The namespace the demo files its objects in. `default` is whichever row the
 * deployment marked `isDefault`; its UUID is generated by the migration, so it
 * is discovered every run rather than written down.
 */
export async function defaultNamespaceId(cookie) {
  const { namespaces } = await control(cookie, "GET", "/api/control/namespaces");
  const fallback = namespaces.find((item) => item.isDefault);
  if (!fallback) throw new Error("The deployment has no default namespace");
  return fallback.id;
}

/**
 * Query credentials discover their scope through Query API metadata, not the
 * authenticated control plane. That keeps this machine request valid when the
 * two surfaces eventually receive different authorization policies.
 */
async function defaultQueryNamespaceId() {
  const response = await fetch(`${controlOrigin()}/api/query/v1/metadata`, {
    headers: { authorization: `Bearer ${required("BAYOU_DEMO_QUERY_KEY")}` },
  });
  if (!response.ok) throw new Error(`Query namespace discovery failed (${response.status}): ${await response.text()}`);
  const { namespaces } = await response.json();
  const fallback = namespaces.find((item) => item.isDefault);
  if (!fallback) throw new Error("The Query API returned no default namespace");
  return fallback.id;
}

/** Re-running `just demo` must not pile up duplicate demo objects. */
function isLegacyDemoLoginSelector(selectors) {
  return selectors.length === 1
    && selectors[0]?.path === "eventName"
    && selectors[0]?.expected?.type === "string"
    && selectors[0]?.expected?.value === DEMO_EVENT_NAME;
}

function timestampSourceFromDescriptor(descriptor) {
  if (descriptor.timestampSource === "wall_clock") return { kind: "wallClock" };
  if (
    descriptor.timestampSource !== "field"
    || !descriptor.timestampPath
    || !descriptor.timestampEncoding
    || !descriptor.timestampFailurePolicy
  ) {
    throw new Error(`Demo descriptor ${descriptor.id} has an invalid timestamp default`);
  }
  return {
    kind: "field",
    path: descriptor.timestampPath,
    encoding: {
      epoch_seconds: "epochSeconds",
      epoch_millis: "epochMillis",
      iso8601: "iso8601",
    }[descriptor.timestampEncoding],
    onFailure: {
      wall_clock_fallback: "wallClockFallback",
      reject_output: "rejectOutput",
    }[descriptor.timestampFailurePolicy],
  };
}

export async function ensureDescriptor(cookie, name = DESCRIPTOR_NAME) {
  const { descriptors } = await control(cookie, "GET", "/api/control/descriptors");
  let descriptor = descriptors.find((item) => item.name === name)
    ?? (name === DESCRIPTOR_NAME ? descriptors.find((item) => item.name === PREVIOUS_DESCRIPTOR_NAME) : undefined);
  if (!descriptor) {
    const created = await control(cookie, "POST", "/api/control/descriptors", {
      name,
      selectors: DEMO_DESCRIPTOR_SELECTORS,
      timestampSource: DEMO_TIMESTAMP_SOURCE,
    });
    descriptor = {
      id: created.value.descriptorId,
      revision: created.value.revision,
      enabled: true,
    };
  } else if (descriptor.name !== name || isLegacyDemoLoginSelector(descriptor.selectors)) {
    const updated = await control(cookie, "PATCH", `/api/control/descriptors/${descriptor.id}`, {
      name,
      selectors: isLegacyDemoLoginSelector(descriptor.selectors) ? DEMO_DESCRIPTOR_SELECTORS : descriptor.selectors,
      timestampSource: timestampSourceFromDescriptor(descriptor),
      revision: descriptor.revision,
    });
    descriptor.revision = updated.value.revision;
  }
  // The demo object is user-manageable. Restore it when a previous run's
  // descriptor was disabled, otherwise creating the enabled metric below is
  // correctly rejected as unscheduled.
  if (!descriptor.enabled) {
    const enabled = await control(cookie, "PATCH", `/api/control/descriptors/${descriptor.id}`, {
      enabled: true,
      revision: descriptor.revision,
    });
    descriptor.revision = enabled.value.revision;
    descriptor.enabled = true;
  }
  return descriptor.id;
}

export async function ensureDefinition(cookie, descriptorId, namespaceId, name = DEFINITION_NAME) {
  const draft = {
    namespaceId,
    name,
    description: "Created by 'just demo'. Delete it freely — the demo recreates it.",
    enabled: true,
    descriptors: [{ descriptorId, keyBinding: DEMO_LOGIN_BINDING }],
    valueExpression: "duration_ms",
    filterExpression: null,
    valueType: "numeric",
    rowSource: { kind: "event" },
    granularitySeconds: GRANULARITY_SECONDS,
    labels: [
      { name: "region", path: "region", source: "event" },
      { name: "platform", path: "platform", source: "event" },
    ],
    // Field timestamps let the demo backfill an hour of history in one POST;
    // wall-clock events would all land in the current bucket.
    timestampSource: DEMO_TIMESTAMP_SOURCE,
  };
  const { definitions } = await control(cookie, "GET", `/api/control/definitions?namespaceId=${namespaceId}`);
  const existing = definitions.find((item) => item.name === name);
  if (!existing) {
    const created = await control(cookie, "POST", "/api/control/definitions", draft);
    return created.value.definitionId;
  }
  const scheduledOnDemoDescriptor = existing.descriptors.some((descriptor) => (
    descriptor.id === descriptorId
    && descriptor.enabled
    && JSON.stringify(descriptor.keyBinding) === JSON.stringify(DEMO_LOGIN_BINDING)
  ));
  if (!existing.enabled || !scheduledOnDemoDescriptor) {
    await control(cookie, "PATCH", `/api/control/definitions/${existing.id}`, {
      ...draft,
      revision: existing.revision,
    });
  }
  return existing.id;
}

export async function ensureIngestionKey(cookie, savedState) {
  const state = savedState ?? await readState();
  const { ingestionKeys } = await control(cookie, "GET", "/api/control/ingestion-keys");
  const live = ingestionKeys.find((item) => item.id === state.ingestionKeyId && !item.revokedAt);
  if (live && state.ingestionKey) return { id: live.id, apiKey: state.ingestionKey };
  const created = await control(cookie, "POST", "/api/control/ingestion-keys", { name: `Demo producer ${new Date().toISOString().slice(0, 16)}` });
  return { id: created.value.id, apiKey: created.value.apiKey };
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

function event(series, timestampMillis, scale = 1) {
  // A deterministic wobble plus an occasional slow request: enough shape for a
  // percentile panel to look like something, without pulling in a PRNG.
  const phase = Math.sin(timestampMillis / 600_000) * 0.25;
  const jitter = (Math.random() - 0.5) * 0.2;
  const spike = Math.random() < 0.02 ? 4 : 1;
  return {
    eventName: "login",
    appName: "web",
    duration_ms: Math.round(series.base * scale * (1 + phase + jitter) * spike * 10) / 10,
    platform: series.platform,
    region: series.region,
    timestamp: timestampMillis,
  };
}

export async function ingest(apiKey, events) {
  const response = await fetch(`${engineOrigin()}/ingest`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify(events),
  });
  if (!response.ok) throw new Error(`Ingest failed (${response.status}): ${await response.text()}`);
  return response.json();
}

/**
 * The engine authorizes keys from its polled snapshot, so a key minted seconds
 * ago is rejected until the next poll lands. Retry rather than sleep blindly.
 */
export async function ingestWhenAuthorized(apiKey, events, timeoutMillis = 90_000) {
  const deadline = Date.now() + timeoutMillis;
  for (;;) {
    try {
      return await ingest(apiKey, events);
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

export function backfill(scale = 1) {
  const now = Date.now();
  const start = now - BACKFILL_MINUTES * 60_000;
  const events = [];
  for (let at = start; at <= now; at += GRANULARITY_SECONDS * 1000) {
    for (const series of SERIES) for (let index = 0; index < 3; index += 1) events.push(event(series, at, scale));
  }
  return events;
}

export function liveEvents(scale = 1) {
  const now = Date.now();
  return SERIES.flatMap(series => [event(series, now, scale), event(series, now, scale)]);
}

// ---------------------------------------------------------------------------
// Grafana provisioning
// ---------------------------------------------------------------------------

function panel({ id, title, description, gridPos, datasourceUid, aggregations, groupBy = [], unit, timeMode = "series", repeat }) {
  return {
    id, title, description,
    type: timeMode === "range" ? "stat" : "timeseries",
    gridPos,
    datasource: { type: "bayoudb-datasource", uid: datasourceUid },
    ...(repeat ? { repeat, repeatDirection: "h", maxPerRow: 2 } : {}),
    fieldConfig: { defaults: { unit, ...(timeMode === "series" ? { custom: { lineWidth: 2, fillOpacity: 8, showPoints: "never" } } : { decimals: unit === "ms" ? 1 : 0 }) }, overrides: [] },
    options: timeMode === "range"
      ? { reduceOptions: { calcs: ["lastNotNull"], fields: "", values: false }, colorMode: "none", graphMode: "none" }
      : { legend: { displayMode: "list", placement: "bottom", calcs: [] }, tooltip: { mode: "multi", sort: "desc" } },
    targets: [{
      refId: "A",
      namespaceId: "$namespace",
      sourceKind: "metric",
      definitionId: "$metric",
      version: { mode: "current" },
      aggregations: aggregations.map((aggregation) => groupBy.length ? { ...aggregation, groupBy } : aggregation),
      filters: [
        { label: "region", op: "in", values: ["$region"] },
        { label: "platform", op: "in", values: ["$platform"] },
      ],
      ...(timeMode === "range" ? { timeMode } : { bucketSeconds: "$granularity" }),
    }],
  };
}

/** The same dashboard is provisioned locally and exercised by Grafana acceptance. */
export function buildDemoDashboard(namespaceId, definitionId, datasourceUid = DATASOURCE_UID) {
  const datasource = { type: "bayoudb-datasource", uid: datasourceUid };
  const binding = (name, value) => ({ name, type: "constant", hide: 2, query: value,
    current: { text: value, value }, options: [{ text: value, value, selected: true }] });
  const variable = (name, label, query, description, multi = true) => ({
    name, label, description, type: "query", datasource, refresh: 2, sort: 1,
    query: { refId: name, namespaceId: "$namespace", definitionId: "$metric", ...query },
    multi, includeAll: multi, allValue: null,
    current: multi ? { text: ["All"], value: ["$__all"] } : { text: "region", value: "region" },
    options: [],
  });
  return {
    uid: "bayoudb-demo-dashboard",
    title: "BayouDB demo — login duration",
    description: "Explore reusable dashboards: chained Region and Platform filters, dynamic grouping, and a chart repeated for each selected region.",
    tags: ["bayoudb", "templating"],
    timezone: "browser",
    schemaVersion: 39,
    refresh: "30s",
    time: { from: "now-1h", to: "now" },
    templating: { list: [
      // Keep the fixture's identity stable; every visible choice is valid for this metric.
      binding("namespace", namespaceId), binding("metric", definitionId),
      variable("region", "Region", { queryType: "label_values", label: "region" }, "Choose one or more regions. All includes every region in the selected time range."),
      variable("platform", "Platform", { queryType: "label_values", label: "platform", filters: [{ label: "region", op: "in", values: ["$region"] }] }, "Platforms are discovered within the selected regions and time range."),
      variable("split", "Split by", { queryType: "labels" }, "Change how the duration chart groups its lines.", false),
      { name: "granularity", label: "Granularity", type: "interval", query: "30s,1m,5m,15m,1h", auto: false,
        description: "Time per chart point. Stats still summarize the entire range; refresh frequency is set separately.",
        current: { text: "1m", value: "1m" }, options: ["30s", "1m", "5m", "15m", "1h"].map((value) => ({ text: value, value, selected: value === "1m" })) },
    ] },
    panels: [
      { id: 10, title: "Explore the dashboard", type: "text", gridPos: { h: 4, w: 24, x: 0, y: 0 },
        options: { mode: "markdown", content: "Choose **Region** and **Platform** to filter every panel. Platform choices follow Region. **Split by** changes grouping; **Granularity** sets the time per chart point.\n\nRegional charts repeat for each selected region. Stats always summarize the entire time range. Auto-refresh runs every **30 seconds**; change it beside Refresh." } },
      panel({ id: 4, title: "Selected logins", description: "Total observations across the selected regions, platforms, and entire time range.", gridPos: { h: 4, w: 8, x: 0, y: 4 }, datasourceUid, aggregations: [{ kind: "count" }], unit: "none", timeMode: "range" }),
      panel({ id: 5, title: "Average duration", description: "Observation-weighted mean over the selected time range.", gridPos: { h: 4, w: 8, x: 8, y: 4 }, datasourceUid, aggregations: [{ kind: "avg" }], unit: "ms", timeMode: "range" }),
      panel({ id: 6, title: "p99 duration", description: "99th percentile across the selected regions, platforms, and entire time range.", gridPos: { h: 4, w: 8, x: 16, y: 4 }, datasourceUid, aggregations: [{ kind: "percentiles", values: [0.99] }], unit: "ms", timeMode: "range" }),
      panel({ id: 1, title: "Duration by ${split:text}", description: "Average and maximum duration. Change Split by to regroup both functions without editing this query.", gridPos: { h: 9, w: 12, x: 0, y: 8 }, datasourceUid, aggregations: [{ kind: "avg" }, { kind: "max" }], groupBy: ["$split"], unit: "ms" }),
      panel({ id: 2, title: "p50 / p99 · ${region:text}", description: "Percentiles across the selected regions and platforms, computed at the selected granularity.", gridPos: { h: 9, w: 12, x: 12, y: 8 }, datasourceUid, aggregations: [{ kind: "percentiles", values: [0.5, 0.99] }], unit: "ms" }),
      panel({ id: 3, title: "Logins by platform and region", gridPos: { h: 8, w: 24, x: 0, y: 17 }, datasourceUid, aggregations: [{ kind: "count" }], groupBy: ["platform", "region"], unit: "short" }),
      panel({ id: 7, title: "Duration · ${region:text}", description: "One copy per selected region. Each copy queries only its region while respecting the Platform selection.", gridPos: { h: 9, w: 12, x: 0, y: 25 }, datasourceUid, aggregations: [{ kind: "avg" }, { kind: "max" }], groupBy: ["platform"], unit: "ms", repeat: "region" }),
    ],
  };
}

export async function writeProvisioning(namespaceId, definitionId, targetRoot = provisioningRoot) {
  // Grafana logs a startup error for each provisioning directory it cannot
  // open, so the unused ones are created empty rather than left to look broken.
  for (const kind of ["datasources", "dashboards", "plugins", "alerting"]) {
    await mkdir(path.join(targetRoot, kind), { recursive: true });
  }

  // The datasource file is bind-mounted into a non-root Grafana container.
  // Keep the credential in the container environment so this file can be
  // world-readable without exposing the key on the host. The non-secret API
  // origin is also expanded from Compose so operators can override it.
  const datasourcePath = path.join(targetRoot, "datasources", "bayoudb.yaml");
  await writeFile(datasourcePath, `# Generated by 'just demo'. The API origin and Query API credential are supplied through the Grafana container environment.
apiVersion: 1
datasources:
  - name: BayouDB
    uid: ${DATASOURCE_UID}
    type: bayoudb-datasource
    access: proxy
    isDefault: true
    editable: true
    jsonData:
      apiUrl: $__env{BAYOU_GRAFANA_API_URL}
    secureJsonData:
      queryKey: $__env{BAYOU_DEMO_QUERY_KEY}
`);
  // writeFile preserves the mode of an existing file. Explicit chmod migrates
  // provisioning generated by older demos with mode 0600.
  await chmod(datasourcePath, 0o644);

  await writeFile(path.join(targetRoot, "dashboards", "bayoudb.yaml"), `# Generated by 'just demo'.
apiVersion: 1
providers:
  - name: BayouDB demo
    type: file
    allowUiUpdates: true
    options:
      path: /etc/grafana/provisioning/dashboards
      foldersFromFilesStructure: false
`);

  await writeFile(path.join(targetRoot, "dashboards", "bayoudb-demo.json"), `${JSON.stringify(buildDemoDashboard(namespaceId, definitionId), null, 2)}\n`);
}

// ---------------------------------------------------------------------------
// Subcommands
// ---------------------------------------------------------------------------

/**
 * Read the backfill back through the Query API with the same credential and
 * route Grafana's proxy uses. A green demo should mean data made it all the
 * way through, not just that the engine accepted a POST.
 */
export async function verifyQuery(namespaceId, definitionId, fromMillis, toMillis, queryKey = required("BAYOU_DEMO_QUERY_KEY")) {
  const response = await fetch(`${controlOrigin()}/api/query/v1`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${queryKey}` },
    body: JSON.stringify({
      namespaceId,
      source: {
        kind: "metric",
        definitionId,
        version: { mode: "current" },
        aggregation: { kind: "avg" },
      },
      from: new Date(fromMillis).toISOString(),
      to: new Date(toMillis).toISOString(),
      groupBy: ["region", "platform"],
      filters: [],
      seriesLimit: 1000,
      pointLimit: 50_000,
    }),
  });
  if (!response.ok) throw new Error(`Query API check failed (${response.status}): ${await response.text()}`);
  const body = await response.json();
  return { series: body.series.length, points: body.series.reduce((total, item) => total + item.points.length, 0) };
}

async function seed() {
  const cookie = await login();
  const namespaceId = await defaultNamespaceId(cookie);
  const descriptorId = await ensureDescriptor(cookie);
  const definitionId = await ensureDefinition(cookie, descriptorId, namespaceId);
  const key = await ensureIngestionKey(cookie);
  await writeState({ namespaceId, descriptorId, definitionId, ingestionKeyId: key.id, ingestionKey: key.apiKey });

  const events = backfill();
  console.log(`==> Waiting for the engine to poll the demo definition, then posting ${events.length} events`);
  const result = await ingestWhenAuthorized(key.apiKey, events);
  console.log(`==> Ingested ${result.accepted ?? events.length} events across ${BACKFILL_MINUTES} minutes of history`);

  const queryNamespaceId = await defaultQueryNamespaceId();
  if (queryNamespaceId !== namespaceId) throw new Error("Control and Query API disagree about the default namespace");
  const window = { from: events[0].timestamp - 1000, to: Date.now() + 1000 };
  const read = await verifyQuery(queryNamespaceId, definitionId, window.from, window.to);
  if (read.points === 0) throw new Error("The Query API returned no points for the events just ingested — see .demo/logs/engine.log");
  console.log(`==> Query API reads back ${read.points} points across ${read.series} series`);

  await writeProvisioning(namespaceId, definitionId);
  console.log(`==> Wrote Grafana provisioning for definition ${definitionId} in namespace ${namespaceId}`);
}

async function traffic() {
  const state = await readState();
  if (!state.ingestionKey) throw new Error("No demo ingestion key — run 'just demo' first");
  for (;;) {
    const events = liveEvents();
    try {
      await ingest(state.ingestionKey, events);
    } catch (error) {
      console.error(`traffic: ${error.message}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
}

async function printHost() {
  console.log(await detectDemoHost());
}

const commands = { env: ensureEnv, host: printHost, seed, traffic };
const invokedAsScript = process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedAsScript) {
  const command = commands[process.argv[2]];
  if (!command) {
    console.error(`usage: node scripts/demo.mjs <${Object.keys(commands).join("|")}>`);
    process.exit(2);
  }
  await command();
}
