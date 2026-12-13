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

  for (const name of ["acceptance_errors", "acceptance_successes"]) {
    const definition = await fixture.mutate<{ value: { metricId: string } }>(cookie, "/api/control/definitions", {
      name,
      namespaceId: defaultNamespaceId,
      enabled: true,
      descriptors: [{ descriptorId: descriptor.value.descriptorId }],
      valueExpression: "amount",
      filterExpression: null,
      valueType: "numeric" as const,
      granularitySeconds: 30,
      rowSource: { kind: "event" as const },
      labels: [{ name: "region", path: "region", source: "event" as const }],
      timestampSource: { kind: "wallClock" as const },
    });
    const base = name === "acceptance_errors" ? 2 : 8;
    await fixture.clickhouse(`INSERT INTO metrics_ingest
      (tenant_id, metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value) VALUES
      ('default', '${definition.value.metricId}', '2027-02-10 09:00:00', '2027-02-10 09:00:05', 30, ${base * 100 + 1}, map('region','us'), ${base}),
      ('default', '${definition.value.metricId}', '2027-02-10 09:00:30', '2027-02-10 09:00:35', 30, ${base * 100 + 2}, map('region','eu'), ${base * 2}),
      ('default', '${definition.value.metricId}', '2027-02-10 09:01:00', '2027-02-10 09:01:05', 30, ${base * 100 + 3}, map('region','us'), ${base * 3})`,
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

/** Narrow controls to the currently disclosed result at phone width. */
function onScreen(locator: Locator): Locator {
  return locator.filter({ visible: true });
}


/** Add one input through the modal transaction: nothing lands until Save. */
async function addInput(page: Page, metric: string, alias: string): Promise<void> {
  const editor = page.getByRole("dialog", { name: "Add input" });
  await expect(editor.getByRole("heading", { name: "Add input" })).toBeVisible();
  const editorBox = await editor.boundingBox();
  const viewport = page.viewportSize();
  expect(editorBox).not.toBeNull();
  expect(viewport).not.toBeNull();
  expect(Math.abs(editorBox!.x + editorBox!.width / 2 - viewport!.width / 2)).toBeLessThanOrEqual(2);
  expect(Math.abs(editorBox!.y + editorBox!.height / 2 - viewport!.height / 2)).toBeLessThanOrEqual(2);
  const source = editor.getByLabel("Metric version");
  await source.click();
  // Real keystrokes: the searchable list opens on typing, and the option text
  // carries metric, version, current/historical, type, grain, and labels —
  // metric plus version is enough to identify it unambiguously.
  await source.pressSequentially(metric);
  await page.getByRole("option", { name: new RegExp(`^${metric} v1\\b`) }).click();
  await expect(editor.getByLabel("Name in the formula")).toHaveValue(alias);
  await editor.getByRole("button", { name: "Add input" }).click();
  await expect(editor).toHaveCount(0);
}

test("an administrator publishes an error share without writing SQL or an identifier", async ({ page }) => {
  await page.goto(`${fixture.controlOrigin}/login`);
  await page.getByLabel("Email or administrator username").fill(PHASE4_ADMIN.username);
  await page.getByLabel("Password").fill(PHASE4_ADMIN.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();

  await page.getByRole("link", { name: "Metrics" }).click();
  await expect(page.getByRole("heading", { name: "Metric catalog", level: 1 })).toBeVisible();
  await page.locator('section[aria-label="Metrics"]').getByRole("link", { name: "New equation" }).click();
  await expect(page.getByRole("heading", { name: "New equation", level: 1 })).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 900 });

  await page.getByRole("button", { name: "Custom formula" }).click();
  // The workspace starts blank and each input is one inline
  // transaction; there is no confirmation checkbox anywhere.
  await expect(page.getByText("No inputs yet")).toBeVisible();
  await page.getByRole("button", { name: "Add input" }).first().click();
  await addInput(page, "acceptance_errors", "acceptance_errors");
  await page.getByRole("button", { name: "Add input" }).first().click();
  await addInput(page, "acceptance_successes", "acceptance_successes");

  // The first input drives, so it always supplies a value and has no missing
  // policy at all. The question only exists for the other input.
  await page.getByRole("button", { name: "Edit input acceptance_successes" }).click();
  const editEditor = page.getByRole("dialog", { name: "Edit acceptance_successes" });
  await editEditor.getByRole("group", { name: "Missing value policy" }).getByRole("button", { name: "Use zero" }).click();
  await editEditor.getByRole("button", { name: "Add region condition" }).click();
  await editEditor.getByRole("textbox", { name: "Filter 1 value" }).fill("us");
  await editEditor.getByRole("button", { name: "Add value" }).click();
  await expect(editEditor.getByLabel("Selected values for region").getByText("us")).toBeVisible();
  await editEditor.getByRole("button", { name: "Remove region filter" }).click();
  await editEditor.getByRole("button", { name: "Save input" }).click();
  await expect(editEditor).toHaveCount(0);
  await expect(page.getByText("Missing values use zero.")).toBeVisible();

  const primaries = page.getByRole("radiogroup", { name: "Input that shapes result rows" }).getByRole("radio");
  await expect(primaries).toHaveCount(2);
  await expect(page.getByRole("radio", { name: "acceptance_errors shapes result rows" })).toBeChecked();
  await expect(page.getByRole("radio", { checked: true })).toHaveCount(1);
  const firstCardBox = await page.getByRole("article", { name: "acceptance_errors input" }).boundingBox();
  const secondCardBox = await page.getByRole("article", { name: "acceptance_successes input" }).boundingBox();
  const addCardBox = await page.getByRole("button", { name: "Add input" }).boundingBox();
  expect(firstCardBox).not.toBeNull();
  expect(secondCardBox).not.toBeNull();
  expect(addCardBox).not.toBeNull();
  expect(addCardBox!.height).toBeLessThan(firstCardBox!.height);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // Free text over the operator's own aliases, completed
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
  await expect(page.locator("#derived-formula-parsed")).toHaveText("100 × acceptance_errors ÷ (acceptance_errors + acceptance_successes)");
  await page.screenshot({ path: "/tmp/equation-composer-desktop.png" });


  await page.getByRole("button", { name: "Alignment and dimensions" }).click();
  await expect(page.getByLabel("Dimension name")).toHaveValue("region");
  await expect(page.getByLabel("Input alignment").getByText("region: matched on region", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /: unanswered$/ })).toHaveCount(0);

  // A phone has to be able to author the same alignment, through the
  // select-then-target path, without the page acquiring horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Clear region" }).click();
  await expect(page.getByLabel("Input alignment").getByText("region: unanswered", { exact: true })).toBeVisible();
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
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: "/tmp/equation-composer-mobile.png" });

  await page.getByRole("button", { name: "Continue" }).click();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.getByRole("heading", { name: "Review and publish this equation" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await onScreen(page.getByLabel("From (local time)")).fill(await localInput(page, "2027-02-10T09:00:00Z"));
  await onScreen(page.getByLabel("To (local time)")).fill(await localInput(page, "2027-02-10T09:01:00Z"));
  await expect(onScreen(page.getByLabel("Bucket (seconds)"))).toHaveValue("30");

  // The name is still blank: publish metadata must never gate a preview.
  await onScreen(page.getByRole("button", { name: "Run preview" })).click();
  const calculated = onScreen(page.getByRole("table", { name: "Equation preview" }));
  await expect(calculated).toBeVisible();
  const calculatedRow = (region: string) =>
    calculated.getByRole("row").filter({ has: page.getByRole("cell", { name: region, exact: true }) });
  await expect(calculatedRow("us").getByRole("cell")).toHaveText([/.+/, "us", "2", "8", "20"]);
  await expect(calculatedRow("eu").getByRole("cell")).toHaveText([/.+/, "eu", "4", "16", "20"]);
  await page.getByRole("button", { name: "Whole range", exact: true }).click();
  await expect(page.getByLabel("Bucket (seconds)")).toHaveCount(0);
  await page.locator('label[for^="group-calculate-"]').click();
  await page.getByRole("button", { name: "Run preview", exact: true }).click();
  await expect(calculated.getByRole("row").nth(1).getByRole("cell")).toHaveText([/.+/, "6", "24", "20"]);
  await page.getByRole("button", { name: "Time series", exact: true }).click();
  await page.locator('label[for^="group-calculate-"]').click();

  await expect(page.getByText("Request validation failed")).toHaveCount(0);
  const equationName = page.getByLabel("Name", { exact: true });
  await equationName.fill("Checkout error share");
  await expect(page.getByText("Use 1–63 lowercase letters, digits, and single underscores; start with a letter and end with a letter or digit.").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Publish equation" })).toBeDisabled();
  await page.getByRole("button", { name: "Run preview", exact: true }).click();
  await expect(onScreen(page.getByRole("table", { name: "Equation preview" }))).toBeVisible();
  await equationName.fill("acceptance_error_share");
  await page.getByLabel("Output unit").fill("percent");
  const pinned = onScreen(page.getByRole("table", { name: "Source versions" }));
  await expect(pinned.getByRole("row").filter({ hasText: "acceptance_errors" })).toContainText("acceptance_errors v1");
  await expect(pinned.getByRole("row").filter({ hasText: "acceptance_successes" })).toContainText("treated as zero");
  await expect(pinned.getByRole("row").filter({ hasText: "acceptance_successes" })).toContainText("matched on region");
  await expect(page.getByText("30 seconds")).toBeVisible();
  // Nothing in the journey exposed the compiled statement.
  await expect(page.getByText(/\bSELECT\b/)).toHaveCount(0);
  await page.getByRole("button", { name: "Publish equation" }).click();

  const metricsPane = page.locator('section[aria-label="Metrics"]');
  await expect(metricsPane.getByText("acceptance_errors", { exact: true })).toBeVisible();
  await expect(metricsPane.getByText("acceptance_successes", { exact: true })).toBeVisible();
  await expect(metricsPane.getByText("acceptance_error_share", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Show metrics,/ })).toHaveAttribute("aria-pressed", "true");
  const derivedToggle = page.getByRole("button", { name: /^Show equations,/ });
  await expect(derivedToggle).toHaveAttribute("aria-pressed", "true");
  await expect(metricsPane.getByRole("link", { name: "New metric", exact: true })).toBeVisible();
  await expect(metricsPane.getByRole("link", { name: "New equation", exact: true })).toBeVisible();
  await expect(page.locator("header").getByRole("link", { name: "New metric", exact: true })).toHaveCount(0);
  await expect(page.locator("header").getByRole("link", { name: "New equation", exact: true })).toHaveCount(0);

  await derivedToggle.click();
  await expect(metricsPane.getByText("acceptance_error_share", { exact: true })).toHaveCount(0);
  await expect(metricsPane.getByText("acceptance_errors", { exact: true })).toBeVisible();
  await expect(metricsPane.getByText("acceptance_successes", { exact: true })).toBeVisible();
  await expect(page).toHaveURL((url) => url.pathname === "/metrics"
    && url.searchParams.get("namespace") === defaultNamespaceId
    && url.searchParams.get("kind") === "metrics");

  await derivedToggle.click();
  await expect(metricsPane.getByText("acceptance_error_share", { exact: true })).toBeVisible();
  await expect(page).toHaveURL((url) => url.pathname === "/metrics"
    && url.searchParams.get("namespace") === defaultNamespaceId
    && !url.searchParams.has("kind"));

  await metricsPane.getByText("acceptance_error_share", { exact: true }).click();
  const inputs = page.locator('section[aria-label="Input dependencies"]');
  await expect(inputs.getByRole("heading", { name: "Inputs" })).toBeVisible();
  await expect(inputs.getByText("acceptance_errors = sum(acceptance_errors · v1)", { exact: true })).toBeVisible();
  await expect(inputs.getByText("acceptance_successes = sum(acceptance_successes · v1)", { exact: true })).toBeVisible();
  await expect(inputs.getByRole("listitem").filter({ hasText: "acceptance_errors" }).getByText("Base metric", { exact: true })).toBeVisible();
  await expect(inputs.getByRole("listitem").filter({ hasText: "acceptance_successes" }).getByText("Base metric", { exact: true })).toHaveCount(0);
});

