import { createOrganizationUsing } from "../lib/auth/organizations";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { and, eq, sql } from "drizzle-orm";
import * as schema from "../lib/db/schema";
import { getDb, withTenantUsing } from "../lib/db/client";
import {
  loadBrowserPrincipalUsing,
  loadUserPrincipalUsing,
  listPlatformUsersUsing,
  listUsersUsing,
  type BrowserAuthSession,
} from "../lib/db/access-control";
import { createBayouAuth } from "../lib/auth/better-auth";
import {
  signupUsing,
  createInvitationUsing,
  previewInvitationUsing,
  acceptInvitationUsing,
  listInvitationsUsing,
  revokeInvitationUsing,
} from "../lib/auth/onboarding";

const maintenance =
  process.env.BAYOU_TEST_POSTGRES_URL ??
  "postgres://bayoudb:bayoudb_dev_password@127.0.0.1:5432/postgres";
const name = `bayou_onboarding_${process.pid}_${Date.now()}`;
const url = new URL(maintenance);
url.pathname = `/${name}`;
const admin = postgres(maintenance, { max: 1 });
const client = postgres(url.toString(), { max: 8 });
const db = drizzle(client, { schema });
let a: string,
  b: string,
  ownerA: string,
  ownerB: string,
  roleA: string,
  roleB: string;
let originalA: string;
const originalEnv = { ...process.env };
beforeAll(async () => {
  Object.assign(process.env, {
    BAYOU_PUBLIC_URL: "http://localhost:3333",
    BAYOU_AUTH_SECRET: "onboarding-test-secret-with-at-least-32-bytes",
    BAYOU_ADMIN_USERNAME: "admin",
    BAYOU_ADMIN_PASSWORD: "admin-password",
  });
  delete process.env.BAYOU_SIGNUP_ENABLED;
  await admin.unsafe(`CREATE DATABASE "${name}"`);
  await migrate(db, { migrationsFolder: "../../migrations/postgres" });
}, 30_000);
afterAll(async () => {
  process.env = originalEnv;
  await client.end();
  await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin.end();
}, 30_000);
async function principal(cookie: string) {
  const auth = createBayouAuth({ database: db });
  const authSession = await auth.api.getSession({
    headers: new Headers({ cookie: cookie.split(";", 1)[0]! }),
  });
  return loadBrowserPrincipalUsing(
    db,
    authSession as BrowserAuthSession | null,
  );
}
async function invite(
  email: string,
  tenantId = a,
  actor = ownerA,
  roleIds = [roleA],
) {
  return createInvitationUsing(db, tenantId, actor, { email, roleIds });
}

