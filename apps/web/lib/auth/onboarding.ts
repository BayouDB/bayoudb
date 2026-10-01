import "server-only";

import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  hashPassword,
  makeSignature,
  verifyPassword,
} from "better-auth/crypto";
import { and, asc, eq, gt, inArray, isNull } from "drizzle-orm";
import { type Database, type DatabaseTransaction } from "../db/client";
import {
  account,
  member,
  organization,
  organizationInvites,
  roles,
  user,
  userRoles,
} from "../db/schema";
import {
  localCredentialIdentity,
  loadUserPrincipalUsing,
  normalizeEmail,
  normalizeRoleIds,
  normalizeUserName,
  validateLocalPassword,
} from "../db/access-control";
import {
  ApplicationError,
  conflict,
  notFound,
  validationError,
} from "../errors/application-error";
import {
  createBayouAuth,
  DEPLOYMENT_ADMIN_EMAIL,
  DEPLOYMENT_ADMIN_USER_ID,
} from "./better-auth";
import { requireAdministrator } from "./authorization";
import { createOrganizationUsing } from "./organizations";
import {
  checkLoginAttemptUsing,
  recordLoginAttemptUsing,
  withCredentialAdvisoryLockUsing,
} from "./login-throttle";

type Db = Database | DatabaseTransaction;
const INVITATION_DAYS = 7;

export function signupEnabled(): boolean {
  return process.env.BAYOU_SIGNUP_ENABLED !== "false";
}

function passwordValue(value: unknown): string {
  validateLocalPassword(value);
  return value;
}

function tokenDigest(token: unknown): string {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token))
    throw notFound("Invitation");
  return createHash("sha256").update(token).digest("hex");
}

async function createIdentity(
  tx: DatabaseTransaction,
  email: string,
  name: string,
  password: string,
) {
  const id = randomUUID();
  await tx.insert(user).values({ id, email, name, emailVerified: false });
  await tx.insert(account).values({
    id: randomUUID(),
    ...localCredentialIdentity(id),
    password: await hashPassword(password),
  });
  return id;
}

/** Create the session inside the provisioning transaction, after membership exists. */
async function browserSession(
  tx: DatabaseTransaction,
  userId: string,
  tenantId: string,
) {
  const context = await createBayouAuth({ database: tx }).$context;
  const next = await context.internalAdapter.createSession(userId, false, {
    activeOrganizationId: tenantId,
  });
  if (!next) throw new Error("Could not create organization session");
  const cookie = context.authCookies.sessionToken;
  const value = `${next.token}.${await makeSignature(next.token, context.secret)}`;
  return `${cookie.name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${context.sessionConfig.expiresIn}${cookie.attributes.secure ? "; Secure" : ""}`;
}

export async function signupUsing(
  database: Database,
  input: Record<string, unknown>,
) {
  if (!signupEnabled())
    throw new ApplicationError(
      "forbidden",
      "Public signup is disabled. Ask your organization administrator for an invitation.",
    );
  const name = normalizeUserName(input.name);
  const email = normalizeEmail(input.email);
  const password = passwordValue(input.password);
  return withCredentialAdvisoryLockUsing(database, email, async (tx) => {
    const [existing] = await tx
      .select({ id: user.id })
      .from(user)
      .where(eq(user.email, email))
      .limit(1);
    if (existing || email === DEPLOYMENT_ADMIN_EMAIL)
      throw conflict(
        "An account with this email already exists. Sign in to create an organization.",
      );
    const id = await createIdentity(tx, email, name, password);
    const org = await createOrganizationUsing(
      tx,
      {
        name:
          typeof input.organizationName === "string"
            ? input.organizationName
            : "",
        slug:
          typeof input.organizationSlug === "string"
            ? input.organizationSlug
            : "",
      },
      id,
    );
    return {
      cookie: await browserSession(tx, id, org.id),
      organization: org,
      url: "/users",
    };
  });
}

