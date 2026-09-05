import { expect, test, type Page } from "@playwright/test";

import { FullStackFixture, PHASE4_ADMIN } from "../full-stack-fixture";

let fixture: FullStackFixture;
const phase7 = process.env.BAYOU_ACCEPTANCE_PHASE === "7";
test.skip(!phase7, "Phase 7 browser acceptance runs only in BAYOU_ACCEPTANCE_PHASE=7 mode");

const proposals = [
  { kind: "descriptor", name: "Login events", selectors: [{ path: "eventName", expected: { type: "string", value: "login" } }] },
  { kind: "descriptor", name: "Web source", selectors: [{ path: "source", expected: { type: "string", value: "web" } }] },
  { kind: "descriptor", name: "Large orders", selectors: [{ path: "orderId", expected: { type: "number", value: "9007199254740993" } }] },
  { kind: "descriptor", name: "Hallucinated", selectors: [{ path: "invented.path", expected: { type: "string", value: "nope" } }] },
];

async function login(page: Page) {
  await page.goto(`${fixture.controlOrigin}/login`);
  await page.getByLabel("Email or administrator username").fill(PHASE4_ADMIN.username);
  await page.getByLabel("Password").fill(PHASE4_ADMIN.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
}

async function openConsoleView(page: Page, link: string, heading: string) {
  await page.getByRole("link", { name: new RegExp(`^${link}`) }).click();
  await expect(page.getByRole("heading", { name: heading, level: 1 })).toBeVisible();
  return page.getByRole("main");
}

async function selectSuggestion(page: Page, name: string) {
  const table = page.getByRole("table", { name: "Suggestions" });
  await table.getByRole("row").filter({ has: page.getByText(name, { exact: true }) }).click();
  const card = page.getByRole("article").filter({ has: page.getByText(name, { exact: true }) });
  await expect(card).toBeVisible();
  return card;
}

async function acceptDescriptorSuggestion(
  page: Page,
  name: string,
  path: string,
  expectedType: "string" | "number",
  expectedValue: string,
) {
  const card = await selectSuggestion(page, name);
  await card.getByText("Grounding evidence", { exact: true }).click();
  await expect(card.getByText(/preview evidence is available/)).toBeVisible();
  await card.getByRole("button", { name: "Open editable draft" }).click();

  await expect(page).toHaveURL(/\/descriptors\/new\?suggestion=/);
  const authoring = page.getByRole("main");
  await expect(authoring.getByRole("heading", { name: "New descriptor", level: 1 })).toBeVisible();
  await expect(authoring.getByRole("status").filter({
    hasText: "Suggestion opened as an editable draft. Nothing is accepted until descriptor creation succeeds.",
  })).toBeVisible();

  await authoring.getByRole("button", { name: "Use this event" }).click();
  const selectorPath = authoring.getByLabel("Selector path 1");
  if (!await selectorPath.isVisible()) {
    await authoring.getByText("Advanced selector settings", { exact: true }).click();
  }
  await expect(authoring.getByLabel("Descriptor name")).toHaveValue(name);
  await expect(selectorPath).toHaveValue(path);
  await expect(authoring.getByLabel(`Expected ${expectedType} for selector 1`)).toHaveValue(expectedValue);
  // Identity -> Timestamp -> Retention -> Review. A descriptor suggestion never
  // proposes a timestamp, so the new step is left on its arrival-time default.
  await authoring.getByRole("button", { name: "Continue" }).click();
  await authoring.getByRole("button", { name: "Continue" }).click();
  await authoring.getByRole("button", { name: "Continue" }).click();
  await expect(authoring.getByText("This editable suggestion is accepted only if Create descriptor succeeds.")).toBeVisible();
  await authoring.getByRole("button", { name: "Create descriptor" }).click();

  await expect(page).toHaveURL(/\/descriptors\/[^/?]+$/);
  await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible();
}

test.beforeAll(async () => { fixture = await FullStackFixture.start(); });
test.afterAll(async () => { await fixture?.stop(); });

test("fresh consented unmatched traffic produces only grounded editable suggestions", async ({ page }) => {
  await login(page);

  const settings = await openConsoleView(page, "Retention & AI", "Retention & AI");
  await expect(settings.getByText("AI recommendations", { exact: true })).toBeVisible();
  const unmatchedPane = settings.getByRole("region", { name: "Unmatched events" });
  await expect(unmatchedPane.getByText("Off", { exact: true })).toBeVisible();
  await unmatchedPane.getByText("AI processing disclosure", { exact: true }).click();
  await expect(unmatchedPane.getByText(/Sampling alone never authorizes third-party processing/)).toBeVisible();
  await expect(unmatchedPane.getByRole("button", { name: "Review and opt in…" })).toBeDisabled();
  expect(await fixture.runFakeRecommendationWorker(proposals)).toEqual({ worked: 0, calls: 0 });

  await settings.getByRole("checkbox", { name: "Retain future unmatched events" }).click();
  await expect(settings.getByRole("checkbox", { name: "Retain future unmatched events" })).toBeChecked();
  await settings.getByRole("button", { name: "Save unmatched sampling" }).click();
  await expect(settings.getByRole("status").filter({ hasText: "Unmatched sampling settings saved." })).toBeVisible();
  await fixture.waitForEngineSnapshot(await fixture.currentSnapshotVersion());

  const keys = await openConsoleView(page, "Ingestion keys", "Ingestion keys");
  await keys.getByRole("button", { name: "Create key" }).click();
  const createKeyDialog = page.getByRole("dialog", { name: "Create ingestion key" });
  await createKeyDialog.getByLabel("Key name").fill("Phase 7 producer");
  await createKeyDialog.getByRole("button", { name: "Create key" }).click();
  const keyReveal = page.getByRole("dialog", { name: "Save your ingestion key" });
  const apiKey = await keyReveal.getByLabel("Ingestion key").inputValue();
  expect(apiKey).toMatch(/^byu_/);
  await keyReveal.getByRole("button", { name: "I've saved the key" }).click();

  const scopeId = await fixture.unmatchedScopeId();
  const firstUnmatchedPayload = '{"eventName":"login","source":"web","credential":"payload-secret","duration":42,"orderId":9007199254740993}';
  await fixture.ingestWhenReady(apiKey, firstUnmatchedPayload);
  await fixture.waitForCatalogPayload("unmatched", scopeId, firstUnmatchedPayload);
  await fixture.waitForUnmatchedCatalogEntries(scopeId, 1);
  await fixture.restartEngine();
  const replacementUnmatchedPayload = '{"eventName":"login","source":"web","credential":"payload-secret","duration":43,"orderId":9007199254740993}';
  await fixture.ingestWhenReady(apiKey, replacementUnmatchedPayload);
  await fixture.waitForCatalogPayload("unmatched", scopeId, replacementUnmatchedPayload);
  await fixture.waitForUnmatchedCatalogEntries(scopeId, 1);

  const unmatchedSettings = await openConsoleView(page, "Retention & AI", "Retention & AI");
  page.once("dialog", async (dialog) => {
    expect(dialog.message()).toContain("credentials");
    expect(dialog.message()).toContain("OpenRouter");
    await dialog.accept();
  });
  await unmatchedSettings.getByRole("button", { name: "Review and opt in…" }).click();
  await expect(unmatchedSettings.getByText("Opted in", { exact: true })).toBeVisible();

  await fixture.expireRecommendationLease();
  const failedAttempt = await fixture.runFakeRecommendationWorker(proposals, { fail: true });
  if (failedAttempt.calls !== 1) throw new Error(`Provider was not called: ${fixture.fakeRecommendationWorkerOutput()} ${JSON.stringify(await fixture.recommendationDiagnostics())}`);
  expect(failedAttempt).toEqual({ worked: 1, calls: 1 });
  await fixture.makeRecommendationRetriesAvailable();
  expect(await fixture.runFakeRecommendationWorker(proposals)).toEqual({ worked: 1, calls: 1 });

  // A new object-only path changes the committed shape. A restarted engine is a
  // deterministic second quota source, so no wall-clock sleep is involved.
  await fixture.restartEngine();
  const driftedUnmatchedPayload = '{"eventName":"login","source":"web","credential":"payload-secret","duration":44,"region":"us","orderId":9007199254740993}';
  await fixture.ingestWhenReady(apiKey, driftedUnmatchedPayload);
  await fixture.waitForCatalogPayload("unmatched", scopeId, driftedUnmatchedPayload);
  await fixture.waitForUnmatchedCatalogEntries(scopeId, 2);
  const drift = await fixture.runFakeRecommendationWorker(proposals, { schedule: true, maxJobs: 5, now: "2027-01-01T10:05:00.000Z" });
  expect(drift.calls).toBeGreaterThan(0);
  expect((await fixture.recommendationCounts()).shapeDriftJobs).toBe(1);

  const suggestions = await openConsoleView(page, "Suggestions", "Suggestions");
  try {
    await expect(suggestions.getByRole("button", { name: "3 pending" })).toBeVisible();
  } catch (error) {
    throw new Error(`Suggestion route failed: ${fixture.logs()}`, { cause: error });
  }
  await expect(suggestions.getByRole("table", { name: "Suggestions" })).not.toContainText("Hallucinated");

  await acceptDescriptorSuggestion(page, "Login events", "eventName", "string", "login");
  const suggestionsAfterLogin = await openConsoleView(page, "Suggestions", "Suggestions");
  await expect(suggestionsAfterLogin.getByRole("button", { name: "2 pending" })).toBeVisible();
  await expect(suggestionsAfterLogin.getByRole("button", { name: "1 accepted" })).toBeVisible();

  await acceptDescriptorSuggestion(page, "Large orders", "orderId", "number", "9007199254740993");
  expect((await fixture.descriptorRecord("Large orders")).selectors).toEqual([
    { path: "orderId", expected: { type: "number", value: "9007199254740993" } },
  ]);

  const suggestionsAfterLarge = await openConsoleView(page, "Suggestions", "Suggestions");
  const webCard = await selectSuggestion(page, "Web source");
  page.once("dialog", (dialog) => dialog.accept());
  await webCard.getByRole("button", { name: "Dismiss…" }).click();
  await expect(suggestionsAfterLarge.getByRole("button", { name: "0 pending" })).toBeVisible();

  expect(await fixture.runFakeRecommendationWorker(proposals, {
    schedule: true,
    maxJobs: 5,
    now: "2027-01-01T11:05:00.000Z",
  })).toMatchObject({ calls: 1 });
  await page.reload();
  await expect(suggestionsAfterLarge.getByRole("button", { name: "0 pending" })).toBeVisible();
  await expect(suggestionsAfterLarge.getByRole("button", { name: "2 accepted" })).toBeVisible();
  await expect(suggestionsAfterLarge.getByRole("button", { name: "1 dismissed" })).toBeVisible();

  const loginDescriptor = await fixture.descriptorRecord("Login events");
  const descriptorSettings = await openConsoleView(page, "Retention & AI", "Retention & AI");
  await page.reload();
  const retentionTable = descriptorSettings.getByRole("table", { name: "Retention scopes" });
  const loginScope = retentionTable.getByRole("row").filter({ hasText: "Login events" });
  await loginScope.click();
  await expect(loginScope).toHaveAttribute("aria-selected", "true");
  await descriptorSettings.getByRole("checkbox", { name: "Retain future matching events" }).click();
  await expect(descriptorSettings.getByRole("checkbox", { name: "Retain future matching events" })).toBeChecked();
  await descriptorSettings.getByRole("button", { name: "Save sampling" }).click();
  await expect(descriptorSettings.getByRole("status").filter({ hasText: "Sampling settings saved." })).toBeVisible();
  await fixture.waitForEngineSnapshot(await fixture.currentSnapshotVersion());

  await fixture.restartEngine();
  const firstDescriptorPayload = '{"eventName":"login","source":"web","duration":51}';
  await fixture.ingestWhenReady(apiKey, firstDescriptorPayload);
  await fixture.waitForCatalogPayload("descriptor", loginDescriptor.id, firstDescriptorPayload);
  await fixture.waitForCatalogEntries("descriptor", loginDescriptor.id, 1);
  await fixture.restartEngine();
  const replacementDescriptorPayload = '{"eventName":"login","source":"mobile","duration":52}';
  await fixture.ingestWhenReady(apiKey, replacementDescriptorPayload);
  await fixture.waitForCatalogPayload("descriptor", loginDescriptor.id, replacementDescriptorPayload);
  await fixture.waitForCatalogEntries("descriptor", loginDescriptor.id, 1);

  page.once("dialog", (dialog) => dialog.accept());
  await descriptorSettings.getByRole("button", { name: "Review and opt in…" }).click();
  await expect(descriptorSettings.getByText("Opted in", { exact: true })).toBeVisible();
  const definitionProposal = [{
    kind: "definition",
    name: "Login duration",
    valuePath: "duration",
    valueType: "numeric",
    labels: [{ name: "source", path: "source" }],
  }];
  expect((await fixture.runFakeRecommendationWorker(definitionProposal, { maxJobs: 3 })).calls).toBeGreaterThan(0);

  expect((await fixture.recommendationEvidence("Login duration")).toSorted()).toEqual(
    (await fixture.catalogSampleIds("descriptor", loginDescriptor.id, true)).toSorted(),
  );

  const definitionSuggestions = await openConsoleView(page, "Suggestions", "Suggestions");
  await expect(definitionSuggestions.getByRole("button", { name: "1 pending" })).toBeVisible();
  const definitionCard = await selectSuggestion(page, "Login duration");
  await definitionCard.getByText("Grounding evidence", { exact: true }).click();
  await expect(definitionCard.getByText(/preview evidence is available/)).toBeVisible();
  await definitionCard.getByRole("button", { name: "Open editable draft" }).click();

  await expect(page).toHaveURL(/\/metrics\/new\?suggestion=/);
  const metricAuthoring = page.getByRole("main");
  const indexDialog = page.getByRole("dialog", { name: "Login events" });
  const retainedPayload = indexDialog.getByLabel("Automatically loaded grounding payload");
  await expect(indexDialog).toBeVisible();
  await expect(retainedPayload).toContainText(/"duration": 52/);
  await indexDialog.getByRole("button", { name: "Use this index" }).click();
  await expect(metricAuthoring.getByRole("heading", { name: "New metric", level: 1 })).toBeVisible();
  await expect(metricAuthoring.getByRole("status").filter({
    hasText: "Suggestion opened as an editable draft. Nothing has been applied.",
  })).toBeVisible();
  await expect(metricAuthoring.getByRole("combobox", { name: "Descriptor / index" })).toContainText("Login events");
  await expect(metricAuthoring.getByLabel("Metric name")).toHaveCount(0);
  await metricAuthoring.getByRole("button", { name: "Continue" }).click();

  await expect(metricAuthoring.getByLabel("Value path")).toHaveValue("duration");
  // The suggestion proposes no filter, so the filter control is still collapsed
  // behind its add affordance, and it proposes no timestamp, so the metric opens
  // on the descriptor's default rather than an override.
  await expect(metricAuthoring.getByRole("button", { name: "Add filter" })).toBeVisible();
  await expect(
    metricAuthoring.getByRole("group", { name: "Timestamp source" })
      .getByRole("button", { name: "Descriptor default" }),
  ).toHaveAttribute("aria-pressed", "true");
  await metricAuthoring.getByRole("button", { name: "Continue" }).click();

  await expect(metricAuthoring.getByLabel("Metric name")).toHaveValue("Login duration");
  await metricAuthoring.getByRole("button", { name: "Run preview" }).click();
  const preview = metricAuthoring.getByRole("status").filter({ hasText: "Value" });
  await expect(preview).toContainText("52 (numeric)");
  await expect(preview).toContainText("source=mobile");
  await metricAuthoring.getByRole("button", { name: "Create definition" }).click();
  await expect(page.getByRole("heading", { name: "Metrics", level: 1 })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Definition saved as v1; suggestion accepted." })).toBeVisible();
  expect(await fixture.definitionDescriptorIds("Login duration")).toEqual([loginDescriptor.id]);

  await fixture.clickhouse(
    `ALTER TABLE event_key_samples UPDATE expires_at = now64(3) - INTERVAL 1 SECOND WHERE sample_scope_kind = 'descriptor' AND sample_scope_id = '${loginDescriptor.id}' SETTINGS mutations_sync = 1`,
    fixture.clickhouseDatabase,
  );
  const terminalSuggestions = await openConsoleView(page, "Suggestions", "Suggestions");
  await terminalSuggestions.getByRole("button", { name: "3 accepted" }).click();
  const acceptedDefinition = await selectSuggestion(page, "Login duration");
  await acceptedDefinition.getByText("Grounding evidence", { exact: true }).click();
  await expect(acceptedDefinition.getByText(/preview evidence is unavailable/)).toBeVisible();
  expect(await fixture.recommendationCounts()).toMatchObject({ suggestions: 4, accepted: 3, dismissed: 1 });
});
