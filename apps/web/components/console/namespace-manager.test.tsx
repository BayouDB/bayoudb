import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";

import type { Namespace } from "@/components/console/api";

const routerCalls: { refresh: number } = { refresh: 0 };
mock.module("next/navigation", () => ({
  useRouter: () => ({ refresh: () => { routerCalls.refresh += 1; } }),
}));

const { NamespaceCreateDialog, NamespaceManager, DEFAULT_IMMUTABLE_REASON } = await import("@/components/console/namespace-manager");
const { renderWithClient } = await import("@/components/console/test-utils");

const defaultNamespace: Namespace = {
  id: "00000000-0000-4000-8000-000000000001",
  name: "default",
  isDefault: true,
  revision: 1,
  metricCount: 0,
  derivedMetricCount: 0,
};
const team: Namespace = {
  id: "00000000-0000-4000-8000-000000000002",
  name: "Team Blue",
  isDefault: false,
  revision: 4,
  metricCount: 0,
  derivedMetricCount: 0,
};

afterEach(() => {
  cleanup();
  routerCalls.refresh = 0;
});

function withFetch(fetchMock: ReturnType<typeof mock>) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return () => { globalThis.fetch = originalFetch; };
}

test("create dialog trims, submits, closes, and resets", async () => {
  const user = userEvent.setup();
  const created = { ...team, id: "00000000-0000-4000-8000-000000000003" };
  const fetchMock = mock<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async () => Response.json(created));
  const restore = withFetch(fetchMock);
  let open = true;
  try {
    const view = renderWithClient(<NamespaceCreateDialog open={open} onOpenChange={(next) => { open = next; }} onCreated={(namespace) => expect(namespace).toEqual(created)} />);
    await user.type(screen.getByLabelText("Namespace name"), "  Team Blue  ");
    await user.click(screen.getByRole("button", { name: "Create namespace" }));
    await waitFor(() => expect(open).toBe(false));
    const [, init] = fetchMock.mock.calls[0] ?? [];
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe(JSON.stringify({ name: "Team Blue" }));
    view.rerender(<NamespaceCreateDialog open={false} onOpenChange={(next) => { open = next; }} onCreated={() => {}} />);
    view.rerender(<NamespaceCreateDialog open onOpenChange={(next) => { open = next; }} onCreated={() => {}} />);
    expect((screen.getByLabelText("Namespace name") as HTMLInputElement).value).toBe("");
  } finally {
    restore();
  }
});

test("duplicate create retains input and renders the API error", async () => {
  const user = userEvent.setup();
  const fetchMock = mock(async () => Response.json({ error: { message: "Namespace name already exists" } }, { status: 409 }));
  const restore = withFetch(fetchMock);
  try {
    renderWithClient(<NamespaceCreateDialog open onOpenChange={() => {}} onCreated={() => {}} />);
    await user.type(screen.getByLabelText("Namespace name"), "Team Blue");
    await user.click(screen.getByRole("button", { name: "Create namespace" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Namespace name already exists");
    expect((screen.getByLabelText("Namespace name") as HTMLInputElement).value).toBe("Team Blue");
  } finally {
    restore();
  }
});

test("manager renders counts, protects default, and hides create when read-only", () => {
  const restore = withFetch(mock(async () => Response.json({ namespaces: [defaultNamespace, team] })));
  try {
    renderWithClient(<NamespaceManager initialNamespaces={[defaultNamespace, team]} canRead canWrite={false} />);
    expect(screen.getByRole("table", { name: "Namespaces" })).toBeTruthy();
    expect(screen.getByText("2")).toBeTruthy();
    const rename = screen.getByRole("button", { name: "Rename default" });
    expect((rename as HTMLButtonElement).disabled).toBe(true);
    expect(rename.getAttribute("title")).toBe(DEFAULT_IMMUTABLE_REASON);
    expect(screen.queryByRole("button", { name: "New namespace" })).toBeNull();
  } finally {
    restore();
  }
});

test("rename and empty delete send revisions, refresh, and report success", async () => {
  const user = userEvent.setup();
  let rows = [defaultNamespace, team];
  const fetchMock = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PATCH") {
      rows = [defaultNamespace, { ...team, name: "Team Green", revision: 5 }];
      return Response.json(rows[1]);
    }
    if (init?.method === "DELETE") {
      rows = [defaultNamespace];
      return Response.json({ namespaceId: team.id, revision: 5 });
    }
    return Response.json({ namespaces: rows });
  });
  const restore = withFetch(fetchMock);
  try {
    renderWithClient(<NamespaceManager initialNamespaces={rows} canRead canWrite />);
    await user.click(screen.getByRole("button", { name: "Rename Team Blue" }));
    await user.clear(screen.getByLabelText("Namespace name"));
    await user.type(screen.getByLabelText("Namespace name"), "Team Green");
    await user.click(screen.getByRole("button", { name: "Rename namespace" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")).toBe(true));
    const patch = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PATCH");
    expect(String(patch?.[1] && (patch[1] as RequestInit).body)).toContain('"revision":4');
    await user.click(within(screen.getByRole("row", { name: /Team Green/ })).getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete namespace…" }));
    await user.click(screen.getByRole("button", { name: "Delete namespace" }));
    await waitFor(() => expect(screen.queryByText("Team Green")).toBeNull());
    const deletion = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "DELETE");
    expect(String(deletion?.[0])).toBe(`/api/control/namespaces/${team.id}?revision=5`);
    expect(routerCalls.refresh).toBeGreaterThan(1);
  } finally {
    restore();
  }
});

test("non-empty delete keeps the row and reports live counts", async () => {
  const user = userEvent.setup();
  const occupied = { ...team, metricCount: 2, derivedMetricCount: 1 };
  const fetchMock = mock(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "DELETE") return Response.json({ error: { message: "Namespace is not empty", details: { metricCount: 2, derivedMetricCount: 1 } } }, { status: 409 });
    return Response.json({ namespaces: [defaultNamespace, occupied] });
  });
  const restore = withFetch(fetchMock);
  try {
    renderWithClient(<NamespaceManager initialNamespaces={[defaultNamespace, occupied]} canRead canWrite />);
    await user.click(within(screen.getByRole("row", { name: /Team Blue/ })).getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete namespace…" }));
    await user.click(screen.getByRole("button", { name: "Delete namespace" }));
    const alert = await screen.findByText(/2 metric\(s\) and 1 equation\(s\) still live here/);
    expect(alert.textContent).toContain("2 metric(s) and 1 equation(s) still live here.");
    expect(screen.getByText("Team Blue")).toBeTruthy();
  } finally {
    restore();
  }
});
