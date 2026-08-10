import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";

import type { Namespace, Role } from "@/components/console/api";

const { RolesView } = await import("@/components/console/roles-view");
const { renderWithClient } = await import("@/components/console/test-utils");

afterEach(cleanup);

const namespace: Namespace = {
  id: "00000000-0000-4000-8000-000000000001",
  name: "Team A",
  isDefault: true,
  revision: 1,
  metricCount: 0,
  derivedMetricCount: 0,
};

const administrator: Role = {
  id: "00000000-0000-4000-8000-000000000010",
  name: "Administrator",
  description: null,
  system: true,
  permissions: [],
  namespaceAccess: { kind: "all" },
  userCount: 1,
  revision: 1,
};

test("role editor groups scoped permissions and submits the implied read grant", async () => {
  const user = userEvent.setup();
  const created: Role = {
    id: "00000000-0000-4000-8000-000000000011",
    name: "Team editor",
    description: null,
    system: false,
    permissions: ["definitions:read", "definitions:write"],
    namespaceAccess: { kind: "selected", namespaceIds: [namespace.id] },
    userCount: 0,
    revision: 1,
  };
  const fetchMock = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "POST") return Response.json(created);
    if (url.includes("/namespaces")) return Response.json({ namespaces: [namespace] });
    return Response.json({ roles: [administrator] });
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  try {
    renderWithClient(<RolesView initialRoles={[administrator]} initialNamespaces={[namespace]} />);
    await user.click(screen.getByRole("button", { name: "New role" }));
    await user.type(screen.getByLabelText("Role name"), "Team editor");
    await user.click(screen.getByRole("radio", { name: "Selected namespaces" }));
    expect((screen.getByRole("radio", { name: "Selected namespaces" }) as HTMLInputElement).checked).toBe(true);
    await user.click(screen.getByRole("checkbox", { name: "Team A" }));
    await user.click(screen.getByRole("checkbox", { name: /Manage metrics/ }));
    expect(screen.getByRole("checkbox", { name: /View metrics/ }).getAttribute("data-disabled")).toBe("");
    await user.click(screen.getByRole("button", { name: "Create role" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true));
    const request = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(request?.[1] && (request[1] as RequestInit).body))).toEqual({
      name: "Team editor",
      permissions: ["definitions:read", "definitions:write"],
      namespaceAccess: { kind: "selected", namespaceIds: [namespace.id] },
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
