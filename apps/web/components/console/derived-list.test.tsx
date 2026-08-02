import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";

import type { DerivedView } from "@/components/console/derived-wizard";

mock.module("next/navigation", () => ({ useRouter: () => ({ push: () => {}, refresh: () => {} }) }));

// Dynamic so `mock.module` above is registered before the component graph loads.
const { DerivedList } = await import("@/components/console/derived-list");
const { renderWithClient } = await import("@/components/console/test-utils");

const originalFetch = globalThis.fetch;

// Every render refetches the list on mount; serve it by default so a test that
// is not about fetching never reaches the network.
beforeEach(() => {
  globalThis.fetch = mock(async () => Response.json({ definitions: [view()] })) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

function view(overrides: Partial<DerivedView> = {}): DerivedView {
  return {
    definitionId: "derived-1",
    name: "Checkout error share",
    description: "share of failed checkouts",
    enabled: true,
    revision: 4,
    deletedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    status: "current",
    dependencyIssues: [],
    currentVersion: {
      sourceVersionId: "derived-version-1",
      version: 3,
      isCurrent: true,
      driverSlot: 0,
      outputDimensions: [{ id: "dimension-1", name: "region", driverSourceLabelName: "region" }],
      formulaAst: { kind: "binary", op: "/", left: { kind: "input", slot: 0 }, right: { kind: "input", slot: 1 } },
      formulaSummary: "errors ÷ successes",
      outputUnit: "ratio",
      minimumGranularitySeconds: 90,
      inputs: [],
    },
    ...overrides,
  };
}

test("the list states status, formula, minimum bucket, and current version", () => {
  renderWithClient(<DerivedList initialDefinitions={[view()]} canWrite={false} />);
  const row = within(screen.getByRole("table", { name: "Derived metrics" })).getAllByRole("row")[1]!;

  expect(within(row).getByText("Checkout error share")).toBeTruthy();
  expect(within(row).getByText("current")).toBeTruthy();
  expect(within(row).getByText("errors ÷ successes")).toBeTruthy();
  expect(within(row).getByText("90 seconds")).toBeTruthy();
  expect(within(row).getByText("v3")).toBeTruthy();
});

test("a definition whose sources moved on is flagged for review", () => {
  renderWithClient(<DerivedList initialDefinitions={[view({ status: "needs_review" })]} canWrite />);
  expect(screen.getByText("1 need review")).toBeTruthy();
  expect(screen.getByText("needs review")).toBeTruthy();
});

test("write actions are hidden without the capability", () => {
  renderWithClient(<DerivedList initialDefinitions={[view()]} canWrite={false} />);
  expect(screen.queryByRole("button", { name: "Disable Checkout error share" })).toBeNull();
  expect(screen.queryByRole("button", { name: "New derived metric" })).toBeNull();
  // Reading the authored definition is not a write.
  expect(screen.getByRole("button", { name: "Edit Checkout error share" })).toBeTruthy();
});

test("disabling sends the current revision so a stale tab cannot overwrite", async () => {
  const bodies: { url: string; body: unknown }[] = [];
  globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push({ url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (String(input).includes("/enabled")) return Response.json({});
    return Response.json({ definitions: [view()] });
  }) as unknown as typeof fetch;

  const user = userEvent.setup();
  renderWithClient(<DerivedList initialDefinitions={[view()]} canWrite />);
  await user.click(screen.getByRole("button", { name: "Disable Checkout error share" }));

  await waitFor(() => expect(screen.getByText("Derived metric disabled.")).toBeTruthy());
  expect(bodies.find(({ url }) => url.includes("/enabled"))).toEqual({
    url: "/api/control/derived/derived-1/enabled",
    body: { enabled: false, revision: 4 },
  });
});

test("the empty state offers the wizard rather than an explanation of the API", () => {
  renderWithClient(<DerivedList initialDefinitions={[]} canWrite />);
  expect(screen.getByText("No derived metrics")).toBeTruthy();
  expect(screen.getAllByRole("button", { name: "New derived metric" }).length).toBeGreaterThan(0);
});

test("authoring opens in place, and closing returns to the list", async () => {
  // The list keeps its row; the wizard's own catalog request is the empty one.
  globalThis.fetch = mock(async (input: RequestInfo | URL) => Response.json(
    String(input).includes("/api/control/definitions") ? { definitions: [] } : { definitions: [view()] },
  )) as unknown as typeof fetch;
  const user = userEvent.setup();
  renderWithClient(<DerivedList initialDefinitions={[view()]} canWrite />);

  await user.click(screen.getByRole("button", { name: "Edit Checkout error share" }));
  expect(await screen.findByRole("heading", { name: "Edit Checkout error share" })).toBeTruthy();

  await user.click(screen.getByRole("button", { name: "Back to derived metrics" }));
  expect(await screen.findByRole("heading", { name: "Derived metrics" })).toBeTruthy();
});
