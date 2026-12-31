#!/usr/bin/env node
// Support script for `just demo` — the one-command demonstration stack.
//
//   node scripts/demo.mjs env      ensure .env holds working demo credentials
//   node scripts/demo.mjs host     print the advertised hostname or LAN IPv4
//   node scripts/demo.mjs seed     author game metrics/equations, backfill a day of
//                                  events, and write Grafana provisioning
//                                  (--no-events provisions without sending events)
//   node scripts/demo.mjs ingestion-key  print the provisioned demo producer key
//   node scripts/demo.mjs traffic  keep posting live events until killed
//
// Demo credentials are real credentials for the running deployment. They are
// stored in git-ignored files rather than committed as constants.

import { randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { GAME, METRICS, EQUATIONS, TIMESTAMP_SOURCE, TICK_MS, HISTORY_MS, gameEvents, metricDraft, equationDraft } from "./demo-game.mjs";
import { DATASOURCE_UID, buildDemoDashboards } from "./demo-dashboards.mjs";


const root = path.resolve(import.meta.dirname, "..");
const envPath = path.join(root, ".env");
const statePath = path.join(root, ".demo/state.json");
const provisioningRoot = path.join(root, "docker/grafana/provisioning");

let desiredSnapshotVersion = 0n;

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
  const result = await response.json();
  if (result.snapshotVersion && BigInt(result.snapshotVersion) > desiredSnapshotVersion) desiredSnapshotVersion = BigInt(result.snapshotVersion);
  return result;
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
  try { return JSON.parse(await readFile(statePath, "utf8")); }
  catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

async function writeState(state) {
  await mkdir(path.dirname(statePath), { recursive: true });
  const temporary = `${statePath}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, statePath);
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

// Compare persisted equation semantics without draft-only confirmations or
// display metadata. PATCH publishes a new version even for an unchanged draft.
function equationIdentity(definition) {
  const version = definition.currentVersion ?? definition;
  return {
    namespaceId: definition.namespaceId, name: definition.name, description: definition.description, enabled: definition.enabled,
    driverSlot: version.driverSlot, outputUnit: version.outputUnit, formulaAst: version.formulaAst,
    outputDimensions: version.outputDimensions.map(({ id, name, driverSourceLabelName }) => ({ id, name, driverSourceLabelName })),
    inputs: version.inputs.map(input => ({ slot: input.slot, alias: input.alias, sourceDefinitionId: input.sourceDefinitionId,
      sourceMetricVersionId: input.sourceMetricVersionId, aggregation: input.aggregation, percentileLevel: input.percentileLevel,
      filters: input.filters, missingPolicy: input.missingPolicy,
      labelMappings: [...input.labelMappings].sort((a, b) => a.outputDimensionId.localeCompare(b.outputDimensionId)),
    })).sort((a, b) => a.slot - b.slot),
  };
}

/** Reconcile only the named demo fixtures. New metrics created during a demo remain untouched. */
export async function ensureDemoCatalog(cookie, namespaceId, descriptorName = "Starfall Arena events") {
  const { descriptors } = await control(cookie, "GET", "/api/control/descriptors");
  const descriptorDraft = { name: descriptorName,
    selectors: [{ path: "game", expected: { type: "string", value: GAME } }, { path: "eventName" }], timestampSource: TIMESTAMP_SOURCE };
  const previous = descriptors.find(item => item.name === descriptorName);
  const descriptor = await control(cookie, previous ? "PATCH" : "POST", previous ? `/api/control/descriptors/${previous.id}` : "/api/control/descriptors",
    { ...descriptorDraft, ...(previous ? { revision: previous.revision } : {}) });
  const descriptorId = descriptor.value.descriptorId;
  if (previous && !previous.enabled) await control(cookie, "PATCH", `/api/control/descriptors/${descriptorId}`, { enabled: true, revision: descriptor.value.revision });
  const { definitions } = await control(cookie, "GET", `/api/control/definitions?namespaceId=${namespaceId}`);
  const metrics = {};
  for (const spec of METRICS) {
    const draft = metricDraft(spec, namespaceId, descriptorId);
    const existing = definitions.find(item => item.name === spec.name);
    const result = await control(cookie, existing ? "PATCH" : "POST", existing ? `/api/control/definitions/${existing.id}` : "/api/control/definitions",
      { ...draft, ...(existing ? { revision: existing.revision } : {}) });
    metrics[spec.name] = { id: result.value.definitionId, metricId: result.value.metricId, version: result.value.version };
  }
  const { definitions: existingEquations } = await control(cookie, "GET", `/api/control/derived?namespaceId=${namespaceId}`);
  const equations = {};
  for (const spec of EQUATIONS) {
    const draft = equationDraft(spec, namespaceId, metrics);
    const existing = existingEquations.find(item => item.name === spec.name);
    if (existing && isDeepStrictEqual(equationIdentity(existing), equationIdentity(draft))) {
      equations[spec.name] = { id: existing.definitionId, version: existing.currentVersion.version };
      continue;
    }
    const result = await control(cookie, existing ? "PATCH" : "POST", existing ? `/api/control/derived/${existing.definitionId}` : "/api/control/derived",
      { ...draft, ...(existing ? { revision: existing.revision } : {}) });
    equations[spec.name] = { id: result.definitionId, version: result.version };
  }
  return { descriptorId, metrics, equations };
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

export async function ingest(apiKey, events, diagnostics = false) {
  const response = await fetch(`${engineOrigin()}/ingest${diagnostics ? "?diagnostics=summary" : ""}`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify(events),
  });
  if (!response.ok) {
    const error = new Error(`Ingest failed (${response.status}): ${await response.text()}`);
    error.status = response.status;
    throw error;
  }
  const result = await response.json();
  if (result.rejected?.length || result.unwritable_rows?.length || result.groups?.some(group => !group.committed) || Object.values(result.diagnostics?.extraction_failures ?? {}).some(count => count > 0)) {
    throw new Error(`Demo ingest was partially rejected: ${JSON.stringify(result)}`);
  }
  return result;
}

/** Only empty readiness probes are retried; replaying a failed data POST can double counts. */
export async function waitForDemoSnapshot(apiKey, timeoutMillis = 90_000) {
  const deadline = Date.now() + timeoutMillis;
  for (;;) {
    try {
      const result = await ingest(apiKey, [], true);
      if (BigInt(result.diagnostics?.snapshot_version ?? "0") >= desiredSnapshotVersion) return;
    } catch (error) {
      if (![401, 403, 503].includes(error.status)) throw error;
      if (Date.now() >= deadline) throw error;
    }
    if (Date.now() >= deadline) throw new Error("Engine did not install the complete demo snapshot within 90 seconds");
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}

// Leave headroom below the engine's 10,000-event / 16 MiB admission limits.
// Four bounded requests overlap extraction and committed ClickHouse flush waits.
const HISTORY_BATCH_EVENTS = 8_000;
const HISTORY_BATCH_BYTES = 8 * 1024 * 1024;
const HISTORY_CONCURRENCY = 4;

export function* demoHistoryBatches(start, end, scale = 1) {
  let events = [], bytes = 2;
  for (let at = start; at < end; at += TICK_MS) {
    const tick = gameEvents(at, scale);
    const tickBytes = Buffer.byteLength(JSON.stringify(tick)) - 2;
    if (tick.length > HISTORY_BATCH_EVENTS || tickBytes + 2 > HISTORY_BATCH_BYTES) {
      throw new Error("One demo tick exceeds the history batch limits");
    }
    if (events.length && (events.length + tick.length > HISTORY_BATCH_EVENTS
      || bytes + 1 + tickBytes > HISTORY_BATCH_BYTES)) {
      yield { events, next: at };
      events = []; bytes = 2;
    }
    bytes += (events.length ? 1 : 0) + tickBytes;
    events.push(...tick);
  }
  if (events.length) yield { events, next: end };
}

/**
 * The initial historical window is fixed and checkpointed after each acknowledged
 * wave. Completed history is never replayed; restarts fill only unattempted gaps.
 * A failed/ambiguous data POST stops the seed; the operator decides how to recover.
 */
export async function seedDemoHistory(apiKey, state, save, scale = 1, now = Date.now(), historyMs = HISTORY_MS) {
  await waitForDemoSnapshot(apiKey);
  if (state.history?.pending) throw new Error("A historical batch has an uncertain acknowledgement; refusing to replay it. See docs/demo.md recovery.");
  const end = Math.floor(now / TICK_MS) * TICK_MS;
  if (state.history?.complete) {
    // Resume only the unattempted tail. After a long stop, one fresh window is
    // enough; never replay buckets whose events were already sent.
    const next = Math.max(state.history.end, (state.lastTick ?? 0) + TICK_MS, end - historyMs);
    if (next >= end) return 0;
    state.history = { next, end, complete: false };
  }
  state.history ??= { next: end - historyMs, end, complete: false };
  await save();
  let count = 0;
  const start = state.history.next;
  const started = performance.now();
  let lastProgress = started;
  const batches = demoHistoryBatches(start, state.history.end, scale);
  while (state.history.next < state.history.end) {
    const wave = [];
    for (let i = 0; i < HISTORY_CONCURRENCY; i++) {
      const batch = batches.next();
      if (batch.done) break;
      wave.push(batch.value);
    }
    const next = wave.at(-1).next;
    // Persist the entire uncertain interval before any POST. No concurrent
    // worker mutates state, and no cursor advances past an unacknowledged wave.
    state.history.pending = { end: next };
    await save();
    const results = await Promise.allSettled(wave.map(batch => ingest(apiKey, batch.events)));
    const failure = results.find(result => result.status === "rejected");
    if (failure) throw failure.reason; // All requests have settled; never retry.
    delete state.history.pending;
    count += wave.reduce((total, batch) => total + batch.events.length, 0);
    state.history.next = next;
    await save();
    const elapsed = performance.now();
    if (elapsed - lastProgress >= 5_000) {
      const percent = Math.round(100 * (next - start) / (state.history.end - start));
      const rate = Math.round(count * 1_000 / (elapsed - started));
      console.log(`==> Backfill ${percent}%: ${count.toLocaleString("en-US")} events committed (${rate.toLocaleString("en-US")} events/s)`);
      lastProgress = elapsed;
    }
  }
  state.history.complete = true;
  await save();
  return count;
}

export async function postDemoTick(apiKey, state, save, scale = 1, now = Date.now()) {
  const at = Math.floor(now / TICK_MS) * TICK_MS;
  if (state.lastTick >= at) return;
  // Checkpoint the attempt before sending: a lost live response leaves a gap,
  // never a tick that restart catch-up silently sends for a second time.
  state.lastTick = at;
  await save();
  await ingest(apiKey, gameEvents(at, scale));
}

// ---------------------------------------------------------------------------
// Grafana provisioning
// ---------------------------------------------------------------------------

export async function writeProvisioning(namespaceId, catalog, targetRoot = provisioningRoot) {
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
      excludeInProgress: true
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

  for (const dashboard of buildDemoDashboards(namespaceId, catalog)) {
    const filename = dashboard.uid === "bayoudb-demo-dashboard" ? "bayoudb-demo" : dashboard.uid;
    await writeFile(path.join(targetRoot, "dashboards", `${filename}.json`), `${JSON.stringify(dashboard, null, 2)}\n`);
  }
}

// ---------------------------------------------------------------------------
// Subcommands
// ---------------------------------------------------------------------------

/** Check every seeded source through the same authenticated API Grafana uses. */
export async function verifyDemoCatalog(namespaceId, catalog, queryKey = required("BAYOU_DEMO_QUERY_KEY"), now = Date.now()) {
  for (const [kind, definitions] of [["metric", catalog.metrics], ["derived_metric", catalog.equations]]) {
    for (const [name, definition] of Object.entries(definitions)) {
      const response = await fetch(`${controlOrigin()}/api/query/v1`, { method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${queryKey}` },
        body: JSON.stringify({ namespaceId, source: { kind, definitionId: definition.id, version: { mode: "current" }, ...(kind === "metric" ? { aggregation: { kind: METRICS.find(spec => spec.name === name)?.valueType === "string" ? "approx_distinct" : "count" } } : {}) },
          from: new Date(now - HISTORY_MS - TICK_MS).toISOString(), to: new Date(now + TICK_MS).toISOString(), timeMode: "range",
          groupBy: ["region", "platform"], filters: [], seriesLimit: 1000, pointLimit: 50_000 }),
      });
      if (!response.ok) throw new Error(`Query check for ${name} failed (${response.status}): ${await response.text()}`);
      const body = await response.json();
      if (body.series.length !== 9 || body.series.some(series => !series.points.length || series.points.some(point => !Number.isFinite(point.value)))) {
        throw new Error(`Query check for ${name} expected finite results in all nine game segments`);
      }
    }
  }
  console.log(`==> Query API reads back all ${Object.keys(catalog.metrics).length} metrics and ${Object.keys(catalog.equations).length} equations across nine segments`);
}

