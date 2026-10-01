import "server-only";

import { randomUUID } from "node:crypto";

import { createLocalAccountIssuer } from "better-auth/db";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";

import {
  DEPLOYMENT_ADMIN_USER_ID,
  ENV_PASSWORD_SENTINEL,
} from "../auth/better-auth";
import {
  ALL_CONTROL_PERMISSIONS,
  type ControlPermission,
} from "../auth/authorization";
import { withCredentialAdvisoryLockUsing } from "../auth/login-throttle";
import { ApplicationError, conflict, notFound, validationError } from "../errors/application-error";
import { type Database, type DatabaseTransaction } from "./client";
import {
  account,
  member,
  namespaces,
  oauthAccessToken,
  oauthRefreshToken,
  oauthSessionLineage,
  roleNamespaces,
  roles,
  user,
  userRoles,
} from "./schema";

export type NamespaceAccess =
  | { kind: "all" }
  | { kind: "selected"; namespaceIds: readonly string[] };

export type RoleGrant = {
  id: string;
  name: string;
  systemKey: "administrator" | null;
  permissions: readonly ControlPermission[];
  namespaceAccess: NamespaceAccess;
};

export type UserPrincipal = {
  kind: "user";
  subject: string;
  tenantId: string;
  name: string;
  email: string;
  roles: readonly RoleGrant[];
  passwordChangeRequired: boolean;
};

export type BrowserPrincipal = UserPrincipal & {
  authentication: { kind: "browser"; sessionId: string; expiresAt: Date };
};

export type QueryKeyPrincipal = {
  kind: "query_key";
  subject: string;
  tenantId: string;
  permission: "queries:read";
  namespaceAccess: { kind: "all" };
};

export type BrowserAuthSession = {
  user: { id: string };
  session: {
    id: string;
    expiresAt: Date | string;
    userSessionGeneration: number;
  };
};

function rowsOf<T>(result: unknown): T[] {
  return result as T[];
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string") return (value as T) ?? fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

const CONTROL_PERMISSION_SET = new Set<string>(ALL_CONTROL_PERMISSIONS);

function normalizePermissions(values: unknown): ControlPermission[] {
  const input = parseJson<unknown[]>(values, []);
  return ALL_CONTROL_PERMISSIONS.filter((permission) =>
    input.some((value) => value === permission && CONTROL_PERMISSION_SET.has(String(value))),
  );
}

function normalizeRole(value: unknown): RoleGrant | null {
  if (!value || typeof value !== "object") return null;
  const role = value as Record<string, unknown>;
  const id = typeof role.id === "string" ? role.id : null;
  const name = typeof role.name === "string" ? role.name : null;
  const systemKey = role.systemKey === "administrator" ? "administrator" : null;
  if (!id || !name) return null;
  const rawAccess = parseJson<Record<string, unknown>>(role.namespaceAccess, {});
  const namespaceIds = parseJson<unknown[]>(rawAccess.namespaceIds, [])
    .filter((namespaceId): namespaceId is string => typeof namespaceId === "string");
  return {
    id,
    name,
    systemKey,
    permissions: normalizePermissions(role.permissions),
    namespaceAccess: rawAccess.kind === "selected"
      ? { kind: "selected", namespaceIds: [...new Set(namespaceIds)] }
      : { kind: "all" },
  };
}

/**
 * Load the complete authorization graph in one SQL statement. Role grants and
 * namespace rows are aggregated per role before they are returned, preventing
 * permission/scope cross-products in callers.
 */
export async function loadUserPrincipalUsing(
  database: Database | DatabaseTransaction,
  userId: string,
  tenantId: string,
): Promise<UserPrincipal | null> {
  const result = await database.execute(sql`
    SELECT
      u.id AS subject,
      u.name,
      u.email,
      u.must_change_password AS "passwordChangeRequired",
      COALESCE((
        SELECT jsonb_agg(
          jsonb_build_object(
            'id', r.id::text,
            'name', r.name,
            'systemKey', r.system_key,
            'permissions', COALESCE(to_jsonb(r.permissions), '[]'::jsonb),
            'namespaceAccess', jsonb_build_object(
              'kind', r.namespace_scope,
              'namespaceIds', COALESCE((
                SELECT jsonb_agg(rn.namespace_id::text ORDER BY rn.namespace_id)
                FROM role_namespaces rn
                WHERE rn.role_id = r.id
              ), '[]'::jsonb)
            )
          )
          ORDER BY r.name, r.id
        )
        FROM user_roles ur
        INNER JOIN roles r ON r.id = ur.role_id
        WHERE ur.user_id = u.id AND r.tenant_id = ${tenantId}
      ), '[]'::jsonb) AS roles
    FROM "user" u
    WHERE u.id = ${userId}
      AND EXISTS (SELECT 1 FROM member m WHERE m.user_id = u.id AND m.organization_id = ${tenantId})
      AND u.disabled_at IS NULL
    LIMIT 1
  `);
  const row = rowsOf<{
    subject: string;
    name: string;
    email: string;
    passwordChangeRequired: boolean;
    roles: unknown;
  }>(result)[0];
  if (!row || typeof row.subject !== "string" || typeof row.name !== "string" || typeof row.email !== "string") {
    return null;
  }
  const parsedRoles = parseJson<unknown[]>(row.roles, []);
  const grants = parsedRoles.map(normalizeRole).filter((grant): grant is RoleGrant => grant !== null);
  return {
    kind: "user",
    subject: row.subject,
    tenantId,
    name: row.name,
    email: row.email,
    roles: grants,
    passwordChangeRequired: row.passwordChangeRequired === true,
  };
}

export async function loadBrowserPrincipalUsing(
  database: Database | DatabaseTransaction,
  authSession: BrowserAuthSession | null | undefined,
): Promise<BrowserPrincipal | null> {
  const userId = authSession?.user?.id;
  const sessionId = authSession?.session?.id;
  const rawExpiry = authSession?.session?.expiresAt;
  const sessionGeneration = authSession?.session?.userSessionGeneration;
  if (
    typeof userId !== "string" || !userId ||
    typeof sessionId !== "string" || !sessionId ||
    !(rawExpiry instanceof Date || typeof rawExpiry === "string") ||
    typeof sessionGeneration !== "number" ||
    !Number.isSafeInteger(sessionGeneration) ||
    sessionGeneration <= 0
  ) return null;
  const expiresAt = new Date(rawExpiry);
  if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) return null;

  const rows = rowsOf<{
    userId: string;
    tenantId: string;
    storedGeneration: number;
    currentGeneration: number;
  }>(await database.execute(sql`
    SELECT
      s.user_id AS "userId",
      s.active_organization_id AS "tenantId",
      s.user_session_generation AS "storedGeneration",
      u.session_generation AS "currentGeneration"
    FROM session s
    INNER JOIN "user" u ON u.id = s.user_id
    WHERE s.id = ${sessionId}
      AND s.user_id = ${userId}
      AND s.expires_at > NOW()
      AND u.disabled_at IS NULL
    LIMIT 1
  `));
  const row = rows[0];
  if (!row || row.storedGeneration !== sessionGeneration || row.currentGeneration !== sessionGeneration) return null;
  const principal = await loadUserPrincipalUsing(database, userId, row.tenantId);
  if (!principal) return null;
  return {
    ...principal,
    authentication: { kind: "browser", sessionId, expiresAt },
  };
}