async function invitationRoles(
  tx: DatabaseTransaction,
  tenantId: string,
  roleIds: string[],
) {
  const found = await tx
    .select({ id: roles.id })
    .from(roles)
    .where(and(eq(roles.tenantId, tenantId), inArray(roles.id, roleIds)))
    .orderBy(asc(roles.id))
    .for("share");
  if (found.length !== roleIds.length)
    throw conflict(
      "An invitation role is no longer available. Ask for a new invitation.",
    );
}

export async function createInvitationUsing(
  database: Database,
  tenantId: string,
  actorId: string,
  input: Record<string, unknown>,
) {
  const email = normalizeEmail(input.email);
  if (email === DEPLOYMENT_ADMIN_EMAIL)
    throw validationError({
      email: ["The platform administrator cannot be invited"],
    });
  const roleIds = normalizeRoleIds(input.roleIds, true);
  if (roleIds.length > 32)
    throw validationError({ roleIds: ["Select at most 32 roles"] });
  return withCredentialAdvisoryLockUsing(database, email, async (tx) => {
    await invitationRoles(tx, tenantId, roleIds);
    const existing = await tx
      .select({ id: member.id })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(and(eq(member.organizationId, tenantId), eq(user.email, email)))
      .limit(1);
    if (existing.length)
      throw conflict("This person is already a member of your organization");
    // Reissuing an invitation invalidates any earlier link for this recipient.
    await tx
      .update(organizationInvites)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(organizationInvites.tenantId, tenantId),
          eq(organizationInvites.email, email),
          isNull(organizationInvites.acceptedAt),
          isNull(organizationInvites.revokedAt),
        ),
      );
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(
      Date.now() + INVITATION_DAYS * 24 * 60 * 60 * 1000,
    );
    const [created] = await tx
      .insert(organizationInvites)
      .values({
        tenantId,
        email,
        roleIds,
        createdBy: actorId,
        tokenHash: tokenDigest(token),
        expiresAt,
      })
      .returning({ id: organizationInvites.id });
    return { id: created!.id, email, expiresAt, token };
  });
}

export async function listInvitationsUsing(database: Db, tenantId: string) {
  const entries = await database
    .select({
      id: organizationInvites.id,
      email: organizationInvites.email,
      expiresAt: organizationInvites.expiresAt,
      roleIds: organizationInvites.roleIds,
    })
    .from(organizationInvites)
    .where(
      and(
        eq(organizationInvites.tenantId, tenantId),
        isNull(organizationInvites.acceptedAt),
        isNull(organizationInvites.revokedAt),
      ),
    )
    .orderBy(asc(organizationInvites.createdAt));
  const localRoles = await database
    .select({ id: roles.id, name: roles.name })
    .from(roles)
    .where(eq(roles.tenantId, tenantId));
  return {
    invitations: entries.map(({ roleIds, ...entry }) => ({
      ...entry,
      roles: roleIds.map(
        (id) =>
          localRoles.find((role) => role.id === id)?.name ?? "Removed role",
      ),
      status:
        entry.expiresAt.getTime() <= Date.now()
          ? ("expired" as const)
          : ("pending" as const),
    })),
  };
}

export async function revokeInvitationUsing(
  database: Db,
  tenantId: string,
  id: string,
) {
  const [revoked] = await database
    .update(organizationInvites)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(organizationInvites.id, id),
        eq(organizationInvites.tenantId, tenantId),
        isNull(organizationInvites.acceptedAt),
        isNull(organizationInvites.revokedAt),
      ),
    )
    .returning({ id: organizationInvites.id });
  if (!revoked) throw notFound("Invitation");
  return revoked;
}

function liveInvitation(hash: string) {
  return and(
    eq(organizationInvites.tokenHash, hash),
    isNull(organizationInvites.acceptedAt),
    isNull(organizationInvites.revokedAt),
    gt(organizationInvites.expiresAt, new Date()),
  );
}

