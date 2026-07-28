import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { SignJWT } from "jose";
import postgres, { type Sql } from "postgres";

const root = path.resolve(process.cwd(), "../..");
const webRoot = path.join(root, "apps/web");
const sharedEventJson = '{"acceptance":true,"payload":{"amount":49.5,"region":"us","timestamp":1800000000000}}';
const sessionSecret = "acceptance-session-secret-at-least-32-bytes";

export const PHASE4_EVENT_JSON = sharedEventJson;
export const PHASE4_ADMIN = { username: "acceptance-admin", password: "acceptance-password" } as const;

type ProcessRecord = { process: ChildProcess; logs: string[] };

function safeRunToken(): string {
  const configured = (process.env.BAYOU_TEST_RUN_ID ?? "local").toLowerCase().replace(/[^a-z0-9_]/g, "_").slice(0, 20);
  return `${configured}_${process.pid}_${randomBytes(4).toString("hex")}`;
}

async function ephemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") return reject(new Error("Could not allocate an ephemeral port"));
      server.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

function startProcess(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): ProcessRecord {
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  const logs: string[] = [];
  const capture = (chunk: Buffer) => {
    logs.push(chunk.toString());
    while (logs.join("").length > 64 * 1024) logs.shift();
  };
  child.stdout?.on("data", capture);
  child.stderr?.on("data", capture);
  return { process: child, logs };
}

async function stopProcess(record: ProcessRecord | undefined): Promise<void> {
  if (!record || record.process.exitCode !== null) return;
  record.process.kill("SIGTERM");
  await Promise.race([
    new Promise<void>((resolve) => record.process.once("exit", () => resolve())),
    new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
  ]);
  if (record.process.exitCode === null) record.process.kill("SIGKILL");
}

export class FullStackFixture {
  readonly databaseName: string;
  readonly clickhouseDatabase: string;
  readonly controlOrigin: string;
  readonly engineOrigin: string;

  private readonly maintenanceUrl: string;
  private readonly databaseUrl: URL;
  private readonly clickhouseBase: string;
  private readonly clickhouseUser: string;
  private readonly clickhousePassword: string;
  private admin?: Sql;
  private sql?: Sql;
  private web?: ProcessRecord;
  private engine?: ProcessRecord;

  private constructor(token: string, controlPort: number, enginePort: number) {
    this.databaseName = `bayou_test_p4_${token}`;
    this.clickhouseDatabase = `${this.databaseName}_ch`;
    this.controlOrigin = `http://127.0.0.1:${controlPort}`;
    this.engineOrigin = `http://127.0.0.1:${enginePort}`;
    this.maintenanceUrl = process.env.BAYOU_TEST_POSTGRES_URL ?? "postgres://bayoudb:bayoudb_dev_password@127.0.0.1:5432/postgres";
    this.databaseUrl = new URL(this.maintenanceUrl);
    this.databaseUrl.pathname = `/${this.databaseName}`;
    this.clickhouseBase = process.env.BAYOU_TEST_CLICKHOUSE_URL ?? "http://127.0.0.1:8123";
    this.clickhouseUser = process.env.BAYOU_TEST_CLICKHOUSE_USER ?? "bayoudb";
    this.clickhousePassword = process.env.BAYOU_TEST_CLICKHOUSE_PASSWORD ?? "bayoudb_dev_password";
  }

  static async start(): Promise<FullStackFixture> {
    const [controlPort, enginePort] = await Promise.all([ephemeralPort(), ephemeralPort()]);
    const fixture = new FullStackFixture(safeRunToken(), controlPort, enginePort);
    try {
      await fixture.initializeDatabases();
      fixture.startProcesses();
      await fixture.waitForWeb();
      return fixture;
    } catch (error) {
      await fixture.stop();
      throw error;
    }
  }

  private async initializeDatabases(): Promise<void> {
    this.admin = postgres(this.maintenanceUrl, { max: 1 });
    await this.admin.unsafe(`CREATE DATABASE "${this.databaseName}"`);
    this.sql = postgres(this.databaseUrl.toString(), { max: 4 });

    const postgresMigrations = path.join(root, "migrations/postgres");
    for (const file of (await readdir(postgresMigrations)).filter((name) => name.endsWith(".sql")).sort()) {
      const migration = await readFile(path.join(postgresMigrations, file), "utf8");
      for (const statement of migration.split("--> statement-breakpoint")) {
        if (statement.trim()) await this.sql.unsafe(statement);
      }
    }

    await this.clickhouse(`CREATE DATABASE ${this.clickhouseDatabase}`);
    const clickhouseMigrations = path.join(root, "migrations/clickhouse");
    for (const file of (await readdir(clickhouseMigrations)).filter((name) => name.endsWith(".sql")).sort()) {
      await this.clickhouse(await readFile(path.join(clickhouseMigrations, file), "utf8"), this.clickhouseDatabase);
    }
  }

