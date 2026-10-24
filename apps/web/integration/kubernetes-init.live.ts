import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import postgres from "postgres";

test("Kubernetes initialization resumes a partial setup and preserves the saved connection on repeat", async () => {
  const name = `bayou_kubernetes_${process.pid}_${Date.now()}`;
  const maintenance = process.env.BAYOU_TEST_POSTGRES_URL ?? "postgres://bayoudb:bayoudb_dev_password@127.0.0.1:5432/postgres";
  const database = new URL(maintenance);
  database.pathname = `/${name}`;
  const admin = postgres(maintenance, { max: 1 });
  const sql = postgres(database.toString(), { max: 1 });
  const clickhouseURL = process.env.BAYOU_TEST_CLICKHOUSE_URL ?? "http://127.0.0.1:8123";
  const username = process.env.BAYOU_TEST_CLICKHOUSE_USER ?? "bayoudb";
  const password = process.env.BAYOU_TEST_CLICKHOUSE_PASSWORD ?? "bayoudb_dev_password";
  const env = {
    ...process.env,
    NODE_ENV: "production" as const,
    DATABASE_URL: database.toString(),
    BAYOU_PUBLIC_URL: "https://console.bayou.example.com",
    BAYOU_ADMIN_USERNAME: "admin",
    BAYOU_ADMIN_PASSWORD: randomBytes(32).toString("base64url"),
    BAYOU_AUTH_SECRET: randomBytes(32).toString("base64url"),
    BAYOU_STORAGE_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    CLICKHOUSE_URL: clickhouseURL,
    CLICKHOUSE_DB: name,
    CLICKHOUSE_USER: username,
    CLICKHOUSE_PASSWORD: password,
  };
  async function ch(query: string) {
    const response = await fetch(clickhouseURL, {
      method: "POST",
      headers: { "X-ClickHouse-User": username, "X-ClickHouse-Key": password },
      body: query,
    });
    if (!response.ok) throw new Error(`ClickHouse test setup failed (${response.status})`);
    return response.text();
  }
  async function initialize(url = clickhouseURL) {
    const child = spawn("node", ["scripts/kubernetes-init.mjs"], {
      env: { ...env, CLICKHOUSE_URL: url },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 45_000);
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", resolve);
      });
      expect(output).not.toContain(env.BAYOU_ADMIN_PASSWORD);
      expect(output).not.toContain(database.toString());
      return { code, output };
    } finally { clearTimeout(timer); }
  }
  try {
    await admin.unsafe(`CREATE DATABASE "${name}"`);
    const failed = await initialize("invalid-clickhouse-url");
    expect(failed.code).toBe(1);
    expect(failed.output).toContain("Running scripts/storage-bootstrap.ts");
    expect(failed.output).not.toContain("Running scripts/storage-migrate.ts");
    const resumed = await initialize();
    expect(resumed.code).toBe(0);
    expect(resumed.output).toContain("BayouDB initialization complete");
    expect((await sql`SELECT id FROM "user" WHERE id = 'deployment-admin'`).length).toBe(1);
    const before = await sql`SELECT id, revision, schema_version, encrypted_password FROM storage_connections`;
    expect(before.length).toBe(1);
    expect(before[0]!.schema_version).toBe(5);
    expect((await ch(`EXISTS TABLE ${name}.metrics FORMAT TabSeparated`)).trim()).toBe("1");
    const repeat = await initialize();
    expect(repeat.code).toBe(0);
    const after = await sql`SELECT id, revision, schema_version, encrypted_password FROM storage_connections`;
    expect([...after]).toEqual([...before]);
  } finally {
    await sql.end();
    await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.end();
    await ch(`DROP DATABASE IF EXISTS ${name}`);
  }
}, 120_000);