export const MIN_LOCAL_PASSWORD_LENGTH = 8;
export const MAX_LOCAL_PASSWORD_LENGTH = 128;

export function validateLocalPassword(password: unknown, field = "password"): asserts password is string {
  if (
    typeof password !== "string" ||
    password.length < MIN_LOCAL_PASSWORD_LENGTH ||
    password.length > MAX_LOCAL_PASSWORD_LENGTH
  ) {
    throw validationError({ [field]: [`must be between ${MIN_LOCAL_PASSWORD_LENGTH} and ${MAX_LOCAL_PASSWORD_LENGTH} characters`] });
  }
}

function normalizedPassword(password: string): string {
  return password.normalize("NFKC");
}

type LockedUser = {
  id: string;
  email: string;
  mustChangePassword: boolean;
  authorizationRevision: number;
  sessionGeneration: number;
};

type LockedAccount = {
  id: string;
  password: string | null;
};

async function lockLocalCredentialUsing(
  database: DatabaseTransaction,
  userId: string,
): Promise<{ user: LockedUser; account: LockedAccount | null }> {
  const users = rowsOf<LockedUser>(await database.execute(sql`
    SELECT
      id,
      email,
      must_change_password AS "mustChangePassword",
      authorization_revision AS "authorizationRevision",
      session_generation AS "sessionGeneration"
    FROM "user"
    WHERE id = ${userId}
    FOR UPDATE
  `));
  const lockedUser = users[0];
  if (!lockedUser) throw new ApplicationError("unauthenticated", "Authentication required");
  const accounts = rowsOf<LockedAccount>(await database.execute(sql`
    SELECT id, password
    FROM account
    WHERE user_id = ${userId}
      AND provider_id = 'credential'
      AND issuer = ${createLocalAccountIssuer("credential")}
      AND account_id = ${userId}
    FOR UPDATE
  `));
  return { user: lockedUser, account: accounts[0] ?? null };
}

export async function revokeUserTokensUsing(
  database: Database | DatabaseTransaction,
  userId: string,
  now = new Date(),
): Promise<void> {
  await database.update(oauthAccessToken).set({ revoked: now }).where(eq(oauthAccessToken.userId, userId));
  await database.update(oauthRefreshToken).set({ revoked: now }).where(eq(oauthRefreshToken.userId, userId));
}

async function canonicalCredentialEmailUsing(database: Database, userId: string): Promise<string> {
  const rows = await database
    .select({ email: user.email })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  const email = rows[0]?.email;
  if (!email) throw new ApplicationError("unauthenticated", "Authentication required");
  return email.trim().toLowerCase();
}

