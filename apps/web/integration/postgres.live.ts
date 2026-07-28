import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import * as schema from "../lib/db/schema";
import {
  assignDefinitionDescriptorUsing,
  createDescriptorUsing,
  editDescriptorUsing,
  setDescriptorEnabledUsing,
  unassignDefinitionDescriptorUsing,
} from "../lib/db/descriptors";
import {
  createDefinitionAggregateUsing,
  editDefinitionAggregateUsing,
  softDeleteDefinitionUsing,
} from "../lib/db/definition-commands";
import { setDefinitionEnabledUsing } from "../lib/db/definition-lifecycle";
import { listDescriptorsUsing, listIngestionApiKeysUsing } from "../lib/db/control-queries";
import {
  addIngestionApiKeyUsing,
  revokeIngestionApiKeyUsing,
} from "../lib/db/ingestion-api-keys";
import {
  createMetricDefinitionUsing,
  editMetricDefinitionBreakingUsing,
  editMetricDefinitionNonBreakingUsing,
} from "../lib/db/metric-definitions";
import { assertValidZenExpressions } from "../lib/zen/adapter";
import {
  descriptors,
  metricDefinitionDescriptors,
  metricDefinitionVersions,
  metricDefinitions,
  snapshotState,
} from "../lib/db/schema";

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

async function applyMigrations() {
  const directory = path.resolve(import.meta.dir, "../../../migrations/postgres");
  const files = (await readdir(directory)).filter((file) => file.endsWith(".sql")).sort();
  for (const file of files) {
    const migration = await readFile(path.join(directory, file), "utf8");
    for (const statement of migration.split("--> statement-breakpoint")) {
      if (statement.trim()) await sql.unsafe(statement);
    }
  }
}

beforeAll(async () => {
  await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
  await applyMigrations();
  process.env.DATABASE_URL = databaseUrl.toString();
  process.env.BAYOU_ENGINE_SYNC_TOKEN = "live-test-sync-token";
});

afterAll(async () => {
  await sql.end();
  await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
  await admin.end();
});

