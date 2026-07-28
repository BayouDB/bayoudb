import { expect, test } from "@playwright/test";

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

async function login(page: import("@playwright/test").Page) {
  await page.goto(`${fixture.controlOrigin}/login`);
  await page.getByLabel("Username").fill(PHASE4_ADMIN.username);
  await page.getByLabel("Password").fill(PHASE4_ADMIN.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Shape the stream." })).toBeVisible();
}

test.beforeAll(async () => { fixture = await FullStackFixture.start(); });
test.afterAll(async () => { await fixture?.stop(); });

test("fresh consented unmatched traffic produces only grounded editable suggestions", async ({ page }) => {
  await login(page);
  const sampling = page.locator("section.workspace").filter({ has: page.getByRole("heading", { name: "Unmatched events" }) });
  const ai = sampling.locator(".ai-consent-control");
  await expect(ai.getByText("Off", { exact: true })).toBeVisible();
  await expect(ai).toContainText("Sampling alone never authorizes third-party processing");
  await expect(ai.getByRole("button", { name: "Review and opt in…" })).toBeDisabled();
  expect(await fixture.runFakeRecommendationWorker(proposals)).toEqual({ worked: 0, calls: 0 });

  await sampling.getByLabel("Retain future unmatched events").check();
  await sampling.getByRole("button", { name: "Save unmatched sampling" }).click();
  await expect(sampling.getByRole("status").filter({ hasText: "settings saved" })).toBeVisible();
  await fixture.waitForEngineSnapshot(await fixture.currentSnapshotVersion());

  const keySection = page.locator("section.workspace").filter({ has: page.getByRole("heading", { name: "Ingestion API keys" }) });
  await keySection.getByLabel("Name", { exact: true }).fill("Phase 7 producer");
  await keySection.getByRole("button", { name: "Generate key" }).click();
  const apiKey = (await keySection.getByRole("alert").locator("code").textContent())!.trim();
  const scopeId = await fixture.unmatchedScopeId();
  await fixture.ingestWhenReady(apiKey, '{"eventName":"login","source":"web","credential":"payload-secret","duration":42,"orderId":9007199254740993}');
  await fixture.waitForUnmatchedSamples(scopeId, 1);
  await fixture.restartEngine();
  await fixture.ingestWhenReady(apiKey, '{"eventName":"login","source":"web","credential":"payload-secret","duration":43,"orderId":9007199254740993}');
  await fixture.waitForUnmatchedSamples(scopeId, 2);

  page.once("dialog", async (dialog) => {
    expect(dialog.message()).toContain("credentials");
    expect(dialog.message()).toContain("OpenRouter");
    await dialog.accept();
  });
  await ai.getByRole("button", { name: "Review and opt in…" }).click();
  await expect(ai.getByText("Opted in", { exact: true })).toBeVisible();

  await fixture.expireRecommendationLease();
  const failedAttempt = await fixture.runFakeRecommendationWorker(proposals, { fail: true });
  if (failedAttempt.calls !== 1) throw new Error(`Provider was not called: ${fixture.fakeRecommendationWorkerOutput()} ${JSON.stringify(await fixture.recommendationDiagnostics())}`);
  expect(failedAttempt).toEqual({ worked: 1, calls: 1 });
  await fixture.makeRecommendationRetriesAvailable();
  expect(await fixture.runFakeRecommendationWorker(proposals)).toEqual({ worked: 1, calls: 1 });

  // A new object-only path changes the committed shape. A restarted engine is a
  // deterministic second quota source, so no wall-clock sleep is involved.
  await fixture.restartEngine();
  await fixture.ingestWhenReady(apiKey, '{"eventName":"login","source":"web","credential":"payload-secret","duration":44,"region":"us","orderId":9007199254740993}');
  await fixture.waitForUnmatchedSamples(scopeId, 3);
  const drift = await fixture.runFakeRecommendationWorker(proposals, { schedule: true, maxJobs: 5, now: "2027-01-01T10:05:00.000Z" });
  expect(drift.calls).toBeGreaterThan(0);
  expect((await fixture.recommendationCounts()).shapeDriftJobs).toBe(1);

  await page.reload();
  const suggestionSection = page.locator("section.workspace").filter({ has: page.getByRole("heading", { name: "Suggestions" }) });
  try {
    await expect(suggestionSection.getByRole("button", { name: "3 pending" })).toBeVisible();
  } catch (error) {
    throw new Error(`Suggestion route failed: ${fixture.logs()}`, { cause: error });
  }
  await expect(suggestionSection).not.toContainText("Hallucinated");

  const loginCard = suggestionSection.locator("article.card").filter({ hasText: "Login events" });
  await loginCard.getByRole("button", { name: "Open editable draft" }).click();
  const descriptors = page.locator("section.workspace").filter({ has: page.getByRole("heading", { name: "Descriptors" }) });
  await expect(descriptors.getByText("Suggestion opened as an editable draft. Nothing has been applied.")).toBeVisible();
  await expect(descriptors.getByText("No descriptors yet. Create the first routing rule.")).toBeVisible();
  await expect(descriptors.getByLabel("Name", { exact: true })).toHaveValue("Login events");
  await expect(descriptors.getByLabel("Event path")).toHaveValue("eventName");
  await descriptors.getByRole("button", { name: "Create descriptor" }).click();
  await expect(descriptors.getByRole("status").filter({ hasText: "suggestion accepted" })).toBeVisible();

  const largeCard = suggestionSection.locator("article.card").filter({ hasText: "Large orders" });
  await largeCard.getByRole("button", { name: "Open editable draft" }).click();
  await expect(descriptors.getByLabel("Expected number")).toHaveValue("9007199254740993");
  await descriptors.getByRole("button", { name: "Create descriptor" }).click();
  await expect(descriptors.locator("article.card").filter({ hasText: "Large orders" })).toBeVisible();
  expect((await fixture.descriptorRecord("Large orders")).selectors).toEqual([
    { path: "orderId", expected: { type: "number", value: "9007199254740993" } },
  ]);

  const webCard = suggestionSection.locator("article.card").filter({ hasText: "Web source" });
  page.once("dialog", (dialog) => dialog.accept());
  await webCard.getByRole("button", { name: "Dismiss…" }).click();
  await expect(suggestionSection.getByRole("button", { name: "0 pending" })).toBeVisible();
  expect(await fixture.runFakeRecommendationWorker(proposals, { schedule: true, maxJobs: 5, now: "2027-01-01T11:05:00.000Z" })).toMatchObject({ calls: 1 });
  await page.reload();
  await expect(suggestionSection.getByRole("button", { name: "0 pending" })).toBeVisible();
  await expect(suggestionSection.getByRole("button", { name: "2 accepted" })).toBeVisible();
  await expect(suggestionSection.getByRole("button", { name: "1 dismissed" })).toBeVisible();

  const loginDescriptor = await fixture.descriptorRecord("Login events");
  const loginDescriptorCard = descriptors.locator("article.card").filter({ hasText: "Login events" });
  await loginDescriptorCard.getByLabel("Retain future matching events").check();
  await loginDescriptorCard.getByRole("button", { name: "Save sampling" }).click();
  await expect(loginDescriptorCard.getByText("On", { exact: true })).toBeVisible();
  await fixture.waitForEngineSnapshot(await fixture.currentSnapshotVersion());
  await fixture.restartEngine();
  await fixture.ingestWhenReady(apiKey, '{"eventName":"login","source":"web","duration":51}');
  await fixture.waitForSamples("descriptor", loginDescriptor.id, 1);
  await fixture.restartEngine();
  await fixture.ingestWhenReady(apiKey, '{"eventName":"login","source":"mobile","duration":52}');
  await fixture.waitForSamples("descriptor", loginDescriptor.id, 2);

  const descriptorAi = loginDescriptorCard.locator(".ai-consent-control");
  page.once("dialog", (dialog) => dialog.accept());
  await descriptorAi.getByRole("button", { name: "Review and opt in…" }).click();
  await expect(descriptorAi.getByText("Opted in", { exact: true })).toBeVisible();
  const definitionProposal = [{ kind: "definition", name: "Login duration", valuePath: "duration", valueType: "numeric", labels: [{ name: "source", path: "source" }] }];
  expect((await fixture.runFakeRecommendationWorker(definitionProposal, { maxJobs: 3 })).calls).toBeGreaterThan(0);

  expect((await fixture.recommendationEvidence("Login duration")).toSorted()).toEqual((await fixture.sampleIds("descriptor", loginDescriptor.id, true)).toSorted());
  await page.reload();
  const definitionSuggestion = suggestionSection.locator("article.card").filter({ hasText: "Login duration" });
  await expect(definitionSuggestion).toContainText("preview evidence is available");
  await definitionSuggestion.getByRole("button", { name: "Open editable draft" }).click();
  const definitions = page.locator("section.workspace").filter({ has: page.getByRole("heading", { name: "Metric definitions" }) });
  await expect(definitions.getByLabel("Value expression")).toHaveValue("duration");
  await expect(definitions.getByLabel("Filter expression")).toHaveValue("");
  await definitions.getByRole("button", { name: "Retained real sample" }).click();
  const samplePicker = definitions.getByLabel("Retained sample");
  await expect.poll(async () => {
    await definitions.getByRole("button", { name: "Refresh samples" }).click();
    await expect(definitions.getByText("Loading samples…")).not.toBeVisible();
    return samplePicker.locator("option").count();
  }, { timeout: 30_000 }).toBeGreaterThan(1);
  await samplePicker.selectOption({ index: 1 });
  await definitions.getByRole("button", { name: "Run extraction preview" }).click();
  await expect(definitions.locator(".preview-result")).toContainText("Value: 52 (numeric)");
  await definitions.getByRole("button", { name: "Create definition" }).click();
  await expect(definitions.getByRole("status").filter({ hasText: "suggestion accepted" })).toBeVisible();
  expect(await fixture.definitionDescriptorIds("Login duration")).toEqual([loginDescriptor.id]);

  await fixture.clickhouse(`ALTER TABLE event_samples UPDATE expires_at = now64(3) - INTERVAL 1 SECOND WHERE sample_scope_kind = 'descriptor' AND sample_scope_id = '${loginDescriptor.id}' SETTINGS mutations_sync = 1`, fixture.clickhouseDatabase);
  await page.reload();
  await suggestionSection.getByRole("button", { name: /accepted/ }).click();
  await expect(suggestionSection.locator("article.card").filter({ hasText: "Login duration" })).toContainText("preview evidence is unavailable");
  expect(await fixture.recommendationCounts()).toMatchObject({ suggestions: 4, accepted: 3, dismissed: 1 });
});