async function revokeUserSessionsInTransactionUsing(
  database: DatabaseTransaction,
  userId: string,
  now: Date,
): Promise<boolean> {
  const changed = await database
    .update(user)
    .set({
      sessionGeneration: sql`${user.sessionGeneration} + 1`,
      updatedAt: now,
    })
    .where(eq(user.id, userId))
    .returning({ id: user.id });
  if (!changed[0]) return false;
  await revokeUserTokensUsing(database, userId, now);
  return true;
}

export async function revokeUserSessionsUsing(
  database: Database | DatabaseTransaction,
  userId: string,
  now = new Date(),
): Promise<boolean> {
  if ("transaction" in database && typeof database.transaction === "function") {
    return database.transaction((tx) => revokeUserSessionsInTransactionUsing(tx, userId, now));
  }
  return revokeUserSessionsInTransactionUsing(database as DatabaseTransaction, userId, now);
}

async function updateLocalPasswordInTransactionUsing(
  database: DatabaseTransaction,
  input: {
    userId: string;
    password: string;
    mustChangePassword: boolean;
    now: Date;
  },
): Promise<{ authorizationRevision: number; sessionGeneration: number }> {
  const locked = await lockLocalCredentialUsing(database, input.userId);
  if (locked.user.id === DEPLOYMENT_ADMIN_USER_ID) {
    throw new ApplicationError("forbidden", "Deployment administrator cannot be modified");
  }
  if (!locked.account?.password) throw new ApplicationError("conflict", "User has no local password");
  const passwordHash = await hashPassword(input.password);
  const nextAuthorizationRevision = locked.user.authorizationRevision + 1;
  const nextSessionGeneration = locked.user.sessionGeneration + 1;
  await database
    .update(account)
    .set({ password: passwordHash, updatedAt: input.now })
    .where(eq(account.id, locked.account.id));
  await database
    .update(user)
    .set({
      mustChangePassword: input.mustChangePassword,
      authorizationRevision: nextAuthorizationRevision,
      sessionGeneration: nextSessionGeneration,
      updatedAt: input.now,
    })
    .where(eq(user.id, input.userId));
  await revokeUserTokensUsing(database, input.userId, input.now);
  return { authorizationRevision: nextAuthorizationRevision, sessionGeneration: nextSessionGeneration };
}

export async function changeOwnPasswordUsing(
  database: Database,
  input: { userId: string; currentPassword: string; newPassword: string; now?: Date },
): Promise<{ authorizationRevision: number; sessionGeneration: number }> {
  validateLocalPassword(input.currentPassword, "currentPassword");
  validateLocalPassword(input.newPassword, "newPassword");
  if (normalizedPassword(input.currentPassword) === normalizedPassword(input.newPassword)) {
    throw validationError({ newPassword: ["must differ from the current password"] });
  }
  const email = await canonicalCredentialEmailUsing(database, input.userId);
  return withCredentialAdvisoryLockUsing(database, email, async (tx) => {
    const credential = await lockLocalCredentialUsing(tx, input.userId);
    if (credential.user.id === DEPLOYMENT_ADMIN_USER_ID) {
      throw new ApplicationError("forbidden", "Deployment administrator cannot be modified");
    }
    if (!credential.account?.password) throw new ApplicationError("conflict", "User has no local password");
    if (credential.account.password === ENV_PASSWORD_SENTINEL || !(await verifyPassword({
      hash: credential.account.password,
      password: input.currentPassword,
    }))) {
      throw new ApplicationError("unauthenticated", "Invalid credentials");
    }
    return updateLocalPasswordInTransactionUsing(tx, {
      userId: input.userId,
      password: input.newPassword,
      mustChangePassword: false,
      now: input.now ?? new Date(),
    });
  });
}

export async function completeRequiredPasswordChangeUsing(
  database: Database,
  input: { userId: string; newPassword: string; now?: Date },
): Promise<{ authorizationRevision: number; sessionGeneration: number }> {
  validateLocalPassword(input.newPassword, "newPassword");
  const email = await canonicalCredentialEmailUsing(database, input.userId);
  return withCredentialAdvisoryLockUsing(database, email, async (tx) => {
    const credential = await lockLocalCredentialUsing(tx, input.userId);
    if (!credential.user.mustChangePassword) {
      throw new ApplicationError("conflict", "Password change is not required");
    }
    return updateLocalPasswordInTransactionUsing(tx, {
      userId: input.userId,
      password: input.newPassword,
      mustChangePassword: false,
      now: input.now ?? new Date(),
    });
  });
}

export async function resetLocalPasswordUsing(
  database: Database,
  input: { userId: string; temporaryPassword: string; now?: Date },
): Promise<{ authorizationRevision: number; sessionGeneration: number }> {
  validateLocalPassword(input.temporaryPassword, "temporaryPassword");
  const email = await canonicalCredentialEmailUsing(database, input.userId);
  return withCredentialAdvisoryLockUsing(database, email, async (tx) =>
    updateLocalPasswordInTransactionUsing(tx, {
      userId: input.userId,
      password: input.temporaryPassword,
      mustChangePassword: true,
      now: input.now ?? new Date(),
    }),
  );
}