export async function previewInvitationUsing(database: Db, token: unknown) {
  const [invite] = await database
    .select({
      email: organizationInvites.email,
      organizationName: organization.name,
    })
    .from(organizationInvites)
    .innerJoin(organization, eq(organization.id, organizationInvites.tenantId))
    .where(liveInvitation(tokenDigest(token)))
    .limit(1);
  if (!invite) throw notFound("Invitation");
  const [existing] = await database
    .select({ id: user.id })
    .from(user)
    .where(eq(user.email, invite.email))
    .limit(1);
  return { ...invite, existingAccount: !!existing };
}

export type JoinOutcome =
  | { kind: "invalid" }
  | { kind: "limited"; retryAfterSeconds: number }
  | { kind: "success"; cookie: string; url: string };

export async function acceptInvitationUsing(
  database: Database,
  input: Record<string, unknown>,
): Promise<JoinOutcome> {
  const hash = tokenDigest(input.token);
  const preview = await previewInvitationUsing(database, input.token);
  const password = passwordValue(input.password);
  return withCredentialAdvisoryLockUsing(
    database,
    preview.email,
    async (tx): Promise<JoinOutcome> => {
      const gate = await checkLoginAttemptUsing(tx, preview.email);
      if (gate.outcome === "limited")
        return { kind: "limited", retryAfterSeconds: gate.retryAfterSeconds };
      const [invite] = await tx
        .select()
        .from(organizationInvites)
        .where(liveInvitation(hash))
        .for("update");
      if (!invite) throw notFound("Invitation");
      const inviter = await loadUserPrincipalUsing(
        tx,
        invite.createdBy,
        invite.tenantId,
      );
      if (!inviter || inviter.passwordChangeRequired)
        throw conflict(
          "This invitation is no longer valid. Ask an administrator for a new invitation.",
        );
      requireAdministrator(inviter);
      const [existing] = await tx
        .select()
        .from(user)
        .where(eq(user.email, invite.email))
        .for("update");
      let userId: string;
      if (existing) {
        const [credential] = await tx
          .select({ password: account.password })
          .from(account)
          .where(
            and(
              eq(account.userId, existing.id),
              eq(account.providerId, "credential"),
              eq(account.issuer, localCredentialIdentity(existing.id).issuer),
              eq(account.accountId, existing.id),
            ),
          )
          .limit(1);
        const valid =
          existing.id !== DEPLOYMENT_ADMIN_USER_ID &&
          !existing.disabledAt &&
          credential?.password &&
          (await verifyPassword({ hash: credential.password, password }).catch(
            () => false,
          ));
        if (!valid) {
          const failure = await recordLoginAttemptUsing(
            tx,
            invite.email,
            false,
          );
          return failure.outcome === "limited"
            ? { kind: "limited", retryAfterSeconds: failure.retryAfterSeconds }
            : { kind: "invalid" };
        }
        userId = existing.id;
      } else {
        userId = await createIdentity(
          tx,
          invite.email,
          normalizeUserName(input.name),
          password,
        );
      }
      // Match the user → role lock order used by role assignment mutations.
      await invitationRoles(tx, invite.tenantId, invite.roleIds);
      const [alreadyMember] = await tx
        .select({ id: member.id })
        .from(member)
        .where(
          and(
            eq(member.organizationId, invite.tenantId),
            eq(member.userId, userId),
          ),
        )
        .limit(1);
      if (!alreadyMember) {
        await tx.insert(member).values({
          id: randomUUID(),
          organizationId: invite.tenantId,
          userId,
          role: "member",
        });
        await tx.insert(userRoles).values(
          invite.roleIds.map((roleId) => ({
            tenantId: invite.tenantId,
            userId,
            roleId,
          })),
        );
      }
      await tx
        .update(organizationInvites)
        .set({ acceptedAt: new Date() })
        .where(eq(organizationInvites.id, invite.id));
      await recordLoginAttemptUsing(tx, invite.email, true);
      return {
        kind: "success",
        cookie: await browserSession(tx, userId, invite.tenantId),
        url: existing?.mustChangePassword ? "/password/change" : "/",
      };
    },
  );
}
