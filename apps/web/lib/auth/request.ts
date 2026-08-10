import "server-only";

import { readBayouAuthConfig } from "./better-auth";
import { ApplicationError } from "../errors/application-error";
import { requireSession, type BrowserPrincipal } from "./session";

export function requireSameOrigin(request: Request): void {
  const origin = request.headers.get("origin");
  const expected = readBayouAuthConfig().publicUrl.origin;
  if (!origin || origin !== expected) {
    throw new ApplicationError("forbidden", "Same-origin request required");
  }
}

/** Authenticate and apply CSRF protection before a handler parses its body. */
export async function authenticateControlRequest(
  request: Request,
  mutation = false,
): Promise<BrowserPrincipal> {
  const principal = await requireSession(request);
  if (mutation) requireSameOrigin(request);
  return principal;
}