export async function clearExpiredOAuthSessionLineageUsing(
  database: Database | DatabaseTransaction,
  now = new Date(),
): Promise<void> {
  await database.delete(oauthSessionLineage).where(sql`${oauthSessionLineage.expiresAt} <= ${now}`);
}

/** Shared identity used by admin services that create local credential rows. */
export function localCredentialIdentity(userId: string) {
  return {
    userId,
    providerId: "credential" as const,
    issuer: createLocalAccountIssuer("credential"),
    accountId: userId,
  };
}

export type RoleWriteInput = {
  name: unknown;
  description?: unknown;
  permissions: unknown;
  namespaceAccess: unknown;
};

export type UserCreateInput = {
  name: unknown;
  email: unknown;
  temporaryPassword: unknown;
  requirePasswordChange: unknown;
  roleIds: unknown;
};

type NormalizedRoleWrite = {
  name: string;
  description: string | null;
  permissions: ControlPermission[];
  namespaceAccess: NamespaceAccess;
  requestedNamespaceIds: readonly string[];
};

type RoleView = {
  id: string;
  name: string;
  description: string | null;
  system: boolean;
  permissions: ControlPermission[];
  namespaceAccess: NamespaceAccess;
  userCount: number;
  revision: number;
};

type UserView = {
  id: string;
  name: string;
  email: string;
  identityProviders: string[];
  roles: { id: string; name: string }[];
  status: "active" | "disabled" | "password_change_required";
  sessionCount: number;
  revision: number;
  createdAt: unknown;
};

const UUID_VALUE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NAMESPACE_PERMISSIONS = new Set<ControlPermission>([
  "definitions:read",
  "definitions:write",
  "queries:read",
]);

function uniqueStrings(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) throw validationError({ [field]: ["must be an array"] });
  const result: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string") throw validationError({ [field]: ["must contain strings"] });
    const normalized = entry.toLowerCase();
    if (seen.has(normalized)) throw validationError({ [field]: ["must not contain duplicates"] });
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

function canonicalPermissions(value: unknown): ControlPermission[] {
  if (!Array.isArray(value)) throw validationError({ permissions: ["must be an array"] });
  const seen = new Set<string>();
  for (const permission of value) {
    if (typeof permission !== "string" || !CONTROL_PERMISSION_SET.has(permission)) {
      throw validationError({ permissions: ["contains an unknown permission"] });
    }
    if (seen.has(permission)) throw validationError({ permissions: ["must not contain duplicates"] });
    seen.add(permission);
  }
  if (seen.has("definitions:write")) seen.add("definitions:read");
  if (seen.has("descriptors:write")) seen.add("descriptors:read");
  if (seen.has("ingestion_keys:write")) seen.add("ingestion_keys:read");
  return ALL_CONTROL_PERMISSIONS.filter((permission) => seen.has(permission));
}

function normalizeRoleWrite(input: RoleWriteInput): NormalizedRoleWrite {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || [...name].length > 63) {
    throw validationError({ name: ["must be 1 through 63 characters after trimming"] });
  }

  let description: string | null = null;
  if (input.description !== undefined && input.description !== null) {
    if (typeof input.description !== "string") {
      throw validationError({ description: ["must be a string or null"] });
    }
    description = input.description.trim() || null;
    if (description && [...description].length > 255) {
      throw validationError({ description: ["must be at most 255 characters"] });
    }
  }

  const permissions = canonicalPermissions(input.permissions);
  if (permissions.length === 0) {
    throw validationError({ permissions: ["must contain at least one permission"] });
  }

  if (!input.namespaceAccess || typeof input.namespaceAccess !== "object" || Array.isArray(input.namespaceAccess)) {
    throw validationError({ namespaceAccess: ["must be an object"] });
  }
  const access = input.namespaceAccess as Record<string, unknown>;
  if (access.kind === "all") {
    return { name, description, permissions, namespaceAccess: { kind: "all" }, requestedNamespaceIds: [] };
  }
  if (access.kind !== "selected") {
    throw validationError({ namespaceAccess: ["kind must be all or selected"] });
  }
  const namespaceIds = uniqueStrings(access.namespaceIds, "namespaceAccess.namespaceIds");
  for (const namespaceId of namespaceIds) {
    if (!UUID_VALUE.test(namespaceId)) {
      throw validationError({ namespaceAccess: ["contains an invalid namespace UUID"] });
    }
  }
  if (namespaceIds.length === 0 && permissions.some((permission) => NAMESPACE_PERMISSIONS.has(permission))) {
    throw validationError({ namespaceAccess: ["selected scope must contain at least one namespace"] });
  }
  const namespaceAccess = permissions.some((permission) => NAMESPACE_PERMISSIONS.has(permission))
    ? { kind: "selected" as const, namespaceIds: [...namespaceIds].sort() }
    : { kind: "all" as const };
  return { name, description, permissions, namespaceAccess, requestedNamespaceIds: [...namespaceIds].sort() };
}

