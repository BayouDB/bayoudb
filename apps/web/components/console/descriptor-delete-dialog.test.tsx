import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";

import type { Descriptor } from "@/components/console/api";

mock.module("next/navigation", () => ({ useRouter: () => ({ push: () => {}, refresh: () => {}, replace: () => {} }) }));

// `mock.module` must run before the component graph is imported, so these are
// loaded dynamically; a static import would be hoisted above the mock.
const { DescriptorDeleteDialog } = await import("@/components/console/descriptor-delete-dialog");
const { renderWithClient } = await import("@/components/console/test-utils");

afterEach(cleanup);

const descriptor: Descriptor = {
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

function renderDialog(options: {
  fetchMock: ReturnType<typeof mock>;
  onDeleted?: (id: string) => void;
  onOpenChange?: (open: boolean) => void;
  overrides?: Partial<Descriptor>;
}) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = options.fetchMock as unknown as typeof fetch;
  const result = renderWithClient(
    <DescriptorDeleteDialog
      descriptor={{ ...descriptor, ...options.overrides }}
      open
      onOpenChange={options.onOpenChange ?? (() => {})}
      onDeleted={options.onDeleted ?? (() => {})}
    />,
  );
  return { ...result, restore: () => { globalThis.fetch = originalFetch; } };
}

test("cancelling closes the dialog and sends no request", async () => {
  const user = userEvent.setup();
  const fetchMock = mock(async () => Response.json({}));
  const opens: boolean[] = [];
  const { restore } = renderDialog({ fetchMock, onOpenChange: (next) => opens.push(next) });
  try {
    expect(screen.getByText("Delete descriptor “Checkout”?")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(opens).toEqual([false]);
    expect(fetchMock.mock.calls).toHaveLength(0);
  } finally {
    restore();
  }
});

test("Escape closes the dialog and sends no request", async () => {
  const user = userEvent.setup();
  const fetchMock = mock(async () => Response.json({}));
  const opens: boolean[] = [];
  const { restore } = renderDialog({ fetchMock, onOpenChange: (next) => opens.push(next) });
  try {
    await user.keyboard("{Escape}");
    expect(opens).toEqual([false]);
    expect(fetchMock.mock.calls).toHaveLength(0);
  } finally {
    restore();
  }
});

test("the blocked-metric note appears only when metrics are attached", () => {
  const fetchMock = mock(async () => Response.json({}));
  const { restore, rerender } = renderDialog({ fetchMock });
  try {
    expect(screen.queryByText(/blocked only if an enabled metric/i)).toBeNull();
    rerender(
      <DescriptorDeleteDialog
        descriptor={{ ...descriptor, definitions: [{ id: "d1", namespaceId: "00000000-0000-4000-8000-000000000001", namespaceName: "default", name: "checkout_latency", enabled: true, inheritsTimestamp: false }] }}
        open
        onOpenChange={() => {}}
        onDeleted={() => {}}
      />,
    );
    expect(screen.getByText(/blocked only if an enabled metric/i)).toBeTruthy();
  } finally {
    restore();
  }
});

test("confirming deletes at the current revision and reports the id", async () => {
  const user = userEvent.setup();
  const fetchMock = mock(async () => Response.json({ value: { descriptorId: descriptor.id, revision: 5 }, snapshotVersion: "2" }));
  const deleted: string[] = [];
  const { restore } = renderDialog({ fetchMock, onDeleted: (id) => deleted.push(id) });
  try {
    await user.click(screen.getByRole("button", { name: "Delete descriptor" }));
    await waitFor(() => expect(deleted).toEqual([descriptor.id]));
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(url)).toBe(`/api/control/descriptors/${descriptor.id}?revision=4`);
    expect(init.method).toBe("DELETE");
  } finally {
    restore();
  }
});

test("an in-flight delete cannot be abandoned", async () => {
  const user = userEvent.setup();
  const gate = Promise.withResolvers<Response>();
  const fetchMock = mock(() => gate.promise);
  const opens: boolean[] = [];
  const { restore } = renderDialog({ fetchMock, onOpenChange: (next) => opens.push(next) });
  try {
    await user.click(screen.getByRole("button", { name: "Delete descriptor" }));
    const confirm = await screen.findByRole("button", { name: "Deleting…" });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();

    await user.keyboard("{Escape}");
    expect(opens).toEqual([]);

    gate.resolve(Response.json({ value: { descriptorId: descriptor.id, revision: 5 }, snapshotVersion: "2" }));
    // React Query notifies subscribers on a macrotask, so yield to real timers
    // before reading the settled state.
    const settled = Promise.withResolvers<void>();
    setTimeout(settled.resolve, 50);
    await settled.promise;
    expect(screen.queryByRole("button", { name: "Deleting…" })).toBeNull();
  } finally {
    restore();
  }
});

test("a lifecycle conflict keeps the dialog open and names only validated metrics", async () => {
  const user = userEvent.setup();
  const fetchMock = mock(async () => Response.json({
    error: {
      code: "lifecycle_conflict",
      message: "Deleting this descriptor would unschedule enabled metrics",
      details: {
        definitions: [
          { id: "d1", name: "checkout_latency" },
          { id: "d2" },
          "login_rate",
          { id: 7, name: "Bogus" },
        ],
      },
    },
  }, { status: 409 }));
  const deleted: string[] = [];
  const { restore } = renderDialog({ fetchMock, onDeleted: (id) => deleted.push(id) });
  try {
    await user.click(screen.getByRole("button", { name: "Delete descriptor" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Deleting this descriptor would unschedule enabled metrics");
    expect(alert.textContent).toContain("Assign another active descriptor or disable these metrics first:");
    expect(alert.querySelectorAll("li")).toHaveLength(1);
    expect(alert.textContent).toContain("checkout_latency");
    expect(alert.textContent).not.toContain("login_rate");
    expect(alert.textContent).not.toContain("Bogus");
    // Still open, and retrying after reassigning remains possible.
    expect(screen.getByText("Delete descriptor “Checkout”?")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Delete descriptor" }) as HTMLButtonElement).disabled).toBe(false);
    expect(deleted).toEqual([]);
  } finally {
    restore();
  }
});

test("a stale revision keeps the dialog open and disables retry", async () => {
  const user = userEvent.setup();
  const fetchMock = mock(async () => Response.json({
    error: { code: "conflict", message: "Descriptor was changed by another request" },
  }, { status: 409 }));
  const { restore } = renderDialog({ fetchMock });
  try {
    await user.click(screen.getByRole("button", { name: "Delete descriptor" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Descriptor was changed by another request");
    expect(alert.textContent).toContain("Close and review the latest descriptor before trying again.");
    await waitFor(() => {
      expect((screen.getByRole("button", { name: "Delete descriptor" }) as HTMLButtonElement).disabled).toBe(true);
    });
    expect(screen.getByText("Delete descriptor “Checkout”?")).toBeTruthy();
  } finally {
    restore();
  }
});