/**
 * The same wizard with a single pinned input: one metric transformed by
 * arithmetic. The sole input is necessarily the driver, so there is no missing
 * value question, nothing to join, and nothing to map.
 */
test("an administrator publishes arithmetic over one pinned metric", async ({ page }) => {
  await page.goto(`${fixture.controlOrigin}/login`);
  await page.getByLabel("Email or administrator username").fill(PHASE4_ADMIN.username);
  await page.getByLabel("Password").fill(PHASE4_ADMIN.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();

  await page.getByRole("link", { name: "Metrics" }).click();
  await page.locator('section[aria-label="Metrics"]').getByRole("link", { name: "New equation" }).click();
  await expect(page.getByRole("heading", { name: "New equation", level: 1 })).toBeVisible();

  await page.getByRole("button", { name: "Custom formula" }).click();
  // One input is the driver by construction.
  await page.getByRole("button", { name: "Add input" }).first().click();
  await addInput(page, "acceptance_errors", "acceptance_errors");
  const primaries = page.getByRole("radiogroup", { name: "Input that shapes result rows" }).getByRole("radio");
  await expect(primaries).toHaveCount(1);
  await expect(page.getByRole("radio", { name: "acceptance_errors shapes result rows" })).toBeChecked();

  // The driver always supplies a value, so the inline editor never asks what to do
  // when it is missing.
  await page.getByRole("button", { name: "Edit input acceptance_errors" }).click();
  const editEditor = page.getByRole("dialog", { name: "Edit acceptance_errors" });
  await expect(editEditor.getByRole("group", { name: "Missing value policy" })).toHaveCount(0);
  await editEditor.getByRole("button", { name: "Save input" }).click();
  await expect(editEditor).toHaveCount(0);


  // One alias plus a constant is a complete formula, and
  // nothing asks for a second input.
  await expect(page.getByText("Pin an input before writing the calculation.")).toHaveCount(0);
  const formula = page.getByLabel("Formula", { exact: true });
  await formula.click();
  await formula.pressSequentially("acceptance_errors * 2");
  await formula.press("Escape");
  await expect(formula).toHaveValue("acceptance_errors * 2");
  await expect(page.locator("#derived-formula-parsed")).toHaveText("acceptance_errors × 2");
  await page.getByRole("button", { name: "Continue" }).click();
  await onScreen(page.getByLabel("From (local time)")).fill(await localInput(page, "2027-02-10T09:00:00Z"));
  await onScreen(page.getByLabel("To (local time)")).fill(await localInput(page, "2027-02-10T09:01:00Z"));
  // One input's own stored grain is the minimum honest bucket.
  await expect(onScreen(page.getByLabel("Bucket (seconds)"))).toHaveValue("30");

  await onScreen(page.getByRole("button", { name: "Run preview" })).click();
  const calculated = onScreen(page.getByRole("table", { name: "Equation preview" }));
  await expect(calculated).toBeVisible();
  for (const [region, input, result] of [["us", "2", "4"], ["eu", "4", "8"]] as const) {
    const row = calculated.getByRole("row").filter({ has: page.getByRole("cell", { name: region, exact: true }) });
    await expect(row.getByRole("cell")).toHaveText([/.+/, region, input, result]);
  }
  await expect(page.getByText("Request validation failed")).toHaveCount(0);

  // Review and publish.
  await page.getByLabel("Name", { exact: true }).fill("acceptance_doubled_errors");
  await page.getByLabel("Output unit").fill("errors");
  const pinned = onScreen(page.getByRole("table", { name: "Source versions" }));
  await expect(pinned.getByRole("row").filter({ hasText: "acceptance_errors" })).toContainText("acceptance_errors v1");
  await expect(pinned.getByRole("row")).toHaveCount(2);
  await page.getByRole("button", { name: "Publish equation" }).click();

  const metricsPane = page.locator('section[aria-label="Metrics"]');
  await expect(metricsPane.getByText("acceptance_doubled_errors", { exact: true })).toBeVisible();
});


test("the composer runs trend, correlation and whole-range SLO analysis without publishing", async ({ page }) => {
  await page.goto(`${fixture.controlOrigin}/login`);
  await page.getByLabel("Email or administrator username").fill(PHASE4_ADMIN.username);
  await page.getByLabel("Password").fill(PHASE4_ADMIN.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  await page.goto(`${fixture.controlOrigin}/metrics/derived/new?namespace=${defaultNamespaceId}`);
  await page.getByRole("button", { name: "Custom formula" }).click();
  for (const name of ["acceptance_errors", "acceptance_successes"]) {
    await page.getByRole("button", { name: "Add input", exact: true }).click();
    await addInput(page, name, name);
  }
  await page.getByRole("tab", { name: "Deep analysis", exact: true }).click();
  await page.getByLabel("From (local time)").fill(await localInput(page, "2027-02-10T09:00:00Z"));
  await page.getByLabel("To (local time)").fill(await localInput(page, "2027-02-10T09:02:00Z"));
  await page.getByRole("combobox", { name: "Analysis input A", exact: true }).click();
  await page.getByRole("option", { name: "acceptance_errors · sum", exact: true }).click();
  await page.getByRole("button", { name: "Run analysis", exact: true }).click();
  const result = page.getByRole("table", { name: "Analysis results" });
  await expect(result.getByRole("row")).toHaveCount(2);
  await expect(result.getByRole("row").nth(1)).toContainText("0.066666");
  await page.getByRole("combobox", { name: "Analysis", exact: true }).click();
  await page.getByRole("option", { name: "Correlation", exact: true }).click();
  await page.getByRole("combobox", { name: "Analysis input B", exact: true }).click();
  await page.getByRole("option", { name: "acceptance_successes · sum", exact: true }).click();
  await page.getByRole("button", { name: "Run analysis", exact: true }).click();
  await expect(result.getByRole("row").nth(1).getByRole("cell").last()).toHaveText("1");
  await page.getByRole("combobox", { name: "Analysis", exact: true }).click();
  await page.getByRole("option", { name: "SLO", exact: true }).click();
  await page.getByRole("combobox", { name: "Analysis time mode", exact: true }).click();
  await page.getByRole("option", { name: "Whole range (single stat)", exact: true }).click();
  await page.getByRole("button", { name: "Run analysis", exact: true }).click();
  await expect(result.getByRole("row").nth(1).getByRole("cell").last()).toHaveText("0.25");
  await page.screenshot({ path: "/tmp/equation-analysis-desktop.png" });
  await page.getByRole("tab", { name: "Equation preview", exact: true }).click();
  await expect(page.getByLabel("Formula", { exact: true })).toHaveValue("");
  await page.getByRole("tab", { name: "Deep analysis", exact: true }).click();
  await expect(result.getByRole("row").nth(1).getByRole("cell").last()).toHaveText("0.25");
  await page.getByRole("combobox", { name: "Analysis", exact: true }).click();
  await page.getByRole("option", { name: "Set comparison", exact: true }).click();
  await expect(page.getByRole("button", { name: "Run analysis", exact: true })).toBeDisabled();
  await expect(page.getByText("Set comparison requires string metrics that extract the same identity domain.")).toBeVisible();
});

test("the composer compares whole-range sets with independent offsets", async ({ page }) => {
  const cookie = await fixture.login();
  const descriptor = await fixture.mutate<{ value: { descriptorId: string } }>(cookie, "/api/control/descriptors", {
    name: "Set analysis events", selectors: [{ path: "setAnalysis", expected: { type: "boolean", value: true } }], timestampSource: { kind: "wallClock" },
  });
  const metric = await fixture.mutate<{ value: { metricId: string } }>(cookie, "/api/control/definitions", {
    namespaceId: defaultNamespaceId, name: "acceptance_members", enabled: true, descriptors: [{ descriptorId: descriptor.value.descriptorId }],
    valueExpression: "member", filterExpression: null, valueType: "string", granularitySeconds: 30, rowSource: { kind: "event" }, labels: [], timestampSource: { kind: "wallClock" },
  });
  await fixture.clickhouse(`INSERT INTO metrics_ingest_strings (tenant_id,metric_id,bucket_ts,granularity_s,label_hash,labels,value) VALUES
    ('default','${metric.value.metricId}','2027-02-09 09:00:00',30,1,map(),'a'),
    ('default','${metric.value.metricId}','2027-02-09 09:00:30',30,1,map(),'b'),
    ('default','${metric.value.metricId}','2027-02-10 09:00:00',30,1,map(),'b'),
    ('default','${metric.value.metricId}','2027-02-10 09:00:30',30,1,map(),'c')`, fixture.clickhouseDatabase);
  await page.goto(`${fixture.controlOrigin}/login`);
  await page.getByLabel("Email or administrator username").fill(PHASE4_ADMIN.username);
  await page.getByLabel("Password").fill(PHASE4_ADMIN.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  await page.goto(`${fixture.controlOrigin}/metrics/derived/new?namespace=${defaultNamespaceId}`);
  await page.getByRole("button", { name: "Custom formula" }).click();
  for (const [alias, offset] of [["current", "0s"], ["reference", "1d"]]) {
    await page.getByRole("button", { name: "Add input", exact: true }).click();
    const editor = page.getByRole("dialog", { name: "Add input" });
    await editor.getByLabel("Metric version").click();
    await editor.getByLabel("Metric version").pressSequentially("acceptance_members");
    await page.getByRole("option", { name: /^acceptance_members v1\b/ }).click();
    await editor.getByLabel("Name in the formula").fill(alias!);
    await editor.getByLabel("Time offset", { exact: true }).fill(offset!);
    await editor.getByRole("button", { name: "Add input" }).click();
    await expect(editor).toHaveCount(0);
  }
  await page.getByRole("tab", { name: "Deep analysis", exact: true }).click();
  await page.getByLabel("From (local time)").fill(await localInput(page, "2027-02-10T09:00:00Z"));
  await page.getByLabel("To (local time)").fill(await localInput(page, "2027-02-10T09:02:00Z"));
  await page.getByRole("combobox", { name: "Analysis", exact: true }).click();
  await page.getByRole("option", { name: "Set comparison", exact: true }).click();
  for (const [letter, alias] of [["A", "current"], ["B", "reference"]]) {
    await page.getByRole("combobox", { name: `Analysis input ${letter}`, exact: true }).click();
    await page.getByRole("option", { name: `${alias} · approx_distinct`, exact: true }).click();
    await expect(page.getByRole("combobox", { name: `Analysis input ${letter}`, exact: true })).toContainText(alias!);
    await expect(page.getByRole("listbox")).toHaveCount(0);
  }
  await page.getByRole("combobox", { name: "Analysis time mode", exact: true }).click();
  await page.getByRole("option", { name: "Whole range (single stat)", exact: true }).click();
  await page.getByRole("button", { name: "Run analysis", exact: true }).click();
  const result = page.getByRole("table", { name: "Analysis results" });
  await expect(result.getByRole("row")).toHaveCount(2);
  await expect(result.getByRole("row").nth(1).getByRole("cell").last()).toHaveText("1");
  await page.getByRole("combobox", { name: "Analysis output", exact: true }).click();
  await page.getByRole("option", { name: "Intersection / B", exact: true }).click();
  await page.getByRole("button", { name: "Run analysis", exact: true }).click();
  await expect(result.getByRole("row").nth(1).getByRole("cell").last()).toHaveText("0.5");
  await expect(page.getByRole("combobox", { name: "Analysis time mode", exact: true })).toContainText("Whole range (single stat)");
  await page.getByRole("button", { name: "Use as equation output", exact: true }).click();
  await expect(page.getByLabel("Formula", { exact: true })).toHaveValue("intersection_ratio");
  const analysisInput = page.getByRole("region", { name: "Analysis inputs", exact: true });
  await expect(analysisInput.getByLabel("Result name")).toHaveValue("intersection_ratio");
  await analysisInput.getByLabel("Result name").fill("returning");
  await expect(page.getByLabel("Formula", { exact: true })).toHaveValue("returning");
  await page.getByLabel("Formula", { exact: true }).fill("returning * 100");
  await page.getByRole("button", { name: "Run preview", exact: true }).click();
  const equationResult = page.getByRole("table", { name: "Equation preview" });
  await expect(equationResult.getByRole("row").nth(1).getByRole("cell").last()).toHaveText("50");
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await analysisInput.scrollIntoViewIfNeeded();
  await page.screenshot({ path: "/tmp/composed-equation-mobile.png" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page.getByText("Saved analysis calculations", { exact: true })).toBeVisible();
  await page.getByLabel("Name", { exact: true }).fill("acceptance_saved_analysis");
  await page.getByLabel("Output unit").fill("percent");
  const publishResponse = page.waitForResponse(r => r.url().endsWith("/api/control/derived") && r.request().method() === "POST");
  await page.getByRole("button", { name: "Publish equation", exact: true }).click();
  const saved = await (await publishResponse).json();
  await expect(page.locator('section[aria-label="Metrics"]').getByText("acceptance_saved_analysis", { exact: true })).toBeVisible();
  await page.goto(`${fixture.controlOrigin}/metrics/derived/${saved.definitionId}`);
  await expect(page.getByLabel("Formula", { exact: true })).toHaveValue("returning * 100");
  await expect(page.getByRole("region", { name: "Analysis inputs", exact: true }).getByLabel("Result name")).toHaveValue("returning");
  await expect(page.getByRole("article", { name: "current input", exact: true })).toContainText("acceptance_members v1");
  await expect(page.getByText("New version", { exact: true })).toHaveCount(0);
  await page.getByRole("region", { name: "Analysis inputs", exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: "/tmp/composed-equation-desktop.png" });
});

test("guided calculations preview both denominators and carry grouping into custom authoring", async ({ page, context }) => {
  page.setDefaultTimeout(20_000);
  const cookie = await fixture.login();
  const split = cookie.indexOf("=");
  await context.addCookies([{ name: cookie.slice(0, split), value: cookie.slice(split + 1), url: fixture.controlOrigin }]);
  await page.goto(`${fixture.controlOrigin}/metrics/derived/new?namespace=${defaultNamespaceId}`);
  const click = (name: string) => page.getByRole("button", { name, exact: true }).click();
  const picker = page.getByRole("group", { name: "Calculation", exact: true });
  const custom = picker.getByRole("button", { name: "Custom formula" });
  await expect(custom).toBeInViewport();
  for (const [role, name] of [["Part", "acceptance_errors"], ["Total", "acceptance_successes"]] as const) {
    await page.getByRole("combobox", { name: `${role} metric` }).fill(name);
    await page.getByRole("option").filter({ hasText: name }).click();
  }
  await click("region");
  await click("Preview settings");
  await page.getByLabel("From (local time)").fill(await localInput(page, "2027-02-10T09:00:00Z"));
  await page.getByLabel("To (local time)").fill(await localInput(page, "2027-02-10T09:01:00Z"));
  const row = page.getByRole("table", { name: "Equation preview" }).getByRole("row").filter({ has: page.getByRole("cell", { name: "us", exact: true }) });
  await expect(row.getByRole("cell")).toHaveText([/.+/, "us", "2", "8", "25"]);
  await click("Share");
  await expect(row.getByRole("cell")).toHaveText([/.+/, "us", "2", "8", "20"]);
  await click("Continue");
  await expect(page.getByRole("heading", { name: "Review and publish this equation" })).toBeVisible();
  await click("Back");
  await click("Edit formula");
  const formula = page.getByLabel("Formula", { exact: true });
  await expect(formula).toBeFocused();
  await expect(formula).toHaveValue("acceptance_errors / (acceptance_errors + acceptance_successes) * 100");
  await formula.fill("acceptance_errors + ");
  await click("Ratio");
  await expect(page.getByRole("combobox", { name: "Numerator metric" })).toHaveValue("acceptance_errors");
  await expect(page.getByRole("combobox", { name: "Denominator metric" })).toHaveValue("acceptance_successes");
  await expect(page.getByRole("button", { name: "region", exact: true })).toHaveAttribute("aria-pressed", "true");
  await click("Edit formula");
  await click("Cancel");
  await custom.click();
  await expect(formula).toHaveValue("acceptance_errors + ");
  await click("Alignment and dimensions");
  await expect(page.getByLabel("Dimension name")).toHaveValue("region");
  await click("Ratio");
  await click("Edit formula");
  await click("Replace draft");
  await expect(formula).toHaveValue("acceptance_errors / acceptance_successes");

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(custom).toBeInViewport();
  await custom.click();
  await expect(formula).toBeInViewport();
  await expect(page.getByRole("button", { name: "Add input", exact: true })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
