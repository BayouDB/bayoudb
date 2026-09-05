import { afterEach, expect, mock, test } from "bun:test";
import { useState } from "react";
import {
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MetricEventScope } from "./metric-event-scope";
import { renderWithClient } from "./test-utils";
import type { Descriptor } from "./api";
import type { DefinitionDescriptor } from "@/lib/db/metadata-types";
const descriptors: Descriptor[] = ["First", "Second"].map((name, i) => ({
  id: `00000000-0000-4000-8000-00000000000${i + 1}`,
  name,
  description: null,
  enabled: true,
  revision: 1,
  selectors: [{ path: "eventName" }],
  definitions: [],
  timestampSource: "wall_clock",
  timestampPath: null,
  timestampEncoding: null,
  timestampFailurePolicy: null,
}));
const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});
function Scope({ canReadSamples = false }: { canReadSamples?: boolean }) {
  const [associations, setAssociations] = useState<DefinitionDescriptor[]>([
    { descriptorId: descriptors[0]!.id },
  ]);
  return (
    <>
      <MetricEventScope
        descriptors={descriptors}
        associations={associations}
        onChange={setAssociations}
        canReadSamples={canReadSamples}
      />
      <output aria-label="Saved scope">{JSON.stringify(associations)}</output>
    </>
  );
}
test("replacement replaces the association; specific empty values never become a wildcard", async () => {
  const user = userEvent.setup();
  renderWithClient(<Scope />);
  await user.click(screen.getByRole("button", { name: "Specific values" }));
  await user.type(
    screen.getByLabelText("Custom value for eventName"),
    "checkout",
  );
  await user.click(screen.getByRole("button", { name: "Add value" }));
  expect(screen.getByLabelText("Saved scope").textContent).toContain(
    '"value":"checkout"',
  );
  await user.click(
    screen.getByRole("button", { name: 'Remove eventName "checkout"' }),
  );
  expect(screen.getByLabelText("Saved scope").textContent).toContain(
    '"values":[]',
  );
  expect(
    screen
      .getByRole("button", { name: "Specific values" })
      .getAttribute("aria-pressed"),
  ).toBe("true");
  await user.click(screen.getByLabelText("Replace descriptor 1"));
  await user.click(screen.getByRole("option", { name: "Second" }));
  expect(JSON.parse(screen.getByLabelText("Saved scope").textContent!)).toEqual(
    [{ descriptorId: descriptors[1]!.id }],
  );
  await user.click(
    screen.getByRole("button", { name: "Add another descriptor" }),
  );
  await user.click(screen.getByLabelText("Choose descriptor"));
  await user.click(screen.getByRole("option", { name: "First" }));
  expect(JSON.parse(screen.getByLabelText("Saved scope").textContent!)).toEqual(
    [
      { descriptorId: descriptors[1]!.id },
      { descriptorId: descriptors[0]!.id },
    ],
  );
});
test("observed values are paged and search resets the cursor; only an explicit value changes scope", async () => {
  const user = userEvent.setup();
  const requests: Record<string, unknown>[] = [];
  globalThis.fetch = mock(
    async (_input: RequestInfo | URL, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body));
      requests.push(request);
      return Response.json({
        groups: [
          { value: request.search ? '"rare.last"' : '"checkout"', entries: 1 },
        ],
        examples: [],
        nextCursor: "next-page",
      });
    },
  ) as unknown as typeof fetch;
  renderWithClient(<Scope canReadSamples />);
  await user.click(screen.getByRole("button", { name: "Specific values" }));
  await screen.findByRole("button", { name: /"checkout"/ });
  await user.click(screen.getByRole("button", { name: "More values" }));
  await waitFor(() => expect(requests.at(-1)?.cursor).toBe("next-page"));
  fireEvent.change(screen.getByLabelText("Search values for eventName"), {
    target: { value: "rare.last" },
  });
  await waitFor(() =>
    expect(requests.at(-1)).toMatchObject({
      descriptorId: descriptors[0]!.id,
      groupBy: "eventName",
      search: "rare.last",
      limit: 20,
    }),
  );
  expect(requests.at(-1)?.cursor).toBeUndefined();
  expect(screen.getByLabelText("Saved scope").textContent).toContain(
    '"values":[]',
  );
  await user.click(
    within(screen.getByLabelText("Observed eventName values")).getByRole(
      "button",
      { name: /rare.last/ },
    ),
  );
  expect(screen.getByLabelText("Saved scope").textContent).toContain(
    '"value":"rare.last"',
  );
});
