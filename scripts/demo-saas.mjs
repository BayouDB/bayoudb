#!/usr/bin/env node
// Ordinary tenant accounts and traffic for `just demo --saas`.
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  control,
  demoRequestOrigin,
  defaultNamespaceId,
  ensureDemoCatalog,
  ensureIngestionKey,
  seedDemoHistory,
  handleDemoInterruption,
  postDemoTick,
  login,
  verifyDemoCatalog,
} from "./demo.mjs";

export const CUSTOMERS = [
  { name: "Acme Analytics", slug: "demo-acme", email: "owner@acme.demo.bayoudb.test", scale: 1 },
  { name: "Northstar Commerce", slug: "demo-northstar", email: "owner@northstar.demo.bayoudb.test", scale: 3 },
];
export const ANALYST_EMAIL = "analyst@demo.bayoudb.test";
const statePath = path.resolve(import.meta.dirname, "../.demo/saas-state.json");
const publicOrigin = () => process.env.BAYOU_PUBLIC_URL.replace(/\/$/, "");
const controlOrigin = () => process.env.BAYOU_CONTROL_PLANE_URL.replace(/\/$/, "");

async function readState() {
  try { return JSON.parse(await readFile(statePath, "utf8")); }
  catch (error) {
    if (error.code === "ENOENT") return { customers: {}, users: {} };
    throw error;
  }
}
async function save(state) {
  await mkdir(path.dirname(statePath), { recursive: true });
  const temporary = `${statePath}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, statePath);
}

async function switchOrganization(cookie, organizationId) {
  const response = await fetch(`${controlOrigin()}/api/control/organizations/switch`, {
    method: "POST",
    headers: { cookie, origin: demoRequestOrigin(), "content-type": "application/json" },
    body: JSON.stringify({ organizationId }),
  });
  const nextCookie = response.headers.get("set-cookie")?.split(";", 1)[0];
  if (!response.ok || !nextCookie) throw new Error(`SaaS demo organization switch failed (${response.status})`);
  return nextCookie;
}

async function ensureUser(cookie, state, email, name, roleId) {
  // Save passwords before creating accounts so retries after a lost response can recover.
  if (!state.users[email]) {
    state.users[email] = { email, password: randomBytes(18).toString("base64url") };
    await save(state);
  }
  const identity = state.users[email];
  let { users } = await control(cookie, "GET", "/api/control/users");
  let user = users.find(user => user.email === email);
  if (!user) {
    const invite = await control(cookie, "POST", "/api/control/organizations/invitations", { email, roleIds: [roleId] });
    await control("", "POST", "/api/auth/invitations/accept", {
      token: new URL(invite.url).hash.slice(1), name, password: identity.password,
    });
    ({ users } = await control(cookie, "GET", "/api/control/users"));
    user = users.find(user => user.email === email);
  }
  identity.id = user.id;
  await save(state);
  // Never print a stale password or silently reset an account edited in the UI.
  await login(email, identity.password);
}

async function ensureQueryKey(cookie, saved) {
  const { keys } = await control(cookie, "GET", "/api/control/query-keys");
  if (saved.queryKey && keys.some(key => key.id === saved.queryKeyId && !key.revokedAt)) return;
  const key = await control(cookie, "POST", "/api/control/query-keys", { name: "SaaS demo dashboard" });
  saved.queryKey = key.key;
  saved.queryKeyId = key.id;
}

async function seed({ events = true } = {}) {
  const state = await readState();
  let cookie = await login();
  const { organizations } = await control(cookie, "GET", "/api/control/organizations");
  for (const customer of CUSTOMERS) {
    const saved = state.customers[customer.slug] ??= {};
    const organization = organizations.find(org => org.id === saved.organizationId)
      ?? organizations.find(org => org.name === customer.name)
      ?? await control(cookie, "POST", "/api/control/organizations", { name: customer.name });
    cookie = await switchOrganization(cookie, organization.id);
    saved.organizationId = organization.id;
    const { roles } = await control(cookie, "GET", "/api/control/roles");
    const administrator = roles.find(role => role.name === "Administrator");
    const viewer = roles.find(role => role.name === "Demo analyst")
      ?? await control(cookie, "POST", "/api/control/roles", {
        name: "Demo analyst", description: "Read-only metrics and catalog access", permissions: ["queries:read", "definitions:read", "descriptors:read"], namespaceAccess: { kind: "all" },
      });
    await ensureUser(cookie, state, customer.email, `${customer.name} owner`, administrator.id);
    await ensureUser(cookie, state, ANALYST_EMAIL, "Demo analyst", viewer.id);
    const namespaceId = await defaultNamespaceId(cookie);
    if (saved.namespaceId !== namespaceId) {
      delete saved.history;
      delete saved.lastTick;
    }
    saved.namespaceId = namespaceId;
    saved.catalog = await ensureDemoCatalog(cookie, namespaceId, `${customer.name} game events`);
    const key = await ensureIngestionKey(cookie, saved);
    saved.ingestionKeyId = key.id;
    saved.ingestionKey = key.apiKey;
    await save(state);
    await ensureQueryKey(cookie, saved);
    await save(state);
    if (events) {
      const count = await seedDemoHistory(key.apiKey, saved, () => save(state), customer.scale);
      await postDemoTick(key.apiKey, saved, () => save(state), customer.scale);
      await verifyDemoCatalog(saved.namespaceId, saved.catalog, saved.queryKey);
      console.log(`==> ${customer.name}: ${count} historical game events; ${Object.keys(saved.catalog.metrics).length} metrics and ${Object.keys(saved.catalog.equations).length} equations ready`);
    } else {
      console.log(`==> ${customer.name}: ${Object.keys(saved.catalog.metrics).length} metrics and ${Object.keys(saved.catalog.equations).length} equations ready; automated events disabled`);
    }
  }
  console.log("==> SaaS customer organizations are ready");
}

async function accounts() {
  const state = await readState();
  console.log("\n  SaaS customer logins (use separate browser profiles to compare customers)");
  for (const [email, role] of [...CUSTOMERS.map(customer => [customer.email, `${customer.name} administrator`]), [ANALYST_EMAIL, "Read-only analyst — switch between both organizations"]]) {
    const identity = state.users[email];
    if (!identity) throw new Error("SaaS demo accounts are missing; run just demo --saas");
    console.log(`\n  ${role}\n    ${publicOrigin()}/login?email=${encodeURIComponent(email)}\n    ${email} / ${identity.password}`);
  }
  console.log("\n  Customer admins manage their own metrics, keys, roles, and membership.\n  Shared storage, account provisioning, and Grafana remain deployment-admin tools.\n  Compare queue_seconds: Northstar's matchmaking wait is about 3× Acme's.\n  In the analyst account, use the Organization selector to compare both.\n");
}

async function traffic() {
  const state = await readState();
  for (;;) {
    for (const customer of CUSTOMERS) {
      const saved = state.customers[customer.slug];
      if (!saved?.ingestionKey) throw new Error("SaaS producer key is missing; run just demo --saas");
      try { await postDemoTick(saved.ingestionKey, saved, () => save(state), customer.scale); }
      catch (error) { console.error(`${customer.name}: ${error.message}`); }
    }
    await new Promise(resolve => setTimeout(resolve, 5_000));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.env.BAYOU_DEMO_MODE !== "1") throw new Error("SaaS fixtures require BAYOU_DEMO_MODE=1; run just demo --saas");
  const command = { seed, accounts, traffic }[process.argv[2]];
  const flags = process.argv.slice(3);
  if (!command || flags.some(flag => process.argv[2] !== "seed" || flag !== "--no-events")) {
    throw new Error("usage: node scripts/demo-saas.mjs <seed|accounts|traffic> [--no-events (seed only)]");
  }
  await command({ events: !flags.includes("--no-events") }).catch(handleDemoInterruption);
}
