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
  const fetchMock = mock(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({ error: { message: "Password update failed" } }, { status: 400 }));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  try {
    render(<PasswordChangeForm oauthQuery="exp=9999999999&sig=valid" />);
    expect(screen.queryByLabelText("Current password")).toBeNull();
    await user.type(screen.getByLabelText("New password"), "new-password-123");
    await user.type(screen.getByLabelText("Confirm new password"), "new-password-123");
    await user.click(screen.getByRole("button", { name: "Change password" }));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBe(1));
    const init = (fetchMock.mock.calls[0] as unknown as [RequestInfo | URL, RequestInit | undefined] | undefined)?.[1];
    expect(JSON.parse(String(init?.body))).toEqual({
      newPassword: "new-password-123",
      confirmPassword: "new-password-123",
      oauth_query: "exp=9999999999&sig=valid",
    });
    expect((await screen.findByRole("alert")).textContent).toContain("Password update failed");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("password change rejects a mismatched confirmation before submitting", async () => {
  const user = userEvent.setup();
  const fetchMock = mock(async () => Response.json({}));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  try {
    render(<PasswordChangeForm />);
    await user.type(screen.getByLabelText("New password"), "new-password-123");
    await user.type(screen.getByLabelText("Confirm new password"), "different-password");
    await user.click(screen.getByRole("button", { name: "Change password" }));
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await screen.findByRole("alert")).textContent).toContain("match");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