describe.serial("SaaS identity lifecycle", () => {
  test("signup atomically creates an isolated organization, owner, and authenticated session", async () => {
    const first = await signupUsing(db, {
      name: "Owner A",
      email: " OwnerA@example.test ",
      password: "owner-a-password",
      organizationName: "Acme",
    });
    a = first.organization.id;
    originalA = first.cookie;
    const identity = await principal(first.cookie);
    expect(identity?.tenantId).toBe(a);
    expect(identity?.roles.map((role) => role.systemKey)).toEqual([
      "administrator",
    ]);
    ownerA = identity!.subject;
    roleA = identity!.roles[0]!.id;
    expect(identity?.email).toBe("ownera@example.test");
    const second = await signupUsing(db, {
      name: "Owner B",
      email: "ownerb@example.test",
      password: "owner-b-password",
      organizationName: "Northstar",
    });
    b = second.organization.id;
    const identityB = await principal(second.cookie);
    ownerB = identityB!.subject;
    roleB = identityB!.roles[0]!.id;
    await withTenantUsing(db, a, async () => {
      expect(
        (await getDb().select().from(schema.namespaces)).map((ns) => ns.name),
      ).toEqual(["default"]);
      expect(
        (await listUsersUsing(getDb())).users.map((user) => user.id),
      ).toEqual([ownerA]);
    });
    expect((await listPlatformUsersUsing(db)).users).toHaveLength(2);
  });
  test("invalid organization creation rolls back credentials; existing identities are never overwritten", async () => {
    await expect(
      signupUsing(db, {
        name: "Duplicate",
        email: "duplicate@example.test",
        password: "password-1234",
        organizationName: "   ",
      }),
    ).rejects.toThrow("Request validation failed");
    expect(
      await db
        .select()
        .from(schema.user)
        .where(eq(schema.user.email, "duplicate@example.test")),
    ).toHaveLength(0);
    await expect(
      signupUsing(db, {
        name: "Hijack",
        email: "OWNERa@example.test",
        password: "new-password",
        organizationName: "Hijack",
      }),
    ).rejects.toThrow("Sign in");
    expect((await principal(originalA))?.name).toBe("Owner A");
    process.env.BAYOU_SIGNUP_ENABLED = "false";
    await expect(signupUsing(db, {})).rejects.toThrow(
      "Public signup is disabled",
    );
    delete process.env.BAYOU_SIGNUP_ENABLED;
  });
  test("invitation roles and lists are tenant scoped and tokens are never persisted or listed", async () => {
    await expect(
      invite("invalid@example.test", a, ownerA, [roleB]),
    ).rejects.toThrow("role is no longer available");
    const created = await invite("new@example.test");
    const stored = await db
      .select()
      .from(schema.organizationInvites)
      .where(eq(schema.organizationInvites.id, created.id));
    expect(JSON.stringify(stored)).not.toContain(created.token);
    expect((await listInvitationsUsing(db, b)).invitations).toEqual([]);
    expect(JSON.stringify(await listInvitationsUsing(db, a))).not.toContain(
      created.token,
    );
    await expect(revokeInvitationUsing(db, b, created.id)).rejects.toThrow(
      "not found",
    );
    await expect(
      withTenantUsing(db, a, async () => {
        await getDb().select().from(schema.organizationInvites);
      }),
    ).rejects.toThrow();
    expect(await previewInvitationUsing(db, created.token)).toEqual({
      email: "new@example.test",
      organizationName: "Acme",
      existingAccount: false,
    });
    const accepted = await acceptInvitationUsing(db, {
      token: created.token,
      name: "New member",
      password: "member-password",
    });
    expect(accepted.kind).toBe("success");
    if (accepted.kind !== "success") throw new Error("Expected session");
    expect((await principal(accepted.cookie))?.tenantId).toBe(a);
    await expect(
      acceptInvitationUsing(db, {
        token: created.token,
        password: "member-password",
      }),
    ).rejects.toThrow("not found");
  });
  test("existing users authenticate before joining; failed attempts commit shared throttle state", async () => {
    const created = await invite("ownera@example.test", b, ownerB, [roleB]);
    expect(
      (await previewInvitationUsing(db, created.token)).existingAccount,
    ).toBe(true);
    for (let i = 0; i < 4; i++)
      expect(
        (
          await acceptInvitationUsing(db, {
            token: created.token,
            password: "wrong-password",
          })
        ).kind,
      ).toBe("invalid");
    expect(
      (
        await acceptInvitationUsing(db, {
          token: created.token,
          password: "wrong-password",
        })
      ).kind,
    ).toBe("limited");
    expect(await loadUserPrincipalUsing(db, ownerA, b)).toBeNull();
    await db.delete(schema.loginThrottle);
    const joined = await acceptInvitationUsing(db, {
      token: created.token,
      password: "owner-a-password",
    });
    expect(joined.kind).toBe("success");
    if (joined.kind !== "success") throw new Error("Expected session");
    expect((await principal(joined.cookie))?.tenantId).toBe(b);
    expect((await principal(originalA))?.tenantId).toBe(a);
    const directory = (await listPlatformUsersUsing(db)).users.find(
      (user) => user.id === ownerA,
    )!;
    expect(directory.organizations.map((org) => org.name)).toEqual([
      "Acme",
      "Northstar",
    ]);
    expect(directory.sessionCount).toBe(2);
    expect(
      await db
        .select()
        .from(schema.user)
        .where(eq(schema.user.email, "ownera@example.test")),
    ).toHaveLength(1);
  });
  test("revoked, expired, reissued, and stale-role invitations cannot be accepted", async () => {
    const revoked = await invite("revoked@example.test");
    await revokeInvitationUsing(db, a, revoked.id);
    await expect(
      acceptInvitationUsing(db, {
        token: revoked.token,
        password: "password-123",
      }),
    ).rejects.toThrow("not found");
    const expired = await invite("expired@example.test");
    await db
      .update(schema.organizationInvites)
      .set({ expiresAt: new Date(0) })
      .where(eq(schema.organizationInvites.id, expired.id));
    await expect(previewInvitationUsing(db, expired.token)).rejects.toThrow(
      "not found",
    );
    const stale = await invite("reissue@example.test");
    await invite("reissue@example.test");
    await expect(previewInvitationUsing(db, stale.token)).rejects.toThrow(
      "not found",
    );
    const customRole = randomUUID();
    await db.insert(schema.roles).values({
      id: customRole,
      tenantId: a,
      name: "Temporary",
      permissions: ["queries:read"],
    });
    const removedRole = await invite("role@example.test", a, ownerA, [
      customRole,
    ]);
    await db.delete(schema.roles).where(eq(schema.roles.id, customRole));
    await expect(
      acceptInvitationUsing(db, {
        token: removedRole.token,
        name: "Test",
        password: "password-123",
      }),
    ).rejects.toThrow("role is no longer available");
  });
  test("concurrent acceptance grants membership once; demoted inviters cannot grant access", async () => {
    const created = await invite("concurrent@example.test");
    const outcomes = await Promise.allSettled(
      [1, 2].map(() =>
        acceptInvitationUsing(db, {
          token: created.token,
          name: "Concurrent",
          password: "password-123",
        }),
      ),
    );
    expect(
      outcomes.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      (
        await db.execute(
          sql`SELECT count(*)::int AS count FROM member m JOIN "user" u ON u.id = m.user_id WHERE u.email = 'concurrent@example.test'`,
        )
      )[0]!.count,
    ).toBe(1);
    const stale = await invite("demoted@example.test", b, ownerB, [roleB]);
    await db
      .delete(schema.userRoles)
      .where(
        and(
          eq(schema.userRoles.tenantId, b),
          eq(schema.userRoles.userId, ownerB),
        ),
      );
    await expect(
      acceptInvitationUsing(db, {
        token: stale.token,
        name: "Demoted",
        password: "password-123",
      }),
    ).rejects.toThrow("Administrator permission required");
  });
  test("organization names need no user-supplied slug, including concurrent duplicates and non-Latin names", async () => {
    const names = ["Acme", "Acme", "研发团队", "é".repeat(80)];
    const created = await Promise.all(
      names.map((name) => createOrganizationUsing(db, { name }, ownerA)),
    );
    expect(created.map((org) => org.name)).toEqual(names);
    expect(new Set(created.map((org) => org.slug)).size).toBe(names.length);
    for (const org of created) {
      expect(org.slug).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      expect(org.slug.length).toBeLessThanOrEqual(63);
      expect(
        (await loadUserPrincipalUsing(db, ownerA, org.id))?.roles[0]?.systemKey,
      ).toBe("administrator");
    }
  });
});
