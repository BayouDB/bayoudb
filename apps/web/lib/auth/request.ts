import "server-only";

import { readBayouAuthConfig } from "./better-auth";
import { ApplicationError } from "../errors/application-error";
import { requireSession, type Capability, type Principal } from "./session";

export function requireSameOrigin(request: Request): void {
  const origin = request.headers.get("origin");
  const expected = readBayouAuthConfig().publicUrl.origin;
  if (!origin || origin !== expected) {
    throw new ApplicationError("forbidden", "Same-origin request required");
  }
}

/** Authenticate before handlers obtain a database client. */
export async function authorizeControlRequest(
  request: Request,
  capability: Capability,
  mutation = false,
): Promise<Principal> {
  const principal = await requireSession(request, capability);
  if (mutation) requireSameOrigin(request);
  return principal;
}