export function normalizeRoleIds(value: unknown, required = false): string[] {
  if (!Array.isArray(value)) throw validationError({ roleIds: ["must be an array"] });
  if (required && value.length === 0) throw validationError({ roleIds: ["must contain at least one role"] });
  const ids = uniqueStrings(value, "roleIds");
  for (const id of ids) {
    if (!UUID_VALUE.test(id)) throw validationError({ roleIds: ["contains an invalid role UUID"] });
  }
  return ids.sort();
}

export function normalizeEmail(value: unknown): string {
  if (typeof value !== "string") throw validationError({ email: ["must be a valid email address"] });
  const email = value.trim().toLowerCase();
  if (email.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(email)) {
    throw validationError({ email: ["must be a valid email address"] });
  }
  return email;
}

export function normalizeUserName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || [...name].length > 100) {
    throw validationError({ name: ["must be 1 through 100 characters after trimming"] });
  }
  return name;
}

function numberValue(value: unknown): number {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isSafeInteger(number) ? number : 0;
}

function parseRows<T>(result: unknown): T[] {
  return result as T[];
}

function uniqueViolation(error: unknown, constraint: string): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const candidate = current as { code?: unknown; constraint_name?: unknown; cause?: unknown };
    if (candidate.code === "23505" && candidate.constraint_name === constraint) return true;
    current = candidate.cause;
  }
  return false;
}

async function lockSelectedNamespacesUsing(
  tx: DatabaseTransaction,
  namespaceIds: readonly string[],
): Promise<void> {
  if (namespaceIds.length === 0) return;
  const rows = await tx
    .select({ id: namespaces.id, deletedAt: namespaces.deletedAt })
    .from(namespaces)
    .where(inArray(namespaces.id, [...namespaceIds]))
    .orderBy(asc(namespaces.id))
    .for("update");
  if (
    rows.length !== namespaceIds.length ||
    rows.some((row) => row.deletedAt !== null)
  ) {
    throw notFound("Namespace");
  }
}

async function roleViewsUsing(database: Database | DatabaseTransaction): Promise<RoleView[]> {
  const rows = parseRows<{
    id: string;
    name: string;
    description: string | null;
    systemKey: string | null;
    permissions: unknown;
    namespaceScope: string;
    namespaceIds: unknown;
    userCount: unknown;
    revision: unknown;
  }>(await database.execute(sql`
    SELECT
      r.id::text AS id,
      r.name,
      r.description,
      r.system_key AS "systemKey",
      to_jsonb(r.permissions) AS permissions,
      r.namespace_scope AS "namespaceScope",
      COALESCE((
        SELECT jsonb_agg(rn.namespace_id::text ORDER BY rn.namespace_id)
        FROM role_namespaces rn
        WHERE rn.role_id = r.id
      ), '[]'::jsonb) AS "namespaceIds",
      (
        SELECT COUNT(*)::int
        FROM user_roles ur
        WHERE ur.role_id = r.id
      ) AS "userCount",
      r.revision
    FROM roles r
    ORDER BY lower(r.name), r.id
  `));
  return rows.map((row) => {
    const namespaceIds = parseJson<unknown[]>(row.namespaceIds, [])
      .filter((id): id is string => typeof id === "string");
    const permissions = normalizePermissions(row.permissions);
    return {
      id: row.id,
      name: row.name,
      description: row.description ?? null,
      system: row.systemKey === "administrator",
      permissions,
      namespaceAccess: row.namespaceScope === "selected"
        ? { kind: "selected" as const, namespaceIds }
        : { kind: "all" as const },
      userCount: numberValue(row.userCount),
      revision: numberValue(row.revision),
    };
  });
}

export async function listRolesUsing(database: Database | DatabaseTransaction): Promise<{ roles: RoleView[] }> {
  return { roles: await roleViewsUsing(database) };
}

async function roleViewUsing(database: Database | DatabaseTransaction, id: string): Promise<RoleView> {
  const role = (await roleViewsUsing(database)).find((candidate) => candidate.id === id);
  if (!role) throw new Error("created role disappeared");
  return role;
}

export async function createRoleUsing(
  database: Database,
  input: RoleWriteInput,
): Promise<RoleView> {
  const normalized = normalizeRoleWrite(input);
  return database.transaction(async (tx) => {
    const selectedIds = normalized.requestedNamespaceIds;
    await lockSelectedNamespacesUsing(tx, selectedIds);
    const storedNamespaceIds = normalized.namespaceAccess.kind === "selected"
      ? normalized.namespaceAccess.namespaceIds
      : [];
    let id: string;
    try {
      const [created] = await tx
        .insert(roles)
        .values({
          id: randomUUID(),
          name: normalized.name,
          description: normalized.description,
          systemKey: null,
          permissions: normalized.permissions,
          namespaceScope: normalized.namespaceAccess.kind,
          revision: 1,
        })
        .returning({ id: roles.id });
      if (!created) throw new Error("failed to create role");
      id = created.id;
    } catch (error) {
      if (uniqueViolation(error, "roles_name_lower_uidx")) {
        throw conflict("A role with this name already exists");
      }
      throw error;
    }
    if (storedNamespaceIds.length > 0) {
      await tx.insert(roleNamespaces).values(
        storedNamespaceIds.map((namespaceId) => ({ roleId: id, namespaceId })),
      );
    }
    return roleViewUsing(tx, id);
  });
}

