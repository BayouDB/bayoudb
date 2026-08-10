import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";

mock.module("next/navigation", () => ({
  useRouter: () => ({ replace: () => {}, refresh: () => {} }),
}));

const { PasswordChangeForm } = await import("@/app/password/change/password-change-form");

afterEach(cleanup);

test("password change sends the validated continuation and displays API errors", async () => {
  const user = userEvent.setup();
  const fetchMock = mock(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({ error: { message: "Invalid credentials" } }, { status: 401 }));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  try {
    render(<PasswordChangeForm oauthQuery="exp=9999999999&sig=valid" />);
    await user.type(screen.getByLabelText("Current password"), "temporary-password");
    await user.type(screen.getByLabelText("New password"), "new-password-123");
    await user.click(screen.getByRole("button", { name: "Change password" }));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBe(1));
    const init = (fetchMock.mock.calls[0] as unknown as [RequestInfo | URL, RequestInit | undefined] | undefined)?.[1];
    expect(JSON.parse(String(init?.body))).toEqual({
      currentPassword: "temporary-password",
      newPassword: "new-password-123",
      oauth_query: "exp=9999999999&sig=valid",
    });
    expect((await screen.findByRole("alert")).textContent).toContain("Invalid credentials");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
