import { parseJsonObject } from "@/lib/validation/request";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { authenticateControlRequest } from "@/lib/auth/request";
import { requireAdministrator } from "@/lib/auth/authorization";
import { getSystemDb } from "@/lib/db/client";
import {
  member,
  user,
  userRoles,
  oauthAccessToken,
  oauthRefreshToken,
  oauthConsent,
} from "@/lib/db/schema";
import { controlHandler } from "@/lib/errors/http";
import { notFound, validationError } from "@/lib/errors/application-error";
export function POST(request: Request) {
  return controlHandler(async () => {
    const principal = await authenticateControlRequest(request, true);
    requireAdministrator(principal);
    const { email } = await parseJsonObject(request);
    if (typeof email !== "string")
      throw validationError({ email: ["Email is required"] });
    return getSystemDb().transaction(async (tx) => {
      const [target] = await tx
        .select({ id: user.id })
        .from(user)
        .where(eq(user.email, email.trim().toLowerCase()))
        .limit(1);
      if (!target) throw notFound("User");
      await tx
        .insert(member)
        .values({
          id: randomUUID(),
          organizationId: principal.tenantId,
          userId: target.id,
          role: "member",
        })
        .onConflictDoNothing();
      return { id: target.id };
    });
  });
}
export function DELETE(request: Request) {
  return controlHandler(async () => {
    const principal = await authenticateControlRequest(request, true);
    requireAdministrator(principal);
    const { userId } = await parseJsonObject(request);
    if (typeof userId !== "string" || !userId)
      throw validationError({ userId: ["User ID is required"] });
    if (userId === principal.subject || userId === "deployment-admin")
      throw validationError({
        userId: ["Cannot remove yourself or the deployment administrator"],
      });
    return getSystemDb().transaction(async (tx) => {
      // Roles are removed with membership; rejoining cannot restore old grants.
      const [membership] = await tx
        .select({ id: member.id })
        .from(member)
        .where(
          and(
            eq(member.userId, userId),
            eq(member.organizationId, principal.tenantId),
          ),
        )
        .for("update");
      if (!membership) throw notFound("Member");
      const revoked = new Date();
      await tx
        .update(oauthAccessToken)
        .set({ revoked })
        .where(eq(oauthAccessToken.referenceId, membership.id));
      await tx
        .update(oauthRefreshToken)
        .set({ revoked })
        .where(eq(oauthRefreshToken.referenceId, membership.id));
      await tx
        .delete(oauthConsent)
        .where(eq(oauthConsent.referenceId, membership.id));
      await tx
        .delete(userRoles)
        .where(
          and(
            eq(userRoles.userId, userId),
            eq(userRoles.tenantId, principal.tenantId),
          ),
        );
      await tx
        .delete(member)
        .where(
          and(
            eq(member.userId, userId),
            eq(member.organizationId, principal.tenantId),
          ),
        );
      await tx.execute(
        sql`UPDATE session SET expires_at = now() WHERE user_id = ${userId} AND active_organization_id = ${principal.tenantId}`,
      );
      return { removed: true };
    });
  });
}
