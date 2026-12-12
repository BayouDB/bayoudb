import { expect, test, type Page } from "@playwright/test";
import { FullStackFixture, PHASE4_ADMIN } from "../full-stack-fixture";
import { chooseSelectOption } from "./select-helper";

test("signup, team invitations, organization switching, and platform administration form one lifecycle", async ({
  browser,
}, testInfo) => {
  const fixture = await FullStackFixture.start({ configureStorage: false });
  const ownerContext = await browser.newContext();
  const memberContext = await browser.newContext();
  const secondOwnerContext = await browser.newContext();
  const platformContext = await browser.newContext();
  const errors: string[] = [];
  try {
    async function expectNoOrganizationCreation(page: Page) {
      await expect(
        page.getByRole("button", { name: "Create organization", exact: true }),
      ).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "Choose organization" }),
      ).toHaveCount(0);
      await expect(
        page.getByRole("combobox", { name: "Organization", exact: true }),
      ).toHaveCount(0);
      const response = await page
        .context()
        .request.post(`${fixture.controlOrigin}/api/control/organizations`, {
          headers: { origin: fixture.controlOrigin },
          data: { name: "Unwanted organization" },
        });
      expect(response.status()).toBe(403);
      const organizations = await page
        .context()
        .request.get(`${fixture.controlOrigin}/api/control/organizations`);
      expect((await organizations.json()).organizations).toHaveLength(1);
    }
    const owner = await ownerContext.newPage();
    let signupRequests = 0;
    owner.on("request", (request) => {
      if (
        request.method() === "POST" &&
        request.url().endsWith("/api/auth/signup")
      )
        signupRequests++;
    });
    owner.on("pageerror", (error) => errors.push(error.message));
    await owner.setViewportSize({ width: 390, height: 844 });
    await owner.goto(`${fixture.controlOrigin}/login`);
    await owner.getByRole("link", { name: "Create an organization" }).click();
    await owner.getByLabel("Your name").fill("Acme Owner");
    await owner.getByLabel("Email", { exact: true }).fill("owner@acme.test");
    await owner
      .getByLabel("Password", { exact: true })
      .fill("owner-password-123");
    await owner.getByLabel("Organization name").fill("Acme Analytics");
    await expect(owner.getByLabel("Organization slug")).toHaveCount(0);
    await owner
      .getByLabel("Confirm password", { exact: true })
      .fill("different-password");
    await owner
      .getByRole("button", { name: "Create organization", exact: true })
      .click();
    await expect(
      owner.getByRole("alert").filter({ hasText: "Passwords do not match." }),
    ).toBeVisible();
    expect(signupRequests).toBe(0);
    await expect(
      owner.getByLabel("Confirm password", { exact: true }),
    ).toBeFocused();
    await owner
      .getByLabel("Confirm password", { exact: true })
      .fill("owner-password-123");
    expect(
      await owner.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await owner.screenshot({
      path: testInfo.outputPath("signup-mobile.png"),
      fullPage: true,
    });
    await owner
      .getByRole("button", { name: "Create organization", exact: true })
      .click();
    await expect(owner).toHaveURL(`${fixture.controlOrigin}/`);
    await expect(owner.getByRole("heading", { name: "Your first metric" })).toBeVisible();
    await owner.getByRole("button", { name: "Open navigation" }).click();
    await owner.getByRole("link", { name: "Members" }).click();
    await expect(owner).toHaveURL(`${fixture.controlOrigin}/users`);
    await expect(
      owner.getByRole("heading", { name: "Members", exact: true }),
    ).toBeVisible();
    expect(
      await owner.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await expectNoOrganizationCreation(owner);
    await owner.setViewportSize({ width: 1440, height: 900 });
    await expectNoOrganizationCreation(owner);
    await expect(
      owner.getByLabel("Organization", { exact: true }),
    ).toContainText("Acme Analytics");
    await expect(
      owner.getByRole("button", { name: "Reset password" }),
    ).toHaveCount(0);
    await expect(
      owner.getByRole("link", { name: "Platform admin" }),
    ).toHaveCount(0);
    expect(
      (
        await ownerContext.request.get(
          `${fixture.controlOrigin}/api/platform/users`,
        )
      ).status(),
    ).toBe(403);
    expect(
      (
        await ownerContext.request.post(
          `${fixture.controlOrigin}/api/platform/users/anyone/status`,
          { headers: { origin: fixture.controlOrigin }, data: {} },
        )
      ).status(),
    ).toBe(403);
    const roleResponse = await ownerContext.request.post(
      `${fixture.controlOrigin}/api/control/roles`,
      {
        headers: { origin: fixture.controlOrigin },
        data: {
          name: "Reader",
          description: "Can query metrics",
          permissions: ["queries:read"],
          namespaceAccess: { kind: "all" },
        },
      },
    );
    expect(roleResponse.status()).toBe(200);
    await owner.reload();
    async function invite(page: Page, role: string) {
      await page
        .getByRole("button", { name: "Invite member", exact: true })
        .click();
      const dialog = page.getByRole("dialog", { name: "Invite member" });
      await dialog
        .getByLabel("Email", { exact: true })
        .fill("reader@team.test");
      await dialog
        .getByRole("checkbox", { name: new RegExp(`^${role}`) })
        .check();
      await dialog.getByRole("button", { name: "Create invitation" }).click();
      const shareDialog = page.getByRole("dialog", {
        name: "Share invitation",
      });
      const field = shareDialog.getByLabel("Invitation link");
      await expect(field).toBeVisible();
      const url = await field.inputValue();
      await expect(
        shareDialog.getByText(/No email has been sent/),
      ).toBeVisible();
      await page
        .getByRole("dialog", { name: "Share invitation" })
        .getByRole("button", { name: "Done" })
        .click();
      return url;
    }
    const link = await invite(owner, "Reader");
    const member = await memberContext.newPage();
    member.on("pageerror", (error) => errors.push(error.message));
    await member.goto(link);
    await expect(
      member.getByText("Acme Analytics", { exact: true }),
    ).toBeVisible();
    await member.getByLabel("Your name").fill("Team Reader");
    await member.getByLabel("Choose a password").fill("reader-password-123");
    let acceptanceRequests = 0;
    member.on("request", (request) => {
      if (
        request.method() === "POST" &&
        request.url().endsWith("/api/auth/invitations/accept")
      )
        acceptanceRequests++;
    });
    await member
      .getByLabel("Confirm password", { exact: true })
      .fill("different-password");
    await member
      .getByRole("button", { name: "Create account and join" })
      .click();
    await expect(
      member.getByRole("alert").filter({ hasText: "Passwords do not match." }),
    ).toBeVisible();
    expect(acceptanceRequests).toBe(0);
    await member
      .getByLabel("Confirm password", { exact: true })
      .fill("reader-password-123");
    await member
      .getByRole("button", { name: "Create account and join" })
      .click();
    await expect(member).toHaveURL(`${fixture.controlOrigin}/`);
    await expectNoOrganizationCreation(member);
    await expect(
      member.getByLabel("Organization", { exact: true }),
    ).toContainText("Acme Analytics");
    expect(
      (
        await memberContext.request.get(
          `${fixture.controlOrigin}/api/control/users`,
        )
      ).status(),
    ).toBe(403);
    expect(
      (
        await memberContext.request.post(
          `${fixture.controlOrigin}/api/control/organizations/invitations`,
          { headers: { origin: fixture.controlOrigin }, data: {} },
        )
      ).status(),
    ).toBe(403);
    await owner.reload();
    await expect(owner.getByText("Team Reader", { exact: true })).toBeVisible();
    await expect(owner.getByText("No pending invitations.")).toBeVisible();
    await owner.screenshot({
      path: testInfo.outputPath("organization-members.png"),
      fullPage: true,
    });
    const secondSignup = await secondOwnerContext.request.post(
      `${fixture.controlOrigin}/api/auth/signup`,
      {
        headers: { origin: fixture.controlOrigin },
        data: {
          name: "Northstar Owner",
          email: "owner@northstar.test",
          password: "northstar-password-123",
          organizationName: "Northstar",
        },
      },
    );
    expect(secondSignup.status()).toBe(201);
    const secondOwner = await secondOwnerContext.newPage();
    await secondOwner.goto(`${fixture.controlOrigin}/users`);
    await expect(
      secondOwner.getByLabel("Organization", { exact: true }),
    ).toContainText("Northstar");
    await expect(
      secondOwner.getByText("Team Reader", { exact: true }),
    ).toHaveCount(0);
    await expect(
      owner.getByLabel("Organization", { exact: true }),
    ).toContainText("Acme Analytics");
    const secondLink = await invite(secondOwner, "Administrator");
    await member.goto(secondLink);
    await expect(member.getByLabel("Your name")).toHaveCount(0);
    await expect(
      member.getByLabel("Confirm password", { exact: true }),
    ).toHaveCount(0);
    await member.getByLabel("Your existing password").fill("wrong-password");
    await member.getByRole("button", { name: "Sign in and join" }).click();
    await expect(
      member.getByRole("alert").filter({ hasText: "Invalid credentials" }),
    ).toContainText("Invalid credentials");
    await member
      .getByLabel("Your existing password")
      .fill("reader-password-123");
    await member.getByRole("button", { name: "Sign in and join" }).click();
    await expect(member).toHaveURL(`${fixture.controlOrigin}/`);
    await expect(
      member.getByLabel("Organization", { exact: true }),
    ).toContainText("Northstar");
    await chooseSelectOption(
      member,
      member.getByLabel("Organization", { exact: true }),
      "Acme Analytics",
    );
    await expect(
      member.getByLabel("Organization", { exact: true }),
    ).toContainText("Acme Analytics");
    expect(
      (
        await memberContext.request.get(
          `${fixture.controlOrigin}/api/control/users`,
        )
      ).status(),
    ).toBe(403);
    const platform = await platformContext.newPage();
    await platform.goto(`${fixture.controlOrigin}/login`);
    await platform
      .getByLabel("Email or administrator username")
      .fill(PHASE4_ADMIN.username);
    await platform
      .getByLabel("Password", { exact: true })
      .fill(PHASE4_ADMIN.password);
    await platform
      .getByRole("button", { name: "Sign in", exact: true })
      .click();
    await platform.getByRole("link", { name: "Platform admin" }).click();
    await expect(
      platform.getByRole("heading", { name: "Platform users" }),
    ).toBeVisible();
    await expect(
      platform.getByLabel("Organization", { exact: true }),
    ).toHaveCount(0);
    await platform.getByLabel("Search platform users").fill("reader@team.test");
    const row = platform
      .getByRole("row")
      .filter({ hasText: "reader@team.test" });
    await expect(row).toContainText("Acme Analytics, Northstar");
    await row.getByRole("button", { name: "Reset password" }).click();
    await expect(platform.getByRole("dialog")).toContainText(
      "Across all organizations",
    );
    await platform.getByRole("button", { name: "Cancel" }).click();
    await platform.screenshot({
      path: testInfo.outputPath("platform-users.png"),
      fullPage: true,
    });
    expect(errors).toEqual([]);
  } finally {
    await ownerContext.close();
    await memberContext.close();
    await secondOwnerContext.close();
    await platformContext.close();
    await fixture.stop();
  }
});