export async function updateRoleUsing(
  database: Database,
  id: string,
  expectedRevision: number,
  input: RoleWriteInput,
): Promise<RoleView> {
  return database.transaction(async (tx) => {
    const [current] = await tx
      .select({ id: roles.id, systemKey: roles.systemKey, revision: roles.revision })
      .from(roles)
      .where(eq(roles.id, id))
      .orderBy(asc(roles.id))
      .for("update");
    if (!current) throw notFound("Role");
    if (current.systemKey === "administrator") {
      throw conflict("Administrator role cannot be changed or deleted");
    }
    if (current.revision !== expectedRevision) {
      throw conflict("Role was changed by another request");
    }
    const normalized = normalizeRoleWrite(input);
    const selectedIds = normalized.requestedNamespaceIds;
    const storedNamespaceIds = normalized.namespaceAccess.kind === "selected"
      ? normalized.namespaceAccess.namespaceIds
      : [];
    await lockSelectedNamespacesUsing(tx, selectedIds);
    try {
      const [updated] = await tx
        .update(roles)
        .set({
          name: normalized.name,
          description: normalized.description,
          permissions: normalized.permissions,
          namespaceScope: normalized.namespaceAccess.kind,
          revision: sql`${roles.revision} + 1`,
          updatedAt: new Date(),
        })
        .where(and(eq(roles.id, id), eq(roles.revision, expectedRevision)))
        .returning({ id: roles.id });
      if (!updated) throw conflict("Role was changed by another request");
    } catch (error) {
      if (uniqueViolation(error, "roles_name_lower_uidx")) {
        throw conflict("A role with this name already exists");
      }
      throw error;
    }
    await tx.delete(roleNamespaces).where(eq(roleNamespaces.roleId, id));
    if (storedNamespaceIds.length > 0) {
      await tx.insert(roleNamespaces).values(
        storedNamespaceIds.map((namespaceId) => ({ roleId: id, namespaceId })),
      );
    }
    return roleViewUsing(tx, id);
  });
}

export async function deleteRoleUsing(
  database: Database,
  id: string,
  expectedRevision: number,
): Promise<{ id: string; deleted: true }> {
  return database.transaction(async (tx) => {
    const [current] = await tx
      .select({ id: roles.id, systemKey: roles.systemKey, revision: roles.revision })
      .from(roles)
      .where(eq(roles.id, id))
      .orderBy(asc(roles.id))
      .for("update");
    if (!current) throw notFound("Role");
    if (current.systemKey === "administrator") {
      throw conflict("Administrator role cannot be changed or deleted");
    }
    if (current.revision !== expectedRevision) {
      throw conflict("Role was changed by another request");
    }
    const assigned = await tx
      .select({ userId: userRoles.userId })
      .from(userRoles)
      .where(eq(userRoles.roleId, id))
      .limit(1);
    if (assigned.length > 0) throw conflict("Role is assigned to one or more users");
    await tx.delete(roles).where(and(eq(roles.id, id), eq(roles.revision, expectedRevision)));
    return { id, deleted: true as const };
  });
}

async function userViewsUsing(database: Database | DatabaseTransaction, platform = false): Promise<(UserView & { organizations: { id: string; name: string }[] })[]> {
  const rows = parseRows<{
    id: string;
    name: string;
    email: string;
    identityProviders: unknown;
    organizations: { id: string; name: string }[];
    roles: unknown;
    disabledAt: unknown;
    mustChangePassword: boolean;
    sessionCount: unknown;
    revision: unknown;
    createdAt: unknown;
  }>(await database.execute(sql`
    SELECT
      u.id,
      u.name,
      u.email,
      ${platform ? sql`COALESCE((SELECT jsonb_agg(jsonb_build_object('id', o.id, 'name', o.name) ORDER BY o.name)
        FROM member m JOIN organization o ON o.id = m.organization_id WHERE m.user_id = u.id), '[]'::jsonb)` : sql`'[]'::jsonb`} AS organizations,
      COALESCE((
        SELECT jsonb_agg(provider.provider_id ORDER BY provider.provider_id)
        FROM (
          SELECT DISTINCT a.provider_id
          FROM account a
          WHERE a.user_id = u.id
        ) provider
      ), '[]'::jsonb) AS "identityProviders",
      COALESCE((
        SELECT jsonb_agg(
          jsonb_build_object('id', role.id::text, 'name', role.name)
          ORDER BY role.name, role.id
        )
        FROM (
          SELECT DISTINCT r.id, r.name
          FROM user_roles ur
          INNER JOIN roles r ON r.id = ur.role_id
          WHERE ur.user_id = u.id
            AND ur.tenant_id = current_setting('bayou.tenant_id', true)
        ) role
      ), '[]'::jsonb) AS roles,
      u.disabled_at AS "disabledAt",
      u.must_change_password AS "mustChangePassword",
      (
        SELECT COUNT(*)::int
        FROM session s
        WHERE s.user_id = u.id
          AND ${platform ? sql`true` : sql`s.active_organization_id = current_setting('bayou.tenant_id', true)`}
          AND s.expires_at > NOW()
          AND s.user_session_generation = u.session_generation
      ) AS "sessionCount",
      u.authorization_revision AS revision,
      u.created_at AS "createdAt"
    FROM "user" u
    WHERE ${platform ? sql`true` : sql`EXISTS (SELECT 1 FROM member m WHERE m.user_id = u.id
      AND m.organization_id = nullif(current_setting('bayou.tenant_id', true), ''))`}
    ORDER BY lower(u.name), u.id
  `));
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    email: row.email,
    organizations: row.organizations,
    identityProviders: parseJson<unknown[]>(row.identityProviders, [])
      .filter((provider): provider is string => typeof provider === "string"),
    roles: parseJson<unknown[]>(row.roles, []).flatMap((role) => {
      if (!role || typeof role !== "object") return [];
      const value = role as Record<string, unknown>;
      return typeof value.id === "string" && typeof value.name === "string"
        ? [{ id: value.id, name: value.name }]
        : [];
    }),
    status: row.disabledAt !== null && row.disabledAt !== undefined
      ? "disabled"
      : row.mustChangePassword
        ? "password_change_required"
        : "active",
    sessionCount: numberValue(row.sessionCount),
    revision: numberValue(row.revision),
    createdAt: row.createdAt,
  }));
}

