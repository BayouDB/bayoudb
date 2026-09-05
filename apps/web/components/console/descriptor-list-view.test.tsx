import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";

import type { Descriptor } from "@/components/console/api";

const routerCalls: { replace: string[]; refresh: number } = { replace: [], refresh: 0 };

mock.module("next/navigation", () => ({
  useRouter: () => ({
    push: () => {},
    refresh: () => { routerCalls.refresh += 1; },
    replace: (href: string) => { routerCalls.replace.push(href); },
  }),
}));

// `mock.module` must run before the component graph is imported, so these are
// loaded dynamically; a static import would be hoisted above the mock.
const { DescriptorListView } = await import("@/components/console/descriptor-list-view");
const { renderWithClient } = await import("@/components/console/test-utils");

afterEach(() => {
  cleanup();
  routerCalls.replace = [];
  routerCalls.refresh = 0;
});

const checkout: Descriptor = {
  id: "00000000-0000-4000-8000-00000000000a",
  name: "Checkout",
  selectors: [{ path: "eventName", expected: { type: "string", value: "checkout" } }],
  enabled: true,
  samplingEnabled: false,
  samplingTtlHours: 168,
  revision: 4,
  timestampSource: "wall_clock",
  timestampPath: null,
  timestampEncoding: null,
  timestampFailurePolicy: null,
  definitions: [],
};
const login: Descriptor = { ...checkout, id: "00000000-0000-4000-8000-00000000000b", name: "Login", revision: 2 };

function renderList(options: { fetchMock: ReturnType<typeof mock>; canWrite?: boolean; initialNotice?: string }) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = options.fetchMock as unknown as typeof fetch;
  const result = renderWithClient(
    <DescriptorListView
      initialDescriptors={[checkout, login]}
      canRead
      canWrite={options.canWrite ?? true}
      initialNotice={options.initialNotice}
    />,
  );
  return { ...result, restore: () => { globalThis.fetch = originalFetch; } };
}

test("a read-only session offers no delete action and links to a read-only view", () => {
  const fetchMock = mock(async () => Response.json({ descriptors: [checkout, login] }));
  const { restore } = renderList({ fetchMock, canWrite: false });
  try {
    expect(screen.queryByRole("button", { name: /Delete descriptor/ })).toBeNull();
    expect(screen.queryByText("Delete…")).toBeNull();
    const link = screen.getByRole("link", { name: "View descriptor Checkout" });
    expect(link.textContent).toBe("View");
  } finally {
    restore();
  }
});

test("cancelling the delete dialog leaves every row in place", async () => {
  const user = userEvent.setup();
  const fetchMock = mock<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
    async () => Response.json({ descriptors: [checkout, login] }),
  );
  const { restore } = renderList({ fetchMock });
  try {
    await user.click(within(screen.getByRole("row", { name: /Checkout/ })).getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete descriptor…" }));
    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByText("Delete descriptor “Checkout”?")).toBeNull());
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes("revision=4"))).toBe(false);
    expect(screen.getByText("Checkout")).toBeTruthy();
    expect(screen.getByText("Login")).toBeTruthy();
  } finally {
    restore();
  }
});

test("a confirmed delete drops the row and reports the preserved history", async () => {
  const user = userEvent.setup();
  let removed = false;
  const fetchMock = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "DELETE") {
      removed = true;
      return Response.json({ value: { descriptorId: checkout.id, revision: 5 }, snapshotVersion: "2" });
    }
    return Response.json({ descriptors: removed ? [login] : [checkout, login] });
  });
  const { restore } = renderList({ fetchMock });
  try {
    await user.click(within(screen.getByRole("row", { name: /Checkout/ })).getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete descriptor…" }));
    await user.click(await screen.findByRole("button", { name: "Delete descriptor" }));

    await waitFor(() => {
      expect(screen.getByText("Descriptor deleted; associations and history were preserved.")).toBeTruthy();
    });
    expect(screen.queryByText("Checkout")).toBeNull();
    expect(screen.getByText("Login")).toBeTruthy();
    expect(routerCalls.refresh).toBeGreaterThan(0);
    const deleteCall = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "DELETE");
    expect(String(deleteCall?.[0])).toBe(`/api/control/descriptors/${checkout.id}?revision=4`);
  } finally {
    restore();
  }
});

test("a lifecycle conflict keeps the row and names the blocked metric", async () => {
  const user = userEvent.setup();
  const fetchMock = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "DELETE") {
      return Response.json({
        error: {
          code: "lifecycle_conflict",
          message: "Deleting this descriptor would unschedule enabled metrics",
          details: { definitions: [{ id: "d1", name: "checkout_latency" }] },
        },
      }, { status: 409 });
    }
    return Response.json({ descriptors: [checkout, login] });
  });
  const { restore } = renderList({ fetchMock });
  try {
    await user.click(within(screen.getByRole("row", { name: /Checkout/ })).getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete descriptor…" }));
    await user.click(await screen.findByRole("button", { name: "Delete descriptor" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("checkout_latency");
    expect(screen.getByText("Delete descriptor “Checkout”?")).toBeTruthy();
    expect(screen.getAllByText("Checkout").length).toBeGreaterThan(0);
  } finally {
    restore();
  }
});

test("an initial notice renders once and drops the query", async () => {
  const fetchMock = mock(async () => Response.json({ descriptors: [checkout, login] }));
  const { restore } = renderList({
    fetchMock,
    initialNotice: "Descriptor deleted; associations and history were preserved.",
  });
  try {
    expect(screen.getByText("Descriptor deleted; associations and history were preserved.")).toBeTruthy();
    await waitFor(() => expect(routerCalls.replace).toContain("/descriptors"));
    // The notice survives the URL cleanup.
    expect(screen.getByText("Descriptor deleted; associations and history were preserved.")).toBeTruthy();
  } finally {
    restore();
  }
});
