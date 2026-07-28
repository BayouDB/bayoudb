import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import * as schema from "../lib/db/schema";
import {
  assignDefinitionDescriptorUsing,
  createDescriptorUsing,
  editDescriptorUsing,
  setDescriptorEnabledUsing,
} from "../lib/db/descriptors";
import { addIngestionApiKeyUsing } from "../lib/db/ingestion-api-keys";
import {
  createMetricDefinitionUsing,
  editMetricDefinitionBreakingUsing,
  editMetricDefinitionNonBreakingUsing,
} from "../lib/db/metric-definitions";
import {
  descriptors,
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
let currentMetricId = "";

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
    currentMetricId = breaking.value.metricId;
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
    expect((await setDescriptorEnabledUsing(database, created.value.descriptorId, false)).snapshotVersion).toBe("9");
    expect((await setDescriptorEnabledUsing(database, created.value.descriptorId, true)).snapshotVersion).toBe("10");

    await expect(
      assignDefinitionDescriptorUsing(database, definition.id, created.value.descriptorId),
    ).rejects.toThrow();

    const second = await createDescriptorUsing(database, {
      name: "nullable source",
      selectors: [{ path: "source", expected: { type: "null" } }],
    });
    expect(second.snapshotVersion).toBe("11");
    expect((await assignDefinitionDescriptorUsing(
      database,
      definition.id,
      second.value.descriptorId,
    )).snapshotVersion).toBe("12");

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

  test("definition mutation propagates through Next.js and indexed engine polling into ClickHouse", async () => {
    const key = await addIngestionApiKeyUsing(database, "acceptance producer", () =>
      Uint8Array.from({ length: 32 }, (_, index) => index),
    );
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
      let response: Response | undefined;
      while (Date.now() < deadline) {
        try {
          response = await fetch("http://127.0.0.1:18080/ingest", {
            method: "POST",
            headers: {
              authorization: `Bearer ${key.value.apiKey}`,
              "content-type": "application/json",
            },
            body: `{"eventName":"checkout","payload":{"orderId":9007199254740993,"total":49.5,"region":"us","timestamp":1800000000000}}`,
          });
          if (response.status !== 401) break;
        } catch {
          // Processes are still compiling or the first snapshot has not landed.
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
        `SELECT sumMerge(num_sum) FROM metrics WHERE metric_id = '${currentMetricId}' FORMAT TabSeparatedRaw`,
        clickhouseDatabase,
      );
      expect(Number(sum.trim())).toBe(49.5);
    } finally {
      web.kill();
      engine.kill();
      await Promise.all([web.exited, engine.exited]);
      await clickhouse(`DROP DATABASE IF EXISTS ${clickhouseDatabase}`);
    }
  }, 120_000);
});
