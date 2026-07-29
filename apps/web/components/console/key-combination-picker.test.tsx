import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import type { CatalogEntry, CatalogFacet } from "@/components/console/api";
import { KeyCombinationPicker } from "@/components/console/key-combination-picker";

const facets: CatalogFacet[] = [{
  path: "eventName",
  values: [{ value: "\"login\"", entries: 4 }, { value: "\"logout\"", entries: 1 }],
}];

const entries: CatalogEntry[] = [
  { keyHash: "1", keyValues: { eventName: "\"login\"" }, lastSeenAt: "2026-07-30T00:00:00Z", expiresAt: "2026-07-31T00:00:00Z", payloadBytes: 40 },
  { keyHash: "2", keyValues: { eventName: "\"logout\"" }, lastSeenAt: "2026-07-30T00:00:00Z", expiresAt: "2026-07-31T00:00:00Z", payloadBytes: 40 },
];

function render(selection: Record<string, string[]>) {
  return renderToStaticMarkup(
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
  const html = render({});
  expect(html).toContain("Selected values are saved as this metric&#x27;s index binding.");
  expect(html).toContain("every value");
  expect(html).toContain("2 of 2 combinations");
});

test("a selected value is pressed and narrows the visible combinations", () => {
  const html = render({ eventName: ["\"login\""] });
  expect(html).toContain("aria-pressed=\"true\"");
  expect(html).toContain("1 of 2 combinations");
  expect(html).toContain("1 of 2 selected");
});

test("a selected value the catalog no longer observes stays visible so it can be cleared", () => {
  // Otherwise the binding is live, invisible, and filters every row away with
  // no chip left to click.
  const html = render({ eventName: ["\"signup\""] });
  expect(html).toContain("signup");
  expect(html).toContain("No combination matches these values");
});
