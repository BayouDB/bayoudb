import { hostname } from "node:os";
import { expect, test } from "@playwright/test";
import { FullStackFixture, PHASE4_ADMIN } from "../full-stack-fixture";

test.use({ launchOptions: { args: [`--host-resolver-rules=MAP ${hostname()} 127.0.0.1`] } });

test("demo accepts same-host sign-in on the machine hostname and loopback and still rejects cross-origin POSTs", async ({ page }) => {
  const oldHost = process.env.BAYOU_DEMO_HOST;
  process.env.BAYOU_DEMO_HOST = "192.0.2.10";
  const original = process.env.BAYOU_DEMO_MODE;
  process.env.BAYOU_DEMO_MODE = "1";
  let fixture: FullStackFixture | undefined;
  try {
    fixture = await FullStackFixture.start({ configureStorage: false, publicHost: process.env.BAYOU_DEMO_HOST });
    const alias = fixture.controlOrigin.replace("127.0.0.1", hostname().toLowerCase());
    const denied = await page.request.post(fixture.controlOrigin + "/api/auth/login", {
      headers: { origin: alias }, data: {},
    });
    expect(denied.status()).toBe(403);
    await page.goto(alias + "/signup");
    await page.getByRole("link", { name: "Sign in" }).click();
    await expect(page).toHaveURL(alias + "/login");
    await page.goto(alias + "/login?email=" + PHASE4_ADMIN.username);
    await expect(page).toHaveURL(alias + "/login?email=" + PHASE4_ADMIN.username);
    await expect(page.getByLabel("Email or administrator username")).toHaveValue(PHASE4_ADMIN.username);
    await page.getByLabel("Password", { exact: true }).fill(PHASE4_ADMIN.password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL(alias + "/");
    await page.reload();
    await expect(page).toHaveURL(alias + "/");
    const noJS = await page.context().browser()!.newPage({ javaScriptEnabled: false });
    const loopback = fixture.controlOrigin.replace("127.0.0.1", "localhost");
    await noJS.goto(loopback + "/login?email=" + PHASE4_ADMIN.username);
    await expect(noJS.locator("button[type=submit]")).toBeDisabled();
    await expect(noJS.locator("form")).toHaveAttribute("method", "post");
    await noJS.close();
  } finally {
    if (oldHost === undefined) delete process.env.BAYOU_DEMO_HOST;
    else process.env.BAYOU_DEMO_HOST = oldHost;
    if (original === undefined) delete process.env.BAYOU_DEMO_MODE;
    else process.env.BAYOU_DEMO_MODE = original;
    await fixture?.stop();
  }
});
