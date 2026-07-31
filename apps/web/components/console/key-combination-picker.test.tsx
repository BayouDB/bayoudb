import { afterEach, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";

import type { CatalogEntry, CatalogFacet } from "@/components/console/api";
import { KeyCombinationPicker } from "@/components/console/key-combination-picker";

afterEach(cleanup);

const facets: CatalogFacet[] = [{
  path: "eventName",
  values: [{ value: "\"login\"", entries: 4 }, { value: "\"logout\"", entries: 1 }],
}];

const entries: CatalogEntry[] = [
  { keyHash: "1", keyValues: { eventName: "\"login\"" }, lastSeenAt: "2026-07-30T00:00:00Z", expiresAt: "2026-07-31T00:00:00Z", payloadBytes: 40 },
  { keyHash: "2", keyValues: { eventName: "\"logout\"" }, lastSeenAt: "2026-07-30T00:00:00Z", expiresAt: "2026-07-31T00:00:00Z", payloadBytes: 40 },
];

function pick(selection: Record<string, string[]>) {
  return render(
    <KeyCombinationPicker
      facets={facets}
      entries={entries}
      selectedKeyHash={null}
      onSelect={() => {}}
      selection={selection}
      onSelection={() => {}}
      caption="Selected values are saved as this metric's index binding."
    />,
  );
}

test("says what selecting a value does and how wide an unselected key is", () => {
  pick({});
  expect(screen.getByText(/Selected values are saved/i)).toBeTruthy();
  expect(screen.getByText(/every value/i)).toBeTruthy();
  expect(screen.getByText(/2 of 2 combinations/i)).toBeTruthy();
});

test("a selected value is pressed and narrows the visible combinations", () => {
  pick({ eventName: ["\"login\""] });
  const toggles = screen.getAllByRole("button", { pressed: true });
  expect(toggles).toHaveLength(1);
  expect(screen.getByText(/1 of 2 combinations/i)).toBeTruthy();
  expect(screen.getByText(/1 of 2 selected/i)).toBeTruthy();
});

test("a selected value the catalog no longer observes stays visible so it can be cleared", () => {
  // Otherwise the binding is live, invisible, and filters every row away with
  // no chip left to click.
  pick({ eventName: ["\"signup\""] });
  expect(screen.getByText("signup")).toBeTruthy();
  expect(screen.getByText(/No combination matches these values/i)).toBeTruthy();
});