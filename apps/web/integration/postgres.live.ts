import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { and, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";
import { createLocalAccountIssuer } from "better-auth/db";
import { z } from "zod";

import * as schema from "../lib/db/schema";
import {
  assignDefinitionDescriptorUsing,
  createDescriptorUsing,
  editDescriptorUsing,
  setDescriptorEnabledUsing,
  softDeleteDescriptorUsing,
  unassignDefinitionDescriptorUsing,
} from "../lib/db/descriptors";
import {
  createDefinitionAggregateUsing,
  editDefinitionAggregateUsing,
  softDeleteDefinitionUsing,
} from "../lib/db/definition-commands";
import { setDefinitionEnabledUsing } from "../lib/db/definition-lifecycle";
import { listDefinitionsUsing, listDescriptorsUsing, listIngestionApiKeysUsing } from "../lib/db/control-queries";
import {
  createNamespaceUsing,
  getDefaultNamespaceUsing,
  listNamespacesUsing,
  renameNamespaceUsing,
  softDeleteNamespaceUsing,
} from "../lib/db/namespaces";
import {
  createDerivedMetricUsing,
  listDerivedMetricsUsing,
  resolveDerivedMetricVersionUsing,
  updateDerivedMetricUsing,
} from "../lib/db/derived";
import { listQueryDefinitionsUsing, listVersionMetadataUsing, resolveMetricVersionsUsing } from "../lib/query/metadata";
import type { DerivedMetricDraft } from "../lib/derived/draft";
import {
  addIngestionApiKeyUsing,
  revokeIngestionApiKeyUsing,
} from "../lib/db/ingestion-api-keys";
import {
  DEPLOYMENT_ADMIN_EMAIL,
  DEPLOYMENT_ADMIN_USER_ID,
  ENV_PASSWORD_SENTINEL,
} from "../lib/auth/better-auth";
import { applyLoginAttemptUsing, LOGIN_FAILURES_BEFORE_LOCKOUT } from "../lib/auth/login-throttle";
import { setDescriptorSamplingUsing, setUnmatchedSamplingUsing } from "../lib/db/sampling";
import { readSnapshotUsing } from "../lib/engine/snapshot-store";
import { ApplicationError } from "../lib/errors/application-error";
import { assertValidZenExpressions } from "../lib/zen/adapter";
import {
  loginThrottle,
  aiRecommendationSettings,
  derivedMetricDefinitions,
  descriptors,
  metricDefinitionDescriptors,
  metricDefinitionVersions,
  metricDefinitions,
  namespaces,
  recommendationJobs,
  snapshotState,
  unmatchedSamplingConfig,
} from "../lib/db/schema";
import { responseToFrames } from "../../grafana-datasource/src/mapping";
import { FullStackFixture } from "./full-stack-fixture";

const maintenanceUrl =
  process.env.BAYOU_TEST_POSTGRES_URL ??
  "postgres://bayoudb:bayoudb_dev_password@127.0.0.1:5432/postgres";

const runId = (process.env.BAYOU_TEST_RUN_ID ?? `${process.pid}`).replace(/[^a-z0-9_]/g, "_");
const databaseName = `bayou_test_${runId}_${Date.now().toString(36)}`;
const databaseUrl = new URL(maintenanceUrl);
databaseUrl.pathname = `/${databaseName}`;

const admin = postgres(maintenanceUrl, { max: 1 });
const sql = postgres(databaseUrl.toString(), { max: 4 });
const database = drizzle(sql, { schema });

const catalogEntrySchema = z.object({
  keyHash: z.string().regex(/^\d{1,39}$/),
  keyValues: z.record(z.string(), z.string()),
  lastSeenAt: z.string(),
  expiresAt: z.string(),
  payloadBytes: z.number().int().nonnegative(),
});
const catalogFacetSchema = z.object({
  path: z.string(),
  values: z.array(z.object({ value: z.string(), entries: z.number().int().nonnegative() })),
});
const catalogPageSchema = z.object({
  entries: z.array(catalogEntrySchema),
  facets: z.array(catalogFacetSchema),
  limit: z.number().int().positive(),
  truncated: z.boolean(),
});
const catalogPayloadSchema = z.object({
  keyHash: z.string().regex(/^\d{1,39}$/),
  keyValues: z.record(z.string(), z.string()),
  sampledAt: z.string(),
  expiresAt: z.string(),
  payloadBase64: z.string(),
});

async function waitForValue(read: () => Promise<number>, expected: number, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await read() === expected) return;
    await Bun.sleep(50);
  }
  expect(await read()).toBe(expected);
}

const migrationsDirectory = path.resolve(import.meta.dir, "../../../migrations/postgres");
const NAMESPACE_MIGRATION = "0014_metric_namespaces.sql";
const METRIC_NAME_POLICY_MIGRATION = "0017_metric_name_policy.sql";

/**
 * Apply the migration files the caller accepts, in registered order, statement
 * by statement. The predicate exists because the namespace cutover has to be
 * observable as an upgrade: a scratch database is taken to 0013, given fixture
 * rows, and only then handed 0014.
 */
async function applyMigrationFiles(client: Sql, accept: (file: string) => boolean = () => true) {
  const files = (await readdir(migrationsDirectory)).filter((file) => file.endsWith(".sql")).sort();
  for (const file of files.filter(accept)) {
    const migration = await readFile(path.join(migrationsDirectory, file), "utf8");
    for (const statement of migration.split("--> statement-breakpoint")) {
      if (statement.trim()) await client.unsafe(statement);
    }
  }
}

/** The seeded `default` of this suite's database, read once rather than pinned. */
let defaultNamespaceId = "";

beforeAll(async () => {
  await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
  await applyMigrationFiles(sql);
  defaultNamespaceId = (await getDefaultNamespaceUsing(database)).id;
  process.env.DATABASE_URL = databaseUrl.toString();
  process.env.BAYOU_ENGINE_SYNC_TOKEN = "live-test-sync-token";
});

afterAll(async () => {
  await sql.end();
  await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
  await admin.end();
});