async function seed({ events = true, hour = false } = {}) {
  const cookie = await login();
  const namespaceId = await defaultNamespaceId(cookie);
  const catalog = await ensureDemoCatalog(cookie, namespaceId);
  const previous = await readState();
  const key = await ensureIngestionKey(cookie, previous);
  // A new namespace/database needs history. Recreated individual definitions
  // collect live without replaying rows into the surviving definitions.
  const sameNamespace = previous.namespaceId === namespaceId;
  const state = { namespaceId, catalog, ingestionKeyId: key.id, ingestionKey: key.apiKey,
    ...(sameNamespace ? { history: previous.history, lastTick: previous.lastTick } : {}) };
  const save = () => writeState(state);
  await save();
  if (events) {
    console.log("==> Waiting for the complete game-metric snapshot; backfilling bounded event batches");
    const count = await seedDemoHistory(key.apiKey, state, save, 1, Date.now(), hour ? 3_600_000 : HISTORY_MS);
    await postDemoTick(key.apiKey, state, save);
    console.log(`==> Ingested ${count} historical game events (acknowledged history is reused on restart)`);
    await verifyDemoCatalog(namespaceId, catalog);
  } else {
    // Wait for the producer key and catalog without generating any events.
    await waitForDemoSnapshot(key.apiKey);
  }
  await writeProvisioning(namespaceId, catalog);
  console.log("==> Wrote Grafana provisioning: Player & Match Analytics, Economy, Live Ops");
}