export async function listUsersUsing(database: Database | DatabaseTransaction): Promise<{ users: UserView[] }> {
  return { users: await userViewsUsing(database) };
}

export async function listPlatformUsersUsing(database: Database) {
  return { users: await userViewsUsing(database, true) };
}

async function lockUserUsing(tx: DatabaseTransaction, id: string) {
  const [locked] = await tx
    .select({
      id: user.id,
      email: user.email,
      authorizationRevision: user.authorizationRevision,
      sessionGeneration: user.sessionGeneration,
      disabledAt: user.disabledAt,
      mustChangePassword: user.mustChangePassword,
    })
    .from(user)
    .where(eq(user.id, id))
    .for("update");
  if (!locked) throw notFound("User");
  return locked;
}

async function lockRolesUsing(tx: DatabaseTransaction, roleIds: readonly string[]) {
  if (roleIds.length === 0) return [];
  return tx
    .select({ id: roles.id, name: roles.name })
    .from(roles)
    .where(and(inArray(roles.id, [...roleIds]), sql`${roles.tenantId} = current_setting('bayou.tenant_id')`))
    .orderBy(asc(roles.id))
    .for("update");
}

function ensureExistingRoles(
  roleIds: readonly string[],
  lockedRoles: readonly { id: string; name: string }[],
): void {
  if (lockedRoles.length !== roleIds.length) throw notFound("Role");
}

function rejectDeploymentAdministrator(id: string): void {
  if (id === DEPLOYMENT_ADMIN_USER_ID) {
    throw new ApplicationError("forbidden", "Deployment administrator cannot be modified");
  }
}

export async function createUserUsing(
  database: Database,
  input: UserCreateInput,
): Promise<UserView> {
  const name = normalizeUserName(input.name);
  const email = normalizeEmail(input.email);
  validateLocalPassword(input.temporaryPassword, "temporaryPassword");
  if (typeof input.requirePasswordChange !== "boolean") {
    throw validationError({ requirePasswordChange: ["must be a boolean"] });
  }
  const requirePasswordChange = input.requirePasswordChange;
  const roleIds = normalizeRoleIds(input.roleIds, true);
  const password = input.temporaryPassword;
  return database.transaction(async (tx) => {
    const lockedRoles = await lockRolesUsing(tx, roleIds);
    ensureExistingRoles(roleIds, lockedRoles);
    const id = randomUUID();
    const identity = localCredentialIdentity(id);
    const now = new Date();
    const passwordHash = await hashPassword(password);
    try {
      await tx.insert(user).values({
        id,
        name,
        email,
        emailVerified: false,
        mustChangePassword: requirePasswordChange,
        authorizationRevision: 1,
        sessionGeneration: 1,
        createdAt: now,
        updatedAt: now,
      });
      await tx.insert(account).values({
        id: randomUUID(),
        issuer: identity.issuer,
        accountId: identity.accountId,
        providerId: identity.providerId,
        userId: id,
        password: passwordHash,
        createdAt: now,
        updatedAt: now,
      });
      await tx.insert(member).values({ id: randomUUID(), organizationId: sql`current_setting('bayou.tenant_id')`, userId: id, role: "member" });
      await tx.insert(userRoles).values(roleIds.map((roleId) => ({ userId: id, roleId })));
    } catch (error) {
      if (uniqueViolation(error, "user_email_lower_uidx")) {
        throw conflict("A user with this email already exists");
      }
      throw error;
    }
    const created = (await userViewsUsing(tx)).find((candidate) => candidate.id === id);
    if (!created) throw new Error("created user disappeared");
    return created;
  });
}

