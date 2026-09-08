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
import { newMetricAssociation } from "@/lib/ui/metric-scope";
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

test("key choices filter each other, all-values search offers an escape, and selections survive unmatched combinations", async () => {
  const user = userEvent.setup();
  const shared = {
    ...descriptors[0]!,
    selectors: [{ path: "appName" }, { path: "eventName" }],
  };
  const requests: {
    groupBy: string;
    keyFilters: { path: string; values: string[] }[];
  }[] = [];
  globalThis.fetch = mock(
    async (_input: RequestInfo | URL, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body));
      requests.push(request);
      return Response.json({
        groups: (request.groupBy === "appName"
          ? ["checkout", "billing"]
          : ["payment.completed"]
        ).map((value) => ({ value: JSON.stringify(value), entries: 1 })),
        examples: [],
        nextCursor: null,
      });
    },
  ) as unknown as typeof fetch;
  function PairScope() {
    const [associations, setAssociations] = useState([
      newMetricAssociation(shared),
    ]);
    return (
      <>
        <MetricEventScope
          descriptors={[shared]}
          associations={associations}
          onChange={setAssociations}
          canReadSamples
        />
        <output aria-label="Saved scope">{JSON.stringify(associations)}</output>
      </>
    );
  }
  renderWithClient(<PairScope />);
  expect(requests).toHaveLength(0);
  await user.click(
    screen.getByRole("button", { name: "Choose values for appName" }),
  );
  expect(
    screen
      .getByRole("button", { name: "Choose values for appName" })
      .getAttribute("aria-expanded"),
  ).toBe("true");
  await waitFor(() =>
    expect(
      requests.some((request) => request.groupBy === "appName"),
    ).toBeTrue(),
  );
  await waitFor(() =>
    expect(
      screen.getByLabelText("Observed appName values").textContent,
    ).toContain("checkout"),
  );
  await user.click(
    await screen.findByRole("checkbox", { name: 'appName "checkout"' }),
  );
  await user.click(
    screen.getByRole("button", { name: "Choose values for eventName" }),
  );
  await user.click(
    await screen.findByRole("checkbox", {
      name: 'eventName "payment.completed"',
    }),
  );
  expect(
    requests.findLast((r) => r.groupBy === "eventName")?.keyFilters,
  ).toEqual([{ path: "appName", values: ['"checkout"'] }]);
  await user.click(
    screen.getByRole("button", { name: "Choose values for appName" }),
  );
  await waitFor(() =>
    expect(
      requests.findLast((r) => r.groupBy === "appName")?.keyFilters,
    ).toEqual([{ path: "eventName", values: ['"payment.completed"'] }]),
  );
  await user.click(
    screen.getAllByRole("button", { name: "Show all observed values" })[0]!,
  );
  await waitFor(() =>
    expect(
      requests.findLast((r) => r.groupBy === "appName")?.keyFilters,
    ).toEqual([]),
  );
  await user.click(
    screen.getByRole("button", { name: 'Remove appName "checkout"' }),
  );
  await user.click(screen.getByRole("checkbox", { name: 'appName "billing"' }));
  const saved = JSON.parse(screen.getByLabelText("Saved scope").textContent!);
  expect(saved[0].keyBinding).toContainEqual({
    path: "eventName",
    values: [{ type: "string", value: "payment.completed" }],
  });
  expect(saved[0].keyBinding).toContainEqual({
    path: "appName",
    values: [{ type: "string", value: "billing" }],
  });
  expect(
    screen.getByText('Values observed with appName = "billing"'),
  ).toBeTruthy();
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

test("search keeps old choices visible but disabled until the matching response arrives", async () => {
  const user = userEvent.setup();
  let finishSearch: ((response: Response) => void) | undefined;
  const requests: string[] = [];
  globalThis.fetch = mock(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body));
    requests.push(request.search);
    if (request.search) return new Promise<Response>((resolve) => { finishSearch = resolve; });
    return Response.json({ groups: [{ value: '"checkout"', entries: 1 }], examples: [], nextCursor: null });
  }) as unknown as typeof fetch;
  renderWithClient(<Scope canReadSamples />);
  await user.click(screen.getByRole("button", { name: "Choose specific values for eventName" }));
  const oldChoice = await screen.findByRole("checkbox", { name: 'eventName "checkout"' });
  await waitFor(() => expect(oldChoice.getAttribute("aria-disabled")).not.toBe("true"));
  const search = screen.getByLabelText("Search values for eventName");
  fireEvent.change(search, { target: { value: "inv" } });
  fireEvent.change(search, { target: { value: "invoice" } });
  expect((search as HTMLInputElement).value).toBe("invoice");
  expect(screen.getByRole("checkbox", { name: 'eventName "checkout"' }).getAttribute("aria-disabled")).toBe("true");
  await waitFor(() => expect(finishSearch).toBeDefined());
  expect(requests).toEqual(["", "invoice"]);
  expect(screen.getByRole("checkbox", { name: 'eventName "checkout"' }).getAttribute("aria-disabled")).toBe("true");
  await user.click(oldChoice);
  expect(screen.getByLabelText("Saved scope").textContent).toContain('"values":[]');
  finishSearch!(Response.json({ groups: [{ value: '"invoice.paid"', entries: 1 }], examples: [], nextCursor: null }));
  const freshChoice = await screen.findByRole("checkbox", { name: 'eventName "invoice.paid"' });
  await waitFor(() => expect(freshChoice.getAttribute("aria-disabled")).not.toBe("true"));
  expect(screen.queryByRole("checkbox", { name: 'eventName "checkout"' })).toBeNull();
  await user.click(freshChoice);
  expect(screen.getByLabelText("Saved scope").textContent).toContain('"value":"invoice.paid"');
});

test("replacement replaces the association; specific empty values never become a wildcard", async () => {
  const user = userEvent.setup();
  renderWithClient(<Scope />);
  await user.click(
    screen.getByRole("button", {
      name: "Choose specific values for eventName",
    }),
  );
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
    screen.getByRole("button", { name: "Use any value for eventName" }),
  ).toBeTruthy();
  await user.click(screen.getByLabelText("Replace descriptor 1"));
  await user.click(screen.getByRole("option", { name: "Second" }));
  expect(JSON.parse(screen.getByLabelText("Saved scope").textContent!)).toEqual(
    [
      {
        descriptorId: descriptors[1]!.id,
        keyBinding: [{ path: "eventName", values: [] }],
      },
    ],
  );
  await user.click(
    screen.getByRole("button", { name: "Add another descriptor" }),
  );
  await user.click(screen.getByLabelText("Choose descriptor"));
  await user.click(screen.getByRole("option", { name: "First" }));
  expect(JSON.parse(screen.getByLabelText("Saved scope").textContent!)).toEqual(
    [
      {
        descriptorId: descriptors[1]!.id,
        keyBinding: [{ path: "eventName", values: [] }],
      },
      {
        descriptorId: descriptors[0]!.id,
        keyBinding: [{ path: "eventName", values: [] }],
      },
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
  await user.click(
    screen.getByRole("button", {
      name: "Choose specific values for eventName",
    }),
  );
  await screen.findByRole("checkbox", { name: /"checkout"/ });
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
      "checkbox",
      { name: /rare.last/ },
    ),
  );
  expect(screen.getByLabelText("Saved scope").textContent).toContain(
    '"value":"rare.last"',
  );
});