async function traffic() {
  const state = await readState();
  if (!state.ingestionKey || !state.catalog) throw new Error("No game demo state — run 'just demo' first");
  for (;;) {
    try { await postDemoTick(state.ingestionKey, state, () => writeState(state)); }
    catch (error) { console.error(`traffic: ${error.message}`); }
    await new Promise(resolve => setTimeout(resolve, TICK_MS));
  }
}

async function printHost() {
  console.log(await detectDemoHost());
}

async function printIngestionKey() {
  const { ingestionKey } = await readState();
  if (!ingestionKey) throw new Error("No demo ingestion key — run 'just demo' first");
  console.log(ingestionKey);
}

const commands = { env: ensureEnv, host: printHost, seed, "ingestion-key": printIngestionKey, traffic };
const invokedAsScript = process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedAsScript) {
  const command = commands[process.argv[2]];
  const flags = process.argv.slice(3);
  if (!command || flags.some(flag => process.argv[2] !== "seed" || !["--no-events", "--hour"].includes(flag))) {
    console.error(`usage: node scripts/demo.mjs <${Object.keys(commands).join("|")}> [--no-events (seed only)] [--hour (seed only)]`);
    process.exit(2);
  }
  await command({ events: !flags.includes("--no-events"), hour: flags.includes("--hour") });
}
