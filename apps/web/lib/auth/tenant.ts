import "server-only";
import { redirect } from "next/navigation";
import { withTenant } from "../db/client";
import { errorResponse } from "../errors/http";
import { getSession, requireSession } from "./session";
import { authorizeQueryRequest } from "./query";

export async function tenantRoute(
  request: Request,
  run: () => Promise<Response>,
): Promise<Response> {
  try {
    const principal = await requireSession(request);
    return await withTenant(principal.tenantId, run);
  } catch (error) {
    return errorResponse(error);
  }
}

export async function tenantQueryRoute(
  request: Request,
  run: () => Promise<Response>,
): Promise<Response> {
  try {
    const principal = await authorizeQueryRequest(request);
    return await withTenant(principal.tenantId, run);
  } catch (error) {
    return errorResponse(error);
  }
}

// Each server component is scoped independently; a layout's async context is
// not inherited when React renders its children.
export async function tenantPage<T>(run: () => Promise<T>): Promise<T> {
  const principal = await getSession();
  if (!principal) redirect("/login");
  if (principal.passwordChangeRequired) redirect("/password/change");
  return withTenant(principal.tenantId, run);
}
