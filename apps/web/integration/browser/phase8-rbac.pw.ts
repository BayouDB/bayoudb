import { expect, test, type Page } from "@playwright/test";
import { z } from "zod";

import { FullStackFixture, PHASE4_ADMIN } from "../full-stack-fixture";

const namespaceSchema = z.object({ id: z.string(), name: z.string(), isDefault: z.boolean() });
const namespaceListSchema = z.object({ namespaces: z.array(namespaceSchema) });
const roleSchema = z.object({
  id: z.string(),
  name: z.string(),
  permissions: z.array(z.string()),
  namespaceAccess: z.object({ kind: z.enum(["all", "selected"]), namespaceIds: z.array(z.string()).optional() }),
  revision: z.number(),
});
const roleListSchema = z.object({ roles: z.array(roleSchema) });
const userSchema = z.object({ id: z.string(), email: z.string(), revision: z.number(), status: z.string() });
const userListSchema = z.object({ users: z.array(userSchema) });
const definitionSchema = z.object({ value: z.object({ definitionId: z.string(), metricId: z.string() }) });

type Namespace = z.infer<typeof namespaceSchema>;
type Role = z.infer<typeof roleSchema>;
type ManagedUser = z.infer<typeof userSchema>;
type JsonResponse = { status: number; body: unknown };

test.skip(process.env.BAYOU_ACCEPTANCE_PHASE !== "rbac", "RBAC browser acceptance runs only in BAYOU_ACCEPTANCE_PHASE=rbac mode");

let fixture: FullStackFixture;
let adminCookie: string;