describe("live Postgres metadata boundary", () => {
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

  test("the schema v2 migration invalidates a v1 version before metadata changes", async () => {
    const [state] = await database.select().from(snapshotState);
    expect(state?.snapshotVersion).toBe(BigInt(1));
  });

  test("breaking edits mint an identity and direct identity reuse is rejected", async () => {
    const created = await createMetricDefinitionUsing(database, {
      name: "checkout amount",
      valueExpression: "payload.amount",
      valueType: "numeric",
      granularitySeconds: 30,
      labels: [],
      timestampSource: { kind: "wallClock" },
    });
    expect(created.snapshotVersion).toBe("2");

    const nonBreaking = await editMetricDefinitionNonBreakingUsing(
      database,
      created.value.definitionId,
      {
        name: "checkout amount",
        enabled: true,
        filterExpression: "payload.success == true",
        granularitySeconds: 60,
      },
    );
    expect(nonBreaking.value.metricId).toBe(created.value.metricId);
    expect(nonBreaking.snapshotVersion).toBe("3");

    const breaking = await editMetricDefinitionBreakingUsing(database, created.value.definitionId, {
      name: "checkout amount",
      enabled: true,
      filterExpression: null,
      granularitySeconds: 60,
      valueExpression: "payload.total",
      valueType: "numeric",
      labels: [{ name: "region", path: "payload.region" }],
      timestampSource: {
        kind: "field",
        path: "payload.timestamp",
        encoding: "epochMillis",
        onFailure: "wallClockFallback",
      },
    });
    expect(breaking.value.metricId).not.toBe(created.value.metricId);
    expect(breaking.value.version).toBe(2);
    expect(breaking.snapshotVersion).toBe("4");

    const policyOnly = await editMetricDefinitionNonBreakingUsing(
      database,
      created.value.definitionId,
      {
        name: "checkout amount",
        enabled: true,
        filterExpression: null,
        granularitySeconds: 60,
        timestampFailurePolicy: "rejectOutput",
      },
    );
    expect(policyOnly.value.metricId).toBe(breaking.value.metricId);
    expect(policyOnly.snapshotVersion).toBe("5");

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
    const databaseCause = (directUpdateError as { cause?: unknown }).cause;
    expect(String(databaseCause)).toContain(
      "breaking metric fields require a new metric_definition_versions row",
    );

    const [state] = await database.select().from(snapshotState);
    expect(state?.snapshotVersion).toBe(BigInt(5));
  });

  test("descriptor changes and associations bump once and serialize deterministically", async () => {
    const created = await createDescriptorUsing(database, {
      name: "checkout",
      selectors: [
        { path: "eventName", expected: { type: "string", value: "checkout" } },
        { path: "production", expected: { type: "boolean", value: true } },
      ],
    });
    expect(created.snapshotVersion).toBe("6");

    const [definition] = await database.select({ id: metricDefinitions.id }).from(metricDefinitions);
    if (!definition) throw new Error("test definition is missing");
    const assigned = await assignDefinitionDescriptorUsing(
      database,
      definition.id,
      created.value.descriptorId,
    );
    expect(assigned.snapshotVersion).toBe("7");

    expect((await editDescriptorUsing(database, created.value.descriptorId, {
      name: "checkout event",
      selectors: [
        { path: "eventName", expected: { type: "string", value: "checkout" } },
        { path: "payload.orderId", expected: { type: "number", value: "9007199254740993" } },
      ],
    })).snapshotVersion).toBe("8");
    await expect(setDescriptorEnabledUsing(database, created.value.descriptorId, false))
      .rejects.toThrow("unschedule enabled definitions");

    const second = await createDescriptorUsing(database, {
      name: "nullable source",
      selectors: [{ path: "source", expected: { type: "null" } }],
    });
    expect(second.snapshotVersion).toBe("9");
    expect((await assignDefinitionDescriptorUsing(
      database,
      definition.id,
      second.value.descriptorId,
    )).snapshotVersion).toBe("10");
    expect((await setDescriptorEnabledUsing(database, created.value.descriptorId, false)).snapshotVersion).toBe("11");
    expect((await setDescriptorEnabledUsing(database, created.value.descriptorId, true)).snapshotVersion).toBe("12");

    await expect(
      assignDefinitionDescriptorUsing(database, definition.id, created.value.descriptorId),
    ).rejects.toThrow();

    const [state] = await database.select().from(snapshotState);
    expect(state?.snapshotVersion).toBe(BigInt(12));

    await expect(
      createDescriptorUsing(database, {
        name: "lossy numeric",
        selectors: [{
          path: "payload.orderId",
          expected: { type: "number", value: Number("9007199254740993") } as never,
        }],
      }),
    ).rejects.toThrow("does not match its scalar tag");
    const [stateAfterRejectedNumeric] = await database.select().from(snapshotState);
    expect(stateAfterRejectedNumeric?.snapshotVersion).toBe(BigInt(12));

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
          "if-none-match": '"bayou-snapshot-11"',
        },
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("etag")).toBe('"bayou-snapshot-12"');
    const body = await response.json();
    expect(body.schemaVersion).toBe(2);
    expect(body.snapshotVersion).toBe("12");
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
      descriptorIds,
      labels: [{ name: "region", path: "payload.region" }],
      timestampSource: {
        kind: "field",
        path: "payload.timestamp",
        encoding: "epochMillis",
        onFailure: "rejectOutput",
      },
    });
  });

  test("authenticated control routes propagate authored metadata through engine polling into ClickHouse", async () => {
    const clickhouseBase = process.env.BAYOU_TEST_CLICKHOUSE_URL ?? "http://127.0.0.1:8123";
    const clickhouseUser = process.env.BAYOU_TEST_CLICKHOUSE_USER ?? "bayoudb";
    const clickhousePassword = process.env.BAYOU_TEST_CLICKHOUSE_PASSWORD ?? "bayoudb_dev_password";
    const clickhouseDatabase = `${databaseName}_ch`;
    const clickhouse = async (query: string, targetDatabase?: string) => {
      const endpoint = new URL(clickhouseBase);
      if (targetDatabase) endpoint.searchParams.set("database", targetDatabase);
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          authorization: `Basic ${Buffer.from(`${clickhouseUser}:${clickhousePassword}`).toString("base64")}`,
        },
        body: query,
      });
      if (!response.ok) throw new Error(`ClickHouse ${response.status}: ${await response.text()}`);
      return response.text();
    };

    await clickhouse(`CREATE DATABASE ${clickhouseDatabase}`);
    const migrationDirectory = path.resolve(import.meta.dir, "../../../migrations/clickhouse");
    for (const file of (await readdir(migrationDirectory)).filter((name) => name.endsWith(".sql")).sort()) {
      await clickhouse(await readFile(path.join(migrationDirectory, file), "utf8"), clickhouseDatabase);
    }

    const root = path.resolve(import.meta.dir, "../../..");
    const web = Bun.spawn(
      ["node", "node_modules/next/dist/bin/next", "dev", "--hostname", "127.0.0.1", "--port", "3100"],
      {
        cwd: path.resolve(root, "apps/web"),
        env: {
          ...process.env,
          DATABASE_URL: databaseUrl.toString(),
          BAYOU_ENGINE_SYNC_TOKEN: "live-test-sync-token",
          BAYOU_ADMIN_USERNAME: "acceptance-admin",
          BAYOU_ADMIN_PASSWORD: "acceptance-password",
          BAYOU_SESSION_SECRET: "acceptance-session-secret-at-least-32-bytes",
          BAYOU_PUBLIC_ORIGIN: "http://127.0.0.1:3100",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const engine = Bun.spawn(["cargo", "run", "-p", "bayou-engine", "--locked"], {
      cwd: root,
      env: {
        ...process.env,
        BAYOU_CONTROL_PLANE_URL: "http://127.0.0.1:3100",
        BAYOU_ENGINE_SYNC_TOKEN: "live-test-sync-token",
        BAYOU_ENGINE_ADDR: "127.0.0.1:18080",
        CLICKHOUSE_URL: clickhouseBase,
        CLICKHOUSE_DB: clickhouseDatabase,
        CLICKHOUSE_USER: clickhouseUser,
        CLICKHOUSE_PASSWORD: clickhousePassword,
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    try {
      const deadline = Date.now() + 90_000;
      const controlOrigin = "http://127.0.0.1:3100";
      let login: Response | undefined;
      while (Date.now() < deadline) {
        try {
          login = await fetch(`${controlOrigin}/api/auth/login`, {
            method: "POST",
            headers: { "content-type": "application/json", origin: controlOrigin },
            body: JSON.stringify({ username: "acceptance-admin", password: "acceptance-password" }),
          });
          if (login.ok) break;
        } catch {
          // Next.js is still starting.
        }
        await Bun.sleep(250);
      }
      if (!login?.ok) throw new Error(`acceptance login failed (${login?.status ?? "no response"})`);
      const cookie = login.headers.get("set-cookie")?.split(";", 1)[0];
      if (!cookie) throw new Error("acceptance login did not set a session cookie");
      const mutate = async <T>(pathname: string, body: unknown): Promise<T> => {
        const response = await fetch(`${controlOrigin}${pathname}`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie, origin: controlOrigin },
          body: JSON.stringify(body),
        });
        if (!response.ok) throw new Error(`${pathname} failed (${response.status}): ${await response.text()}`);
        return response.json() as Promise<T>;
      };

      const descriptor = await mutate<{ value: { descriptorId: string } }>("/api/control/descriptors", {
        name: "route-authored acceptance",
        selectors: [{ path: "acceptance", expected: { type: "boolean", value: true } }],
      });
      const definition = await mutate<{ value: { metricId: string } }>("/api/control/definitions", {
        name: "route-authored amount",
        enabled: true,
        descriptorIds: [descriptor.value.descriptorId],
        valueExpression: "payload.amount",
        filterExpression: null,
        valueType: "numeric",
        granularitySeconds: 30,
        labels: [{ name: "region", path: "payload.region" }],
        timestampSource: { kind: "field", path: "payload.timestamp", encoding: "epochMillis", onFailure: "rejectOutput" },
      });
      const key = await mutate<{ value: { apiKey: string } }>("/api/control/ingestion-keys", {
        name: "route-authored producer",
      });

      const ingestDeadline = Date.now() + 90_000;
      let response: Response | undefined;
      while (Date.now() < ingestDeadline) {
        try {
          response = await fetch("http://127.0.0.1:18080/ingest", {
            method: "POST",
            headers: {
              authorization: `Bearer ${key.value.apiKey}`,
              "content-type": "application/json",
            },
            body: `{"acceptance":true,"payload":{"amount":49.5,"region":"us","timestamp":1800000000000}}`,
          });
          if (response.status !== 401) break;
        } catch {
          // The engine is still compiling or the authored snapshot has not landed.
        }
        await Bun.sleep(250);
      }
      if (!response || !response.ok) {
        const webError = await new Response(web.stderr).text();
        const engineError = await new Response(engine.stderr).text();
        throw new Error(
          `acceptance ingest failed (${response?.status ?? "no response"})\nweb: ${webError}\nengine: ${engineError}`,
        );
      }

      const sum = await clickhouse(
        `SELECT sumMerge(num_sum) FROM metrics WHERE metric_id = '${definition.value.metricId}' FORMAT TabSeparatedRaw`,
        clickhouseDatabase,
      );
      expect(Number(sum.trim())).toBe(49.5);
    } finally {
      web.kill();
      engine.kill();
      await Promise.all([web.exited, engine.exited]);
      await clickhouse(`DROP DATABASE IF EXISTS ${clickhouseDatabase}`);
    }
  }, 210_000);

  test("aggregate definition saves keep associations atomic and classify granularity", async () => {
    const [descriptor] = await database.select({ id: descriptors.id }).from(descriptors)
      .where(eq(descriptors.enabled, true)).limit(1);
    if (!descriptor) throw new Error("active descriptor fixture is missing");
    const before = (await database.select().from(snapshotState))[0]!.snapshotVersion;
    const validator = () => {};
    const created = await createDefinitionAggregateUsing(database, {
      name: "aggregate lifecycle",
      enabled: true,
      descriptorIds: [descriptor.id],
      valueExpression: "payload.total",
      valueType: "numeric",
      granularitySeconds: 30,
      labels: [],
      timestampSource: { kind: "wallClock" },
    }, validator);
    expect(BigInt(created.snapshotVersion)).toBe(before + BigInt(1));

    const coarsened = await editDefinitionAggregateUsing(database, created.value.definitionId, 1, {
      name: "aggregate lifecycle",
      enabled: true,
      descriptorIds: [descriptor.id],
      valueExpression: "payload.total",
      valueType: "numeric",
      granularitySeconds: 60,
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
      name: "aggregate lifecycle",
      enabled: true,
      descriptorIds: [descriptor.id],
      valueExpression: "payload.total",
      valueType: "numeric",
      granularitySeconds: 5,
      labels: [],
      timestampSource: { kind: "wallClock" },
    }, validator);
    expect(refined.value.breaking).toBeTrue();
    expect(refined.value.metricId).not.toBe(created.value.metricId);
    expect(refined.value.version).toBe(2);

    const relabeled = await editDefinitionAggregateUsing(database, created.value.definitionId, refined.value.revision, {
      name: "aggregate lifecycle", enabled: true, descriptorIds: [descriptor.id], valueExpression: "payload.total",
      valueType: "numeric", granularitySeconds: 5, labels: [{ name: "region", path: "payload.region" }], timestampSource: { kind: "wallClock" },
    }, validator);
    expect(relabeled.value.breaking).toBeTrue();
    expect(relabeled.value.metricId).not.toBe(refined.value.metricId);

    const retimestamped = await editDefinitionAggregateUsing(database, created.value.definitionId, relabeled.value.revision, {
      name: "aggregate lifecycle", enabled: true, descriptorIds: [descriptor.id], valueExpression: "payload.total",
      valueType: "numeric", granularitySeconds: 5, labels: [{ name: "region", path: "payload.region" }],
      timestampSource: { kind: "field", path: "payload.at", encoding: "epochSeconds", onFailure: "rejectOutput" },
    }, validator);
    expect(retimestamped.value.breaking).toBeTrue();
    expect(retimestamped.value.metricId).not.toBe(relabeled.value.metricId);

    const retyped = await editDefinitionAggregateUsing(database, created.value.definitionId, retimestamped.value.revision, {
      name: "aggregate lifecycle", enabled: true, descriptorIds: [descriptor.id], valueExpression: "payload.region",
      valueType: "string", granularitySeconds: 5, labels: [{ name: "region", path: "payload.region" }],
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
      name: "invalid scheduled draft",
      enabled: true,
      descriptorIds: [],
      valueExpression: "payload.total",
      valueType: "numeric",
      granularitySeconds: 30,
      labels: [],
      timestampSource: { kind: "wallClock" },
    }, validator)).rejects.toThrow("active descriptor");
    expect((await database.select().from(snapshotState))[0]!.snapshotVersion).toBe(versionBeforeFailedDraft);

    await expect(createDefinitionAggregateUsing(database, {
      name: "invalid Zen draft", enabled: false, descriptorIds: [], valueExpression: "payload.",
      valueType: "numeric", granularitySeconds: 30, labels: [], timestampSource: { kind: "wallClock" },
    }, assertValidZenExpressions)).rejects.toThrow("Request validation failed");
    expect((await database.select().from(snapshotState))[0]!.snapshotVersion).toBe(versionBeforeFailedDraft);
  });

  test("scheduling mutations preserve an active descriptor under direct and concurrent changes", async () => {
    const onlyDescriptor = await createDescriptorUsing(database, {
      name: "scheduling invariant direct",
      selectors: [{ path: "kind", expected: { type: "string", value: "direct" } }],
    });
    const directDefinition = await createDefinitionAggregateUsing(database, {
      name: "direct invariant",
      enabled: true,
      descriptorIds: [onlyDescriptor.value.descriptorId],
      valueExpression: "payload.value",
      valueType: "numeric",
      granularitySeconds: 30,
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
      name: "scheduling invariant race",
      selectors: [{ path: "kind", expected: { type: "string", value: "race" } }],
    });
    const raceDefinition = await createDefinitionAggregateUsing(database, {
      name: "race invariant",
      enabled: false,
      descriptorIds: [raceDescriptor.value.descriptorId],
      valueExpression: "payload.value",
      valueType: "numeric",
      granularitySeconds: 30,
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
});
