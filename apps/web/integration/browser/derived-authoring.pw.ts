import { expect, test, type Locator, type Page } from "@playwright/test";

import { FullStackFixture, PHASE4_ADMIN } from "../full-stack-fixture";

let fixture: FullStackFixture;
let defaultNamespaceId: string;

const mode = process.env.BAYOU_ACCEPTANCE_PHASE === "derived-authoring";
test.skip(!mode, "Derived authoring acceptance runs only in BAYOU_ACCEPTANCE_PHASE=derived-authoring mode");

/**
 * The derived-metric authoring journey: two numeric sources exist, and an
 * operator publishes an error share over them without typing SQL, and without
 * naming the metric until the arithmetic is already proven against real rows.
 */
test.beforeAll(async () => {
  fixture = await FullStackFixture.start();
  const cookie = await fixture.login();
  defaultNamespaceId = await fixture.defaultNamespaceId(cookie);
  const descriptor = await fixture.mutate<{ value: { descriptorId: string } }>(cookie, "/api/control/descriptors", {
    name: "Derived acceptance events",
    selectors: [{ path: "derivedAcceptance", expected: { type: "boolean", value: true } }],
    timestampSource: { kind: "wallClock" },
  });

  for (const name of ["Acceptance errors", "Acceptance successes"]) {
    const definition = await fixture.mutate<{ value: { metricId: string } }>(cookie, "/api/control/definitions", {
      name,
      namespaceId: defaultNamespaceId,
      enabled: true,
      descriptors: [{ descriptorId: descriptor.value.descriptorId }],
      valueExpression: "amount",
      filterExpression: null,
      valueType: "numeric" as const,
      granularitySeconds: 30,
      labels: [{ name: "region", path: "region" }],
      timestampSource: { kind: "wallClock" as const },
    });
    const base = name === "Acceptance errors" ? 2 : 8;
    await fixture.clickhouse(`INSERT INTO metrics_ingest
      (metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value) VALUES
      ('${definition.value.metricId}', '2027-02-10 09:00:00', '2027-02-10 09:00:05', 30, ${base * 100 + 1}, map('region','us'), ${base}),
      ('${definition.value.metricId}', '2027-02-10 09:00:30', '2027-02-10 09:00:35', 30, ${base * 100 + 2}, map('region','eu'), ${base * 2})`,
    fixture.clickhouseDatabase);
  }
});

test.afterAll(async () => { await fixture?.stop(); });

/** The `datetime-local` string this browser's own timezone would produce. */
async function localInput(page: Page, iso: string): Promise<string> {
  return page.evaluate((value) => {
    const date = new Date(value);
    const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
    return local.toISOString().slice(0, 16);
  }, iso);
}

/**
 * The preview panel is mounted twice — a disclosure below the breakpoint and a
 * column above it — so every preview control has to be narrowed to the copy
 * this viewport is actually showing.
 */
function onScreen(locator: Locator): Locator {
  return locator.filter({ visible: true });
}

/** A real pointer drag: press, cross the canvas's movement threshold, drop. */
async function dragOnto(page: Page, source: Locator, target: Locator): Promise<void> {
  await source.scrollIntoViewIfNeeded();
  const from = await source.boundingBox();
  const to = await target.boundingBox();
  if (!from || !to) throw new Error("A drag endpoint has not been laid out");
  const startX = from.x + from.width / 2;
  const startY = from.y + from.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  // A press that never moves is a click, which is the other supported path.
  await page.mouse.move(startX + 12, startY + 12, { steps: 4 });
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 });
  await page.mouse.up();
}

/** Add one input through the transactional dialog: nothing lands until Save. */
async function addInput(page: Page, metric: string, alias: string): Promise<void> {
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Add input" })).toBeVisible();
  const source = dialog.getByLabel("Metric version");
  await source.click();
  // Real keystrokes: the searchable list opens on typing, and the option text
  // carries metric, version, current/historical, type, grain, and labels —
  // metric plus version is enough to identify it unambiguously.
  await source.pressSequentially(metric);
  await page.getByRole("option", { name: new RegExp(`^${metric} v1\\b`) }).click();
  await expect(dialog.getByLabel("Name in the formula")).toHaveValue(alias);
  await dialog.getByRole("button", { name: "Add input" }).click();
  await expect(dialog).toHaveCount(0);
}