async function adminJson(pathname: string, init: RequestInit = {}): Promise<JsonResponse> {
  const response = await fetch(`${fixture.controlOrigin}${pathname}`, {
    ...init,
    headers: {
      origin: fixture.controlOrigin,
      cookie: adminCookie,
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...init.headers,
    },
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

async function browserJson(page: Page, pathname: string, method = "GET", body?: unknown): Promise<JsonResponse> {
  return page.evaluate(async ({ pathname: path, method: requestMethod, body: requestBody }) => {
    const response = await fetch(path, {
      method: requestMethod,
      headers: requestBody === undefined ? {} : { "content-type": "application/json" },
      body: requestBody === undefined ? undefined : JSON.stringify(requestBody),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  }, { pathname, method, body });
}

async function login(page: Page, identifier: string, password: string): Promise<void> {
  await page.goto(`${fixture.controlOrigin}/login`);
  await page.getByLabel("Email or administrator username").fill(identifier);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

async function createNamespace(page: Page, name: string): Promise<void> {
  await page.goto(`${fixture.controlOrigin}/namespaces`);
  await page.getByRole("button", { name: "New namespace" }).click();
  await page.getByLabel("Namespace name").fill(name);
  await page.getByRole("button", { name: "Create namespace" }).click();
  await expect(page.getByRole("status")).toContainText(`Created namespace ${name}.`);
}

async function createRole(page: Page, namespace: Namespace): Promise<void> {
  await page.goto(`${fixture.controlOrigin}/roles`);
  await page.getByRole("button", { name: "New role" }).click();
  await page.getByLabel("Role name").fill("namespace_a_editor");
  await page.getByRole("checkbox", { name: "Manage metrics" }).click();
  await page.getByRole("checkbox", { name: "Query metrics" }).click();
  await page.getByRole("radio", { name: "Selected namespaces" }).check();
  await page.locator("label").filter({ hasText: new RegExp(`^\\s*${namespace.name}\\s*$`) }).getByRole("checkbox").click();
  await page.getByRole("button", { name: "Create role" }).click();
  await expect(page.getByRole("status")).toContainText("Created role namespace_a_editor.");
}

async function createUser(page: Page, role: Role): Promise<void> {
  await page.goto(`${fixture.controlOrigin}/users`);
  await page.getByRole("button", { name: "Invite member", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Invite member" });
  await dialog.getByLabel("Email", { exact: true }).fill("operator@example.com");
  await dialog.getByRole("checkbox", { name: new RegExp(`^${role.name}`) }).click();
  await dialog.getByRole("button", { name: "Create invitation" }).click();
  const link = await page.getByRole("dialog", { name: "Share invitation" }).getByLabel("Invitation link").inputValue();
  await fixture.mutate("", "/api/auth/invitations/accept", { token: new URL(link).hash.slice(1), name: "Operator", password: "initial-password" });
  await resetUserPassword(await fetchUser(), "temporary-password");
  await page.getByRole("dialog", { name: "Share invitation" }).getByRole("button", { name: "Done" }).click();
}

async function fetchNamespaces(): Promise<Namespace[]> {
  const result = await adminJson("/api/control/namespaces");
  if (result.status !== 200) throw new Error(`Namespace list failed: ${result.status}`);
  return namespaceListSchema.parse(result.body).namespaces;
}

async function fetchRole(): Promise<Role> {
  const result = await adminJson("/api/control/roles");
  if (result.status !== 200) throw new Error(`Role list failed: ${result.status}`);
  const role = roleListSchema.parse(result.body).roles.find((candidate) => candidate.name === "namespace_a_editor");
  if (!role) throw new Error("RBAC test role was not created");
  return role;
}

async function fetchUser(): Promise<ManagedUser> {
  const result = await adminJson("/api/control/users");
  if (result.status !== 200) throw new Error(`User list failed: ${result.status}`);
  const user = userListSchema.parse(result.body).users.find((candidate) => candidate.email === "operator@example.com");
  if (!user) throw new Error("RBAC test user was not created");
  return user;
}

async function updateRole(role: Role, namespaceIds: string[]): Promise<Role> {
  const result = await adminJson(`/api/control/roles/${role.id}`, {
    method: "PATCH",
    body: JSON.stringify({
      name: role.name,
      permissions: role.permissions,
      namespaceAccess: { kind: "selected", namespaceIds },
      revision: role.revision,
    }),
  });
  if (result.status !== 200) throw new Error(`Role update failed: ${result.status} ${JSON.stringify(result.body)}`);
  return roleSchema.parse(result.body);
}

async function updateUserStatus(user: ManagedUser, disabled: boolean): Promise<void> {
  const result = await adminJson(`/api/platform/users/${user.id}/status`, {
    method: "POST",
    body: JSON.stringify({ revision: user.revision, disabled }),
  });
  if (result.status !== 200) throw new Error(`User status update failed: ${result.status} ${JSON.stringify(result.body)}`);
}

async function resetUserPassword(user: ManagedUser, temporaryPassword: string): Promise<void> {
  const result = await adminJson(`/api/platform/users/${user.id}/reset-password`, {
    method: "POST",
    body: JSON.stringify({ revision: user.revision, temporaryPassword }),
  });
  if (result.status !== 200) throw new Error(`Password reset failed: ${result.status} ${JSON.stringify(result.body)}`);
}

test.beforeAll(async () => {
  fixture = await FullStackFixture.start();
  adminCookie = await fixture.login();
});

test.afterAll(async () => {
  await fixture?.stop();
});

test("administrator-managed local users receive namespace-scoped access and invalidation", async ({ page }) => {
  await login(page, PHASE4_ADMIN.username, PHASE4_ADMIN.password);
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();

  await createNamespace(page, "A");
  await createNamespace(page, "B");
  const namespaces = await fetchNamespaces();
  const namespaceA = namespaces.find((namespace) => namespace.name === "A");
  const namespaceB = namespaces.find((namespace) => namespace.name === "B");
  if (!namespaceA || !namespaceB) throw new Error("RBAC test namespaces were not created");

  await createRole(page, namespaceA);
  const role = await fetchRole();
  await createUser(page, role);
  const user = await fetchUser();
  expect(user.status).toBe("password_change_required");

  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await login(page, "operator@example.com", "temporary-password");
  await expect(page).toHaveURL(/\/password\/change/);
  await expect(page.getByRole("heading", { name: "Change your password" })).toBeVisible();

  await page.goto(`${fixture.controlOrigin}/`);
  await expect(page).toHaveURL(/\/password\/change/);
  expect((await browserJson(page, "/api/control/namespaces")).status).toBe(403);
  const consent = await page.request.get(`${fixture.controlOrigin}/oauth/consent`);
  expect(await consent.text()).not.toContain("Authorize ");

  await page.getByLabel("New password", { exact: true }).fill("operator-password-123");
  await page.getByLabel("Confirm new password", { exact: true }).fill("operator-password-123");
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await login(page, "operator@example.com", "operator-password-123");
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();

  for (const [path, method] of [["/api/control/storage/connections", "GET"], ["/api/control/storage/connections", "POST"], ["/api/control/storage/connections/test", "POST"]]) {
    expect((await browserJson(page, path!, method!, method === "POST" ? {} : undefined)).status).toBe(403);
  }

  const descriptor = await fixture.mutate<{ value: { descriptorId: string } }>(adminCookie, "/api/control/descriptors", {
    name: "RBAC browser descriptor",
    selectors: [{ path: "rbac", expected: { type: "boolean", value: true } }],
    timestampSource: { kind: "wallClock" },
  });
  const created = await browserJson(page, "/api/control/definitions", "POST", {
    namespaceId: namespaceA.id,
    name: "rbac_amount",
    enabled: true,
    descriptors: [{ descriptorId: descriptor.value.descriptorId }],
    valueExpression: "amount",
    filterExpression: null,
    valueType: "numeric",
    granularitySeconds: 60,
    rowSource: { kind: "event" },
    labels: [{ name: "region", path: "region", source: "event" }],
    timestampSource: { kind: "wallClock" },
  });
  expect(created.status).toBe(200);
  const definition = definitionSchema.parse(created.body).value;
  await fixture.clickhouse(`INSERT INTO metrics_ingest
    (tenant_id, metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value)
    VALUES ('default', '${definition.metricId}', '2027-01-15 08:00:00', '2027-01-15 08:00:10', 60, 901, map('region','us'), 42)`, fixture.clickhouseDatabase);

  await page.goto(`${fixture.controlOrigin}/metrics`);
  await expect(page.locator("strong").filter({ hasText: "rbac_amount" })).toHaveCount(1);
  const query = await browserJson(page, "/api/query/v1", "POST", {
    namespaceId: namespaceA.id,
    from: "2027-01-15T07:59:00.000Z",
    to: "2027-01-15T08:01:00.000Z",
    bucketSeconds: 60,
    groupBy: ["region"],
    filters: [],
    seriesLimit: 10,
    pointLimit: 100,
    excludeInProgress: false,
    source: { kind: "metric", definitionId: definition.definitionId, version: { mode: "current" }, aggregation: { kind: "sum" } },
  });
  expect(query.status).toBe(200);
  expect(JSON.stringify(query.body)).toContain("42");

  const deniedBeforeGrant = await browserJson(page, `/api/control/definitions?namespaceId=${namespaceB.id}`);
  expect(deniedBeforeGrant.status).toBe(404);
  const expandedRole = await updateRole(role, [namespaceA.id, namespaceB.id]);
  expect(expandedRole.namespaceAccess).toEqual({ kind: "selected", namespaceIds: [namespaceA.id, namespaceB.id].sort() });
  const visibleNamespaces = await browserJson(page, "/api/control/namespaces");
  expect(visibleNamespaces.status).toBe(200);
  const visibleNamespaceNames = namespaceListSchema.parse(visibleNamespaces.body).namespaces.map(({ name }) => name);
  expect(visibleNamespaceNames).toEqual(expect.arrayContaining(["A", "B"]));

  await updateUserStatus(await fetchUser(), true);
  await page.goto(`${fixture.controlOrigin}/`);
  await expect(page).toHaveURL(/\/login$/);
  await login(page, "operator@example.com", "operator-password-123");
  await expect(page.getByRole("alert").filter({ hasText: "Invalid username or password" })).toBeVisible();

  const disabledUser = await fetchUser();
  await updateUserStatus(disabledUser, false);
  await login(page, "operator@example.com", "operator-password-123");
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();

  const reactivatedUser = await fetchUser();
  await resetUserPassword(reactivatedUser, "reset-password-123");
  await page.goto(`${fixture.controlOrigin}/`);
  await expect(page).toHaveURL(/\/login$/);
  await login(page, "operator@example.com", "operator-password-123");
  await expect(page.getByRole("alert").filter({ hasText: "Invalid username or password" })).toBeVisible();
  await login(page, "operator@example.com", "reset-password-123");
  await expect(page).toHaveURL(/\/password\/change/);
});
