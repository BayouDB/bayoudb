import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { randomBytes } from "node:crypto";
import { readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";

import postgres, { type Sql } from "postgres";

const root = path.resolve(process.cwd(), "../..");
const webRoot = path.join(root, "apps/web");
const sharedEventJson = '{"acceptance":true,"eventName":"foo","appName":"foo","data":[{"value":5,"region":"A"},{"value":12,"region":"B"}],"payload":{"amount":49.5,"region":"us","timestamp":1800000000000}}';
const authSecret = "acceptance-auth-secret-at-least-32-bytes";

export const PHASE4_EVENT_JSON = sharedEventJson;
export const PHASE4_ADMIN = { username: "acceptance-admin", password: "acceptance-password" } as const;

type ProcessRecord = { process: ChildProcess; logs: string[] };
type MetricRecordRow = {
  bucket: string;
  labels: Record<string, string>;
  labelHash: string;
  value: number;
};

export type MetricRecord = {
  definitionId: string;
  metricId: string;
  rows: MetricRecordRow[];
};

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
  private readonly nextDistDir: string;
  private admin?: Sql;
  private sql?: Sql;
  private web?: ProcessRecord;
  private engine?: ProcessRecord;
  private processEnvironment?: NodeJS.ProcessEnv;
  private fakeWorkerOutput = "";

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
    this.nextDistDir = `.next-test-${token}`;
  }

  static async start(): Promise<FullStackFixture> {
    const [controlPort, enginePort] = await Promise.all([ephemeralPort(), ephemeralPort()]);
    const fixture = new FullStackFixture(safeRunToken(), controlPort, enginePort);
    try {
      await fixture.initializeDatabases();
      fixture.configureProcessEnvironment();
      await fixture.bootstrapAuth();
      fixture.startProcesses();
      await fixture.waitForWeb();
      return fixture;
    } catch (error) {
      await fixture.stop();
      throw error;
    }
  }

  /**
   * The isolated Postgres database this fixture's processes are pointed at. A
   * case that needs to assert a server-side invariant directly — a deferred
   * constraint trigger, say — has to open its own client against this URL, not
   * the suite's outer database.
   */
  get postgresUrl(): string {
    return this.databaseUrl.toString();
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

  private configureProcessEnvironment(): void {
    this.processEnvironment = {
      ...process.env,
      DATABASE_URL: this.databaseUrl.toString(),
      BAYOU_ENGINE_SYNC_TOKEN: "live-test-sync-token",
      BAYOU_VALIDATION_INGEST_TOKEN: "live-test-validation-ingest-token",
      BAYOU_VALIDATION_INGEST_URL: `${this.engineOrigin}/ingest/validation`,
      BAYOU_ADMIN_USERNAME: PHASE4_ADMIN.username,
      BAYOU_ADMIN_PASSWORD: PHASE4_ADMIN.password,
      BAYOU_AUTH_SECRET: authSecret,
      BAYOU_PUBLIC_URL: this.controlOrigin,
      // Snapshot readiness waits on the engine's info-level replacement event.
      // Do not inherit a developer's narrower RUST_LOG and turn that proof off.
      RUST_LOG: "info,bayou::metrics=off",
      CLICKHOUSE_URL: this.clickhouseBase,
      CLICKHOUSE_DB: this.clickhouseDatabase,
      CLICKHOUSE_USER: this.clickhouseUser,
      CLICKHOUSE_PASSWORD: this.clickhousePassword,
      BAYOU_NEXT_DIST_DIR: this.nextDistDir,
    };
  }

  private async bootstrapAuth(): Promise<void> {
    if (!this.processEnvironment) throw new Error("Fixture environment is unavailable");
    const child = spawn(
      "bun",
      ["run", "auth:bootstrap"],
      { cwd: webRoot, env: this.processEnvironment, stdio: ["ignore", "pipe", "pipe"] },
    );
    const output: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => output.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => output.push(chunk));
    const exitCode = await new Promise<number | null>((resolve) => child.once("exit", resolve));
    if (exitCode !== 0) {
      throw new Error(`Auth bootstrap failed:\n${Buffer.concat(output).toString()}`);
    }
  }

  private startProcesses(): void {
    if (!this.processEnvironment) throw new Error("Fixture environment is unavailable");
    this.startWeb();
    this.startEngine();
  }

  private startWeb(): void {
    if (!this.processEnvironment) throw new Error("Fixture environment is unavailable");
    const controlPort = new URL(this.controlOrigin).port;
    this.web = startProcess(
      "node",
      ["node_modules/next/dist/bin/next", "dev", "--hostname", "127.0.0.1", "--port", controlPort],
      webRoot,
      this.processEnvironment,
    );
  }

  private startEngine(): void {
    if (!this.processEnvironment) throw new Error("Fixture environment is unavailable");
    this.engine = startProcess("cargo", ["run", "-p", "bayou-engine", "--locked"], root, {
      ...this.processEnvironment,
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
      body: JSON.stringify({ identifier: PHASE4_ADMIN.username, password: PHASE4_ADMIN.password }),
    });
    if (!response.ok) throw new Error(`Acceptance login failed (${response.status}): ${await response.text()}`);
    const cookie = response.headers.get("set-cookie")?.split(";", 1)[0];
    if (!cookie) throw new Error("Acceptance login did not set a session cookie");
    return cookie;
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

  /**
   * The namespace an authenticated caller means when it has no reason to name
   * one. `default` is whichever row carries `isDefault`, and its UUID is
   * generated by migration 0014, so every fixture discovers it here instead of
   * pinning a value that would only work on one database.
   */
  async defaultNamespaceId(cookie: string): Promise<string> {
    const response = await fetch(`${this.controlOrigin}/api/control/namespaces`, { headers: { cookie } });
    if (!response.ok) throw new Error(`Namespace discovery failed (${response.status}): ${await response.text()}`);
    const { namespaces } = await response.json() as { namespaces: Array<{ id: string; isDefault: boolean }> };
    const fallback = namespaces.find(({ isDefault }) => isDefault);
    if (!fallback) throw new Error("The control plane has no default namespace");
    return fallback.id;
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

  async restartEngine(): Promise<void> {
    await stopProcess(this.engine);
    this.startEngine();
  }

  async restartControlPlane(environment: Record<string, string>): Promise<void> {
    await stopProcess(this.web);
    this.processEnvironment = { ...this.processEnvironment, ...environment } as NodeJS.ProcessEnv;
    this.startWeb();
    await this.waitForWeb();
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

  async waitForCatalogEntries(kind: "descriptor" | "unmatched", sampleScopeId: string, expected: number): Promise<void> {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const count = Number((await this.clickhouse(
        `SELECT uniqExact(key_hash) FROM event_key_samples WHERE sample_scope_kind = '${kind}' AND sample_scope_id = '${sampleScopeId}' FORMAT TabSeparatedRaw`,
        this.clickhouseDatabase,
      )).trim());
      if (count === expected) return;
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 100);
      await promise;
    }
    throw new Error(`Expected ${expected} ${kind} catalog entries for ${sampleScopeId}`);
  }

  async waitForUnmatchedCatalogEntries(sampleScopeId: string, expected: number): Promise<void> {
    return this.waitForCatalogEntries("unmatched", sampleScopeId, expected);
  }

  async waitForCatalogPayload(kind: "descriptor" | "unmatched", sampleScopeId: string, expectedPayload: string): Promise<void> {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const text = await this.clickhouse(
        `SELECT argMax(payload, sampled_at) AS payload FROM event_key_samples WHERE sample_scope_kind = '${kind}' AND sample_scope_id = '${sampleScopeId}' GROUP BY key_hash FORMAT JSONEachRow`,
        this.clickhouseDatabase,
      );
      const payloads = text.trim()
        ? text.trimEnd().split("\n").map((row) => {
          const value: unknown = JSON.parse(row);
          if (!value || typeof value !== "object" || !("payload" in value) || typeof value.payload !== "string") {
            throw new Error(`Unexpected catalog payload row: ${row}`);
          }
          return value.payload;
        })
        : [];
      if (payloads.includes(expectedPayload)) return;
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 100);
      await promise;
    }
    throw new Error(`Expected ${kind} catalog payload for ${sampleScopeId}`);
  }

  async currentSnapshotVersion(): Promise<string> {
    if (!this.sql) throw new Error("Postgres fixture is unavailable");
    const [row] = await this.sql<{ snapshot_version: string }[]>`SELECT snapshot_version::text FROM snapshot_state WHERE singleton = true`;
    if (!row) throw new Error("Snapshot singleton is missing");
    return row.snapshot_version;
  }

  async unmatchedScopeId(): Promise<string> {
    if (!this.sql) throw new Error("Postgres fixture is unavailable");
    const [row] = await this.sql<{ sample_scope_id: string }[]>`SELECT sample_scope_id::text FROM unmatched_sampling_config WHERE singleton = true`;
    if (!row) throw new Error("Unmatched sampling singleton is missing");
    return row.sample_scope_id;
  }

  async expireRecommendationLease(): Promise<void> {
    if (!this.sql) throw new Error("Postgres fixture is unavailable");
    await this.sql`UPDATE recommendation_jobs SET status = 'running', lease_owner = 'crashed-worker', lease_expires_at = now() - interval '1 second' WHERE status = 'queued'`;
  }

  async makeRecommendationRetriesAvailable(): Promise<void> {
    if (!this.sql) throw new Error("Postgres fixture is unavailable");
    await this.sql`UPDATE recommendation_jobs SET available_at = now() - interval '1 second' WHERE status = 'queued'`;
  }

  fakeRecommendationWorkerOutput(): string { return this.fakeWorkerOutput; }

  async recommendationDiagnostics(): Promise<unknown[]> {
    if (!this.sql) throw new Error("Postgres fixture is unavailable");
    return [...await this.sql`SELECT 'setting' AS kind, scope_key AS key, enabled::text AS value FROM ai_recommendation_settings UNION ALL SELECT 'job', trigger_key, concat(status::text, ':', attempts::text, ':', coalesce(last_error_kind, '')) FROM recommendation_jobs ORDER BY kind, key`];
  }

  async descriptorRecord(name: string): Promise<{ id: string; selectors: unknown }> {
    if (!this.sql) throw new Error("Postgres fixture is unavailable");
    const [row] = await this.sql<{ id: string; selectors: unknown }[]>`SELECT id::text, selectors FROM descriptors WHERE name = ${name}`;
    if (!row) throw new Error(`Descriptor ${name} is missing`);
    return row;
  }

  async metricRecord(name: string): Promise<MetricRecord> {
    if (!this.sql) throw new Error("Postgres fixture is unavailable");
    const [definition] = await this.sql<{ definition_id: string; metric_id: string }[]>`
      SELECT
        metric_definitions.id::text AS definition_id,
        metric_definition_versions.id::text AS metric_id
      FROM metric_definitions
      JOIN metric_definition_versions
        ON metric_definition_versions.definition_id = metric_definitions.id
       AND metric_definition_versions.is_current = true
      WHERE metric_definitions.name = ${name}
        AND metric_definitions.deleted_at IS NULL
    `;
    if (!definition) throw new Error(`Metric ${name} is missing`);

    const text = await this.clickhouse(
      `SELECT
        formatDateTime(bucket_ts, '%FT%TZ', 'UTC') AS bucket,
        toString(label_hash) AS label_hash,
        labels,
        sumMerge(num_sum) AS value
      FROM metrics
      WHERE metric_id = '${definition.metric_id}'
      GROUP BY bucket_ts, label_hash, labels
      ORDER BY bucket_ts, label_hash
      FORMAT JSONEachRow`,
      this.clickhouseDatabase,
    );
    const rows = text.trim()
      ? text.trimEnd().split("\n").map((line) => {
        const row = JSON.parse(line) as {
          bucket: string;
          labels: Record<string, string>;
          label_hash: string;
          value: number | string;
        };
        return {
          bucket: row.bucket,
          labels: row.labels,
          labelHash: row.label_hash,
          value: Number(row.value),
        };
      })
      : [];
    return { definitionId: definition.definition_id, metricId: definition.metric_id, rows };
  }

  async recommendationEvidence(name: string): Promise<string[]> {
    if (!this.sql) throw new Error("Postgres fixture is unavailable");
    const [row] = await this.sql<{ evidence_sample_ids: string[] }[]>`SELECT evidence_sample_ids FROM suggestions WHERE proposal->>'name' = ${name}`;
    return row?.evidence_sample_ids ?? [];
  }

  async catalogSampleIds(kind: "descriptor" | "unmatched", scopeId: string, nonExpired = false): Promise<string[]> {
    const text = await this.clickhouse(`SELECT sample_id
      FROM (
        SELECT
          toString(argMax(sample_id, sampled_at)) AS sample_id,
          argMax(expires_at, sampled_at) AS expires_at
        FROM event_key_samples
        WHERE sample_scope_kind = '${kind}' AND sample_scope_id = '${scopeId}'
        GROUP BY key_hash
      )
      ${nonExpired ? "WHERE expires_at > now64(3)" : ""}
      ORDER BY sample_id
      FORMAT TabSeparatedRaw`, this.clickhouseDatabase);
    return text.trim() ? text.trimEnd().split("\n") : [];
  }

  async definitionDescriptorIds(name: string): Promise<string[]> {
    if (!this.sql) throw new Error("Postgres fixture is unavailable");
    const rows = await this.sql<{ descriptor_id: string }[]>`SELECT mdd.descriptor_id::text
      FROM metric_definitions md
      JOIN metric_definition_descriptors mdd ON mdd.definition_id = md.id
      WHERE md.name = ${name}
      ORDER BY mdd.descriptor_id`;
    return rows.map(({ descriptor_id }) => descriptor_id);
  }

  async recommendationCounts(): Promise<{ suggestions: number; dismissed: number; accepted: number; shapeDriftJobs: number }> {
    if (!this.sql) throw new Error("Postgres fixture is unavailable");
    const [row] = await this.sql<{ suggestions: string; dismissed: string; accepted: string; shape_drift_jobs: string }[]>`
      SELECT
        (SELECT count(*) FROM suggestions)::text AS suggestions,
        (SELECT count(*) FROM suggestions WHERE status = 'dismissed')::text AS dismissed,
        (SELECT count(*) FROM suggestions WHERE status = 'accepted')::text AS accepted,
        (SELECT count(*) FROM recommendation_jobs WHERE trigger = 'shape_drift')::text AS shape_drift_jobs`;
    return { suggestions: Number(row!.suggestions), dismissed: Number(row!.dismissed), accepted: Number(row!.accepted), shapeDriftJobs: Number(row!.shape_drift_jobs) };
  }

  async runFakeRecommendationWorker(proposals: unknown[], options: { fail?: boolean; schedule?: boolean; maxJobs?: number; now?: string } = {}): Promise<{ worked: number; calls: number }> {
    if (!this.processEnvironment) throw new Error("Fixture environment is unavailable");
    const secret = "deployment-secret-must-not-reach-provider";
    const record = startProcess("node", ["--conditions", "react-server", "--import", "tsx", "./integration/fake-recommendation-worker.ts"], webRoot, {
      ...this.processEnvironment,
      OPENROUTER_API_KEY: secret,
      BAYOU_FAKE_FORBIDDEN_SECRET: secret,
      BAYOU_FAKE_PROPOSALS_BASE64: Buffer.from(JSON.stringify(proposals)).toString("base64"),
      BAYOU_FAKE_PROVIDER_FAIL: String(options.fail ?? false),
      BAYOU_FAKE_SCHEDULE: String(options.schedule ?? false),
      BAYOU_FAKE_MAX_JOBS: String(options.maxJobs ?? 1),
      ...(options.now ? { BAYOU_FAKE_NOW: options.now } : {}),
    });
    const exitCode = await Promise.race([
      new Promise<number>((resolve) => record.process.once("exit", (code) => resolve(code ?? 1))),
      new Promise<number>((resolve) => setTimeout(() => { record.process.kill("SIGKILL"); resolve(124); }, 60_000)),
    ]);
    const output = record.logs.join("");
    this.fakeWorkerOutput = output;
    if (exitCode !== 0) throw new Error(`Fake recommendation worker failed (${exitCode}):\n${output}`);
    const line = output.trimEnd().split("\n").findLast((item) => item.startsWith("{"));
    if (!line) throw new Error(`Fake recommendation worker returned no result:\n${output}`);
    return JSON.parse(line) as { worked: number; calls: number };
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
    await rm(path.join(webRoot, this.nextDistDir), { force: true, recursive: true });
    if (this.sql) await this.sql.end();
    try { await this.clickhouse(`DROP DATABASE IF EXISTS ${this.clickhouseDatabase}`); } catch { /* preserve the original failure */ }
    if (this.admin) {
      try { await this.admin.unsafe(`DROP DATABASE IF EXISTS "${this.databaseName}" WITH (FORCE)`); } finally { await this.admin.end(); }
    }
  }
}
