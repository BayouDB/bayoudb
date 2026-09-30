import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";

import type { ManagedUser, Role } from "@/components/console/api";

const { UsersView } = await import("@/components/console/users-view");
const { renderWithClient } = await import("@/components/console/test-utils");

afterEach(cleanup);

const role: Role = {
  id: "00000000-0000-4000-8000-000000000010",
  name: "Operator",
  description: "Can query metrics",
  system: false,
  permissions: ["queries:read"],
  namespaceAccess: { kind: "all" },
  userCount: 0,
  revision: 1,
};

const existing: ManagedUser = {
  id: "managed-user",
  name: "Existing operator",
  email: "existing@example.com",
  identityProviders: ["credential"],
  roles: [{ id: role.id, name: role.name }],
  status: "active",
  sessionCount: 1,
  revision: 1,
  createdAt: "2026-08-10T00:00:00Z",
};

test("users view lists identity details and provisions a required-reset local user", async () => {
  const user = userEvent.setup();
  const created: ManagedUser = {
    ...existing,
    id: "new-user",
    name: "New operator",
    email: "new@example.com",
    status: "password_change_required",
    sessionCount: 0,
    revision: 1,
  };
  const fetchMock = mock(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST") return Response.json(created);
    if (String(_input).includes("/roles")) return Response.json({ roles: [role] });
    return Response.json({ users: [existing] });
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  try {
    renderWithClient(<UsersView initialUsers={[existing]} initialRoles={[role]} canManageIdentities />);
    expect(screen.getByRole("table", { name: "Users" })).toBeTruthy();
    expect(screen.getByText("credential")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "New user" }));
    await user.type(screen.getByLabelText("Name"), "New operator");
    await user.type(screen.getByLabelText("Email"), "new@example.com");
    await user.type(screen.getByLabelText("Temporary password"), "temporary-password");
    await user.click(screen.getByRole("checkbox", { name: "Operator Can query metrics" }));
    await user.click(screen.getByRole("button", { name: "Create user" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true));
    const request = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(request?.[1] && (request[1] as RequestInit).body))).toEqual({
      name: "New operator",
      email: "new@example.com",
      temporaryPassword: "temporary-password",
      requirePasswordChange: true,
      roleIds: [role.id],
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
