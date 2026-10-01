import { afterEach, expect, test } from "bun:test";
import { cleanup, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { PlatformUsersView, type PlatformUser } from "./platform-users-view";
import { renderWithClient } from "./test-utils";

afterEach(cleanup);
const existing: PlatformUser = {
  id: "managed-user",
  name: "Existing operator",
  email: "existing@example.com",
  identityProviders: ["credential"],
  roles: [],
  organizations: [
    { id: "a", name: "Acme" },
    { id: "b", name: "Northstar" },
  ],
  status: "active",
  sessionCount: 1,
  revision: 1,
  createdAt: "2026-08-10T00:00:00Z",
};
test("platform directory shows organization memberships and explains global account actions", async () => {
  const user = userEvent.setup();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    Response.json({ users: [existing] })) as unknown as typeof fetch;
  try {
    renderWithClient(<PlatformUsersView initialUsers={[existing]} />);
    expect(screen.getByText("Acme, Northstar")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Edit roles" })).toBeNull();
    expect(screen.queryByRole("button", { name: "New user" })).toBeNull();
    await user.type(
      screen.getByLabelText("Search platform users"),
      "Northstar",
    );
    expect(screen.getByText("Existing operator")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Reset password" }));
    expect(screen.getByText(/Across all organizations/)).toBeTruthy();
  } finally {
    globalThis.fetch = originalFetch;
  }
});
