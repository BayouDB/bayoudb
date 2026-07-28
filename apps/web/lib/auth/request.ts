import "server-only";

import { ApplicationError } from "../errors/application-error";
import { requireSession, type Capability, type Principal } from "./session";

export function requireSameOrigin(request: Request): void {
  const origin = request.headers.get("origin");
  const configured = process.env.BAYOU_PUBLIC_ORIGIN;
  if (process.env.NODE_ENV === "production" && !configured) {
    throw new Error("BAYOU_PUBLIC_ORIGIN is required in production");
  }
  const expected = configured ? new URL(configured).origin : new URL(request.url).origin;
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
