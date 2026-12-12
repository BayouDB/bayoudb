import { expect, test } from "@playwright/test";
import postgres from "postgres";
import { FullStackFixture, PHASE4_ADMIN } from "../full-stack-fixture";
import type { ConnectionView } from "../../lib/storage/types";

test.skip(
  process.env.BAYOU_ACCEPTANCE_PHASE !== "storage",
  "Runtime storage acceptance is opt-in",
);

test("configure storage after startup, preserve secrets, and update credentials without restarting", async ({
  page,
}, testInfo) => {
  const fixture = await FullStackFixture.start({ configureStorage: false });
  const sql = postgres(fixture.postgresUrl, { max: 2 });
  try {
    const cookie = await fixture.login();
    const request = (
      path: string,
      body?: unknown,
      origin = fixture.controlOrigin,
    ) =>
      fetch(`${fixture.controlOrigin}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { cookie, origin, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const connectionPath = "/api/control/storage/connections";
    const endpoint = new URL(
      process.env.BAYOU_TEST_CLICKHOUSE_URL ?? "http://127.0.0.1:8123",
    );
    const input = {
      name: "Acceptance storage",
      host: endpoint.hostname,
      port: Number(
        endpoint.port || (endpoint.protocol === "https:" ? 443 : 80),
      ),
      secure: endpoint.protocol === "https:",
      database: fixture.clickhouseDatabase,
      username: process.env.BAYOU_TEST_CLICKHOUSE_USER ?? "bayoudb",
      password:
        process.env.BAYOU_TEST_CLICKHOUSE_PASSWORD ?? "bayoudb_dev_password",
    };
    expect(await (await request(connectionPath)).json()).toEqual({
      connection: null,
    });
    const namespaceId = await fixture.defaultNamespaceId(cookie);
    const descriptor = await fixture.mutate<{
      value: { descriptorId: string };
    }>(cookie, "/api/control/descriptors", {
      name: "Runtime setup",
      selectors: [
        { path: "setup", expected: { type: "boolean", value: true } },
      ],
      timestampSource: { kind: "wallClock" },
    });
    const definition = await fixture.mutate<{
      value: { definitionId: string };
    }>(cookie, "/api/control/definitions", {
      namespaceId,
      name: "setup_amount",
      enabled: true,
      descriptors: [{ descriptorId: descriptor.value.descriptorId }],
      valueExpression: "amount",
      valueType: "numeric",
      granularitySeconds: 60,
      rowSource: { kind: "event" },
      labels: [],
      timestampSource: { kind: "wallClock" },
    });
    const key = await fixture.mutate<{
      snapshotVersion: string;
      value: { apiKey: string };
    }>(cookie, "/api/control/ingestion-keys", { name: "Setup producer" });
    await fixture.waitForEngineSnapshot(key.snapshotVersion);
    const ingest = () =>
      fetch(`${fixture.engineOrigin}/ingest`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${key.value.apiKey}`,
          "content-type": "application/json",
        },
        body: '{"setup":true,"amount":42}',
      });
    const absent = await ingest();
    expect(absent.status).toBe(503);
    expect(await absent.text()).toContain("storage_not_configured");
    const query = () =>
      request("/api/query/v1", {
        namespaceId,
        from: new Date(Date.now() - 120_000).toISOString(),
        to: new Date(Date.now() + 120_000).toISOString(),
        bucketSeconds: 60,
        groupBy: [],
        filters: [],
        seriesLimit: 10,
        pointLimit: 100,
        excludeInProgress: false,
        source: {
          kind: "metric",
          definitionId: definition.value.definitionId,
          version: { mode: "current" },
          aggregation: { kind: "sum" },
        },
      });
    expect((await query()).status).toBe(503);

    // Testing must not initialize a database or publish a new snapshot.
    const version = await fixture.currentSnapshotVersion();
    expect((await request(`${connectionPath}/test`, input)).status).toBe(200);
    expect(
      (
        await fixture.clickhouse(
          `EXISTS DATABASE ${fixture.clickhouseDatabase}`,
        )
      ).trim(),
    ).toBe("0");
    expect(await fixture.currentSnapshotVersion()).toBe(version);
    expect(
      (await request(connectionPath, input, "https://foreign.example")).status,
    ).toBe(403);
    const failed = await request(connectionPath, {
      ...input,
      password: "wrong-private-password",
    });
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain("wrong-private-password");
    expect(await fixture.currentSnapshotVersion()).toBe(version);

    await page.goto(`${fixture.controlOrigin}/login`);
    await page
      .getByLabel("Email or administrator username")
      .fill(PHASE4_ADMIN.username);
    await page.getByLabel("Password").fill(PHASE4_ADMIN.password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByRole("link", { name: /Connect ClickHouse/ }).click();
    await page.getByLabel("Connection name").fill(input.name);
    await page.getByLabel("Host", { exact: true }).fill(input.host);
    await page.getByLabel("Database", { exact: true }).fill(input.database);
    await page.getByLabel("Username", { exact: true }).fill(input.username);
    await page.getByRole("checkbox", { name: "Use TLS (HTTPS)" }).setChecked(input.secure);
    await page.getByLabel("HTTP(S) port").fill(String(input.port));
    await page.getByLabel("Password", { exact: true }).fill(input.password);
    await page.screenshot({
      path: testInfo.outputPath("storage-setup.png"),
      fullPage: true,
    });
    await page.getByRole("button", { name: "Save and initialize" }).click();
    await expect(
      page.getByRole("status").filter({ hasText: "Connection saved" }),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: /Connect ClickHouse/ }),
    ).toHaveCount(0);
    await expect(page.getByLabel("Host", { exact: true })).toBeDisabled();
    await expect(page.getByLabel("Password", { exact: true })).toHaveCount(0);
    await page.screenshot({
      path: testInfo.outputPath("storage-configured.png"),
      fullPage: true,
    });
    const safeText = await (await request(connectionPath)).text();
    expect(safeText).not.toMatch(/encryptedPassword|password/);
    const saved = (JSON.parse(safeText) as { connection: ConnectionView })
      .connection;
    expect(saved.revision).toBe(1);
    const [row] = await sql`SELECT encrypted_password FROM storage_connections`;
    expect(row!.encrypted_password).not.toContain(input.password);
    expect(row!.encrypted_password).toMatch(/^v1:/);
    await fixture.ingestWhenReady(
      key.value.apiKey,
      '{"setup":true,"amount":42}',
    );
    const result = await query();
    expect(result.status).toBe(200);
    expect(await result.text()).toContain("42");

    const snapshot = await fetch(
      `${fixture.controlOrigin}/api/engine/snapshot`,
      { headers: { authorization: "Bearer live-test-sync-token" } },
    );
    expect(snapshot.headers.get("cache-control")).toBe("private, no-store");
    expect(await snapshot.json()).toHaveProperty(
      "storage.connectionId",
      saved.id,
    );
    // Omitted passwords are retained only at the exact saved destination.
    const { password: _password, ...retained } = input;
    void _password;
    expect(
      (await request(`${connectionPath}/test`, { ...retained, revision: 1 }))
        .status,
    ).toBe(200);
    expect(
      (
        await request(`${connectionPath}/test`, {
          ...retained,
          revision: 1,
          host: "other.example",
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await request(connectionPath, {
          ...input,
          revision: 1,
          database: "other",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(connectionPath, {
          ...input,
          revision: 1,
          password: "wrong-private-password",
        })
      ).status,
    ).toBe(503);
    expect(
      (await (await request(connectionPath)).json()).connection.revision,
    ).toBe(1);

    await page.getByRole("checkbox", { name: "Replace password" }).check();
    await page.getByLabel("Password", { exact: true }).fill(input.password);
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByRole("checkbox", { name: "Replace password" })).not.toBeChecked();
    expect(
      (await (await request(connectionPath)).json()).connection.revision,
    ).toBe(2);
    await fixture.waitForEngineSnapshot(await fixture.currentSnapshotVersion());
    expect((await ingest()).status).toBe(200);
    // Exactly one of two administrators editing revision 2 wins publication.
    const updates = await Promise.all([
      request(connectionPath, { ...retained, revision: 2, name: "A" }),
      request(connectionPath, { ...retained, revision: 2, name: "B" }),
    ]);
    expect(updates.map((response) => response.status).sort()).toEqual([
      200, 409,
    ]);
    const finalVersion = await fixture.currentSnapshotVersion();
    await fixture.bootstrapStorage();
    expect(await fixture.currentSnapshotVersion()).toBe(finalVersion);
    expect(
      (await (await request(connectionPath)).json()).connection.revision,
    ).toBe(3);
    expect(fixture.logs()).not.toContain(input.password);
  } finally {
    await sql.end();
    await fixture.stop();
  }
});