describe.serial("live Postgres metadata boundary", () => {
  test("Drizzle applies every registered migration on a fresh database", async () => {
    const drizzleDatabaseName = `${databaseName}_drizzle`;
    const drizzleUrl = new URL(maintenanceUrl);
    drizzleUrl.pathname = `/${drizzleDatabaseName}`;
    await admin.unsafe(`CREATE DATABASE "${drizzleDatabaseName}"`);
    const migrationSql = postgres(drizzleUrl.toString(), { max: 1 });
    try {
      await migrate(drizzle(migrationSql, { schema }), {
        migrationsFolder: path.resolve(import.meta.dir, "../../../migrations/postgres"),
      });
      const columns = await migrationSql<{ table_name: string; column_name: string }[]>`
        SELECT table_name, column_name
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND column_name = 'revision'
          AND table_name IN ('descriptors', 'metric_definitions')
        ORDER BY table_name
      `;
      expect(columns.map(({ table_name }) => table_name)).toEqual(["descriptors", "metric_definitions"]);
    } finally {
      await migrationSql.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${drizzleDatabaseName}" WITH (FORCE)`);
    }
  });

  test("deployment-wide login failures throttle and a later success resets shared state", async () => {
    const credential = DEPLOYMENT_ADMIN_EMAIL;
    const now = new Date("2027-01-01T00:00:00.000Z");
    for (let attempt = 1; attempt < LOGIN_FAILURES_BEFORE_LOCKOUT; attempt += 1) {
      expect(await applyLoginAttemptUsing(database, credential, false, now)).toEqual({ outcome: "invalid" });
    }
    const limited = await applyLoginAttemptUsing(database, credential, false, now);
    expect(limited).toEqual({ outcome: "limited", retryAfterSeconds: 1 });
    expect(await applyLoginAttemptUsing(database, credential, true, now)).toEqual({ outcome: "limited", retryAfterSeconds: 1 });

    const afterLockout = new Date(now.getTime() + 1_000);
    expect(await applyLoginAttemptUsing(database, credential, true, afterLockout)).toEqual({ outcome: "allowed" });
    expect(await applyLoginAttemptUsing(database, credential, false, afterLockout)).toEqual({ outcome: "invalid" });
    const [state] = await database.select().from(loginThrottle);
    expect(state?.failedAttempts).toBe(1);
    expect(state?.lockedUntil).toBeNull();

    await applyLoginAttemptUsing(database, credential, true, new Date());
    process.env.BAYOU_ADMIN_USERNAME = "admin";
    process.env.BAYOU_ADMIN_PASSWORD = "correct-password";
    process.env.BAYOU_AUTH_SECRET = "integration-auth-secret-at-least-32-bytes";
    process.env.BAYOU_PUBLIC_URL = "http://localhost";
    const [administrator] = await database
      .select({ id: schema.roles.id })
      .from(schema.roles)
      .where(eq(schema.roles.systemKey, "administrator"));
    if (!administrator) throw new Error("Administrator role is missing");
    await database.insert(schema.user).values({
      id: DEPLOYMENT_ADMIN_USER_ID,
      name: "Deployment administrator",
      email: DEPLOYMENT_ADMIN_EMAIL,
      emailVerified: false,
      disabledAt: null,
      mustChangePassword: false,
      authorizationRevision: 1,
      sessionGeneration: 1,
    });
    await database.insert(schema.account).values({
      id: randomUUID(),
      issuer: createLocalAccountIssuer("credential"),
      accountId: DEPLOYMENT_ADMIN_USER_ID,
      providerId: "credential",
      userId: DEPLOYMENT_ADMIN_USER_ID,
      password: ENV_PASSWORD_SENTINEL,
    });
    await database.insert(schema.userRoles).values({
      userId: DEPLOYMENT_ADMIN_USER_ID,
      roleId: administrator.id,
    });
    const { POST: login } = await import("../app/api/auth/login/route");
    const attempt = (password: string) => login(new Request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { origin: "http://localhost", "content-type": "application/json" },
      body: JSON.stringify({ identifier: "admin", password }),
    }));
    for (let failure = 1; failure < LOGIN_FAILURES_BEFORE_LOCKOUT; failure += 1) {
      expect((await attempt("wrong-password")).status).toBe(401);
    }
    const throttled = await attempt("wrong-password");
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get("retry-after")).toBe("1");
    await Bun.sleep(1_050);
    expect((await attempt("correct-password")).status).toBe(200);
    expect(await database.select().from(loginThrottle)).toHaveLength(0);
  });

  test("schema-contract migrations invalidate prior snapshots before metadata changes", async () => {
    const [state] = await database.select().from(snapshotState);
    // 0011 truncates every application table and reseeds `snapshot_state` at 0,
    // then bumps once so an engine holding a pre-cutover ETag cannot be handed
    // a 304 against rows that no longer exist.
    expect(state?.snapshotVersion).toBe(BigInt(2));
  });
  test("row-source label validation rejects missing and null scopes", async () => {
    const [missing] = await sql`
      SELECT metric_definition_labels_have_valid_sources(
        '[{"name":"region","path":"region"}]'::jsonb,
        'array'::metric_row_source_kind
      ) AS valid
    `;
    const [nulled] = await sql`
      SELECT metric_definition_labels_have_valid_sources(
        '[{"name":"region","path":"region","source":null}]'::jsonb,
        'array'::metric_row_source_kind
      ) AS valid
    `;
    expect(missing?.valid).toBe(false);
    expect(nulled?.valid).toBe(false);
  });

  test("metadata renames preserve identity, breaking edits mint, and direct identity reuse is rejected", async () => {
    const validator = () => {};
    // Authored disabled and unassociated: an enabled definition requires an
    // active descriptor, and the descriptor this one ends up on is created by
    // the next test.
    const created = await createDefinitionAggregateUsing(database, {
      namespaceId: defaultNamespaceId,
      name: "checkout_amount",
      enabled: false,
      descriptors: [],
      valueExpression: "payload.amount",
      filterExpression: null,
      valueType: "numeric",
      granularitySeconds: 30,
      rowSource: { kind: "event" },
      labels: [],
      timestampSource: null,
    }, validator);
    expect(created.snapshotVersion).toBe("3");

    const nonBreaking = await editDefinitionAggregateUsing(database, created.value.definitionId, created.value.revision, {
      namespaceId: defaultNamespaceId,
      name: "checkout_amount_renamed",
      enabled: false,
      descriptors: [],
      valueExpression: "payload.amount",
      filterExpression: "payload.success == true",
      valueType: "numeric",
      granularitySeconds: 60,
      rowSource: { kind: "event" },
      labels: [],
      timestampSource: null,
    }, validator);
    expect(nonBreaking.value.metricId).toBe(created.value.metricId);
    expect(nonBreaking.value.version).toBe(1);
    expect(nonBreaking.snapshotVersion).toBe("4");

    // Value, labels, and gaining an explicit timestamp override are each an
    // identity change; together they must still mint exactly one new version.
    const breaking = await editDefinitionAggregateUsing(database, created.value.definitionId, nonBreaking.value.revision, {
      namespaceId: defaultNamespaceId,
      name: "checkout_amount_renamed",
      enabled: false,
      descriptors: [],
      valueExpression: "payload.total",
      filterExpression: null,
      valueType: "numeric",
      granularitySeconds: 60,
      rowSource: { kind: "event" },
      labels: [{ name: "region", path: "payload.region", source: "event" }],
      timestampSource: {
        kind: "field",
        path: "payload.timestamp",
        encoding: "epochMillis",
        onFailure: "wallClockFallback",
      },
    }, validator);
    expect(breaking.value.metricId).not.toBe(created.value.metricId);
    expect(breaking.value.version).toBe(2);
    expect(breaking.snapshotVersion).toBe("5");

    // Failure policy decides what happens to an unreadable timestamp, not what
    // a stored point means, so the series continues under the same identity.
    const policyOnly = await editDefinitionAggregateUsing(database, created.value.definitionId, breaking.value.revision, {
      namespaceId: defaultNamespaceId,
      name: "checkout_amount_renamed",
      enabled: false,
      descriptors: [],
      valueExpression: "payload.total",
      filterExpression: null,
      valueType: "numeric",
      granularitySeconds: 60,
      rowSource: { kind: "event" },
      labels: [{ name: "region", path: "payload.region", source: "event" }],
      timestampSource: {
        kind: "field",
        path: "payload.timestamp",
        encoding: "epochMillis",
        onFailure: "rejectOutput",
      },
    }, validator);
    expect(policyOnly.value.metricId).toBe(breaking.value.metricId);
    expect(policyOnly.snapshotVersion).toBe("6");

    let directUpdateError: unknown;
    try {
      await database
        .update(metricDefinitionVersions)
        .set({ valueExpression: "payload.illegal_reuse" })
        .where(eq(metricDefinitionVersions.id, breaking.value.metricId));
    } catch (error) {
      directUpdateError = error;
    }
    expect(directUpdateError).toBeDefined();
    const databaseCause = directUpdateError instanceof Error ? directUpdateError.cause : undefined;
    expect(String(databaseCause)).toContain(
      "breaking metric fields require a new metric_definition_versions row",
    );

    const [state] = await database.select().from(snapshotState);
    expect(state?.snapshotVersion).toBe(BigInt(6));
  });

  test("descriptor changes and associations bump once and serialize deterministically", async () => {
    const created = await createDescriptorUsing(database, {
      name: "checkout",
      selectors: [
        { path: "eventName", expected: { type: "string", value: "checkout" } },
        { path: "production", expected: { type: "boolean", value: true } },
      ],
      timestampSource: { kind: "wallClock" },
    });
    expect(created.snapshotVersion).toBe("7");

    const [definition] = await database
      .select({ id: metricDefinitions.id, revision: metricDefinitions.revision })
      .from(metricDefinitions);
    if (!definition) throw new Error("test definition is missing");
    const assigned = await assignDefinitionDescriptorUsing(
      database,
      definition.id,
      created.value.descriptorId,
    );
    expect(assigned.snapshotVersion).toBe("8");
    // The definition was authored disabled because an enabled one requires an
    // active descriptor; enabling it here is what makes the disable attempt
    // below a real scheduling conflict.
    expect((await setDefinitionEnabledUsing(database, definition.id, true, definition.revision)).snapshotVersion).toBe("9");

    expect((await editDescriptorUsing(database, created.value.descriptorId, {
      name: "checkout event",
      selectors: [
        { path: "eventName", expected: { type: "string", value: "checkout" } },
        { path: "payload.orderId", expected: { type: "number", value: "9007199254740993" } },
      ],
      timestampSource: { kind: "wallClock" },
    })).snapshotVersion).toBe("10");
    await expect(setDescriptorEnabledUsing(database, created.value.descriptorId, false))
      .rejects.toThrow("unschedule enabled definitions");

    const second = await createDescriptorUsing(database, {
      name: "nullable source",
      selectors: [{ path: "source", expected: { type: "null" } }],
      timestampSource: { kind: "wallClock" },
    });
    expect(second.snapshotVersion).toBe("11");
    expect((await assignDefinitionDescriptorUsing(
      database,
      definition.id,
      second.value.descriptorId,
    )).snapshotVersion).toBe("12");
    expect((await setDescriptorEnabledUsing(database, created.value.descriptorId, false)).snapshotVersion).toBe("13");
    expect((await setDescriptorEnabledUsing(database, created.value.descriptorId, true)).snapshotVersion).toBe("14");

    await expect(
      assignDefinitionDescriptorUsing(database, definition.id, created.value.descriptorId),
    ).rejects.toThrow();

    const [state] = await database.select().from(snapshotState);
    expect(state?.snapshotVersion).toBe(BigInt(14));

    await expect(
      createDescriptorUsing(database, {
        name: "lossy numeric",
        selectors: [{
          path: "payload.orderId",
          expected: { type: "number", value: Number("9007199254740993") } as never,
        }],
        timestampSource: { kind: "wallClock" },
      }),
    ).rejects.toThrow("does not match its scalar tag");
    const [stateAfterRejectedNumeric] = await database.select().from(snapshotState);
    expect(stateAfterRejectedNumeric?.snapshotVersion).toBe(BigInt(14));

    let restrictedDeleteError: unknown;
    try {
      await database.delete(descriptors).where(eq(descriptors.id, created.value.descriptorId));
    } catch (error) {
      restrictedDeleteError = error;
    }
    expect(restrictedDeleteError).toBeDefined();
  });

  test("the real route serializes the committed current version", async () => {
    const { GET } = await import("../app/api/engine/snapshot/route");
    const response = await GET(
      new Request("http://localhost/api/engine/snapshot", {
        headers: {
          authorization: "Bearer live-test-sync-token",
          "if-none-match": '"bayou-snapshot-13"',
        },
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("etag")).toBe('"bayou-snapshot-14"');
    const body = await response.json();
    expect(body.schemaVersion).toBe(3);
    expect(body.snapshotVersion).toBe("14");
    expect(body.descriptors).toHaveLength(2);
    const descriptorIds = body.descriptors.map((descriptor: { descriptorId: string }) => descriptor.descriptorId);
    expect(descriptorIds).toEqual(descriptorIds.toSorted());
    expect(body.descriptors.map((descriptor: { selectors: unknown }) => descriptor.selectors)).toContainEqual([
      { path: "eventName", expected: { type: "string", value: "checkout" } },
      { path: "payload.orderId", expected: { type: "number", value: "9007199254740993" } },
    ]);
    expect(body.definitions).toHaveLength(1);
    expect(body.definitions[0]).toMatchObject({
      version: 2,
      valueExpression: "payload.total",
      valueType: "numeric",
      descriptors: descriptorIds.map((descriptorId: string) => ({ descriptorId })),
      labels: [{ name: "region", path: "payload.region", source: "event" }],
      timestampSource: {
        kind: "field",
        path: "payload.timestamp",
        encoding: "epochMillis",
        onFailure: "rejectOutput",
      },
    });
  });

  test("sampling mutations bump exactly once and rejected changes preserve metadata", async () => {
    const descriptor = await createDescriptorUsing(database, {
      name: "sampling metadata guarantees",
      selectors: [{ path: "kind", expected: { type: "string", value: "sampling-metadata" } }],
      timestampSource: { kind: "wallClock" },
    });
    const beforeInvalid = (await database.select().from(snapshotState))[0]!.snapshotVersion;
    for (const ttlHours of [0, 721, 1.5]) {
      expect(() => setDescriptorSamplingUsing(
        database,
        descriptor.value.descriptorId,
        { enabled: true, ttlHours },
        descriptor.value.revision,
      )).toThrow("Request validation failed");
    }
    expect((await database.select().from(snapshotState))[0]!.snapshotVersion).toBe(beforeInvalid);

    const enabled = await setDescriptorSamplingUsing(
      database,
      descriptor.value.descriptorId,
      { enabled: true, ttlHours: 48 },
      descriptor.value.revision,
    );
    expect(BigInt(enabled.snapshotVersion)).toBe(beforeInvalid + BigInt(1));
    await expect(setDescriptorSamplingUsing(
      database,
      descriptor.value.descriptorId,
      { enabled: false, ttlHours: 24 },
      descriptor.value.revision,
    )).rejects.toThrow("changed by another request");
    const [afterConflict] = await database.select().from(descriptors)
      .where(eq(descriptors.id, descriptor.value.descriptorId));
    expect(afterConflict).toMatchObject({ samplingEnabled: true, samplingTtlHours: 48 });
    expect((await database.select().from(snapshotState))[0]!.snapshotVersion).toBe(BigInt(enabled.snapshotVersion));

    let directConstraintError: unknown;
    try {
      await database.update(descriptors).set({ samplingTtlHours: 0 })
        .where(eq(descriptors.id, descriptor.value.descriptorId));
    } catch (error) {
      directConstraintError = error;
    }
    expect(directConstraintError).toBeDefined();
    expect((await database.select().from(snapshotState))[0]!.snapshotVersion).toBe(BigInt(enabled.snapshotVersion));

    const unmatchedBefore = (await database.select().from(snapshotState))[0]!.snapshotVersion;
    const unmatched = await setUnmatchedSamplingUsing(
      database,
      { enabled: true, ttlHours: 36 },
      1,
    );
    expect(BigInt(unmatched.snapshotVersion)).toBe(unmatchedBefore + BigInt(1));
    expect(() => setUnmatchedSamplingUsing(
      database,
      { enabled: true, ttlHours: 1.5 },
    unmatched.value.revision,
    )).toThrow("Request validation failed");
    const [unmatchedRow] = await database.select().from(unmatchedSamplingConfig);
    expect(unmatchedRow).toMatchObject({ enabled: true, ttlHours: 36 });
    expect((await database.select().from(snapshotState))[0]!.snapshotVersion).toBe(BigInt(unmatched.snapshotVersion));
  });

  test("cookie-authenticated validation ingestion persists a targeted row before any producer key exists", async () => {
    const fixture = await FullStackFixture.start();
    try {
      const cookie = await fixture.login();
      const namespaceId = await fixture.defaultNamespaceId(cookie);
      const descriptor = await fixture.mutate<{
        snapshotVersion: string;
        value: { descriptorId: string };
      }>(cookie, "/api/control/descriptors", {
        name: "validation event acceptance",
        selectors: [
          { path: "acceptance", expected: { type: "boolean", value: true } },
          { path: "payload.region" },
        ],
        timestampSource: {
          kind: "field",
          path: "payload.timestamp",
          encoding: "epochMillis",
          onFailure: "rejectOutput",
        },
      });
      const definition = await fixture.mutate<{
        snapshotVersion: string;
        value: { definitionId: string; metricId: string };
      }>(cookie, "/api/control/definitions", {
        namespaceId,
        name: "validation_event_amount",
        enabled: true,
        descriptors: [{
          descriptorId: descriptor.value.descriptorId,
          keyBinding: [{
            path: "payload.region",
            values: [{ type: "string", value: "us" }],
          }],
        }],
        valueExpression: "payload.amount",
        filterExpression: null,
        valueType: "numeric",
        granularitySeconds: 30,
        rowSource: { kind: "event" },
        labels: [{ name: "region", path: "payload.region", source: "event" }],
        timestampSource: null,
      });
      await fixture.waitForEngineSnapshot(definition.snapshotVersion);


      const validation = await fixture.mutate<{
        outcome: "report";
        report: {
          accepted: number;
          diagnostics: {
            snapshot_version: string;
            target?: { outcome: string; rows_committed: number };
          };
        };
      }>(cookie, "/api/control/test-event", {
        event: {
          acceptance: true,
          payload: {
            amount: 49.5,
            region: "us",
            timestamp: 1800000000000,
          },
        },
        requiredSnapshotVersion: definition.snapshotVersion,
        descriptorId: descriptor.value.descriptorId,
        target: {
          definitionId: definition.value.definitionId,
          metricId: definition.value.metricId,
        },
      });
      expect(validation.outcome).toBe("report");
      expect(validation.report.accepted).toBe(1);
      expect(BigInt(validation.report.diagnostics.snapshot_version))
        .toBeGreaterThanOrEqual(BigInt(definition.snapshotVersion));
      expect(validation.report.diagnostics.target?.outcome).toBe("row_planned");
      expect(validation.report.diagnostics.target?.rows_committed).toBe(1);

      const sum = await fixture.clickhouse(
        `SELECT sumMerge(num_sum) FROM metrics WHERE metric_id = '${definition.value.metricId}' FORMAT TabSeparatedRaw`,
        fixture.clickhouseDatabase,
      );
      expect(Number(sum.trim())).toBe(49.5);
    } finally {
      await fixture.stop();
    }
  }, 210_000);

  test("the shared stack propagates sampling policy and preserves metric, preview, quota, TTL, access, and aggregate-query boundaries", async () => {
    const machineKey = `byq_${"A".repeat(43)}`;
    const previousQueryKeys = process.env.BAYOU_QUERY_KEY_SHA256;
    process.env.BAYOU_QUERY_KEY_SHA256 = createHash("sha256").update(machineKey).digest("hex");
    const fixture = await FullStackFixture.start();
    try {
      const cookie = await fixture.login();
      const namespaceId = await fixture.defaultNamespaceId(cookie);

      // Reproduce the deployment order: a part exists before ADD INDEX, then
      // the historical materialization changes EXPLAIN from scanning all eight
      // granules to one while preserving the exact result.
      await fixture.clickhouse("CREATE TABLE historical_label_index (labels Map(String, String)) ENGINE = MergeTree ORDER BY tuple() SETTINGS index_granularity = 128", fixture.clickhouseDatabase);
      await fixture.clickhouse("INSERT INTO historical_label_index SELECT map('region', if(number < 128, 'target', concat('other', toString(number)))) FROM numbers(1024)", fixture.clickhouseDatabase);
      await fixture.clickhouse("ALTER TABLE historical_label_index ADD INDEX idx_label_pairs arrayMap((k, v) -> concat(toString(length(k)), ':', k, toString(length(v)), ':', v), mapKeys(labels), mapValues(labels)) TYPE bloom_filter(0.01) GRANULARITY 1", fixture.clickhouseDatabase);
      const indexPredicate = "has(arrayMap((k, v) -> concat(toString(length(k)), ':', k, toString(length(v)), ':', v), mapKeys(labels), mapValues(labels)), '6:region6:target')";
      const explainBefore = await fixture.clickhouse(`EXPLAIN indexes = 1 SELECT count() FROM historical_label_index WHERE ${indexPredicate}`, fixture.clickhouseDatabase);
      expect(explainBefore).toContain("Granules: 8/8");
      await fixture.clickhouse("ALTER TABLE historical_label_index MATERIALIZE INDEX idx_label_pairs SETTINGS mutations_sync = 2", fixture.clickhouseDatabase);
      const explainAfter = await fixture.clickhouse(`EXPLAIN indexes = 1 SELECT count() FROM historical_label_index WHERE ${indexPredicate}`, fixture.clickhouseDatabase);
      expect(explainAfter).toContain("Name: idx_label_pairs");
      expect(explainAfter).toContain("Granules: 1/8");
      expect(Number((await fixture.clickhouse(`SELECT count() FROM historical_label_index WHERE ${indexPredicate} FORMAT TabSeparatedRaw`, fixture.clickhouseDatabase)).trim())).toBe(128);

      const descriptor = await fixture.mutate<{
        snapshotVersion: string;
        value: { descriptorId: string; revision: number };
      }>(cookie, "/api/control/descriptors", {
        name: "route-authored acceptance",
        selectors: [
          { path: "acceptance", expected: { type: "boolean", value: true } },
          { path: "payload.region" },
        ],
        // The descriptor owns the policy; the metric below inherits it, so this
        // is what the engine must actually evaluate with.
        timestampSource: { kind: "field", path: "payload.timestamp", encoding: "epochMillis", onFailure: "rejectOutput" },
      });
      const definitionDraft = {
        namespaceId,
        name: "route_authored_amount",
        enabled: true,
        descriptors: [{
          descriptorId: descriptor.value.descriptorId,
          keyBinding: [{
            path: "payload.region",
            values: [{ type: "string" as const, value: "us" }],
          }],
        }],
        valueExpression: "payload.amount",
        filterExpression: "retain == true",
        valueType: "numeric" as const,
        granularitySeconds: 30,
        rowSource: { kind: "event" as const },
        labels: [
          { name: "region", path: "payload.region", source: "event" as const },
          { name: "platform", path: "payload.platform", source: "event" as const },
        ],
        timestampSource: null,
      };
      const definition = await fixture.mutate<{
        snapshotVersion: string;
        value: { definitionId: string; metricId: string; revision: number };
      }>(cookie, "/api/control/definitions", definitionDraft);
      const stringDefinition = await fixture.mutate<{
        snapshotVersion: string;
        value: { definitionId: string; metricId: string };
      }>(cookie, "/api/control/definitions", {
        ...definitionDraft,
        name: "route_authored_platform",
        valueExpression: "payload.platform",
        valueType: "string",
        labels: [{ name: "region", path: "payload.region", source: "event" }],
      });
      const key = await fixture.mutate<{
        snapshotVersion: string;
        value: { apiKey: string };
      }>(cookie, "/api/control/ingestion-keys", { name: "route-authored producer" });
      await fixture.waitForEngineSnapshot(key.snapshotVersion);

      const disabledEvent = '{"acceptance":true,"retain":false,"payload":{"amount":49.5,"region":"us","platform":"pc","timestamp":1800000000000}}';
      await fixture.ingest(key.value.apiKey, disabledEvent);
      // The descriptor still resolves (`acceptance` matches and
      // `payload.region` is scalar), while the definition binding does not.
      // Without the bound-index lookup both definitions would evaluate and
      // emit rows because `retain` is true.
      const outsideBinding = await fixture.ingest(
        key.value.apiKey,
        '{"acceptance":true,"retain":true,"payload":{"amount":999,"region":"eu","platform":"pc","timestamp":1800000000000}}',
      );
      expect((await outsideBinding.json() as { rows: number }).rows).toBe(0);
      expect(Number((await fixture.clickhouse(
        `SELECT uniqExact(key_hash) FROM event_key_samples WHERE sample_scope_kind = 'descriptor' AND sample_scope_id = '${descriptor.value.descriptorId}' FORMAT TabSeparatedRaw`,
        fixture.clickhouseDatabase,
      )).trim())).toBe(0);

      const enabled = await fixture.request<{
        snapshotVersion: string;
        value: { revision: number };
      }>(cookie, "PATCH", `/api/control/descriptors/${descriptor.value.descriptorId}/sampling`, {
        enabled: true,
        ttlHours: 48,
        revision: descriptor.value.revision,
      });
      await fixture.waitForEngineSnapshot(enabled.snapshotVersion);

      const retainedEvent = '{"acceptance":true,"retain":true,"payload":{"amount":49.5,"region":"us","platform":"pc","timestamp":1800000000000}}';
      await fixture.ingest(key.value.apiKey, retainedEvent);
      await fixture.ingest(key.value.apiKey, disabledEvent);
      await waitForValue(async () => Number((await fixture.clickhouse(
        `SELECT uniqExact(key_hash) FROM event_key_samples WHERE sample_scope_kind = 'descriptor' AND sample_scope_id = '${descriptor.value.descriptorId}' FORMAT TabSeparatedRaw`,
        fixture.clickhouseDatabase,
      )).trim()), 1);

      const stored = z.object({
        key_hash: z.string().regex(/^\d{1,39}$/),
        key_values: z.record(z.string(), z.string()),
        payload: z.string(),
        ttl_hours: z.union([z.number(), z.string()]),
      }).parse(JSON.parse((await fixture.clickhouse(
        `SELECT
           toString(key_hash) AS key_hash,
           argMax(key_values, sampled_at) AS key_values,
           argMax(payload, sampled_at) AS payload,
           dateDiff('hour', max(sampled_at), argMax(expires_at, sampled_at)) AS ttl_hours
         FROM event_key_samples
         WHERE sample_scope_kind = 'descriptor' AND sample_scope_id = '${descriptor.value.descriptorId}'
         GROUP BY key_hash
         FORMAT JSONEachRow`,
        fixture.clickhouseDatabase,
      )).trim()));
      expect(stored.key_hash).toMatch(/^\d{1,39}$/);
      expect(stored.key_values).toEqual({ "payload.region": "\"us\"" });
      expect(stored.payload).toBe(retainedEvent);
      expect(Number(stored.ttl_hours)).toBe(48);
      expect(Number((await fixture.clickhouse(
        `SELECT uniqExact(key_hash) FROM event_key_samples WHERE sample_scope_kind = 'descriptor' AND sample_scope_id = '${descriptor.value.descriptorId}' FORMAT TabSeparatedRaw`,
        fixture.clickhouseDatabase,
      )).trim())).toBe(1);

      const descriptorCatalogBase = `${fixture.controlOrigin}/api/control/descriptors/${descriptor.value.descriptorId}/catalog`;
      const unauthorizedDescriptor = await fetch(descriptorCatalogBase);
      expect(unauthorizedDescriptor.status).toBe(401);
      expect(unauthorizedDescriptor.headers.get("cache-control")).toBe("private, no-store");
      const invalidCookie = "better-auth.session_token=invalid";
      const invalidDescriptor = await fetch(descriptorCatalogBase, {
        headers: { cookie: invalidCookie },
      });
      expect(invalidDescriptor.status).toBe(401);
      expect(invalidDescriptor.headers.get("cache-control")).toBe("private, no-store");
      const catalogResponse = await fetch(descriptorCatalogBase, { headers: { cookie } });
      expect(catalogResponse.status).toBe(200);
      expect(catalogResponse.headers.get("cache-control")).toBe("private, no-store");
      const catalogPage = catalogPageSchema.parse(await catalogResponse.json());
      expect(catalogPage.entries).toHaveLength(1);
      expect(catalogPage.facets).toEqual([
        { path: "payload.region", values: [{ value: "\"us\"", entries: 1 }] },
      ]);
      const descriptorEntry = catalogPage.entries[0]!;
      expect(descriptorEntry.keyHash).toBe(stored.key_hash);
      expect(descriptorEntry.keyValues).toEqual(stored.key_values);
      expect(descriptorEntry.payloadBytes).toBe(Buffer.byteLength(retainedEvent));

      const descriptorPayloadUrl = `${descriptorCatalogBase}/${descriptorEntry.keyHash}`;
      const unauthorizedDescriptorPayload = await fetch(descriptorPayloadUrl);
      expect(unauthorizedDescriptorPayload.status).toBe(401);
      expect(unauthorizedDescriptorPayload.headers.get("cache-control")).toBe("private, no-store");
      const invalidDescriptorPayload = await fetch(descriptorPayloadUrl, {
        headers: { cookie: invalidCookie },
      });
      expect(invalidDescriptorPayload.status).toBe(401);
      expect(invalidDescriptorPayload.headers.get("cache-control")).toBe("private, no-store");
      const descriptorPayloadResponse = await fetch(descriptorPayloadUrl, { headers: { cookie } });
      expect(descriptorPayloadResponse.status).toBe(200);
      expect(descriptorPayloadResponse.headers.get("cache-control")).toBe("private, no-store");
      const descriptorPayload = catalogPayloadSchema.parse(await descriptorPayloadResponse.json());
      expect(descriptorPayload.keyHash).toBe(descriptorEntry.keyHash);
      expect(descriptorPayload.keyValues).toEqual(descriptorEntry.keyValues);
      const retainedPayload = Buffer.from(descriptorPayload.payloadBase64, "base64").toString("utf8");
      expect(retainedPayload).toBe(retainedEvent);

      const preview = await fixture.mutate<{
        filter: { outcome: string };
        items: Array<{
          outcome: string;
          value?: { value: string };
          labels?: Array<{ name: string; value: string }>;
        }>;
      }>(cookie, "/api/control/definitions/preview", {
        draft: definitionDraft,
        eventJson: retainedPayload,
      });
      expect(preview.filter.outcome).toBe("passed");
      expect(preview.items).toHaveLength(1);
      expect(preview.items[0]).toMatchObject({
        outcome: "emitted",
        value: { value: "49.5" },
        labels: [
          { name: "region", value: "us" },
          { name: "platform", value: "pc" },
        ],
      });

      const unmatchedBeforeResponse = await fetch(
        `${fixture.controlOrigin}/api/control/sampling/unmatched`,
        { headers: { cookie } },
      );
      expect(unmatchedBeforeResponse.status).toBe(200);
      const unmatchedBefore = await unmatchedBeforeResponse.json() as { revision: number };
      const unmatched = await fixture.request<{
        snapshotVersion: string;
        value: { sampleScopeId: string };
      }>(cookie, "PATCH", "/api/control/sampling/unmatched", {
        enabled: true,
        ttlHours: 24,
        revision: unmatchedBefore.revision,
      });
      await fixture.waitForEngineSnapshot(unmatched.snapshotVersion);
      await fixture.ingest(key.value.apiKey, '{"unclaimed":"first"}');
      await fixture.ingest(key.value.apiKey, '{"unclaimed":"quota-skipped"}');
      await waitForValue(async () => Number((await fixture.clickhouse(
        `SELECT uniqExact(key_hash) FROM event_key_samples WHERE sample_scope_kind = 'unmatched' AND sample_scope_id = '${unmatched.value.sampleScopeId}' FORMAT TabSeparatedRaw`,
        fixture.clickhouseDatabase,
      )).trim()), 1);
      const unmatchedCatalogBase = `${fixture.controlOrigin}/api/control/sampling/unmatched/catalog`;
      const unauthorizedUnmatched = await fetch(unmatchedCatalogBase);
      expect(unauthorizedUnmatched.status).toBe(401);
      expect(unauthorizedUnmatched.headers.get("cache-control")).toBe("private, no-store");
      const invalidUnmatched = await fetch(unmatchedCatalogBase, {
        headers: { cookie: invalidCookie },
      });
      expect(invalidUnmatched.status).toBe(401);
      expect(invalidUnmatched.headers.get("cache-control")).toBe("private, no-store");
      const invalidSamplingMutation = await fetch(
        `${fixture.controlOrigin}/api/control/descriptors/${descriptor.value.descriptorId}/sampling`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json", cookie: invalidCookie, origin: fixture.controlOrigin },
          body: JSON.stringify({ enabled: false, ttlHours: 48, revision: enabled.value.revision }),
        },
      );
      expect(invalidSamplingMutation.status).toBe(401);
      const unmatchedResponse = await fetch(unmatchedCatalogBase, { headers: { cookie } });
      expect(unmatchedResponse.status).toBe(200);
      expect(unmatchedResponse.headers.get("cache-control")).toBe("private, no-store");
      const unmatchedPage = catalogPageSchema.parse(await unmatchedResponse.json());
      expect(unmatchedPage.entries).toHaveLength(1);
      expect(unmatchedPage.facets).toEqual([
        { path: "unclaimed", values: [{ value: "\"string\"", entries: 1 }] },
      ]);
      const unmatchedEntry = unmatchedPage.entries[0]!;
      expect(unmatchedEntry.keyValues).toEqual({ unclaimed: "\"string\"" });

      const unmatchedPayloadUrl = `${unmatchedCatalogBase}/${unmatchedEntry.keyHash}`;
      const unauthorizedUnmatchedPayload = await fetch(unmatchedPayloadUrl);
      expect(unauthorizedUnmatchedPayload.status).toBe(401);
      expect(unauthorizedUnmatchedPayload.headers.get("cache-control")).toBe("private, no-store");
      const invalidUnmatchedPayload = await fetch(unmatchedPayloadUrl, {
        headers: { cookie: invalidCookie },
      });
      expect(invalidUnmatchedPayload.status).toBe(401);
      expect(invalidUnmatchedPayload.headers.get("cache-control")).toBe("private, no-store");
      const unmatchedPayloadResponse = await fetch(unmatchedPayloadUrl, { headers: { cookie } });
      expect(unmatchedPayloadResponse.status).toBe(200);
      expect(unmatchedPayloadResponse.headers.get("cache-control")).toBe("private, no-store");
      const unmatchedPayload = catalogPayloadSchema.parse(await unmatchedPayloadResponse.json());
      expect(unmatchedPayload.keyHash).toBe(unmatchedEntry.keyHash);
      expect(unmatchedPayload.keyValues).toEqual(unmatchedEntry.keyValues);
      expect(Buffer.from(unmatchedPayload.payloadBase64, "base64").toString("utf8")).toBe('{"unclaimed":"first"}');

      const sum = await fixture.clickhouse(
        `SELECT sumMerge(num_sum) FROM metrics WHERE metric_id = '${definition.value.metricId}' FORMAT TabSeparatedRaw`,
        fixture.clickhouseDatabase,
      );
      expect(Number(sum.trim())).toBe(49.5);

      // `event_ts` is the unrounded observation timestamp `first`/`last` order
      // by; it is offset from `bucket_ts` so the two cannot be confused. The
      // engine-ingested 49.5 carries `event_ts` 08:00:00 exactly (its event
      // declares `timestamp: 1800000000000`), so it opens the window.
      await fixture.clickhouse(`INSERT INTO metrics_ingest
        (metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value) VALUES
        ('${definition.value.metricId}', '2027-01-15 08:00:00', '2027-01-15 08:00:10', 30, 101, map('region','us','platform','pc'), 10),
        ('${definition.value.metricId}', '2027-01-15 08:00:30', '2027-01-15 08:00:40', 30, 102, map('region','us','platform','mobile'), 20),
        ('${definition.value.metricId}', '2027-01-15 08:04:00', '2027-01-15 08:04:10', 30, 103, map('region','eu'), 30),
        ('${definition.value.metricId}', '2027-01-15 08:04:30', '2027-01-15 08:04:40', 30, 104, map('region','eu','platform',''), 40),
        ('${definition.value.metricId}', '2027-01-15 08:05:00', '2027-01-15 08:05:10', 30, 105, map('region','excluded','platform','pc'), 1000)`, fixture.clickhouseDatabase);

      /**
       * Call sites still name `namespaceId`, `definitionId`, `version`, and
       * `aggregation` as flat overrides because that is how a case reads; the
       * helper lifts them into the top-level scope and the discriminated
       * `source` the API now requires. Query metadata resolves the stable
       * logical definition, not the ClickHouse metric UUID.
       */
      const query = async (authorization: { cookie?: string; bearer?: string }, overrides: Record<string, unknown> = {}) => {
        const { namespaceId: scope, definitionId, version, aggregation, sourceKind, ...shared } = overrides;
        const body = {
          namespaceId: typeof scope === "string" ? scope : namespaceId,
          source: {
            kind: sourceKind ?? "metric",
            definitionId: typeof definitionId === "string" ? definitionId : definition.value.definitionId,
            ...(version === undefined ? {} : { version }),
            ...(sourceKind === "derived_metric" ? {} : { aggregation: aggregation ?? { kind: "sum" } }),
          },
          from: "2027-01-15T08:00:00Z",
          to: "2027-01-15T08:05:00Z",
          bucketSeconds: 300,
          groupBy: ["region"],
          filters: [],
          ...shared,
        };
        return fetch(`${fixture.controlOrigin}/api/query/v1`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(authorization.cookie ? { cookie: authorization.cookie } : {}),
            ...(authorization.bearer ? { authorization: `Bearer ${authorization.bearer}` } : {}),
          },
          body: JSON.stringify(body),
        });
      };
      const browserQuery = await query({ cookie });
      if (!browserQuery.ok) throw new Error(`Query API failed (${browserQuery.status}): ${await browserQuery.text()}\n${fixture.logs()}`);
      expect(browserQuery.status).toBe(200);
      expect(browserQuery.headers.get("cache-control")).toBe("private, no-store");
      const browserData = await browserQuery.json() as { series: Array<{ labels: Record<string, string>; points: Array<{ value: number }> }> };
      expect(browserData.series.map((series) => [series.labels.region, series.points[0]!.value])).toEqual([["eu", 70], ["us", 79.5]]);

      const global = await query({ cookie }, { groupBy: [] });
      expect(((await global.json()) as { series: Array<{ points: Array<{ value: number }> }> }).series[0]!.points[0]!.value).toBe(149.5);

      await fixture.clickhouse(`INSERT INTO metrics_ingest
        (metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value) VALUES
        ('${definition.value.metricId}', '2027-01-15 08:25:00', '2027-01-15 08:25:05', 30, 801, map('region','éire','platform','東京'), 11),
        ('${definition.value.metricId}', '2027-01-15 08:25:00', '2027-01-15 08:25:15', 30, 802, map('region','éire','platform','東京'), 13)`, fixture.clickhouseDatabase);
      const utf8Forward = await query({ cookie }, { from: "2027-01-15T08:25:00Z", to: "2027-01-15T08:25:30Z", groupBy: ["region", "platform"] });
      const utf8Reverse = await query({ cookie }, { from: "2027-01-15T08:25:00Z", to: "2027-01-15T08:25:30Z", groupBy: ["platform", "region"] });
      expect(await utf8Reverse.text()).toBe(await utf8Forward.clone().text());
      expect((await utf8Forward.json() as { series: Array<{ sourceVersionId: string; version: number; measurement: unknown; labels: Record<string, string>; points: Array<{ bucket: string; value: number }> }> }).series)
        .toEqual([{
          sourceVersionId: definition.value.metricId,
          version: 1,
          measurement: { kind: "aggregate", aggregation: "sum" },
          labels: { platform: "東京", region: "éire" },
          points: [{ bucket: "2027-01-15T08:25:00.000Z", value: 24 }],
        }]);
      // Five in-window observations: 49.5 @ 08:00:00, 10 @ 08:00:10,
      // 20 @ 08:00:40, 30 @ 08:04:10, 40 @ 08:04:40. Mean 29.9, population
      // variance 196.04. `first`/`last` follow the timestamps, not the values,
      // so neither equals `min` or `max`.
      for (const [kind, expected] of [
        ["count", 5], ["min", 10], ["max", 49.5], ["sum", 149.5], ["avg", 29.9],
        ["first", 49.5], ["last", 40], ["variance", 196.04], ["stddev", Math.sqrt(196.04)],
      ] as const) {
        const numeric = await query({ cookie }, { aggregation: { kind }, groupBy: [] });
        expect(numeric.status).toBe(200);
        expect(((await numeric.json()) as { series: Array<{ points: Array<{ value: number }> }> }).series[0]!.points[0]!.value).toBeCloseTo(expected, 10);
      }

      // A single-observation bucket must read a finite 0 for both dispersion
      // kinds. `varSamp` would be `nan` here and the service would report it as
      // upstream corruption — which is why the stored state is `varPop`.
      await fixture.clickhouse(`INSERT INTO metrics_ingest
        (metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value) VALUES
        ('${definition.value.metricId}', '2027-01-15 08:30:00', '2027-01-15 08:30:07', 30, 901, map('region','lone','platform','pc'), 42)`, fixture.clickhouseDatabase);
      for (const [kind, expected] of [["variance", 0], ["stddev", 0], ["first", 42], ["last", 42]] as const) {
        const lone = await query({ cookie }, { from: "2027-01-15T08:30:00Z", to: "2027-01-15T08:30:30Z", aggregation: { kind }, groupBy: [] });
        expect(lone.status).toBe(200);
        expect(((await lone.json()) as { series: Array<{ points: Array<{ value: number }> }> }).series[0]!.points[0]!.value).toBe(expected);
      }
      const deterministicOne = await query({ cookie });
      const deterministicTwo = await query({ cookie });
      expect(await deterministicTwo.text()).toBe(await deterministicOne.text());
      const empty = await query({ cookie }, { from: "2027-01-16T08:00:00Z", to: "2027-01-16T08:05:00Z" });
      expect(await empty.json()).toMatchObject({ series: [] });
      const exactRange = await query({ cookie }, { from: "2027-01-01T00:00:00Z", to: "2027-02-01T00:00:00Z", groupBy: [] });
      expect(exactRange.status).toBe(200);
      const overRange = await query({ cookie }, { from: "2027-01-01T00:00:00Z", to: "2027-02-01T00:00:01Z", groupBy: [] });
      expect(overRange.status).toBe(400);
      expect(overRange.headers.get("cache-control")).toBe("private, no-store");
      const seriesAtLimit = await query({ cookie }, { groupBy: ["region", "platform"], seriesLimit: 4 });
      expect(seriesAtLimit.status).toBe(200);
      const seriesOverLimit = await query({ cookie }, { groupBy: ["region", "platform"], seriesLimit: 3 });
      expect(seriesOverLimit.status).toBe(400);
      const pointsAtLimit = await query({ cookie }, { groupBy: ["region"], pointLimit: 2 });
      expect(pointsAtLimit.status).toBe(200);
      const pointsOverLimit = await query({ cookie }, { groupBy: ["region"], pointLimit: 1 });
      expect(pointsOverLimit.status).toBe(400);
      const inPc = await query({ cookie }, { aggregation: { kind: "sum" }, groupBy: [], filters: [{ label: "platform", op: "in", values: ["pc"] }] });
      expect(((await inPc.json()) as { series: Array<{ points: Array<{ value: number }> }> }).series[0]!.points[0]!.value).toBe(59.5);
      const notInPc = await query({ cookie }, { aggregation: { kind: "sum" }, groupBy: [], filters: [{ label: "platform", op: "not_in", values: ["pc"] }] });
      expect(((await notInPc.json()) as { series: Array<{ points: Array<{ value: number }> }> }).series[0]!.points[0]!.value).toBe(90);
      // Set membership over several values is the union of the single-value results.
      const inBoth = await query({ cookie }, { aggregation: { kind: "sum" }, groupBy: [], filters: [{ label: "platform", op: "in", values: ["pc", "mobile"] }] });
      expect(((await inBoth.json()) as { series: Array<{ points: Array<{ value: number }> }> }).series[0]!.points[0]!.value).toBe(79.5);
      const notInBoth = await query({ cookie }, { aggregation: { kind: "sum" }, groupBy: [], filters: [{ label: "platform", op: "not_in", values: ["pc", "mobile"] }] });
      expect(((await notInBoth.json()) as { series: Array<{ points: Array<{ value: number }> }> }).series[0]!.points[0]!.value).toBe(70);
      const filtered = await query({ cookie }, { filters: [{ label: "platform", op: "not_like", values: ["p%"] }] });
      const filteredData = (await filtered.json()) as { series: Array<{ points: Array<{ value: number }> }> };
      expect(filteredData.series.flatMap((series) => series.points.map((point) => point.value))).toEqual([70, 20]);
      // A missing key satisfies every negative operator; an explicitly empty value is still a value.
      const emptyIn = await query({ cookie }, { filters: [{ label: "platform", op: "in", values: [""] }] });
      expect(((await emptyIn.json()) as { series: Array<{ points: Array<{ value: number }> }> }).series[0]!.points[0]!.value).toBe(40);
      const emptyNotIn = await query({ cookie }, { filters: [{ label: "platform", op: "not_in", values: [""] }] });
      expect(((await emptyNotIn.json()) as { series: Array<{ points: Array<{ value: number }> }> }).series.flatMap((series) => series.points.map((point) => point.value))).toEqual([30, 79.5]);
      const emptySet = await query({ cookie }, { filters: [{ label: "platform", op: "in", values: [] }] });
      expect(emptySet.status).toBe(400);

      await fixture.clickhouse(`INSERT INTO metrics_ingest
        (metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value) VALUES
        ('${definition.value.metricId}', '2027-01-15 08:20:00', '2027-01-15 08:20:01', 30, 601, map('region','wild','platform','%'), 1),
        ('${definition.value.metricId}', '2027-01-15 08:20:00', '2027-01-15 08:20:02', 30, 602, map('region','wild','platform','_'), 1),
        ('${definition.value.metricId}', '2027-01-15 08:20:00', '2027-01-15 08:20:03', 30, 603, map('region','wild','platform','\\\\'), 1),
        ('${definition.value.metricId}', '2027-01-15 08:20:00', '2027-01-15 08:20:04', 30, 604, map('region','wild','platform','x'), 1)`, fixture.clickhouseDatabase);
      const wildcardQuery = async (...patterns: string[]) => query({ cookie }, {
        from: "2027-01-15T08:20:00Z",
        to: "2027-01-15T08:20:30Z",
        groupBy: ["platform"],
        filters: [{ label: "platform", op: "not_like", values: patterns }],
      });
      expect((await (await wildcardQuery("%")).json() as { series: unknown[] }).series).toEqual([]);
      expect((await (await wildcardQuery("_")).json() as { series: unknown[] }).series).toEqual([]);
      const remainingPlatforms = async (...patterns: string[]) => ((await (await wildcardQuery(...patterns)).json()) as { series: Array<{ labels: { platform: string } }> }).series.map(({ labels }) => labels.platform).sort();
      expect(await remainingPlatforms("\\%")).toEqual(["\\", "_", "x"]);
      expect(await remainingPlatforms("\\_")).toEqual(["%", "\\", "x"]);
      expect(await remainingPlatforms("\\\\")).toEqual(["%", "_", "x"]);
      // Every pattern in the set is tested independently; a row survives only if it matches none.
      expect(await remainingPlatforms("\\%", "\\_")).toEqual(["\\", "x"]);

      await fixture.clickhouse(`INSERT INTO metrics_ingest
        (metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value)
        SELECT '${definition.value.metricId}', toDateTime('2027-01-15 08:10:00', 'UTC'),
          toDateTime('2027-01-15 08:10:00', 'UTC') + toIntervalSecond(number % 30), 30, 500,
          map('region','quantile','platform','fixture'), toFloat64(number + 1)
        FROM numbers(100)`, fixture.clickhouseDatabase);
      const percentiles = await query({ cookie }, {
        from: "2027-01-15T08:10:00Z",
        to: "2027-01-15T08:10:30Z",
        aggregation: { kind: "percentiles", values: [0.5, 0.99, 0.999] },
        groupBy: [],
      });
      // One scalar series per level, so every point stays a number.
      const percentileSeries = ((await percentiles.json()) as {
        series: Array<{ measurement: { kind: string; level?: number }; points: Array<{ value: number }> }>;
      }).series;
      expect(percentileSeries.map(({ measurement }) => measurement)).toEqual([
        { kind: "percentile", level: 0.5 },
        { kind: "percentile", level: 0.99 },
        { kind: "percentile", level: 0.999 },
      ]);
      const percentileValue = Object.fromEntries(percentileSeries.map((series) => [String(series.measurement.level), series.points[0]!.value]));
      expect(Object.values(percentileValue).every(Number.isFinite)).toBeTrue();
      expect(percentileValue["0.5"]).toBeGreaterThanOrEqual(50 * 0.99);
      expect(percentileValue["0.5"]).toBeLessThanOrEqual(50 * 1.01);
      expect(percentileValue["0.99"]).toBeGreaterThanOrEqual(99 * 0.99);
      expect(percentileValue["0.99"]).toBeLessThanOrEqual(99 * 1.01);
      // ClickHouse's discrete rank for p999 over 100 observations selects 99.
      expect(percentileValue["0.999"]).toBeGreaterThanOrEqual(99 * 0.99);
      expect(percentileValue["0.999"]).toBeLessThanOrEqual(99 * 1.01);
      const machineQuery = await query({ bearer: machineKey });
      expect(machineQuery.status).toBe(200);
      const machineData = await machineQuery.json();
      expect(machineData).toEqual(browserData);
      const grafanaFrames = responseToFrames(machineData as Parameters<typeof responseToFrames>[0], "A");
      expect(grafanaFrames).toHaveLength(2);
      expect(grafanaFrames.map(({ name }) => name)).toEqual(["sum v1 region=eu", "sum v1 region=us"]);
      expect(grafanaFrames.every(({ fields }) => fields[0]?.type === "time" && fields[1]?.type === "number")).toBeTrue();

      await fixture.clickhouse(`INSERT INTO metrics_ingest_strings
        (metric_id, bucket_ts, granularity_s, label_hash, labels, value) VALUES
        ('${stringDefinition.value.metricId}', '2027-01-15 08:00:30', 30, 201, map('region','us'), 'mobile'),
        ('${stringDefinition.value.metricId}', '2027-01-15 08:01:00', 30, 202, map('region','us'), 'pc')`, fixture.clickhouseDatabase);
      const distinct = await query({ cookie }, {
        definitionId: stringDefinition.value.definitionId,
        aggregation: { kind: "approx_distinct" },
        groupBy: [],
      });
      expect(distinct.status).toBe(200);
      expect(((await distinct.json()) as { series: Array<{ points: Array<{ value: number }> }> }).series[0]!.points[0]!.value).toBe(2);

      await fixture.clickhouse(`INSERT INTO metrics_ingest
        (metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value) VALUES
        ('${definition.value.metricId}', '2027-01-15 08:00:00', '2027-01-15 08:00:20', 30, 106, map('region','late','platform','pc'), 7)`, fixture.clickhouseDatabase);
      const late = await query({ cookie }, { groupBy: [], aggregation: { kind: "sum" } });
      expect(((await late.json()) as { series: Array<{ points: Array<{ value: number }> }> }).series[0]!.points[0]!.value).toBe(156.5);

      const activityResponse = await fetch(
        `${fixture.controlOrigin}/api/control/definitions/${definition.value.metricId}/activity`,
        { headers: { cookie } },
      );
      expect(activityResponse.status).toBe(200);
      expect(activityResponse.headers.get("cache-control")).toBe("private, no-store");
      const activity = await activityResponse.json();
      expect(activity).toMatchObject({ hasRows: true, rowCount: 15 });
      expect(activity.latestBucket).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);

      const historical = await fixture.request<{
        value: { metricId: string; version: number; revision: number };
      }>(cookie, "PATCH", `/api/control/definitions/${definition.value.definitionId}`, {
        ...definitionDraft,
        valueExpression: "payload.amount + 0",
        granularitySeconds: 60,
        revision: definition.value.revision,
      });
      await fixture.clickhouse(`INSERT INTO metrics_ingest
        (metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value) VALUES
        ('${historical.value.metricId}', '2027-01-15 08:00:00', '2027-01-15 08:00:30', 60, 701, map('region','history','platform','pc'), 3)`, fixture.clickhouseDatabase);
      const currentHistory = await query({ cookie }, { version: { mode: "current" }, groupBy: [] });
      expect(((await currentHistory.json()) as { series: Array<{ version: number; points: Array<{ value: number }> }> }).series).toMatchObject([{ version: 2, points: [{ value: 3 }] }]);
      const explicitHistory = await query({ cookie }, { version: { mode: "number", number: 1 }, groupBy: [] });
      expect(((await explicitHistory.json()) as { series: Array<{ version: number }> }).series[0]!.version).toBe(1);
      const allHistory = await query({ cookie }, { version: { mode: "all" }, groupBy: [] });
      expect((await allHistory.json() as { series: Array<{ version: number }> }).series.map(({ version }) => version)).toEqual([1, 2]);

      const relabeled = await fixture.request<{ value: { metricId: string; version: number; revision: number } }>(cookie, "PATCH", `/api/control/definitions/${definition.value.definitionId}`, {
        ...definitionDraft,
        valueExpression: "payload.amount + 1",
        granularitySeconds: 60,
        labels: [...definitionDraft.labels, { name: "zone", path: "payload.zone", source: "event" as const }],
        revision: historical.value.revision,
      });
      const incompatibleLabels = await query({ cookie }, { version: { mode: "all" }, groupBy: [] });
      expect(incompatibleLabels.status).toBe(400);
      expect(await incompatibleLabels.json()).toHaveProperty("error.fields.version", ["selected versions have incompatible label declarations"]);

      const retyped = await fixture.request<{ value: { metricId: string; version: number; revision: number } }>(cookie, "PATCH", `/api/control/definitions/${definition.value.definitionId}`, {
        ...definitionDraft,
        valueExpression: "payload.platform",
        valueType: "string",
        granularitySeconds: 60,
        revision: relabeled.value.revision,
      });
      const incompatibleTypes = await query({ cookie }, { version: { mode: "all" }, groupBy: [], aggregation: { kind: "sum" } });
      expect(incompatibleTypes.status).toBe(400);
      expect(await incompatibleTypes.json()).toHaveProperty("error.fields.version", ["selected versions have incompatible value types"]);

      const deleted = await fetch(`${fixture.controlOrigin}/api/control/definitions/${definition.value.definitionId}?revision=${retyped.value.revision}`, {
        method: "DELETE",
        headers: { cookie, origin: fixture.controlOrigin },
      });
      expect(deleted.status).toBe(200);
      expect((await query({ cookie }, { version: { mode: "current" } })).status).toBe(404);
      // `all` is explicit history: deletion does not hide retained versions, and
      // their deliberately incompatible schemas still fail as a validation
      // error before ClickHouse is touched.
      const retainedHistory = await query({ cookie }, { version: { mode: "all" } });
      expect(retainedHistory.status).toBe(400);
      expect(await retainedHistory.json()).toHaveProperty(
        "error.fields.version",
        ["selected versions have incompatible value types"],
      );
      expect((await query({ cookie }, { version: { mode: "number", number: 1 } })).status).toBe(200);

      const assertPrivateError = async (response: Response, status: number) => {
        expect(response.status).toBe(status);
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        const text = await response.text();
        expect(text).not.toMatch(/SELECT|127\.0\.0\.1|clickhouse|credential|password/i);
        expect(JSON.parse(text)).toHaveProperty("error.code");
      };
      await assertPrivateError(await query({}), 401);
      await assertPrivateError(await query({ cookie: invalidCookie }), 401);
      await assertPrivateError(await query({ cookie }, { definitionId: "018f47a8-20cf-7af7-8f14-4fe57df09999" }), 404);
      // A namespace-less or malformed scope is a caller bug, never a silent
      // fallback to the default.
      const unscoped = await fetch(`${fixture.controlOrigin}/api/query/v1`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          source: { kind: "metric", definitionId: definition.value.definitionId, version: { mode: "number", number: 1 }, aggregation: { kind: "sum" } },
          from: "2027-01-15T08:00:00Z",
          to: "2027-01-15T08:05:00Z",
          groupBy: [],
          filters: [],
        }),
      });
      expect(unscoped.status).toBe(400);
      expect(await unscoped.json()).toHaveProperty("error.fields.namespaceId");
      await assertPrivateError(await query({ cookie }, { namespaceId: "definitely-not-a-uuid" }), 400);
      const elsewhere = await fixture.mutate<{ id: string; name: string }>(cookie, "/api/control/namespaces", { name: "elsewhere" });
      // A real definition UUID paired with the wrong namespace reads exactly
      // like one that does not exist: 404, and no hint that it lives elsewhere.
      await assertPrivateError(await query({ cookie }, { namespaceId: elsewhere.id, version: { mode: "number", number: 1 } }), 404);
      await assertPrivateError(await fetch(`${fixture.controlOrigin}/api/query/v1`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: "not json",
      }), 400);
      await fixture.restartControlPlane({ CLICKHOUSE_URL: "http://127.0.0.1:1" });
      await assertPrivateError(await query({ cookie }, { version: { mode: "number", number: 1 } }), 502);
      // Membership is proved in Postgres, so the same request the right scope
      // answers with a storage failure is refused outright in the wrong one.
      await assertPrivateError(await query({ cookie }, { namespaceId: elsewhere.id, version: { mode: "number", number: 1 } }), 404);
    } finally {
      await fixture.stop();
      if (previousQueryKeys === undefined) delete process.env.BAYOU_QUERY_KEY_SHA256;
      else process.env.BAYOU_QUERY_KEY_SHA256 = previousQueryKeys;
    }
  }, 210_000);

  test("aggregate definition saves keep associations atomic and classify granularity", async () => {
    const [descriptor] = await database.select({ id: descriptors.id }).from(descriptors)
      .where(eq(descriptors.enabled, true)).limit(1);
    if (!descriptor) throw new Error("active descriptor fixture is missing");
    const before = (await database.select().from(snapshotState))[0]!.snapshotVersion;
    const validator = () => {};
    const created = await createDefinitionAggregateUsing(database, {
      namespaceId: defaultNamespaceId,
      name: "aggregate_lifecycle",
      enabled: true,
      descriptors: [{ descriptorId: descriptor.id }],
      valueExpression: "payload.total",
      valueType: "numeric",
      granularitySeconds: 30,
      rowSource: { kind: "event" },
      labels: [],
      timestampSource: { kind: "wallClock" },
    }, validator);
    expect(BigInt(created.snapshotVersion)).toBe(before + BigInt(1));

    const coarsened = await editDefinitionAggregateUsing(database, created.value.definitionId, 1, {
      namespaceId: defaultNamespaceId,
      name: "aggregate_lifecycle",
      enabled: true,
      descriptors: [{ descriptorId: descriptor.id }],
      valueExpression: "payload.total",
      valueType: "numeric",
      granularitySeconds: 60,
      rowSource: { kind: "event" },
      labels: [],
      timestampSource: { kind: "wallClock" },
    }, validator);
    expect(coarsened.value.breaking).toBeFalse();
    expect(coarsened.value.metricId).toBe(created.value.metricId);
    expect(coarsened.value.revision).toBe(2);
    let directRefinementError: unknown;
    try {
      await database.update(metricDefinitionVersions)
        .set({ granularitySeconds: 5 })
        .where(eq(metricDefinitionVersions.id, coarsened.value.metricId));
    } catch (error) {
      directRefinementError = error;
    }
    expect(String((directRefinementError as { cause?: unknown })?.cause)).toContain(
      "breaking metric fields require a new metric_definition_versions row",
    );

    const refined = await editDefinitionAggregateUsing(database, created.value.definitionId, 2, {
      namespaceId: defaultNamespaceId,
      name: "aggregate_lifecycle",
      enabled: true,
      descriptors: [{ descriptorId: descriptor.id }],
      valueExpression: "payload.total",
      valueType: "numeric",
      granularitySeconds: 5,
      rowSource: { kind: "event" },
      labels: [],
      timestampSource: { kind: "wallClock" },
    }, validator);
    expect(refined.value.breaking).toBeTrue();
    expect(refined.value.metricId).not.toBe(created.value.metricId);
    expect(refined.value.version).toBe(2);

    const relabeled = await editDefinitionAggregateUsing(database, created.value.definitionId, refined.value.revision, {
      namespaceId: defaultNamespaceId,
      name: "aggregate_lifecycle", enabled: true, descriptors: [{ descriptorId: descriptor.id }], valueExpression: "payload.total",
      valueType: "numeric", granularitySeconds: 5, rowSource: { kind: "event" }, labels: [{ name: "region", path: "payload.region", source: "event" }], timestampSource: { kind: "wallClock" },
    }, validator);
    expect(relabeled.value.breaking).toBeTrue();
    expect(relabeled.value.metricId).not.toBe(refined.value.metricId);

    const retimestamped = await editDefinitionAggregateUsing(database, created.value.definitionId, relabeled.value.revision, {
      namespaceId: defaultNamespaceId,
      name: "aggregate_lifecycle", enabled: true, descriptors: [{ descriptorId: descriptor.id }], valueExpression: "payload.total",
      valueType: "numeric", granularitySeconds: 5, rowSource: { kind: "event" }, labels: [{ name: "region", path: "payload.region", source: "event" }],
      timestampSource: { kind: "field", path: "payload.at", encoding: "epochSeconds", onFailure: "rejectOutput" },
    }, validator);
    expect(retimestamped.value.breaking).toBeTrue();
    expect(retimestamped.value.metricId).not.toBe(relabeled.value.metricId);

    const retyped = await editDefinitionAggregateUsing(database, created.value.definitionId, retimestamped.value.revision, {
      namespaceId: defaultNamespaceId,
      name: "aggregate_lifecycle", enabled: true, descriptors: [{ descriptorId: descriptor.id }], valueExpression: "payload.region",
      valueType: "string", granularitySeconds: 5, rowSource: { kind: "event" }, labels: [{ name: "region", path: "payload.region", source: "event" }],
      timestampSource: { kind: "field", path: "payload.at", encoding: "epochSeconds", onFailure: "rejectOutput" },
    }, validator);
    expect(retyped.value.breaking).toBeTrue();
    expect(retyped.value.metricId).not.toBe(retimestamped.value.metricId);

    const disabled = await setDefinitionEnabledUsing(database, created.value.definitionId, false, retyped.value.revision);
    expect(disabled.value.enabled).toBeFalse();
    const enabled = await setDefinitionEnabledUsing(database, created.value.definitionId, true, disabled.value.revision);
    expect(enabled.value.enabled).toBeTrue();
    const beforeDelete = (await database.select().from(snapshotState))[0]!.snapshotVersion;
    const deleted = await softDeleteDefinitionUsing(database, created.value.definitionId, enabled.value.revision);
    expect(BigInt(deleted.snapshotVersion)).toBe(beforeDelete + BigInt(1));
    expect(await database.select().from(metricDefinitionVersions).where(eq(metricDefinitionVersions.definitionId, created.value.definitionId))).toHaveLength(5);
    expect(await database.select().from(metricDefinitionDescriptors).where(eq(metricDefinitionDescriptors.definitionId, created.value.definitionId))).toHaveLength(1);
    expect((await database.select().from(metricDefinitions).where(eq(metricDefinitions.id, created.value.definitionId)))[0]?.deletedAt).not.toBeNull();
    const descriptorLists = await listDescriptorsUsing(database);
    expect(descriptorLists.flatMap((item) => item.definitions).some((item) => item.id === created.value.definitionId)).toBeFalse();

    const versionBeforeFailedDraft = (await database.select().from(snapshotState))[0]!.snapshotVersion;
    await expect(createDefinitionAggregateUsing(database, {
      namespaceId: defaultNamespaceId,
      name: "invalid_scheduled_draft",
      enabled: true,
      descriptors: [],
      valueExpression: "payload.total",
      valueType: "numeric",
      granularitySeconds: 30,
      rowSource: { kind: "event" },
      labels: [],
      timestampSource: { kind: "wallClock" },
    }, validator)).rejects.toThrow("active descriptor");
    expect((await database.select().from(snapshotState))[0]!.snapshotVersion).toBe(versionBeforeFailedDraft);

    await expect(createDefinitionAggregateUsing(database, {
      namespaceId: defaultNamespaceId,
      name: "invalid_zen_draft", enabled: false, descriptors: [], valueExpression: "payload.",
      valueType: "numeric", granularitySeconds: 30, rowSource: { kind: "event" }, labels: [], timestampSource: { kind: "wallClock" },
    }, assertValidZenExpressions)).rejects.toThrow("Request validation failed");
    expect((await database.select().from(snapshotState))[0]!.snapshotVersion).toBe(versionBeforeFailedDraft);
  });

  test("descriptor timestamp defaults inherit, override, cascade, and refuse ambiguity", async () => {
    const validator = () => {};
    const epochMillis = {
      kind: "field" as const,
      path: "payload.timestamp",
      encoding: "epochMillis" as const,
      onFailure: "wallClockFallback" as const,
    };
    const primary = await createDescriptorUsing(database, {
      name: "timestamp_default_primary",
      selectors: [{ path: "kind", expected: { type: "string", value: "ts-primary" } }],
      timestampSource: epochMillis,
    });

    // A null override is stored as null and resolves through the descriptor, so
    // the snapshot must show the descriptor's field policy, not wall clock.
    const inheriting = await createDefinitionAggregateUsing(database, {
      namespaceId: defaultNamespaceId,
      name: "inherits_descriptor_timestamp",
      enabled: true,
      descriptors: [{ descriptorId: primary.value.descriptorId }],
      valueExpression: "payload.amount",
      valueType: "numeric",
      granularitySeconds: 30,
      rowSource: { kind: "event" },
      labels: [],
      timestampSource: null,
    }, validator);
    const [storedInheriting] = await database
      .select({ timestampSource: metricDefinitionVersions.timestampSource })
      .from(metricDefinitionVersions)
      .where(eq(metricDefinitionVersions.id, inheriting.value.metricId));
    expect(storedInheriting?.timestampSource).toBeNull();

    const overriding = await createDefinitionAggregateUsing(database, {
      namespaceId: defaultNamespaceId,
      name: "overrides_descriptor_timestamp",
      enabled: true,
      descriptors: [{ descriptorId: primary.value.descriptorId }],
      valueExpression: "payload.amount",
      valueType: "numeric",
      granularitySeconds: 30,
      rowSource: { kind: "event" },
      labels: [],
      timestampSource: { ...epochMillis, path: "payload.other" },
    }, validator);

    const snapshot = await readSnapshotUsing(database);
    if (snapshot.kind !== "snapshot") throw new Error("expected a full snapshot");
    const byMetric = new Map(snapshot.snapshot.definitions.map((row) => [row.metricId, row.timestampSource]));
    expect(byMetric.get(inheriting.value.metricId)).toEqual(epochMillis);
    expect(byMetric.get(overriding.value.metricId)).toEqual({ ...epochMillis, path: "payload.other" });

    // A second descriptor with a *different* default cannot be added to the
    // inheriting metric: one metric is evaluated once and there is no
    // precedence rule, so the operator must set an override first.
    const divergent = await createDescriptorUsing(database, {
      name: "timestamp_default_divergent",
      selectors: [{ path: "kind", expected: { type: "string", value: "ts-divergent" } }],
      timestampSource: { kind: "wallClock" },
    });
    const ambiguousDraft = {
      namespaceId: defaultNamespaceId,
      name: "inherits_descriptor_timestamp",
      enabled: true,
      descriptors: [
        { descriptorId: primary.value.descriptorId },
        { descriptorId: divergent.value.descriptorId },
      ],
      valueExpression: "payload.amount",
      filterExpression: null,
      valueType: "numeric" as const,
      granularitySeconds: 30,
      rowSource: { kind: "event" as const },
      labels: [],
      timestampSource: null,
    };
    const ambiguity = await editDefinitionAggregateUsing(
      database,
      inheriting.value.definitionId,
      inheriting.value.revision,
      ambiguousDraft,
      validator,
    ).catch((error: unknown) => error);
    expect(ambiguity).toBeInstanceOf(ApplicationError);
    expect((ambiguity as ApplicationError).fieldErrors?.timestampSource).toEqual([
      "Select an override because the chosen descriptors have different timestamp defaults.",
    ]);

    // The assign route reaches the same invariant from the other direction and
    // must refuse rather than let the snapshot build fail later.
    const beforeAssign = (await database.select().from(snapshotState))[0]!.snapshotVersion;
    const assignRefusal = await assignDefinitionDescriptorUsing(
      database,
      inheriting.value.definitionId,
      divergent.value.descriptorId,
    ).catch((error: unknown) => error);
    expect(assignRefusal).toBeInstanceOf(ApplicationError);
    expect((await database.select().from(snapshotState))[0]!.snapshotVersion).toBe(beforeAssign);
    // An explicit override permits any combination, so the same assign succeeds.
    await assignDefinitionDescriptorUsing(database, overriding.value.definitionId, divergent.value.descriptorId);

    // Two *agreeing* descriptors are a legal home for an inheriting metric, and
    // pulling one of them apart is what the descriptor-side guard refuses —
    // without bumping the snapshot.
    const agreeing = await createDescriptorUsing(database, {
      name: "timestamp_default_agreeing",
      selectors: [{ path: "kind", expected: { type: "string", value: "ts-agreeing" } }],
      timestampSource: epochMillis,
    });
    await assignDefinitionDescriptorUsing(database, inheriting.value.definitionId, agreeing.value.descriptorId);
    const beforeRefusal = (await database.select().from(snapshotState))[0]!.snapshotVersion;
    const refusal = await editDescriptorUsing(database, agreeing.value.descriptorId, {
      name: "timestamp_default_agreeing",
      selectors: [{ path: "kind", expected: { type: "string", value: "ts-agreeing" } }],
      timestampSource: { ...epochMillis, path: "payload.elsewhere" },
    }).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ApplicationError);
    expect((refusal as ApplicationError).fieldErrors?.timestampSource).toEqual([
      "Add a metric timestamp override before giving its descriptors different defaults.",
    ]);
    expect((await database.select().from(snapshotState))[0]!.snapshotVersion).toBe(beforeRefusal);

    // Unpick the second descriptor so the cascade below has one clear owner.
    await unassignDefinitionDescriptorUsing(database, inheriting.value.definitionId, agreeing.value.descriptorId);

    // Source/path/encoding changes re-version every inheriting metric attached
    // to the descriptor; the explicit override keeps its identity.
    const [inheritingBefore] = await database
      .select({ id: metricDefinitionVersions.id })
      .from(metricDefinitionVersions)
      .where(and(
        eq(metricDefinitionVersions.definitionId, inheriting.value.definitionId),
        eq(metricDefinitionVersions.isCurrent, true),
      ));
    const [overridingBefore] = await database
      .select({ id: metricDefinitionVersions.id })
      .from(metricDefinitionVersions)
      .where(and(
        eq(metricDefinitionVersions.definitionId, overriding.value.definitionId),
        eq(metricDefinitionVersions.isCurrent, true),
      ));
    const beforeCascade = (await database.select().from(snapshotState))[0]!.snapshotVersion;
    const cascaded = await editDescriptorUsing(database, primary.value.descriptorId, {
      name: "timestamp_default_primary",
      selectors: [{ path: "kind", expected: { type: "string", value: "ts-primary" } }],
      timestampSource: { ...epochMillis, encoding: "epochSeconds" },
    });
    // One transaction, one snapshot advance, however many metrics cascaded.
    expect(BigInt(cascaded.snapshotVersion)).toBe(beforeCascade + BigInt(1));

    const [inheritingAfter] = await database
      .select({ id: metricDefinitionVersions.id, version: metricDefinitionVersions.version })
      .from(metricDefinitionVersions)
      .where(and(
        eq(metricDefinitionVersions.definitionId, inheriting.value.definitionId),
        eq(metricDefinitionVersions.isCurrent, true),
      ));
    const [overridingAfter] = await database
      .select({ id: metricDefinitionVersions.id })
      .from(metricDefinitionVersions)
      .where(and(
        eq(metricDefinitionVersions.definitionId, overriding.value.definitionId),
        eq(metricDefinitionVersions.isCurrent, true),
      ));
    expect(inheritingAfter?.id).not.toBe(inheritingBefore?.id);
    expect(inheritingAfter?.version).toBe(2);
    expect(overridingAfter?.id).toBe(overridingBefore?.id);

    // A failure-policy-only default change mints nothing.
    const policyOnly = await editDescriptorUsing(database, primary.value.descriptorId, {
      name: "timestamp_default_primary",
      selectors: [{ path: "kind", expected: { type: "string", value: "ts-primary" } }],
      timestampSource: { ...epochMillis, encoding: "epochSeconds", onFailure: "rejectOutput" },
    });
    expect(policyOnly.value.descriptorId).toBe(primary.value.descriptorId);
    const [inheritingUnchanged] = await database
      .select({ id: metricDefinitionVersions.id })
      .from(metricDefinitionVersions)
      .where(and(
        eq(metricDefinitionVersions.definitionId, inheriting.value.definitionId),
        eq(metricDefinitionVersions.isCurrent, true),
      ));
    expect(inheritingUnchanged?.id).toBe(inheritingAfter?.id);
  });

  test("scheduling mutations preserve an active descriptor under direct and concurrent changes", async () => {
    const onlyDescriptor = await createDescriptorUsing(database, {
      name: "scheduling_invariant_direct",
      selectors: [{ path: "kind", expected: { type: "string", value: "direct" } }],
      timestampSource: { kind: "wallClock" },
    });
    const directDefinition = await createDefinitionAggregateUsing(database, {
      namespaceId: defaultNamespaceId,
      name: "direct_invariant",
      enabled: true,
      descriptors: [{ descriptorId: onlyDescriptor.value.descriptorId }],
      valueExpression: "payload.value",
      valueType: "numeric",
      granularitySeconds: 30,
      rowSource: { kind: "event" },
      labels: [],
      timestampSource: { kind: "wallClock" },
    }, () => {});

    await expect(setDescriptorEnabledUsing(database, onlyDescriptor.value.descriptorId, false))
      .rejects.toThrow("unschedule enabled definitions");
    await expect(unassignDefinitionDescriptorUsing(
      database,
      directDefinition.value.definitionId,
      onlyDescriptor.value.descriptorId,
    )).rejects.toThrow("active descriptor");

    const raceDescriptor = await createDescriptorUsing(database, {
      name: "scheduling_invariant_race",
      selectors: [{ path: "kind", expected: { type: "string", value: "race" } }],
      timestampSource: { kind: "wallClock" },
    });
    const raceDefinition = await createDefinitionAggregateUsing(database, {
      namespaceId: defaultNamespaceId,
      name: "race_invariant",
      enabled: false,
      descriptors: [{ descriptorId: raceDescriptor.value.descriptorId }],
      valueExpression: "payload.value",
      valueType: "numeric",
      granularitySeconds: 30,
      rowSource: { kind: "event" },
      labels: [],
      timestampSource: { kind: "wallClock" },
    }, () => {});

    const outcomes = await Promise.allSettled([
      setDefinitionEnabledUsing(database, raceDefinition.value.definitionId, true, 1),
      setDescriptorEnabledUsing(database, raceDescriptor.value.descriptorId, false, 1),
    ]);
    expect(outcomes.filter(({ status }) => status === "fulfilled")).toHaveLength(1);

    const [definitionState] = await database.select({ enabled: metricDefinitions.enabled })
      .from(metricDefinitions)
      .where(eq(metricDefinitions.id, raceDefinition.value.definitionId));
    const [descriptorState] = await database.select({ enabled: descriptors.enabled })
      .from(descriptors)
      .where(eq(descriptors.id, raceDescriptor.value.descriptorId));
    expect(definitionState?.enabled && !descriptorState?.enabled).toBeFalse();
  });

  test("key revocation is idempotent and list metadata is safe", async () => {
    const key = await addIngestionApiKeyUsing(database, "audit key", () => new Uint8Array(32).fill(9));
    const first = await revokeIngestionApiKeyUsing(database, key.value.id);
    expect(first.value.alreadyRevoked).toBeFalse();
    const second = await revokeIngestionApiKeyUsing(database, key.value.id);
    expect(second.value.alreadyRevoked).toBeTrue();
    expect(second.snapshotVersion).toBe(first.snapshotVersion);
    const listed = await listIngestionApiKeysUsing(database);
    const audit = listed.find((item) => item.id === key.value.id);
    expect(audit?.revokedAt).not.toBeNull();
    expect(JSON.stringify(audit)).not.toContain(key.value.apiKey);
    expect(JSON.stringify(audit)).not.toMatch(/[0-9a-f]{64}/);
  });

  test("descriptor soft deletion preserves dependents, refuses to unschedule, and leaves the snapshot", async () => {
    const sole = await createDescriptorUsing(database, {
      name: "soft_delete_sole",
      selectors: [{ path: "kind", expected: { type: "string", value: "soft-delete" } }],
      timestampSource: { kind: "wallClock" },
    });
    const descriptorId = sole.value.descriptorId;
    const definition = await createDefinitionAggregateUsing(database, {
      namespaceId: defaultNamespaceId,
      name: "soft_delete_metric",
      enabled: true,
      descriptors: [{ descriptorId }],
      valueExpression: "payload.value",
      valueType: "numeric",
      granularitySeconds: 30,
      rowSource: { kind: "event" },
      labels: [],
      timestampSource: { kind: "wallClock" },
    }, () => {});
    // `createDescriptorUsing` already writes the AI settings row and the
    // creation job. Their foreign keys are ON DELETE RESTRICT, so a hard
    // delete could not run at all and a soft delete must leave them untouched.

    const blockedVersion = (await database.select().from(snapshotState))[0]!.snapshotVersion;
    const blocked = await softDeleteDescriptorUsing(database, descriptorId, 1).catch((error) => error);
    expect(blocked).toBeInstanceOf(ApplicationError);
    expect((blocked as ApplicationError).code).toBe("lifecycle_conflict");
    expect((blocked as ApplicationError).message).toBe("Deleting this descriptor would unschedule enabled metrics");
    expect((blocked as ApplicationError).details).toEqual({
      definitions: [{ id: definition.value.definitionId, name: "soft_delete_metric" }],
    });
    expect((await database.select().from(snapshotState))[0]!.snapshotVersion).toBe(blockedVersion);

    const alternate = await createDescriptorUsing(database, {
      name: "soft_delete_alternate",
      selectors: [{ path: "kind", expected: { type: "string", value: "soft-delete-alternate" } }],
      timestampSource: { kind: "wallClock" },
    });
    await assignDefinitionDescriptorUsing(database, definition.value.definitionId, alternate.value.descriptorId);

    // A live descriptor with a stale expected revision conflicts rather than
    // silently deleting whatever the row happens to hold now.
    await expect(softDeleteDescriptorUsing(database, alternate.value.descriptorId, 99))
      .rejects.toThrow("Descriptor was changed by another request");

    const [beforeDelete] = await database.select({ revision: descriptors.revision })
      .from(descriptors).where(eq(descriptors.id, descriptorId));
    const deleted = await softDeleteDescriptorUsing(database, descriptorId, beforeDelete!.revision);
    expect(deleted.value.descriptorId).toBe(descriptorId);
    expect(deleted.value.revision).toBe(beforeDelete!.revision + 1);

    const [row] = await database
      .select({ enabled: descriptors.enabled, deletedAt: descriptors.deletedAt, revision: descriptors.revision })
      .from(descriptors).where(eq(descriptors.id, descriptorId));
    expect(row?.enabled).toBeFalse();
    expect(row?.deletedAt).not.toBeNull();
    expect(row?.revision).toBe(beforeDelete!.revision + 1);

    expect(await database.select().from(metricDefinitionDescriptors).where(and(
      eq(metricDefinitionDescriptors.definitionId, definition.value.definitionId),
      eq(metricDefinitionDescriptors.descriptorId, descriptorId),
    ))).toHaveLength(1);
    expect(await database.select().from(aiRecommendationSettings)
      .where(eq(aiRecommendationSettings.descriptorId, descriptorId))).toHaveLength(1);
    expect(await database.select().from(recommendationJobs)
      .where(eq(recommendationJobs.descriptorId, descriptorId))).toHaveLength(1);

    expect((await listDescriptorsUsing(database)).some((item) => item.id === descriptorId)).toBeFalse();
    const snapshot = await readSnapshotUsing(database);
    if (snapshot.kind !== "snapshot") throw new Error("expected a full snapshot");
    expect(snapshot.snapshot.descriptors.some((item) => item.descriptorId === descriptorId)).toBeFalse();
    expect(snapshot.snapshot.definitions
      .find((item) => item.metricId === definition.value.metricId)?.descriptors
      .some((item) => item.descriptorId === descriptorId)).toBeFalse();

    // Once the row is soft deleted the same retry no longer finds a live row.
    await expect(softDeleteDescriptorUsing(database, descriptorId, beforeDelete!.revision))
      .rejects.toThrow("descriptor not found");
  });

  test("derived metrics reject broken shapes at commit, persist immutably, and answer one aligned statement", async () => {
    const fixture = await FullStackFixture.start();
    // The fixture owns an isolated database; every direct assertion below has
    // to run against it rather than the suite's outer one.
    const fixtureSql = postgres(fixture.postgresUrl, { max: 2 });
    const fixtureDb = drizzle(fixtureSql, { schema });
    try {
      const cookie = await fixture.login();
      const namespaceId = await fixture.defaultNamespaceId(cookie);
      const descriptor = await fixture.mutate<{ value: { descriptorId: string; revision: number } }>(cookie, "/api/control/descriptors", {
        name: "derived acceptance",
        selectors: [{ path: "derived", expected: { type: "boolean", value: true } }],
        timestampSource: { kind: "wallClock" },
      });
      const baseDraft = {
        namespaceId,
        enabled: true,
        descriptors: [{ descriptorId: descriptor.value.descriptorId }],
        filterExpression: null,
        valueType: "numeric" as const,
        rowSource: { kind: "event" as const },
        timestampSource: null,
      };
      // The driver stores at 5s and the other input at 60s, so the least common
      // multiple — the only window both can fill exactly — is 60s.
      const successes = await fixture.mutate<{ value: { definitionId: string; metricId: string } }>(cookie, "/api/control/definitions", {
        ...baseDraft,
        name: "derived_successes",
        valueExpression: "payload.successes",
        granularitySeconds: 5,
        labels: [{ name: "datacenter", path: "payload.dc", source: "event" as const }],
      });
      const errors = await fixture.mutate<{ value: { definitionId: string; metricId: string } }>(cookie, "/api/control/definitions", {
        ...baseDraft,
        name: "derived_errors",
        valueExpression: "payload.errors",
        granularitySeconds: 60,
        labels: [{ name: "region", path: "payload.region", source: "event" as const }],
      });

      // --- commit-time invariants -------------------------------------------
      // The input-count bound is only enforced at COMMIT: the constraint
      // trigger is deferred so a transaction may legitimately pass through an
      // incomplete state while it inserts the version before its inputs.
      const derivedDefinitionId = "cccccccc-1111-4111-8111-111111111111";
      const derivedVersionId = "cccccccc-2222-4222-8222-222222222222";
      const soleInputId = "cccccccc-3333-4333-8333-333333333333";
      // One input is a whole derived metric: the sole input is the driver.
      await fixtureDb.transaction(async (tx) => {
        await tx.insert(schema.derivedMetricDefinitions).values({ id: derivedDefinitionId, namespaceId, name: "one_input" });
        await tx.insert(schema.derivedMetricVersions).values({
          id: derivedVersionId,
          definitionId: derivedDefinitionId,
          version: 1,
          driverInputId: soleInputId,
          formulaAst: { kind: "binary", op: "*", left: { kind: "input", slot: 0 }, right: { kind: "constant", value: 100 } },
        });
        await tx.insert(schema.derivedMetricInputs).values({
          id: soleInputId,
          derivedVersionId,
          slot: 0,
          alias: "only",
          sourceDefinitionId: successes.value.definitionId,
          sourceMetricVersionId: successes.value.metricId,
          aggregation: "sum",
        });
      });
      const soleInputs = await fixtureDb.select().from(schema.derivedMetricInputs)
        .where(eq(schema.derivedMetricInputs.derivedVersionId, derivedVersionId));
      expect(soleInputs.map((row) => row.slot)).toEqual([0]);
      const [committed] = await fixtureDb.select().from(schema.derivedMetricVersions)
        .where(eq(schema.derivedMetricVersions.id, derivedVersionId));
      expect(committed?.driverInputId).toBe(soleInputId);

      const snapshotBefore = (await fixtureDb.select().from(snapshotState))[0]!.snapshotVersion;

      // --- a real published version ----------------------------------------
      const REGION = "dddddddd-0000-4000-8000-000000000001";
      const derivedDraft = (missingPolicy: "omit" | "zero", name: string) => ({
        namespaceId,
        name,
        description: null,
        enabled: true,
        outputUnit: "percent",
        driverSlot: 6,
        outputDimensions: [
          { id: REGION, name: "region", driverSourceLabelName: "datacenter", driverMappingConfirmed: true },
        ],
        inputs: [
          {
            slot: 6,
            alias: "successes",
            sourceDefinitionId: successes.value.definitionId,
            sourceMetricVersionId: successes.value.metricId,
            aggregation: "sum",
            percentileLevel: null,
            aggregationConfirmed: true,
            filters: [],
            labelMappings: [{ outputDimensionId: REGION, sourceLabelName: "datacenter" }],
            confirmedBroadcastDimensionIds: [],
            missingPolicy: "omit",
          },
          {
            slot: 1,
            alias: "errors",
            sourceDefinitionId: errors.value.definitionId,
            sourceMetricVersionId: errors.value.metricId,
            aggregation: "sum",
            percentileLevel: null,
            aggregationConfirmed: true,
            filters: [],
            // The source calls it `region`; the canonical dimension is also
            // `region`, and the driver supplies its values from `datacenter`.
            labelMappings: [{ outputDimensionId: REGION, sourceLabelName: "region" }],
            confirmedBroadcastDimensionIds: [],
            missingPolicy,
          },
        ],
        // 100 × errors ÷ (successes + errors)
        formulaAst: {
          kind: "binary",
          op: "*",
          left: { kind: "constant", value: 100 },
          right: {
            kind: "binary",
            op: "/",
            left: { kind: "input", slot: 1 },
            right: { kind: "binary", op: "+", left: { kind: "input", slot: 6 }, right: { kind: "input", slot: 1 } },
          },
        },
      });
      const zeroPolicy = await fixture.mutate<{ definitionId: string; sourceVersionId: string; version: number; revision: number; versionCreated: boolean }>(
        cookie, "/api/control/derived", derivedDraft("zero", "error_share_zero"),
      );
      expect(zeroPolicy).toMatchObject({ version: 1, revision: 1, versionCreated: true });
      const [listedZeroPolicy] = await listDerivedMetricsUsing(fixtureDb, { namespaceId });
      expect(listedZeroPolicy?.currentVersion.inputs).toEqual([
        expect.objectContaining({ sourceDefinitionName: "derived_errors", sourceMetricVersion: 1 }),
        expect.objectContaining({ sourceDefinitionName: "derived_successes", sourceMetricVersion: 1 }),
      ]);
      const omitPolicy = await fixture.mutate<{ definitionId: string; sourceVersionId: string }>(
        cookie, "/api/control/derived", derivedDraft("omit", "error_share_omit"),
      );

      // Derived metadata is not engine snapshot state.
      expect((await fixtureDb.select().from(snapshotState))[0]!.snapshotVersion).toBe(snapshotBefore);

      /**
       * Drizzle replaces a statement-level failure's message with its own
       * "Failed query: …" text and keeps the server's wording on `cause`, so a
       * plain `rejects.toThrow` here would assert nothing about *why* Postgres
       * refused. A transaction that fails at COMMIT is unwrapped, which is why
       * the deferred-trigger case above can match directly.
       */
      const refusal = async (statement: Promise<unknown>): Promise<string> => {
        try {
          await statement;
        } catch (error) {
          const cause = error instanceof Error ? error.cause : undefined;
          return `${error instanceof Error ? error.message : String(error)} ${cause instanceof Error ? cause.message : ""}`;
        }
        throw new Error("expected Postgres to refuse the statement");
      };

      // The published rows are immutable; only `is_current` may change.
      expect(await refusal(fixtureDb
        .update(schema.derivedMetricVersions)
        .set({ outputUnit: "ratio" })
        .where(eq(schema.derivedMetricVersions.id, zeroPolicy.sourceVersionId))))
        .toMatch(/immutable/);
      expect(await refusal(fixtureDb
        .delete(schema.derivedMetricInputs)
        .where(eq(schema.derivedMetricInputs.derivedVersionId, zeroPolicy.sourceVersionId))))
        .toMatch(/immutable/);
      // Flipping the only current version out leaves the definition with none,
      // which the deferred trigger refuses at COMMIT.
      expect(await refusal(fixtureDb
        .update(schema.derivedMetricVersions)
        .set({ isCurrent: false })
        .where(eq(schema.derivedMetricVersions.id, zeroPolicy.sourceVersionId))))
        .toMatch(/exactly one is required/);
      // The partial unique index refuses a second current version outright.
      expect(await refusal(fixtureDb.insert(schema.derivedMetricVersions).values({
        id: "cccccccc-4444-4444-8444-444444444444",
        definitionId: zeroPolicy.definitionId,
        version: 2,
        driverInputId: "cccccccc-5555-4555-8555-555555555555",
        formulaAst: { kind: "input", slot: 0 },
      }))).toMatch(/derived_metric_versions_one_current_idx/);

      // --- one aligned statement over real rows -----------------------------
      // Bucket 08:00 has both inputs; 08:01 has successes only (a missing
      // input); 08:02 has neither value non-zero, so the denominator is 0.
      await fixture.clickhouse(`INSERT INTO metrics_ingest
        (metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value) VALUES
        ('${successes.value.metricId}', '2027-03-01 08:00:00', '2027-03-01 08:00:01', 5, 11, map('datacenter','us'), 30),
        ('${successes.value.metricId}', '2027-03-01 08:00:05', '2027-03-01 08:00:06', 5, 11, map('datacenter','us'), 60),
        ('${successes.value.metricId}', '2027-03-01 08:01:00', '2027-03-01 08:01:01', 5, 11, map('datacenter','us'), 15),
        ('${successes.value.metricId}', '2027-03-01 08:02:00', '2027-03-01 08:02:01', 5, 11, map('datacenter','us'), 0),
        ('${errors.value.metricId}',    '2027-03-01 08:00:00', '2027-03-01 08:00:30', 60, 21, map('region','us'), 10),
        ('${errors.value.metricId}',    '2027-03-01 08:02:00', '2027-03-01 08:02:30', 60, 21, map('region','us'), 0)`,
        fixture.clickhouseDatabase);

      const derivedQuery = (definitionId: string, overrides: Record<string, unknown> = {}) => fetch(`${fixture.controlOrigin}/api/query/v1`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          namespaceId,
          source: { kind: "derived_metric", definitionId, version: { mode: "current" } },
          from: "2027-03-01T08:00:00Z",
          to: "2027-03-01T08:03:00Z",
          groupBy: ["region"],
          filters: [],
          ...overrides,
        }),
      });

      // A bucket finer than the 60s minimum is rejected, never silently rounded.
      const tooFine = await derivedQuery(zeroPolicy.definitionId, { bucketSeconds: 5 });
      expect(tooFine.status).toBe(400);
      expect(await tooFine.json()).toHaveProperty("error.fields.bucketSeconds");

      const aligned = await derivedQuery(zeroPolicy.definitionId, { bucketSeconds: 60 });
      if (!aligned.ok) throw new Error(`derived query failed (${aligned.status}): ${await aligned.text()}\n${fixture.logs()}`);
      const alignedBody = await aligned.json() as {
        source: { namespaceId: string; kind: string; definitionId: string };
        series: Array<{ version: number; measurement: { kind: string }; labels: Record<string, string>; points: Array<{ bucket: string; value: number }> }>;
      };
      expect(alignedBody.source).toEqual({
        namespaceId,
        kind: "derived_metric",
        definitionId: zeroPolicy.definitionId,
      });
      expect(alignedBody.series).toHaveLength(1);
      expect(alignedBody.series[0]).toMatchObject({ version: 1, measurement: { kind: "derived" }, labels: { region: "us" } });
      // 08:00 → 100 × 10 ÷ (90 + 10) = 10. 08:01 has no errors row, and the
      // `zero` policy makes it 100 × 0 ÷ (15 + 0) = 0 rather than a gap.
      // 08:02 has a zero denominator, so it yields NULL and no point at all.
      expect(alignedBody.series[0]!.points).toEqual([
        { bucket: "2027-03-01T08:00:00.000Z", value: 10 },
        { bucket: "2027-03-01T08:01:00.000Z", value: 0 },
      ]);

      const omitted = await derivedQuery(omitPolicy.definitionId, { bucketSeconds: 60 });
      const omittedBody = await omitted.json() as { series: Array<{ points: Array<{ bucket: string; value: number }> }> };
      // With `omit`, the missing 08:01 input produces no production point.
      expect(omittedBody.series[0]!.points).toEqual([{ bucket: "2027-03-01T08:00:00.000Z", value: 10 }]);

      // Bucket boundaries are anchored on the epoch, so requesting a shifted
      // window cannot move which observations land together.
      const shifted = await derivedQuery(zeroPolicy.definitionId, {
        from: "2027-03-01T07:59:37Z",
        to: "2027-03-01T08:03:00Z",
        bucketSeconds: 60,
      });
      const shiftedBody = await shifted.json() as { series: Array<{ points: Array<{ bucket: string }> }> };
      expect(shiftedBody.series[0]!.points.map(({ bucket }) => bucket)).toEqual([
        "2027-03-01T08:00:00.000Z",
        "2027-03-01T08:01:00.000Z",
      ]);

      // Every derived read above was one statement that joined the driver CTE
      // to the other input, and it scanned `metrics` exactly once per pinned
      // input rather than fetching per-input series and combining them here.
      await fixture.clickhouse("SYSTEM FLUSH LOGS");
      const derivedStatements = await fixture.clickhouse(
        `SELECT count() FROM system.query_log
         WHERE type = 'QueryFinish' AND current_database = '${fixture.clickhouseDatabase}'
           AND query LIKE '%FROM input_6 AS driver%'
         FORMAT TabSeparatedRaw`,
      );
      // Exactly three: the aligned read, the omit-policy read, and the shifted
      // read. The rejected 5-second request is absent, which proves the bucket
      // rejection happened before any storage access.
      expect(Number(derivedStatements.trim())).toBe(3);
      const scansPerStatement = await fixture.clickhouse(
        `SELECT max(countSubstrings(query, 'FROM metrics')) FROM system.query_log
         WHERE type = 'QueryFinish' AND current_database = '${fixture.clickhouseDatabase}'
           AND query LIKE '%FROM input_6 AS driver%'
         FORMAT TabSeparatedRaw`,
      );
      expect(Number(scansPerStatement.trim())).toBe(2);
    } finally {
      await fixtureSql.end({ timeout: 5 });
      await fixture.stop();
    }
  }, 210_000);
  test("namespace migration rejects preflight collisions and backfills valid legacy catalogs", async () => {
    const runUpgrade = async (
      suffix: string,
      seed: (legacy: Sql) => Promise<void>,
      verify: (legacy: Sql) => Promise<void>,
    ) => {
      const name = `${databaseName}_namespace_${suffix}`;
      const url = new URL(maintenanceUrl);
      url.pathname = `/${name}`;
      await admin.unsafe(`CREATE DATABASE "${name}"`);
      const legacy = postgres(url.toString(), { max: 1 });
      try {
        await applyMigrationFiles(legacy, (file) => file < NAMESPACE_MIGRATION);
        await seed(legacy);
        await applyMigrationFiles(legacy, (file) => file === NAMESPACE_MIGRATION);
        await verify(legacy);
      } finally {
        await legacy.end();
        await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      }
    };

    await runUpgrade(
      "valid",
      async (legacy) => {
        await legacy`INSERT INTO metric_definitions (name) VALUES ('Requests')`;
        await legacy`INSERT INTO derived_metric_definitions (name) VALUES (' requests ')`;
      },
      async (legacy) => {
        const namespacesAfter = await legacy<{ id: string; name: string; is_default: boolean }[]>`
          SELECT id::text, name, is_default FROM namespaces`;
        expect(namespacesAfter).toHaveLength(1);
        expect(namespacesAfter[0]).toMatchObject({ name: "default", is_default: true });
        const defaultId = namespacesAfter[0]!.id;
        expect(Array.from(await legacy`
          SELECT count(*)::text FROM metric_definitions WHERE namespace_id = CAST(${defaultId} AS uuid)`)).toEqual([{ count: "1" }]);
        expect(Array.from(await legacy`
          SELECT count(*)::text FROM derived_metric_definitions WHERE namespace_id = CAST(${defaultId} AS uuid)`)).toEqual([{ count: "1" }]);
      },
    );

    for (const [kind, seed] of [
      ["metric", async (legacy: Sql) => {
        await legacy`INSERT INTO metric_definitions (name) VALUES (' Requests '), ('requests')`;
      }],
      ["derived_metric", async (legacy: Sql) => {
        await legacy`INSERT INTO derived_metric_definitions (name) VALUES (' Requests '), ('requests')`;
      }],
    ] as const) {
      const name = `${databaseName}_namespace_${kind}`;
      const url = new URL(maintenanceUrl);
      url.pathname = `/${name}`;
      await admin.unsafe(`CREATE DATABASE "${name}"`);
      const legacy = postgres(url.toString(), { max: 1 });
      try {
        await applyMigrationFiles(legacy, (file) => file < NAMESPACE_MIGRATION);
        await seed(legacy);
        const error = await applyMigrationFiles(legacy, (file) => file === NAMESPACE_MIGRATION).catch((failure: unknown) => failure);
        expect(error).toBeInstanceOf(Error);
        expect(String(error)).toContain("metric namespace migration blocked by duplicate live names");
        expect(error).toMatchObject({
          detail: `kind=${kind} normalized_name='requests' live_count=2`,
          hint: "Rename or soft-delete duplicates, then rerun the migration",
        });
        expect(Array.from(await legacy`
          SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'namespaces') AS exists`)).toEqual([{ exists: false }]);
        expect(Array.from(await legacy`
          SELECT count(*)::text FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name IN ('metric_definitions', 'derived_metric_definitions')
            AND column_name = 'namespace_id'`)).toEqual([{ count: "0" }]);
      } finally {
        await legacy.end();
        await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      }
    }
  }, 60_000);

  test("metric-name migration gates invalid history and installs exact format checks", async () => {
    const name = `${databaseName}_metric_name_policy`;
    const url = new URL(maintenanceUrl);
    url.pathname = `/${name}`;
    await admin.unsafe(`CREATE DATABASE "${name}"`);
    const legacy = postgres(url.toString(), { max: 1 });
    const rows = [
      ...Array.from({ length: 12 }, (_, index) => ({
        kind: "equation" as const,
        id: `10000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        name: index === 0
          ? "Equation\nOne"
          : index === 1
            ? "x".repeat(90)
            : index === 2
              ? "Owner's Equation"
              : `Equation ${index + 1}`,
        deleted: index === 11,
      })),
      ...Array.from({ length: 12 }, (_, index) => ({
        kind: "metric" as const,
        id: `20000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        name: index === 0
          ? "Metric\tOne"
          : index === 1
            ? "y".repeat(90)
            : index === 2
              ? "Owner's Metric"
              : `Metric ${index + 1}`,
        deleted: index === 11,
      })),
    ];
    try {
      await applyMigrationFiles(legacy, (file) => file < METRIC_NAME_POLICY_MIGRATION);
      const [namespace] = await legacy<{ id: string }[]>`SELECT id::text FROM namespaces WHERE is_default AND deleted_at IS NULL`;
      expect(namespace).toBeDefined();

      for (const row of rows) {
        if (row.kind === "equation") {
          await legacy`
            INSERT INTO derived_metric_definitions (id, namespace_id, name, deleted_at)
            VALUES (${row.id}::uuid, ${namespace!.id}::uuid, ${row.name}, ${row.deleted ? new Date("2026-01-01T00:00:00Z") : null})
          `;
        } else {
          await legacy`
            INSERT INTO metric_definitions (id, namespace_id, name, deleted_at)
            VALUES (${row.id}::uuid, ${namespace!.id}::uuid, ${row.name}, ${row.deleted ? new Date("2026-01-01T00:00:00Z") : null})
          `;
        }
      }

      const error = await applyMigrationFiles(
        legacy,
        (file) => file === METRIC_NAME_POLICY_MIGRATION,
      ).catch((failure: unknown) => failure);
      const quoted = (value: string) =>
        `'${value.slice(0, 80).replace(/[\u0000-\u001f\u007f-\u009f]/g, "?").replaceAll("'", "''")}'`;
      const firstTwenty = rows
        .toSorted((left, right) => left.kind.localeCompare(right.kind) || left.id.localeCompare(right.id))
        .slice(0, 20)
        .map((row) => `${row.kind}:${row.id}:${quoted(row.name)}`)
        .join(", ");
      expect(String(error)).toContain("metric name policy migration blocked by invalid names");
      expect(error).toMatchObject({
        detail: `invalid metric/equation names: 24; first 20: ${firstTwenty}`,
        hint: "Rename invalid definitions to lowercase snake_case, then rerun the migration",
      });
      expect(Array.from(await legacy<{ conname: string }[]>`
        SELECT conname
        FROM pg_constraint
        WHERE conname IN (
          'derived_metric_definitions_name_present_check',
          'derived_metric_definitions_name_format_check',
          'metric_definitions_name_format_check'
        )
        ORDER BY conname
      `).map(({ conname }) => conname)).toEqual(["derived_metric_definitions_name_present_check"]);

      for (const [index, row] of rows.entries()) {
        const canonical = `${row.kind}_${index + 1}`;
        if (row.kind === "equation") {
          await legacy`UPDATE derived_metric_definitions SET name = ${canonical} WHERE id = ${row.id}::uuid`;
        } else {
          await legacy`UPDATE metric_definitions SET name = ${canonical} WHERE id = ${row.id}::uuid`;
        }
      }
      await applyMigrationFiles(legacy, (file) => file === METRIC_NAME_POLICY_MIGRATION);

      const metricError = await legacy`
        INSERT INTO metric_definitions (namespace_id, name)
        VALUES (${namespace!.id}::uuid, 'Bad metric')
      `.catch((failure: unknown) => failure);
      expect(metricError).toMatchObject({ constraint_name: "metric_definitions_name_format_check" });
      const equationError = await legacy`
        INSERT INTO derived_metric_definitions (namespace_id, name)
        VALUES (${namespace!.id}::uuid, 'bad__equation')
      `.catch((failure: unknown) => failure);
      expect(equationError).toMatchObject({ constraint_name: "derived_metric_definitions_name_format_check" });

      await legacy`INSERT INTO metric_definitions (namespace_id, name) VALUES (${namespace!.id}::uuid, 'shared_metric')`;
      await legacy`INSERT INTO derived_metric_definitions (namespace_id, name) VALUES (${namespace!.id}::uuid, 'shared_metric')`;
      expect(Array.from(await legacy`
        SELECT count(*)::text
        FROM (
          SELECT name FROM metric_definitions WHERE namespace_id = ${namespace!.id}::uuid AND name = 'shared_metric'
          UNION ALL
          SELECT name FROM derived_metric_definitions WHERE namespace_id = ${namespace!.id}::uuid AND name = 'shared_metric'
        ) AS same_named_catalog_entries
      `)).toEqual([{ count: "2" }]);
    } finally {
      await legacy.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    }
  }, 60_000);

  test("namespace-scoped catalogs enforce membership, history, and lifecycle moves", async () => {
    const teamA = await createNamespaceUsing(database, `team-a-${Date.now()}`);
    const teamB = await createNamespaceUsing(database, `team-b-${Date.now()}`);
    const draft = (namespaceId: string, name: string) => ({
      namespaceId,
      name,
      enabled: false,
      descriptors: [],
      valueExpression: "payload.value",
      valueType: "numeric" as const,
      granularitySeconds: 30,
      rowSource: { kind: "event" as const },
      labels: [],
      timestampSource: null,
    });
    const requestsA = await createDefinitionAggregateUsing(database, draft(teamA.id, "requests"), () => {});
    const requestsB = await createDefinitionAggregateUsing(database, draft(teamB.id, "requests"), () => {});
    await expect(createDefinitionAggregateUsing(database, draft(teamA.id, " requests "), () => {}))
      .rejects.toThrow("A metric with this name already exists in the selected namespace");
    expect(await listDefinitionsUsing(database, { namespaceId: teamA.id })).toHaveLength(1);
    expect(await listDefinitionsUsing(database, { namespaceId: teamB.id })).toHaveLength(1);
    expect(await resolveMetricVersionsUsing(database, teamB.id, {
      definitionId: requestsA.value.definitionId,
      version: { mode: "current" },
    })).toEqual([]);

    const derived: DerivedMetricDraft = {
      namespaceId: teamA.id,
      name: "requests",
      description: null,
      enabled: false,
      outputUnit: null,
      driverSlot: 0,
      outputDimensions: [],
      inputs: [{
        slot: 0,
        alias: "requests",
        sourceDefinitionId: requestsA.value.definitionId,
        sourceMetricVersionId: requestsA.value.metricId,
        aggregation: "sum",
        percentileLevel: null,
        aggregationConfirmed: true,
        filters: [],
        labelMappings: [],
        confirmedBroadcastDimensionIds: [],
        missingPolicy: "omit",
      }],
      formulaAst: { kind: "input", slot: 0 },
    };
    const published = await createDerivedMetricUsing(database, derived);
    expect(await listDerivedMetricsUsing(database, { namespaceId: teamA.id })).toHaveLength(1);
    const crossNamespacePin = await createDerivedMetricUsing(database, {
      ...derived,
      name: "cross_namespace",
      inputs: [{ ...derived.inputs[0]!, sourceDefinitionId: requestsB.value.definitionId, sourceMetricVersionId: requestsB.value.metricId }],
    }).catch((error: unknown) => error);
    expect(crossNamespacePin).toMatchObject({
      message: "Request validation failed",
      fieldErrors: { inputs: ["slot 0 pins a metric in a different namespace"] },
    });
    await expect(editDefinitionAggregateUsing(
      database,
      requestsA.value.definitionId,
      requestsA.value.revision,
      draft(teamB.id, "requests_moved"),
      () => {},
    )).rejects.toThrow("Cannot move a metric that is pinned by a derived metric");
    await expect(updateDerivedMetricUsing(database, published.definitionId, published.revision, {
      ...derived,
      namespaceId: teamB.id,
    })).rejects.toThrow("Published derived metrics cannot move between namespaces");
    await expect(softDeleteNamespaceUsing(database, teamA.id, teamA.revision))
      .rejects.toMatchObject({ message: "Namespace must be empty before it can be deleted", details: { metricCount: 1, derivedMetricCount: 1 } });

    const catalog = await listQueryDefinitionsUsing(database, teamA.id);
    expect(catalog.map(({ namespaceId, name }) => [namespaceId, name])).toEqual([[teamA.id, "requests"], [teamA.id, "requests"]]);
    const versions = await listVersionMetadataUsing(database, teamA.id, { kind: "metric", definitionId: requestsA.value.definitionId });
    expect(versions).toHaveLength(1);
    await expect(resolveDerivedMetricVersionUsing(database, teamB.id, published.definitionId, { mode: "current" }))
      .rejects.toThrow("Derived metric version");
  });
  test("namespace name and catalog destination races settle without deadlocks", async () => {
    const stamp = Date.now();
    const left = await createNamespaceUsing(database, `race-left-${stamp}`);
    const right = await createNamespaceUsing(database, `race-right-${stamp}`);
    const draft = (namespaceId: string, name: string) => ({
      namespaceId,
      name,
      enabled: false,
      descriptors: [],
      valueExpression: "payload.value",
      valueType: "numeric" as const,
      granularitySeconds: 30,
      rowSource: { kind: "event" as const },
      labels: [],
      timestampSource: null,
    });
    const sameDestination = await Promise.allSettled([
      createDefinitionAggregateUsing(database, draft(left.id, "same_destination"), () => {}),
      createDefinitionAggregateUsing(database, draft(left.id, " same_destination "), () => {}),
    ]);
    expect(sameDestination.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    const duplicate = sameDestination.find((result): result is PromiseRejectedResult => result.status === "rejected");
    expect(duplicate?.reason).toMatchObject({ message: "A metric with this name already exists in the selected namespace" });

    // Both destination names are occupied, so neither half of a swap can win.
    const swaps = await Promise.allSettled([
      renameNamespaceUsing(database, left.id, left.revision, right.name),
      renameNamespaceUsing(database, right.id, right.revision, left.name),
    ]);
    expect(swaps.every((result) => result.status === "rejected")).toBeTrue();
    for (const result of swaps) {
      if (result.status === "rejected") expect(result.reason).toMatchObject({ message: "A namespace with this name already exists" });
    }

    const sourceLeft = await createDefinitionAggregateUsing(database, draft(left.id, "moves_left"), () => {});
    const sourceRight = await createDefinitionAggregateUsing(database, draft(right.id, "moves_right"), () => {});
    const moves = await Promise.allSettled([
      editDefinitionAggregateUsing(database, sourceLeft.value.definitionId, sourceLeft.value.revision, draft(right.id, "moves_left"), () => {}),
      editDefinitionAggregateUsing(database, sourceRight.value.definitionId, sourceRight.value.revision, draft(left.id, "moves_right"), () => {}),
    ]);
    expect(moves.every((result) => result.status === "fulfilled")).toBeTrue();
    for (const result of moves) {
      if (result.status === "rejected") expect(String(result.reason)).not.toContain("40P01");
    }
  });
});