test("an administrator publishes an error share without writing SQL or an identifier", async ({ page }) => {
  await page.goto(`${fixture.controlOrigin}/login`);
  await page.getByLabel("Username").fill(PHASE4_ADMIN.username);
  await page.getByLabel("Password").fill(PHASE4_ADMIN.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();

  await page.getByRole("link", { name: "Metrics" }).click();
  await expect(page.getByRole("heading", { name: "Metrics", level: 1 })).toBeVisible();
  await page.locator('section[aria-label="Metrics"]').getByRole("link", { name: "New derived metric" }).click();
  await expect(page.getByRole("heading", { name: "New derived metric", level: 1 })).toBeVisible();

  // Step 1 — inputs. The workspace starts blank and each input is one dialog
  // transaction; there is no confirmation checkbox anywhere.
  await expect(page.getByText("No inputs yet")).toBeVisible();
  await page.getByRole("button", { name: "Add input" }).first().click();
  await addInput(page, "Acceptance errors", "acceptance_errors");
  await page.getByRole("button", { name: "Add input" }).first().click();
  await addInput(page, "Acceptance successes", "acceptance_successes");

  // The first input drives, so it always supplies a value and has no missing
  // policy at all. The question only exists for the other input.
  await page.getByRole("button", { name: "Edit input acceptance_successes" }).click();
  const editDialog = page.getByRole("dialog");
  await editDialog.getByRole("group", { name: "Missing value policy" }).getByRole("button", { name: "Use zero" }).click();
  await editDialog.getByRole("button", { name: "Save input" }).click();
  await expect(editDialog).toHaveCount(0);
  await expect(page.getByText("missing → zero")).toBeVisible();

  const primaries = page.getByRole("radiogroup", { name: "Input that shapes result rows" }).getByRole("radio");
  await expect(primaries).toHaveCount(2);
  await expect(page.getByRole("radio", { name: "acceptance_errors shapes result rows" })).toBeChecked();
  await expect(page.getByRole("radio", { checked: true })).toHaveCount(1);
  await page.getByRole("button", { name: "Continue" }).click();

  // Step 2 — align. Choosing a driver label *is* the dimension confirmation,
  // and every other input is connected on the canvas.
  await page.getByRole("button", { name: "region", exact: true }).click();
  await expect(page.getByLabel("Dimension name")).toHaveValue("region");
  await page.getByRole("tab", { name: /^acceptance_successes/ }).click();
  await dragOnto(
    page,
    page.getByRole("button", { name: "region", exact: true }),
    page.getByRole("button", { name: "region: unanswered" }),
  );
  await expect(page.getByText("region: matched on region")).toBeVisible();

  // Step 2 — evidence. Alignment previews raw aggregated inputs before any
  // formula or name exists, which is the whole point of the stage split.
  await onScreen(page.getByLabel("From (local time)")).fill(await localInput(page, "2027-02-10T09:00:00Z"));
  await onScreen(page.getByLabel("To (local time)")).fill(await localInput(page, "2027-02-10T09:01:00Z"));
  await expect(onScreen(page.getByLabel("Bucket (seconds)"))).toHaveValue("30");
  await onScreen(page.getByRole("button", { name: "Run preview" })).click();

  const aligned = onScreen(page.getByRole("table", { name: "Aligned inputs" }));
  await expect(aligned).toBeVisible();
  const alignedRow = (region: string) =>
    aligned.getByRole("row").filter({ has: page.getByRole("cell", { name: region, exact: true }) });
  await expect(alignedRow("us").getByRole("cell")).toHaveText([/.+/, "us", "2", "8"]);
  await expect(alignedRow("eu").getByRole("cell")).toHaveText([/.+/, "eu", "4", "16"]);
  await page.getByRole("button", { name: "Continue" }).click();

  // Step 3 — calculate. Free text over the operator's own aliases, completed
  // from the caret; templates stay behind their disclosure, untouched.
  const formula = page.getByLabel("Formula", { exact: true });
  await formula.click();
  await formula.pressSequentially("100 * acceptance_err");
  await formula.press("Tab");
  await expect(formula).toHaveValue("100 * acceptance_errors");
  await formula.pressSequentially(" / (acceptance_errors + acceptance_succ");
  await formula.press("Tab");
  await formula.pressSequentially(")");
  await expect(formula).toHaveValue("100 * acceptance_errors / (acceptance_errors + acceptance_successes)");
  await expect(page.getByText("100 × acceptance_errors ÷ (acceptance_errors + acceptance_successes)")).toBeVisible();

  // The name is still blank: publish metadata must never gate a preview.
  await onScreen(page.getByRole("button", { name: "Run preview" })).click();
  const calculated = onScreen(page.getByRole("table", { name: "Derived preview" }));
  await expect(calculated).toBeVisible();
  const calculatedRow = (region: string) =>
    calculated.getByRole("row").filter({ has: page.getByRole("cell", { name: region, exact: true }) });
  await expect(calculatedRow("us").getByRole("cell")).toHaveText([/.+/, "us", "2", "8", "20"]);
  await expect(calculatedRow("eu").getByRole("cell")).toHaveText([/.+/, "eu", "4", "16", "20"]);
  await expect(page.getByText("Request validation failed")).toHaveCount(0);

  // A phone has to be able to author the same alignment, through the
  // select-then-target path, without the page acquiring horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("navigation", { name: "Wizard steps" }).getByRole("button", { name: "Align" }).click();
  await page.getByRole("button", { name: "Clear region" }).click();
  await expect(page.getByText("region: unanswered")).toBeVisible();
  await page.getByRole("button", { name: "region", exact: true }).click();
  await page.getByRole("button", { name: "region: unanswered" }).click();
  const reconnected = page.getByRole("button", { name: "region: matched on region" });
  await expect(reconnected).toBeFocused();
  await expect(reconnected).toBeInViewport();

  // Any overflow the canvas produces is its own to scroll, not the document's.
  const scrolling = await reconnected.evaluate((element) => {
    for (let node = element.parentElement; node; node = node.parentElement) {
      const overflow = getComputedStyle(node).overflowX;
      if (overflow === "auto" || overflow === "scroll") return true;
    }
    return false;
  });
  expect(scrolling).toBe(true);
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  await expect(onScreen(page.getByLabel("From (local time)"))).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // Step 4 — review and publish.
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByRole("navigation", { name: "Wizard steps" }).getByRole("button", { name: "Review & publish" }).click();
  await page.getByLabel("Name", { exact: true }).fill("Acceptance error share");
  await page.getByLabel("Output unit").fill("percent");
  const pinned = page.getByRole("table", { name: "Pinned source versions" });
  await expect(pinned.getByRole("row").filter({ hasText: "acceptance_errors (driver)" })).toContainText("Acceptance errors v1");
  await expect(pinned.getByRole("row").filter({ hasText: "acceptance_successes" })).toContainText("treated as zero");
  await expect(pinned.getByRole("row").filter({ hasText: "acceptance_successes" })).toContainText("matched on region");
  await expect(page.getByText("30 seconds")).toBeVisible();
  // Nothing in the journey exposed the compiled statement.
  await expect(page.getByText("SELECT", { exact: false })).toHaveCount(0);
  await page.getByRole("button", { name: "Publish derived metric" }).click();

  const metricsPane = page.locator('section[aria-label="Metrics"]');
  await expect(metricsPane.getByText("Acceptance errors", { exact: true })).toBeVisible();
  await expect(metricsPane.getByText("Acceptance successes", { exact: true })).toBeVisible();
  await expect(metricsPane.getByText("Acceptance error share", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Metrics", exact: true })).toHaveAttribute("aria-pressed", "true");
  const derivedToggle = page.getByRole("button", { name: "Derived", exact: true });
  await expect(derivedToggle).toHaveAttribute("aria-pressed", "true");
  await expect(metricsPane.getByRole("link", { name: "New metric", exact: true })).toBeVisible();
  await expect(metricsPane.getByRole("link", { name: "New derived metric", exact: true })).toBeVisible();
  await expect(page.locator("header").getByRole("link", { name: "New metric", exact: true })).toHaveCount(0);
  await expect(page.locator("header").getByRole("link", { name: "New derived metric", exact: true })).toHaveCount(0);

  await derivedToggle.click();
  await expect(metricsPane.getByText("Acceptance error share", { exact: true })).toHaveCount(0);
  await expect(metricsPane.getByText("Acceptance errors", { exact: true })).toBeVisible();
  await expect(metricsPane.getByText("Acceptance successes", { exact: true })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/metrics\\?namespace=[^&]+&kind=metrics$`));

  await derivedToggle.click();
  await expect(metricsPane.getByText("Acceptance error share", { exact: true })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/metrics\\?namespace=[^&]+$`));

  await metricsPane.getByText("Acceptance error share", { exact: true }).click();
  const inputs = page.locator('section[aria-label="Input dependencies"]');
  await expect(inputs.getByRole("heading", { name: "Inputs" })).toBeVisible();
  await expect(inputs.getByText("acceptance_errors = sum(Acceptance errors · v1)", { exact: true })).toBeVisible();
  await expect(inputs.getByText("acceptance_successes = sum(Acceptance successes · v1)", { exact: true })).toBeVisible();
  await expect(inputs.getByRole("listitem").filter({ hasText: "acceptance_errors" }).getByText("driver", { exact: true })).toBeVisible();
  await expect(inputs.getByRole("listitem").filter({ hasText: "acceptance_successes" }).getByText("driver", { exact: true })).toHaveCount(0);
});

/**
 * The same wizard with a single pinned input: one metric transformed by
 * arithmetic. The sole input is necessarily the driver, so there is no missing
 * value question, nothing to join, and nothing to map.
 */
test("an administrator publishes arithmetic over one pinned metric", async ({ page }) => {
  await page.goto(`${fixture.controlOrigin}/login`);
  await page.getByLabel("Username").fill(PHASE4_ADMIN.username);
  await page.getByLabel("Password").fill(PHASE4_ADMIN.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();

  await page.getByRole("link", { name: "Metrics" }).click();
  await page.locator('section[aria-label="Metrics"]').getByRole("link", { name: "New derived metric" }).click();
  await expect(page.getByRole("heading", { name: "New derived metric", level: 1 })).toBeVisible();

  // Step 1 — one input, which is the driver by construction.
  await page.getByRole("button", { name: "Add input" }).first().click();
  await addInput(page, "Acceptance errors", "acceptance_errors");
  const primaries = page.getByRole("radiogroup", { name: "Input that shapes result rows" }).getByRole("radio");
  await expect(primaries).toHaveCount(1);
  await expect(page.getByRole("radio", { name: "acceptance_errors shapes result rows" })).toBeChecked();

  // The driver always supplies a value, so the dialog never asks what to do
  // when it is missing.
  await page.getByRole("button", { name: "Edit input acceptance_errors" }).click();
  const editDialog = page.getByRole("dialog");
  await expect(editDialog.getByRole("group", { name: "Missing value policy" })).toHaveCount(0);
  await editDialog.getByRole("button", { name: "Save input" }).click();
  await expect(editDialog).toHaveCount(0);
  await page.getByRole("button", { name: "Continue" }).click();

  // Step 2 — align. A driver label still names the output dimension, but there
  // is no second input to connect and nothing left unanswered.
  await page.getByRole("button", { name: "region", exact: true }).click();
  await expect(page.getByLabel("Dimension name")).toHaveValue("region");
  await expect(page.getByRole("button", { name: /: unanswered$/ })).toHaveCount(0);

  await onScreen(page.getByLabel("From (local time)")).fill(await localInput(page, "2027-02-10T09:00:00Z"));
  await onScreen(page.getByLabel("To (local time)")).fill(await localInput(page, "2027-02-10T09:01:00Z"));
  // One input's own stored grain is the minimum honest bucket.
  await expect(onScreen(page.getByLabel("Bucket (seconds)"))).toHaveValue("30");
  await onScreen(page.getByRole("button", { name: "Run preview" })).click();

  const aligned = onScreen(page.getByRole("table", { name: "Aligned inputs" }));
  await expect(aligned).toBeVisible();
  for (const [region, value] of [["us", "2"], ["eu", "4"]] as const) {
    const row = aligned.getByRole("row").filter({ has: page.getByRole("cell", { name: region, exact: true }) });
    await expect(row.getByRole("cell")).toHaveText([/.+/, region, value]);
  }
  await page.getByRole("button", { name: "Continue" }).click();

  // Step 3 — calculate. One alias plus a constant is a complete formula, and
  // nothing asks for a second input.
  await expect(page.getByText("Pin an input before writing the calculation.")).toHaveCount(0);
  const formula = page.getByLabel("Formula", { exact: true });
  await formula.click();
  await formula.pressSequentially("acceptance_errors * 2");
  await expect(formula).toHaveValue("acceptance_errors * 2");
  await expect(page.getByText("acceptance_errors × 2")).toBeVisible();

  await onScreen(page.getByRole("button", { name: "Run preview" })).click();
  const calculated = onScreen(page.getByRole("table", { name: "Derived preview" }));
  await expect(calculated).toBeVisible();
  for (const [region, input, result] of [["us", "2", "4"], ["eu", "4", "8"]] as const) {
    const row = calculated.getByRole("row").filter({ has: page.getByRole("cell", { name: region, exact: true }) });
    await expect(row.getByRole("cell")).toHaveText([/.+/, region, input, result]);
  }
  await expect(page.getByText("Request validation failed")).toHaveCount(0);

  // Step 4 — review and publish.
  await page.getByRole("navigation", { name: "Wizard steps" }).getByRole("button", { name: "Review & publish" }).click();
  await page.getByLabel("Name", { exact: true }).fill("Acceptance doubled errors");
  await page.getByLabel("Output unit").fill("errors");
  const pinned = page.getByRole("table", { name: "Pinned source versions" });
  await expect(pinned.getByRole("row").filter({ hasText: "acceptance_errors (driver)" })).toContainText("Acceptance errors v1");
  await expect(pinned.getByRole("row")).toHaveCount(2);
  await page.getByRole("button", { name: "Publish derived metric" }).click();

  const metricsPane = page.locator('section[aria-label="Metrics"]');
  await expect(metricsPane.getByText("Acceptance doubled errors", { exact: true })).toBeVisible();
});
