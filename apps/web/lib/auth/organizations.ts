import "server-only";
import { randomBytes, randomUUID } from "node:crypto";
import { makeSignature } from "better-auth/crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import { getSystemDb, type Database, type DatabaseTransaction } from "../db/client";
import { member, organization, session } from "../db/schema";
import { validationError, ApplicationError } from "../errors/application-error";
import { getAuth } from "./runtime";
import type { BrowserPrincipal } from "./session";

export async function listOrganizations(userId: string) {
  return getSystemDb()
    .select({
      id: organization.id,
      name: organization.name,
      slug: organization.slug,
    })
    .from(organization)
    .innerJoin(member, eq(member.organizationId, organization.id))
    .where(eq(member.userId, userId))
    .orderBy(asc(organization.name));
}

export async function createOrganizationUsing(
  database: Database | DatabaseTransaction,
  input: { name: string; slug: string },
  ownerId: string,
) {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const slug = typeof input.slug === "string" ? input.slug.trim() : "";
  if (
    !name ||
    name.length > 80 ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) ||
    slug.length > 63
  ) {
    throw validationError({
      organization: [
        "Name (1–80 characters) and lowercase URL slug (1–63 characters) are required",
      ],
    });
  }
  const id = randomUUID();
  return database.transaction(async (tx) => {
    const [created] = await tx
      .insert(organization)
      .values({ id, name, slug })
      .onConflictDoNothing({ target: organization.slug })
      .returning({ id: organization.id });
    if (!created)
      throw new ApplicationError(
        "conflict",
        "An organization with this slug already exists",
      );
    await tx
      .insert(member)
      .values({
        id: randomUUID(),
        organizationId: id,
        userId: ownerId,
        role: "owner",
      });
    // Provision every required singleton atomically with membership. A partial
    // organization is never visible to a session or the ingestion snapshot.
    await tx.execute(
      sql`INSERT INTO namespaces (tenant_id, name, is_default) VALUES (${id}, 'default', true)`,
    );
    await tx.execute(
      sql`INSERT INTO unmatched_sampling_config (tenant_id) VALUES (${id})`,
    );
    const roleId = randomUUID();
    await tx.execute(sql`INSERT INTO roles (tenant_id, id, name, system_key, permissions, namespace_scope)
      VALUES (${id}, ${roleId}, 'Administrator', 'administrator', NULL, 'all')`);
    await tx.execute(
      sql`INSERT INTO user_roles (tenant_id, user_id, role_id) VALUES (${id}, ${ownerId}, ${roleId})`,
    );
    await tx.execute(
      sql`UPDATE snapshot_state SET snapshot_version = snapshot_version + 1 WHERE singleton`,
    );
    return { id, name, slug };
  });
}

export async function switchOrganization(
  principal: BrowserPrincipal,
  tenantId: string,
): Promise<string> {
  if (typeof tenantId !== "string" || !tenantId || tenantId.length > 128)
    throw validationError({ organizationId: ["Organization ID required"] });
  const db = getSystemDb();
  const [membership] = await db
    .select({ id: member.id })
    .from(member)
    .where(
      and(
        eq(member.organizationId, tenantId),
        eq(member.userId, principal.subject),
      ),
    )
    .limit(1);
  if (!membership)
    throw new ApplicationError("forbidden", "Organization membership required");
  const context = await getAuth().$context;
  const next = await context.internalAdapter.createSession(
    principal.subject,
    false,
    { activeOrganizationId: tenantId },
  );
  if (!next) throw new Error("Could not create organization session");
  // Keep the original session ID/lineage for OAuth refresh, but invalidate its
  // browser credential. Each new browser session has one immutable MCP tenant.
  await db
    .update(session)
    .set({ token: randomBytes(32).toString("base64url") })
    .where(eq(session.id, principal.authentication.sessionId));
  const cookie = context.authCookies.sessionToken;
  const value = `${next.token}.${await makeSignature(next.token, context.secret)}`;
  return `${cookie.name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${context.sessionConfig.expiresIn}${cookie.attributes.secure ? "; Secure" : ""}`;
}
