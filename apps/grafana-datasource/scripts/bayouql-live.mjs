/** Optional browser leg of alerting-live.mjs. Returns the persisted Code-authored target for scheduled evaluation. */
import { chromium, expect } from "../../web/node_modules/@playwright/test/index.mjs";

export async function checkBayouQL({ api, origin, target, httpUid }) {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const login = await page.request.post(`${origin}/login`, { data: { user: "admin", password: "alerting-acceptance-password" } });
    expect(login.ok()).toBe(true);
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
      const path = uid === httpUid ? "/bayou/api/query/v1" : "/resources/query";
      const result = () => page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname.endsWith(path));
      const [initial] = await Promise.all([result(), page.goto(`${origin}${url}?editPanel=1`)]);
      expect(initial.ok()).toBe(true);
      await button("Code").click();
      await expect(editor).toContainText("sum()");
      const before = await editor.innerText();
      const replaceText = async text => {
        await editor.press("Control+a");
        await page.keyboard.insertText(text);
      };
      await replaceText(before.replace("sum()", "invalid()"));
      await expect(page.getByText(/^Line \d+: Expected .*count/)).toBeVisible();
      await button("Apply & Run").click();
      await expect(page.getByText(/Unapplied changes/)).toBeVisible();
      await replaceText(before.replace("sum()", "last()"));
      const [applied] = await Promise.all([result(), button("Apply & Run").click()]);
      expect(applied.ok()).toBe(true);
      await button("Builder").click();
      await button("Code").click();
      await expect(editor).toContainText("last()");
      await page.keyboard.press("Control+s");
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
