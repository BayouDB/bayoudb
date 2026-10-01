import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { MembersView } from "./members-view";
import { renderWithClient } from "./test-utils";
import type { Role } from "./api";

afterEach(cleanup);
const role: Role = {
  id: "00000000-0000-4000-8000-000000000010",
  name: "Reader",
  description: "Can query metrics",
  system: false,
  permissions: ["queries:read"],
  namespaceAccess: { kind: "all" },
  userCount: 0,
  revision: 1,
};
test("organization administrators invite with roles without managing global credentials", async () => {
  const user = userEvent.setup();
  const fetchMock = mock(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST")
        return Response.json({ url: "http://localhost/join#secret" });
      if (String(input).includes("/roles"))
        return Response.json({ roles: [role] });
      if (String(input).includes("/invitations"))
        return Response.json({ invitations: [] });
      return Response.json({ users: [] });
    },
  );
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  try {
    renderWithClient(
      <MembersView
        initialUsers={[]}
        initialRoles={[role]}
        initialInvitations={[]}
        selfId="owner"
        organizationName="Acme"
      />,
    );
    expect(screen.queryByRole("button", { name: "Reset password" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Invite member" }));
    await user.type(screen.getByLabelText("Email"), "new@example.com");
    await user.click(screen.getByRole("button", { name: "Create invitation" }));
    expect(screen.getByRole("alert").textContent).toContain(
      "Select at least one role",
    );
    await user.click(
      screen.getByRole("checkbox", { name: "Reader Can query metrics" }),
    );
    await user.click(screen.getByRole("button", { name: "Create invitation" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Invitation link")).toBeTruthy(),
    );
    const request = fetchMock.mock.calls.find(
      ([, init]) => init?.method === "POST",
    );
    expect(request?.[0]).toBe("/api/control/organizations/invitations");
    expect(JSON.parse(String(request?.[1]?.body))).toEqual({
      email: "new@example.com",
      roleIds: [role.id],
    });
    expect(screen.queryByLabelText("Temporary password")).toBeNull();
    expect(screen.getByText(/No email has been sent/)).toBeTruthy();
  } finally {
    globalThis.fetch = originalFetch;
  }
});
