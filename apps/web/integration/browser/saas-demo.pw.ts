import { expect, test, type Page } from "@playwright/test";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { FullStackFixture, PHASE4_ADMIN } from "../full-stack-fixture";

type Customer = { organizationId: string; namespaceId: string; definitionId: string; queryKey: string };
type DemoState = {
  customers: Record<string, Customer>;
  users: Record<string, { email: string; password: string }>;
};

test("SaaS demo seeds reusable customer accounts, isolated data, and read-only switching", async ({ browser }, testInfo) => {
  const fixture = await FullStackFixture.start();
  const sandbox = await mkdtemp(path.join(tmpdir(), "bayou-saas-demo-"));
  let traffic: ChildProcess | undefined;
  try {
    await mkdir(path.join(sandbox, "scripts"));
    for (const file of ["demo.mjs", "demo-saas.mjs"])
      await copyFile(path.resolve("../../scripts", file), path.join(sandbox, "scripts", file));
    const env = {
      ...process.env,
      BAYOU_DEMO_MODE: "1",
      BAYOU_CONTROL_PLANE_URL: fixture.controlOrigin,
      BAYOU_PUBLIC_URL: fixture.controlOrigin,
      BAYOU_ENGINE_ADDR: new URL(fixture.engineOrigin).host,
      BAYOU_ADMIN_USERNAME: PHASE4_ADMIN.username,
      BAYOU_ADMIN_PASSWORD: PHASE4_ADMIN.password,
    };
    const run = (command: string) => promisify(execFile)("node", ["scripts/demo-saas.mjs", command], { cwd: sandbox, env, timeout: 120_000 });
    const first = await run("seed");
    expect(first.stdout).toContain("Acme Analytics: 1452 events");
    expect(first.stdout).toContain("Northstar Commerce: 1452 events");
    const statePath = path.join(sandbox, ".demo/saas-state.json");
    const state: DemoState = JSON.parse(await readFile(statePath, "utf8"));
    expect((await stat(statePath)).mode & 0o777).toBe(0o600);
    await run("seed");
    expect(JSON.parse(await readFile(statePath, "utf8"))).toEqual(state);
    const accounts = await run("accounts");
    expect(accounts.stdout).toContain("/login?email=owner%40acme.demo.bayoudb.test");
    expect(accounts.stdout).toContain("Read-only analyst");

    const acme = state.customers["demo-acme"];
    const northstar = state.customers["demo-northstar"];
    const query = (key: string, customer: Customer, kind = "avg") => fetch(`${fixture.controlOrigin}/api/query/v1`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({
        namespaceId: customer.namespaceId,
        source: { kind: "metric", definitionId: customer.definitionId, version: { mode: "current" }, aggregation: { kind } },
        from: new Date(Date.now() - 7_200_000).toISOString(),
        to: new Date(Date.now() + 60_000).toISOString(),
        groupBy: [], filters: [], seriesLimit: 1000, pointLimit: 50_000,
      }),
    });
    async function values(customer: Customer, kind = "avg"): Promise<number[]> {
      const response = await query(customer.queryKey, customer, kind);
      expect(response.status).toBe(200);
      const result = await response.json();
      return result.series.flatMap((series: { points: { value: number }[] }) => series.points.map(point => point.value));
    }
    const average = (numbers: number[]) => numbers.reduce((sum, value) => sum + value, 0) / numbers.length;
    const ratio = average(await values(northstar)) / average(await values(acme));
    expect(ratio).toBeGreaterThan(2.5);
    expect(ratio).toBeLessThan(3.5);
    expect((await query(acme.queryKey, northstar)).status).toBe(404);
    expect((await query(northstar.queryKey, acme)).status).toBe(404);
    const count = async (customer: Customer) => (await values(customer, "count")).reduce((sum, value) => sum + value, 0);
    const before = [await count(acme), await count(northstar)];
    traffic = spawn("node", ["scripts/demo-saas.mjs", "traffic"], { cwd: sandbox, env, stdio: "ignore" });
    await expect.poll(() => count(acme)).toBeGreaterThan(before[0]);
    await expect.poll(() => count(northstar)).toBeGreaterThan(before[1]);

    async function signIn(page: Page, email: string) {
      await page.goto(`${fixture.controlOrigin}/login?email=${encodeURIComponent(email)}`);
      await expect(page.getByLabel("Email or administrator username")).toHaveValue(email);
      await page.getByLabel("Password", { exact: true }).fill(state.users[email].password);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(page.getByLabel("Organization", { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Create organization", exact: true })).toHaveCount(0);
    }
    for (const [slug, name, other] of [
      ["demo-acme", "Acme Analytics", "Northstar Commerce"],
      ["demo-northstar", "Northstar Commerce", "Acme Analytics"],
    ]) {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        await signIn(page, `owner@${slug.slice(5)}.demo.bayoudb.test`);
        await expect(page.getByLabel("Organization", { exact: true })).toHaveValue(state.customers[slug].organizationId);
        await expect(page.locator("#organization option")).toHaveCount(1);
        await page.goto(`${fixture.controlOrigin}/descriptors`);
        await expect(page.getByText(`${name} login events`, { exact: true })).toBeVisible();
        await expect(page.getByText(`${other} login events`, { exact: true })).toHaveCount(0);
        await page.goto(`${fixture.controlOrigin}/keys`);
        await expect(page.getByRole("button", { name: "Create query key" })).toBeVisible();
        const forbidden = await context.request.post(`${fixture.controlOrigin}/api/control/organizations`, {
          headers: { origin: fixture.controlOrigin }, data: { name: "Forbidden", slug: "forbidden" },
        });
        expect(forbidden.status()).toBe(403);
        await page.screenshot({ path: testInfo.outputPath(`${slug}-keys.png`), fullPage: true });
      } finally { await context.close(); }
    }
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await signIn(page, "analyst@demo.bayoudb.test");
      await expect(page.locator("#organization option")).toHaveCount(2);
      for (const [customer, name, other] of [
        [acme, "Acme Analytics", "Northstar Commerce"],
        [northstar, "Northstar Commerce", "Acme Analytics"],
      ] as const) {
        const selector = page.getByLabel("Organization", { exact: true });
        if (await selector.inputValue() !== customer.organizationId) {
          await page.goto(`${fixture.controlOrigin}/descriptors`);
          await Promise.all([
            page.waitForURL(`${fixture.controlOrigin}/`),
            selector.selectOption(customer.organizationId),
          ]);
        }
        await expect(page.getByLabel("Organization", { exact: true })).toHaveValue(customer.organizationId);
        await page.goto(`${fixture.controlOrigin}/descriptors`);
        await expect(page.getByText(`${name} login events`, { exact: true })).toBeVisible();
        await expect(page.getByText(`${other} login events`, { exact: true })).toHaveCount(0);
        const forbidden = await context.request.post(`${fixture.controlOrigin}/api/control/query-keys`, {
          headers: { origin: fixture.controlOrigin }, data: { name: "Forbidden" },
        });
        expect(forbidden.status()).toBe(403);
      }
      await page.screenshot({ path: testInfo.outputPath("analyst-northstar.png"), fullPage: true });
    } finally { await context.close(); }
  } finally {
    if (traffic && traffic.exitCode === null) {
      traffic.kill("SIGTERM");
      await once(traffic, "exit");
    }
    await fixture.stop();
    await rm(sandbox, { recursive: true, force: true });
  }
});
