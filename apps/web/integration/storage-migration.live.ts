import { expect, test } from "bun:test";
import { readFile, mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import postgres from "postgres";
import { FullStackFixture, PHASE4_ADMIN } from "./full-stack-fixture";
import storageSchema from "../lib/storage/schema.json";

type StoredConnection = Record<string, unknown> & { schema_version: number; revision: number };

for (const interrupted of [false, true])
  test(`existing demo storage upgrades (${interrupted ? "resume" : "fresh"}) and the real demo seed succeeds`, async () => {
    const fixture = await FullStackFixture.start();
    const sql = postgres(fixture.postgresUrl, { max: 1 });
    const sandbox = await mkdtemp(path.join(tmpdir(), "bayou-demo-upgrade-"));
    try {
      // Reproduce a persistent installation created by the previous release.
      await fixture.clickhouse(`DROP DATABASE ${fixture.clickhouseDatabase}`);
      await fixture.clickhouse(`CREATE DATABASE ${fixture.clickhouseDatabase}`);
      const oldSchema = await readFile(
        new URL("./fixtures/storage-v1.sql", import.meta.url),
        "utf8",
      );
      for (const statement of oldSchema.split(";"))
        if (statement.trim())
          await fixture.clickhouse(statement, fixture.clickhouseDatabase);
      await fixture.clickhouse(
        "INSERT INTO metrics_ingest (metric_id,bucket_ts,event_ts,granularity_s,label_hash,labels,value) VALUES ('00000000-0000-0000-0000-000000000001',now(),now(),30,1,map(),13)",
        fixture.clickhouseDatabase,
      );
      await fixture.clickhouse(
        "INSERT INTO event_key_samples (sample_scope_kind,sample_scope_id,key_hash,key_values,sampled_at,sample_id,payload,expires_at) VALUES ('descriptor','00000000-0000-0000-0000-000000000001',1,map(),now64(3),generateUUIDv4(),'{\"old\":true}',now64(3)+INTERVAL 1 DAY)",
        fixture.clickhouseDatabase,
      );
      await sql`UPDATE storage_connections SET schema_version = 1, revision = revision + 1`;
      await sql`UPDATE snapshot_state SET snapshot_version = snapshot_version + 1`;
      const [before] = await sql<StoredConnection[]>`SELECT * FROM storage_connections`;
      await fixture.bootstrapStorage(); // Existing seed-only path deliberately leaves v1 unchanged.
      const cookie = await fixture.login();
      const producer = await fixture.mutate<{ value: { apiKey: string } }>(
        cookie,
        "/api/control/ingestion-keys",
        { name: "Existing demo producer" },
      );
      await fixture.restartEngine();
      const deadline = Date.now() + 30_000;
      while (
        !fixture.logs().includes("invalid storage configuration") &&
        Date.now() < deadline
      )
        await Bun.sleep(100);
      expect(fixture.logs()).toContain("invalid storage configuration");
      expect(
        (
          await fetch(`${fixture.engineOrigin}/ingest`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${producer.value.apiKey}`,
              "content-type": "application/json",
            },
            body: "[]",
          })
        ).status,
      ).toBe(401);

      if (interrupted) {
        // Also exercise recovery after the copy committed but the migration stopped.
        await fixture.clickhouse(
          "RENAME TABLE event_key_samples TO event_key_samples_before_tenancy",
          fixture.clickhouseDatabase,
        );
        await fixture.clickhouse(
          storageSchema.objects.find(
            (object) => object.name === "event_key_samples",
          )!.sql,
          fixture.clickhouseDatabase,
        );
        await fixture.clickhouse(
          "INSERT INTO event_key_samples SELECT 'default', * FROM event_key_samples_before_tenancy",
          fixture.clickhouseDatabase,
        );
      }
      await fixture.migrateStorage();
      const [after] = await sql<StoredConnection[]>`SELECT * FROM storage_connections`;
      expect(after!.schema_version).toBe(4);
      expect(after!.revision).toBe(before!.revision + 1);
      expect({
        ...after,
        schema_version: 1,
        revision: before!.revision,
      }).toEqual(before);
      const version = await fixture.currentSnapshotVersion();
      await fixture.migrateStorage();
      expect(await fixture.currentSnapshotVersion()).toBe(version);
      expect(
        (
          await fixture.clickhouse(
            "SELECT tenant_id, sumMerge(num_sum) FROM metrics GROUP BY tenant_id FORMAT TabSeparated",
            fixture.clickhouseDatabase,
          )
        ).trim(),
      ).toBe("default\t13");
      expect(
        (
          await fixture.clickhouse(
            "SELECT tenant_id, count() FROM event_key_samples GROUP BY tenant_id FORMAT TabSeparated",
            fixture.clickhouseDatabase,
          )
        ).trim(),
      ).toBe("default\t1");
      await fixture.waitForEngineSnapshot(version);
      expect(
        (await fixture.ingestWhenReady(producer.value.apiKey, "[]")).status,
      ).toBe(200);

      // Run the actual demo script against isolated services and provisioning paths.
      const query = await fixture.mutate<{ key: string }>(
        cookie,
        "/api/control/query-keys",
        { name: "Demo Grafana" },
      );
      await mkdir(path.join(sandbox, "scripts"));
      for (const file of ["demo.mjs", "demo-game.mjs", "demo-dashboards.mjs"]) {
        await writeFile(path.join(sandbox, "scripts", file), await readFile(new URL(`../../../scripts/${file}`, import.meta.url), "utf8"));
      }
      const seed = Bun.spawn(["node", "scripts/demo.mjs", "seed"], {
        cwd: sandbox,
        env: {
          ...process.env,
          BAYOU_CONTROL_PLANE_URL: fixture.controlOrigin,
          BAYOU_PUBLIC_URL: fixture.controlOrigin,
          BAYOU_ENGINE_ADDR: new URL(fixture.engineOrigin).host,
          BAYOU_ADMIN_USERNAME: PHASE4_ADMIN.username,
          BAYOU_ADMIN_PASSWORD: PHASE4_ADMIN.password,
          BAYOU_DEMO_QUERY_KEY: query.key,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, output, errors] = await Promise.all([
        seed.exited,
        new Response(seed.stdout).text(),
        new Response(seed.stderr).text(),
      ]);
      if (code !== 0)
        throw new Error(`Demo seed failed:\n${output}\n${errors}`);
      expect(output).toContain("historical game events");
      expect(output).toContain("Query API reads back");
      expect(output).toContain("Wrote Grafana provisioning");
    } finally {
      await sql.end();
      await fixture.stop();
      await rm(sandbox, { recursive: true, force: true });
    }
  }, 240_000);

test("summary schema upgrades version 2 without rewriting stored metrics", async () => {
  const fixture = await FullStackFixture.start();
  const sql = postgres(fixture.postgresUrl, { max: 1 });
  try {
    await fixture.clickhouse("DROP VIEW mv_metrics_ingest_summary", fixture.clickhouseDatabase);
    await fixture.clickhouse("DROP VIEW mv_metrics_ingest_strings_summary", fixture.clickhouseDatabase);
    await fixture.clickhouse("DROP TABLE metric_summary", fixture.clickhouseDatabase);
    await fixture.clickhouse("DROP TABLE ingest_summary", fixture.clickhouseDatabase);
    await fixture.clickhouse("INSERT INTO metrics_ingest (tenant_id,metric_id,bucket_ts,event_ts,granularity_s,label_hash,labels,value) VALUES ('default','00000000-0000-0000-0000-000000000001',now(),now(),30,1,map(),13)", fixture.clickhouseDatabase);
    await sql`UPDATE storage_connections SET schema_version = 2`;
    const version = await fixture.currentSnapshotVersion();
    await fixture.migrateStorage();
    expect(BigInt(await fixture.currentSnapshotVersion())).toBe(BigInt(version) + BigInt(1));
    expect((await fixture.clickhouse("SELECT sumMerge(num_sum) FROM metrics FORMAT TabSeparated", fixture.clickhouseDatabase)).trim()).toBe("13");
    expect((await fixture.clickhouse("SELECT countMerge(observations) FROM metric_summary FORMAT TabSeparated", fixture.clickhouseDatabase)).trim()).toBe("0");
    const migrated = await fixture.currentSnapshotVersion();
    await fixture.migrateStorage();
    expect(await fixture.currentSnapshotVersion()).toBe(migrated);
  } finally { await sql.end(); await fixture.stop(); }
}, 120_000);

test("archive schema upgrades version 3 and preserves stored metrics", async () => {
  const fixture = await FullStackFixture.start();
  const sql = postgres(fixture.postgresUrl, { max: 1 });
  try {
    await fixture.clickhouse("DROP TABLE event_archive", fixture.clickhouseDatabase);
    await fixture.clickhouse("INSERT INTO metrics_ingest (tenant_id,metric_id,bucket_ts,event_ts,granularity_s,label_hash,labels,value) VALUES ('default','00000000-0000-0000-0000-000000000001',now(),now(),30,1,map(),13)", fixture.clickhouseDatabase);
    await sql`UPDATE storage_connections SET schema_version = 3`;
    await fixture.migrateStorage();
    const [stored] = await sql<StoredConnection[]>`SELECT * FROM storage_connections`;
    expect(stored!.schema_version).toBe(4);
    expect((await fixture.clickhouse("SELECT count() FROM event_archive FORMAT TabSeparated", fixture.clickhouseDatabase)).trim()).toBe("0");
    expect((await fixture.clickhouse("SELECT sumMerge(num_sum) FROM metrics FORMAT TabSeparated", fixture.clickhouseDatabase)).trim()).toBe("13");
    const version = await fixture.currentSnapshotVersion();
    await fixture.migrateStorage();
    expect(await fixture.currentSnapshotVersion()).toBe(version);
  } finally { await sql.end(); await fixture.stop(); }
}, 120_000);
