import { beforeAll, afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { eq, sql } from "drizzle-orm";
import * as schema from "../lib/db/schema";
import { getDb, currentTenantId, withTenantUsing } from "../lib/db/client";
import { createOrganizationUsing } from "../lib/auth/organizations";
import { loadUserPrincipalUsing } from "../lib/db/access-control";
import { readSnapshotUsing } from "../lib/engine/snapshot-store";
const maintenance =
  process.env.BAYOU_TEST_POSTGRES_URL ??
  "postgres://bayoudb:bayoudb_dev_password@127.0.0.1:5432/postgres";
const name = `bayou_tenancy_${process.pid}_${Date.now()}`;
const url = new URL(maintenance);
url.pathname = `/${name}`;
const admin = postgres(maintenance, { max: 1 });
const client = postgres(url.toString(), { max: 4 });
const db = drizzle(client, { schema });
let a: string, b: string, descriptorA: string, namespaceB: string;
const scope = <T>(id: string, run: () => Promise<T>) =>
  withTenantUsing(db, id, run);
beforeAll(async () => {
  await admin.unsafe(`CREATE DATABASE "${name}"`);
  await migrate(db, { migrationsFolder: "../../migrations/postgres" });
  await db
    .insert(schema.user)
    .values({ id: "owner", name: "Owner", email: "owner@example.test" });
  a = (
    await createOrganizationUsing(
      db,
      { name: "Tenant A", slug: "tenant-a" },
      "owner",
    )
  ).id;
  b = (
    await createOrganizationUsing(
      db,
      { name: "Tenant B", slug: "tenant-b" },
      "owner",
    )
  ).id;
});
afterAll(async () => {
  await client.end();
  await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin.end();
});
describe.serial("organization isolation", () => {
  test("unscoped access fails closed and scopes use a restricted role", async () => {
    expect(() => getDb()).toThrow("Tenant scope is required");
    await scope(a, async () => {
      expect(currentTenantId()).toBe(a);
      expect(
        (await getDb().execute(sql`SELECT current_user AS role`))[0]!.role,
      ).toBe("bayou_tenant");
      const [saved] = await getDb()
        .insert(schema.descriptors)
        .values({ name: "same-event", selectors: [{ path: "eventName" }] })
        .returning();
      descriptorA = saved!.id;
      expect(saved!.tenantId).toBe(a);
    });
  });
  test("identical selectors do not share catalogs or allow foreign ID mutations", async () => {
    await scope(b, async () => {
      expect(await getDb().select().from(schema.descriptors)).toHaveLength(0);
      await getDb()
        .insert(schema.descriptors)
        .values({ name: "same-event", selectors: [{ path: "eventName" }] });
      expect(
        await getDb()
          .select()
          .from(schema.descriptors)
          .where(eq(schema.descriptors.id, descriptorA)),
      ).toEqual([]);
      expect(
        await getDb()
          .update(schema.descriptors)
          .set({ name: "stolen" })
          .where(eq(schema.descriptors.id, descriptorA))
          .returning(),
      ).toEqual([]);
      namespaceB = (await getDb().select().from(schema.namespaces))[0]!.id;
    });
    await scope(a, async () =>
      expect((await getDb().select().from(schema.descriptors))[0]!.name).toBe(
        "same-event",
      ),
    );
  });
  test("forged ownership and cross-tenant associations fail at the database", async () => {
    await expect(
      scope(a, async () =>
        getDb()
          .insert(schema.descriptors)
          .values({
            tenantId: b,
            name: "forged",
            selectors: [{ path: "eventName" }],
          }),
      ),
    ).rejects.toThrow();
    await expect(
      scope(a, async () =>
        getDb()
          .insert(schema.metricDefinitions)
          .values({ namespaceId: namespaceB, name: "foreign_metric" }),
      ),
    ).rejects.toThrow();
  });
  test("pooled and nested transactions preserve scope", async () => {
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        scope(i % 2 ? a : b, async () => {
          const tenantId = currentTenantId();
          return getDb().transaction(async (tx) => {
            const rows = await tx.select().from(schema.descriptors);
            return (
              rows.length === 1 &&
              rows.every((row) => row.tenantId === tenantId)
            );
          });
        }),
      ),
    );
    expect(results.every(Boolean)).toBe(true);
    await expect(scope(a, () => scope(b, async () => true))).rejects.toThrow(
      "Cannot change tenant",
    );
    expect(() => currentTenantId()).toThrow();
  });
  test("tenant role cannot change global identities or read credentials", async () => {
    await expect(
      scope(a, async () =>
        getDb()
          .update(schema.user)
          .set({ disabledAt: new Date() })
          .where(eq(schema.user.id, "owner")),
      ),
    ).rejects.toThrow();
    await expect(
      scope(a, async () => getDb().select().from(schema.storageConnections)),
    ).rejects.toThrow();
    await expect(
      scope(a, async () => getDb().select().from(schema.account)),
    ).rejects.toThrow();
  });
  test("principals require membership and only load tenant roles", async () => {
    const principal = await loadUserPrincipalUsing(db, "owner", a);
    expect(principal?.tenantId).toBe(a);
    expect(principal?.roles).toHaveLength(1);
    await db
      .insert(schema.user)
      .values({
        id: "outsider",
        name: "Outsider",
        email: "outside@example.test",
      });
    expect(await loadUserPrincipalUsing(db, "outsider", a)).toBeNull();
    expect(await loadUserPrincipalUsing(db, "owner", randomUUID())).toBeNull();
  });
  test("snapshot schedules remain separate for identical selectors", async () => {
    const result = await readSnapshotUsing(db);
    expect(result.kind).toBe("snapshot");
    if (result.kind !== "snapshot") return;
    expect(result.snapshot.schemaVersion).toBe(5);
    expect(
      result.snapshot.tenants.find((t) => t.tenantId === a)?.descriptors,
    ).toHaveLength(1);
    expect(
      result.snapshot.tenants.find((t) => t.tenantId === b)?.descriptors,
    ).toHaveLength(1);
  });
});