export async function updateUserRolesUsing(
  database: Database,
  id: string,
  expectedRevision: number,
  roleIdsInput: unknown,
  actorId?: string,
): Promise<{ id: string; revision: number }> {
  return database.transaction(async (tx) => {
    const lockedUser = await lockUserUsing(tx, id);
    const roleIds = normalizeRoleIds(roleIdsInput);
    const lockedRoles = await lockRolesUsing(tx, roleIds);
    ensureExistingRoles(roleIds, lockedRoles);
    rejectDeploymentAdministrator(id);
    if (lockedUser.authorizationRevision !== expectedRevision) {
      throw conflict("User was changed by another request");
    }
    if (actorId === id) {
      const currentAdministrator = (await tx
        .select({ roleId: userRoles.roleId })
        .from(userRoles)
        .innerJoin(roles, eq(roles.id, userRoles.roleId))
        .where(and(eq(userRoles.userId, id), eq(roles.systemKey, "administrator")))
        .limit(1)).length > 0;
      if (currentAdministrator && !roleIds.includes(lockedRoles.find((role) => role.name === "Administrator")?.id ?? "")) {
        throw new ApplicationError("forbidden", "You cannot remove your own Administrator role");
      }
    }
    await tx.delete(userRoles).where(eq(userRoles.userId, id));
    if (roleIds.length > 0) {
      await tx.insert(userRoles).values(roleIds.map((roleId) => ({ userId: id, roleId })));
    }
    const [updated] = await tx
      .update(user)
      .set({
        authorizationRevision: sql`${user.authorizationRevision} + 1`,
        updatedAt: new Date(),
      })
      .where(and(eq(user.id, id), eq(user.authorizationRevision, expectedRevision)))
      .returning({ id: user.id, revision: user.authorizationRevision });
    if (!updated) throw conflict("User was changed by another request");
    return { id: updated.id, revision: updated.revision };
  });
}

export async function updateUserStatusUsing(
  database: Database,
  id: string,
  expectedRevision: number,
  disabled: unknown,
  actorId?: string,
): Promise<{ id: string; revision: number }> {
  if (typeof disabled !== "boolean") throw validationError({ disabled: ["must be a boolean"] });
  return database.transaction(async (tx) => {
    const lockedUser = await lockUserUsing(tx, id);
    rejectDeploymentAdministrator(id);
    if (actorId === id && disabled) {
      throw new ApplicationError("forbidden", "You cannot disable your own account");
    }
    if (lockedUser.authorizationRevision !== expectedRevision) {
      throw conflict("User was changed by another request");
    }
    const now = new Date();
    if (disabled) await revokeUserTokensUsing(tx, id, now);
    const [updated] = await tx
      .update(user)
      .set({
        disabledAt: disabled ? now : null,
        authorizationRevision: sql`${user.authorizationRevision} + 1`,
        ...(disabled ? { sessionGeneration: sql`${user.sessionGeneration} + 1` } : {}),
        updatedAt: now,
      })
      .where(and(eq(user.id, id), eq(user.authorizationRevision, expectedRevision)))
      .returning({ id: user.id, revision: user.authorizationRevision });
    if (!updated) throw conflict("User was changed by another request");
    return { id: updated.id, revision: updated.revision };
  });
}

export async function resetUserPasswordUsing(
  database: Database,
  id: string,
  expectedRevision: number,
  temporaryPassword: unknown,
): Promise<{ id: string; revision: number; sessionGeneration: number }> {
  validateLocalPassword(temporaryPassword, "temporaryPassword");
  const emailRows = await database.select({ email: user.email }).from(user).where(eq(user.id, id)).limit(1);
  const email = emailRows[0]?.email;
  if (!email) throw notFound("User");
  return withCredentialAdvisoryLockUsing(database, email.trim().toLowerCase(), async (tx) => {
    const locked = await lockLocalCredentialUsing(tx, id);
    rejectDeploymentAdministrator(id);
    if (locked.user.authorizationRevision !== expectedRevision) {
      throw conflict("User was changed by another request");
    }
    if (!locked.account?.password) throw conflict("User has no local password");
    const now = new Date();
    const result = await updateLocalPasswordInTransactionUsing(tx, {
      userId: id,
      password: temporaryPassword,
      mustChangePassword: true,
      now,
    });
    return { id, revision: result.authorizationRevision, sessionGeneration: result.sessionGeneration };
  });
}

export async function revokeUserSessionsForAdministratorUsing(
  database: Database,
  id: string,
): Promise<{ id: string; sessionGeneration: number }> {
  return database.transaction(async (tx) => {
    await lockUserUsing(tx, id);
    rejectDeploymentAdministrator(id);
    const now = new Date();
    const [updated] = await tx
      .update(user)
      .set({
        sessionGeneration: sql`${user.sessionGeneration} + 1`,
        updatedAt: now,
      })
      .where(eq(user.id, id))
      .returning({ id: user.id, sessionGeneration: user.sessionGeneration });
    if (!updated) throw notFound("User");
    await revokeUserTokensUsing(tx, id, now);
    return { id: updated.id, sessionGeneration: updated.sessionGeneration };
  });
}
