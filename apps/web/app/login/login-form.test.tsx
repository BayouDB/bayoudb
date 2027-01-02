import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";

mock.module("next/navigation", () => ({
  useRouter: () => ({ replace: () => {}, refresh: () => {} }),
}));

const { LoginForm } = await import("@/app/login/login-form");

afterEach(cleanup);

test("login sends the identifier wire contract and renders invalid credentials", async () => {
  const user = userEvent.setup();
  const fetchMock = mock(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({ error: { message: "Invalid credentials" } }, { status: 401 }));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  try {
    render(<LoginForm oauthQuery="exp=9999999999&sig=valid" />);
    await user.type(screen.getByLabelText("Email or administrator username"), "user@example.com");
    await user.type(screen.getByLabelText("Password"), "temporary-password");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBe(1));
    const init = (fetchMock.mock.calls[0] as unknown as [RequestInfo | URL, RequestInit | undefined] | undefined)?.[1];
    expect(JSON.parse(String(init?.body))).toEqual({
      identifier: "user@example.com",
      password: "temporary-password",
      oauth_query: "exp=9999999999&sig=valid",
    });
    expect((await screen.findByRole("alert")).textContent).toContain("Invalid username or password");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test.each([
  [403, "configured control-plane URL"],
  [429, "Too many sign-in attempts"],
  [503, "Sign-in service is unavailable"],
] as const)("login explains HTTP %i", async (status, message) => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = mock(async () => new Response(null, { status })) as unknown as typeof fetch;
    const user = userEvent.setup();
    render(<LoginForm initialIdentifier="admin" />);
    await user.type(screen.getByLabelText("Password"), "test-password");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect((await screen.findByRole("alert")).textContent).toContain(message);
  } finally {
    globalThis.fetch = original;
  }
});