  private startProcesses(): void {
    const common = {
      ...process.env,
      DATABASE_URL: this.databaseUrl.toString(),
      BAYOU_ENGINE_SYNC_TOKEN: "live-test-sync-token",
      BAYOU_ADMIN_USERNAME: PHASE4_ADMIN.username,
      BAYOU_ADMIN_PASSWORD: PHASE4_ADMIN.password,
      BAYOU_SESSION_SECRET: sessionSecret,
      BAYOU_PUBLIC_ORIGIN: this.controlOrigin,
      CLICKHOUSE_URL: this.clickhouseBase,
      CLICKHOUSE_DB: this.clickhouseDatabase,
      CLICKHOUSE_USER: this.clickhouseUser,
      CLICKHOUSE_PASSWORD: this.clickhousePassword,
    };
    const controlPort = new URL(this.controlOrigin).port;
    this.web = startProcess(
      "node",
      ["node_modules/next/dist/bin/next", "dev", "--hostname", "127.0.0.1", "--port", controlPort],
      webRoot,
      common,
    );
    this.engine = startProcess("cargo", ["run", "-p", "bayou-engine", "--locked"], root, {
      ...common,
      BAYOU_CONTROL_PLANE_URL: this.controlOrigin,
      BAYOU_ENGINE_ADDR: `127.0.0.1:${new URL(this.engineOrigin).port}`,
    });
  }

  private async waitForWeb(): Promise<void> {
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      if (this.web?.process.exitCode !== null) throw new Error(`Next.js exited during startup:\n${this.logs()}`);
      try {
        const response = await fetch(`${this.controlOrigin}/login`);
        if (response.ok) return;
      } catch {
        // Process is still starting.
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`Next.js did not become ready:\n${this.logs()}`);
  }

  async login(): Promise<string> {
    const response = await fetch(`${this.controlOrigin}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: this.controlOrigin },
      body: JSON.stringify(PHASE4_ADMIN),
    });
    if (!response.ok) throw new Error(`Acceptance login failed (${response.status}): ${await response.text()}`);
    const cookie = response.headers.get("set-cookie")?.split(";", 1)[0];
    if (!cookie) throw new Error("Acceptance login did not set a session cookie");
    return cookie;
  }

  async restrictedSessionCookie(capabilities: string[]): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({ capabilities })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setSubject("deployment-admin")
      .setIssuedAt(now)
      .setExpirationTime(now + 3_600)
      .sign(new TextEncoder().encode(sessionSecret));
    return `bayou_session=${token}`;
  }

  async request<T>(cookie: string, method: "POST" | "PATCH", pathname: string, body: unknown): Promise<T> {
    const response = await fetch(`${this.controlOrigin}${pathname}`, {
      method,
      headers: { "content-type": "application/json", cookie, origin: this.controlOrigin },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${pathname} failed (${response.status}): ${await response.text()}`);
    return response.json() as Promise<T>;
  }

  async mutate<T>(cookie: string, pathname: string, body: unknown): Promise<T> {
    return this.request<T>(cookie, "POST", pathname, body);
  }

  async waitForEngineSnapshot(snapshotVersion: string): Promise<void> {
    const marker = `snapshot_version=${snapshotVersion}`;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (this.engine?.process.exitCode !== null) throw new Error(`Engine exited before snapshot ${snapshotVersion}:\n${this.logs()}`);
      if (this.engine?.logs.join("").includes(marker)) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Engine did not install snapshot ${snapshotVersion}:\n${this.logs()}`);
  }

  async ingest(apiKey: string, eventJson = PHASE4_EVENT_JSON): Promise<Response> {
    const response = await fetch(`${this.engineOrigin}/ingest`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: eventJson,
    });
    if (!response.ok) throw new Error(`Acceptance ingest failed (${response.status}): ${await response.text()}\n${this.logs()}`);
    return response;
  }

  async ingestWhenReady(apiKey: string, eventJson = PHASE4_EVENT_JSON): Promise<Response> {
    const deadline = Date.now() + 90_000;
    let response: Response | undefined;
    while (Date.now() < deadline) {
      if (this.engine?.process.exitCode !== null) throw new Error(`Engine exited before ingest:\n${this.logs()}`);
      try {
        response = await fetch(`${this.engineOrigin}/ingest`, {
          method: "POST",
          headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
          body: eventJson,
        });
        if (response.status !== 401) break;
      } catch {
        // Engine is compiling or has not installed the authored snapshot yet.
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (!response?.ok) throw new Error(`Acceptance ingest failed (${response?.status ?? "no response"}): ${await response?.text()}\n${this.logs()}`);
    return response;
  }

  async clickhouse(query: string, targetDatabase?: string): Promise<string> {
    const endpoint = new URL(this.clickhouseBase);
    if (targetDatabase) endpoint.searchParams.set("database", targetDatabase);
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { authorization: `Basic ${Buffer.from(`${this.clickhouseUser}:${this.clickhousePassword}`).toString("base64")}` },
      body: query,
    });
    if (!response.ok) throw new Error(`ClickHouse ${response.status}: ${await response.text()}`);
    return response.text();
  }

  logs(): string {
    return `web:\n${this.web?.logs.join("") ?? "not started"}\nengine:\n${this.engine?.logs.join("") ?? "not started"}`;
  }

  async stop(): Promise<void> {
    await Promise.all([stopProcess(this.web), stopProcess(this.engine)]);
    if (this.sql) await this.sql.end();
    try { await this.clickhouse(`DROP DATABASE IF EXISTS ${this.clickhouseDatabase}`); } catch { /* preserve the original failure */ }
    if (this.admin) {
      try { await this.admin.unsafe(`DROP DATABASE IF EXISTS "${this.databaseName}" WITH (FORCE)`); } finally { await this.admin.end(); }
    }
  }
}
