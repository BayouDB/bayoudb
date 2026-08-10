import { randomUUID } from "node:crypto";

import { createLocalAccountIssuer } from "better-auth/db";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import {
  DEPLOYMENT_ADMIN_EMAIL,
  DEPLOYMENT_ADMIN_USER_ID,
  ENV_PASSWORD_SENTINEL,
  readBayouAuthConfig,
} from "../lib/auth/better-auth";
import type { Database } from "../lib/db/client";
import * as schema from "../lib/db/schema";

async function ensureBootstrapState(db: Database): Promise<"created" | "ready"> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('bayou:auth-bootstrap', 0))`);

    const users = await tx
      .select()
      .from(schema.user)
      .where(eq(schema.user.id, DEPLOYMENT_ADMIN_USER_ID))
      .limit(1);
    const fixedUser = users[0];
    const credentialAccounts = await tx
      .select()
      .from(schema.account)
      .where(eq(schema.account.userId, DEPLOYMENT_ADMIN_USER_ID));
    const fixedAccounts = credentialAccounts.filter(
      (candidate) =>
        candidate.providerId === "credential" &&
        candidate.issuer === createLocalAccountIssuer("credential") &&
        candidate.accountId === DEPLOYMENT_ADMIN_USER_ID,
    );

    let created = false;
    if (!fixedUser && credentialAccounts.length === 0) {
      await tx.insert(schema.user).values({
        id: DEPLOYMENT_ADMIN_USER_ID,
        name: "Deployment administrator",
        email: DEPLOYMENT_ADMIN_EMAIL,
        emailVerified: false,
        disabledAt: null,
        mustChangePassword: false,
        authorizationRevision: 1,
        sessionGeneration: 1,
      });
      await tx.insert(schema.account).values({
        id: randomUUID(),
        issuer: createLocalAccountIssuer("credential"),
        accountId: DEPLOYMENT_ADMIN_USER_ID,
        providerId: "credential",
        userId: DEPLOYMENT_ADMIN_USER_ID,
        password: ENV_PASSWORD_SENTINEL,
      });
      created = true;
    } else {
      if (!fixedUser || credentialAccounts.length !== 1 || fixedAccounts.length !== 1) {
        throw new Error("Deployment administrator fixed user/account state is partial or invalid");
      }
      if (
        fixedUser.email !== DEPLOYMENT_ADMIN_EMAIL ||
        fixedUser.disabledAt !== null ||
        fixedUser.mustChangePassword ||
        fixedAccounts[0]?.password !== ENV_PASSWORD_SENTINEL
      ) {
        throw new Error("Deployment administrator fixed user/account state is invalid");
      }
    }

    const systemRoles = await tx
      .select()
      .from(schema.roles)
      .where(eq(schema.roles.systemKey, "administrator"));
    if (systemRoles.length > 1) throw new Error("More than one Administrator system role exists");
    const administrator = systemRoles[0] ?? (await tx
      .insert(schema.roles)
      .values({
        id: randomUUID(),
        name: "Administrator",
        description: "Immutable deployment administrator role",
        systemKey: "administrator",
        permissions: null,
        namespaceScope: "all",
        revision: 1,
      })
      .returning())[0];
    if (
      administrator.name !== "Administrator" ||
      administrator.systemKey !== "administrator" ||
      administrator.permissions !== null ||
      administrator.namespaceScope !== "all"
    ) {
      throw new Error("Administrator system role is invalid");
    }
    const assignment = await tx
      .select({ userId: schema.userRoles.userId })
      .from(schema.userRoles)
      .where(eq(schema.userRoles.userId, DEPLOYMENT_ADMIN_USER_ID))
      .limit(1);
    if (!assignment.some((row) => row.userId === DEPLOYMENT_ADMIN_USER_ID)) {
      await tx.insert(schema.userRoles).values({
        userId: DEPLOYMENT_ADMIN_USER_ID,
        roleId: administrator.id,
      });
    } else {
      const fixedRoleAssignment = await tx
        .select({ roleId: schema.userRoles.roleId })
        .from(schema.userRoles)
        .where(eq(schema.userRoles.userId, DEPLOYMENT_ADMIN_USER_ID));
      if (!fixedRoleAssignment.some((row) => row.roleId === administrator.id)) {
        throw new Error("Deployment administrator is missing the Administrator role");
      }
    }

    return created ? "created" : "ready";
  });
}

async function main() {
  readBayouAuthConfig();
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");

  const sqlClient = postgres(databaseUrl, { max: 1 });
  const db = drizzle(sqlClient, { schema });

  try {
    const state = await ensureBootstrapState(db);
    console.log(state === "created" ? "Deployment administrator created" : "Deployment administrator already exists");
  } finally {
    await sqlClient.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
