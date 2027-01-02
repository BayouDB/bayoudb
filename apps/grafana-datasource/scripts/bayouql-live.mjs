/** Optional browser leg of alerting-live.mjs. Returns the persisted Code-authored target for scheduled evaluation. */
import { chromium, expect } from "../../web/node_modules/@playwright/test/index.mjs";
import { queryProxyPath } from "../src/contract.ts";
import { MAX_BAYOUQL_LENGTH } from "../src/dsl/index.ts";

async function checkResult(request, http, kind, values) {
  const body = request.postDataJSON();
  if (http) expect(body.source.aggregation.kind).toBe(kind);
  else expect(body.metric.aggregation.scalar).toBe(kind.toUpperCase());
  const response = await request.response();
  expect(response?.ok()).toBe(true);
  const result = await response.json();
  const points = http ? result.series.flatMap(series => series.points) : result.flatMap(event => event.chunk?.points ?? []);
  expect(points.map(point => point.value).sort((a, b) => a - b)).toEqual(values);
}

export async function checkBayouQL({ api, origin, target, httpUid }) {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${origin}/login`);
    const loggedIn = await page.evaluate(async () => (await fetch("/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ user: "admin", password: "alerting-acceptance-password" }),
    })).ok);
    expect(loggedIn).toBe(true);
    const button = name => page.getByRole("button", { name, exact: true });
    const editor = page.getByRole("textbox", { name: "BayouQL", exact: true });
    let saved;
    for (const uid of [httpUid, target.datasource.uid]) {
      const datasource = { ...target.datasource, uid };
      const dashboard = { uid, title: uid, schemaVersion: 42, time: { from: "now-10m", to: "now" }, panels: [
        { id: 1, title: "BayouQL", type: "stat", datasource, gridPos: { h: 8, w: 12, x: 0, y: 0 },
          targets: [{ ...target, datasource, aggregations: [{ kind: "sum", groupBy: ["region"] }] }] },
      ] };
      const { url } = await api("/api/dashboards/db", { dashboard });
      const http = uid === httpUid;
      const path = http ? queryProxyPath(uid) : `/api/datasources/uid/${uid}/resources/query`;
      const posts = [];
      const recordQuery = request => {
        if (request.method() === "POST" && new URL(request.url()).pathname === path) posts.push(request);
      };
      page.on("request", recordQuery);
      await page.goto(`${origin}${url}?editPanel=1`);
      await expect.poll(() => posts.length).toBeGreaterThan(0);
      await checkResult(posts[0], http, "sum", [15, 60]);
      await button("Code").click();
      await expect(editor).toContainText("sum()");
      // Let Grafana render the initial panel query before counting draft executions.
      await expect(page.getByText("60", { exact: true })).toBeVisible();
      const initialCount = posts.length;
      const before = await editor.innerText();
      const replaceText = async text => {
        await editor.press("ControlOrMeta+a");
        await page.keyboard.insertText(text);
      };
      const oversized = Array.from({ length: 4000 }, (_, i) => `$variable${i}`).join(" ");
      await replaceText(oversized);
      await expect(page.getByText(`Line 1: Query holds at most ${MAX_BAYOUQL_LENGTH} characters`)).toBeVisible();
      await replaceText(before.replace("sum()", "invalid()"));
      await expect(page.getByText(/^Line \d+: Expected .*count/)).toBeVisible();
      await button("Apply & Run").click();
      await expect(button("Apply & Run")).toBeEnabled();
      await expect(page.getByText(/Unapplied changes/)).toBeVisible();
      expect(posts).toHaveLength(initialCount);
      const validDraft = page.getByRole("status").filter({ hasText: "BayouQL draft is valid." });
      await expect(validDraft).toHaveCount(0);
      await replaceText(before.replace("sum()", "last()"));
      // Wait for the actual lint result; metadata may be cached or slow.
      await expect(validDraft).toBeVisible();
      expect(posts).toHaveLength(initialCount);
      await button("Apply & Run").click();
      await expect.poll(() => posts.length).toBeGreaterThan(initialCount);
      // Check the first POST, not just a later matching response: a stale sum run is a failure.
      await checkResult(posts[initialCount], http, "last", [5, 20]);
      page.off("request", recordQuery);
      await button("Builder").click();
      await button("Code").click();
      await expect(editor).toContainText("last()");
      await page.keyboard.press("ControlOrMeta+s");
      await page.getByRole("dialog").getByRole("button", { name: "Save", exact: true }).click();
      await expect.poll(async () => {
        const response = await api(`/api/dashboards/uid/${uid}`, undefined, "GET");
        saved = response.dashboard.panels[0].targets[0];
        return saved.aggregations[0].kind;
      }).toBe("last");
      expect(saved).toMatchObject({ definitionId: target.definitionId, namespaceId: target.namespaceId, aggregations: target.aggregations });
      await page.goto(`${origin}${url}?editPanel=1`);
      await button("Code").click();
      await expect(editor).toContainText("last()");
      expect(errors).toEqual([]);
    }
    return saved;
  } finally {
    await browser.close();
  }
}
