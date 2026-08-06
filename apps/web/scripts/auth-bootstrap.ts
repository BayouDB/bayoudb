import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { createLocalAccountIssuer } from "better-auth/db";
import postgres from "postgres";

import {
  createBayouAuth,
  DEPLOYMENT_ADMIN_EMAIL,
  DEPLOYMENT_ADMIN_USER_ID,
  ENV_PASSWORD_SENTINEL,
  readBayouAuthConfig,
} from "../lib/auth/better-auth";
import type { Database } from "../lib/db/client";
import { account, user } from "../lib/db/schema";
import * as schema from "../lib/db/schema";

async function inspectBootstrapState(db: Database) {
  const users = await db.select().from(user).limit(2);
  if (users.length === 0) return "missing" as const;
  if (
    users.length !== 1 ||
    users[0]?.id !== DEPLOYMENT_ADMIN_USER_ID ||
    users[0]?.email !== DEPLOYMENT_ADMIN_EMAIL
  ) {
    throw new Error("Auth bootstrap requires exactly the fixed deployment administrator user");
  }

  const credentialAccounts = await db
    .select()
    .from(account)
    .where(
      and(
        eq(account.userId, DEPLOYMENT_ADMIN_USER_ID),
        eq(account.providerId, "credential"),
        eq(account.issuer, createLocalAccountIssuer("credential")),
        eq(account.accountId, DEPLOYMENT_ADMIN_USER_ID),
      ),
    );
  if (
    credentialAccounts.length !== 1 ||
    credentialAccounts[0]?.password !== ENV_PASSWORD_SENTINEL
  ) {
    throw new Error("Deployment administrator credential account is missing or invalid");
  }
  return "ready" as const;
}

async function main() {
  const config = readBayouAuthConfig();
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");

  const sql = postgres(databaseUrl, { max: 1 });
  const db = drizzle(sql, { schema });

  try {
    if ((await inspectBootstrapState(db)) === "ready") {
      console.log("Deployment administrator already exists");
    } else {
      const bootstrapAuth = createBayouAuth({
        database: db,
        allowBootstrapSignUp: true,
      });
      try {
        await bootstrapAuth.api.signUpEmail({
          body: {
            name: "Deployment administrator",
            email: DEPLOYMENT_ADMIN_EMAIL,
            password: config.adminPassword,
          },
        });
      } catch (error) {
        if ((await inspectBootstrapState(db)) !== "ready") throw error;
      }

      if ((await inspectBootstrapState(db)) !== "ready") {
        throw new Error("Deployment administrator bootstrap did not create the required account");
      }
      console.log("Deployment administrator created");
    }
  } finally {
    await sql.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
