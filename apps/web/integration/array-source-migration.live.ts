import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import postgres from "postgres";
import { arraySourceExpression } from "../lib/ui/array-source";

test("array-source migration converts saved definitions and pinned snapshots and preserves the identity guard", async () => {
  const name = `bayou_test_array_sources_${randomUUID().replaceAll("-", "")}`;
  const maintenanceUrl = process.env.BAYOU_TEST_POSTGRES_URL ?? "postgres://bayoudb:bayoudb_dev_password@127.0.0.1:5432/postgres";
  const admin = postgres(maintenanceUrl, {max:1, onnotice:()=>{}});
  const url = new URL(maintenanceUrl);
  url.pathname = `/${name}`;
  const sql = postgres(url.toString(), {max:1, onnotice:()=>{}});
  try {
    await admin.unsafe(`CREATE DATABASE "${name}"`);
    // Only the migration's affected tables: the complete schema is exercised by postgres.live.ts.
    await sql.unsafe(`
      CREATE TABLE metric_definition_versions (
        id integer PRIMARY KEY, value_expression text DEFAULT '1', value_type text DEFAULT 'numeric',
        labels jsonb DEFAULT '[]', timestamp_source text DEFAULT 'wall_clock', timestamp_path text,
        timestamp_encoding text, granularity_seconds integer DEFAULT 30,
        row_source_kind text NOT NULL, row_source_path text
      );
      CREATE TABLE metric_backfills (snapshot jsonb NOT NULL);
      CREATE TABLE snapshot_state (singleton boolean, snapshot_version bigint);
      INSERT INTO snapshot_state VALUES (true,4);
    `);
    const previous = await readFile(new URL("../../../migrations/postgres/0018_metric_row_source.sql", import.meta.url), "utf8");
    const guard = previous.split("--> statement-breakpoint").find(statement => statement.includes("CREATE OR REPLACE FUNCTION reject_breaking_metric_version_update"));
    if (!guard) throw new Error("Old immutable-version guard not found");
    await sql.unsafe(guard);
    await sql.unsafe(`CREATE TRIGGER metric_definition_versions_breaking_update_guard
      BEFORE UPDATE ON metric_definition_versions FOR EACH ROW EXECUTE FUNCTION reject_breaking_metric_version_update()`);
    const paths = ["results", "$.payload.results", "payload.score-items", "true", "payload.0.results", 'payload.a"b'];
    for (const [id,path] of paths.entries()) await sql`INSERT INTO metric_definition_versions (id,row_source_kind,row_source_path) VALUES (${id},'array',${path})`;
    await sql`INSERT INTO metric_definition_versions (id,row_source_kind) VALUES (99,'event')`;
    const snapshot = {schemaVersion:5,snapshotVersion:"4",storage:{revision:7},tenants:[
      {tenantId:"a",definitions:paths.map((path,id)=>({definitionId:String(id),valueExpression:"item.value",rowSource:{kind:"array",path}}))},
      {tenantId:"b",definitions:[{definitionId:"event",rowSource:{kind:"event"}}]},
      {tenantId:"empty",definitions:[]},
    ]};
    await sql`INSERT INTO metric_backfills (snapshot) VALUES (${sql.json(snapshot)})`;
    const migration = await readFile(new URL("../../../migrations/postgres/0026_array_source_expressions.sql", import.meta.url), "utf8");
    await sql.begin(async tx => {
      for (const statement of migration.split("--> statement-breakpoint")) if (statement.trim()) await tx.unsafe(statement);
    });
    const saved = await sql`SELECT row_source_expression FROM metric_definition_versions ORDER BY id`;
    expect(saved.map(row=>row.row_source_expression)).toEqual([...paths.map(arraySourceExpression),null]);
    const [job] = await sql`SELECT snapshot FROM metric_backfills`;
    expect(job!.snapshot).toEqual({...snapshot,schemaVersion:6,tenants:[
      {...snapshot.tenants[0],definitions:paths.map((path,id)=>({definitionId:String(id),valueExpression:"item.value",rowSource:{kind:"array",expression:arraySourceExpression(path)}}))},
      snapshot.tenants[1],snapshot.tenants[2],
    ]});
    expect((await sql`SELECT snapshot_version FROM snapshot_state`)[0]!.snapshot_version).toBe("5");
    await expect(sql`UPDATE metric_definition_versions SET row_source_expression='filter(results, #.won)' WHERE id=0`.execute()).rejects.toMatchObject({code:"23514"});
    expect((await sql`SELECT row_source_expression FROM metric_definition_versions WHERE id=0`)[0]!.row_source_expression).toBe("results");
  } finally {
    await sql.end();
    await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.end();
  }
}, 30_000);
