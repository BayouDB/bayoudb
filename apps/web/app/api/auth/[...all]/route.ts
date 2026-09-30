import { toNextJsHandler } from "better-auth/next-js";

import { omitDemoIssuerResponseRequirement } from "@/lib/auth/better-auth";
import { getAuth } from "@/lib/auth/runtime";

type AuthHandlers = ReturnType<typeof toNextJsHandler>;
let betterAuthHandlers: AuthHandlers | undefined;

function getBetterAuthHandlers(): AuthHandlers {
  betterAuthHandlers ??= toNextJsHandler(getAuth());
  return betterAuthHandlers;
}
const BLOCKED_PATHS: Record<string, true> = {
  "/sign-in/email": true,
  "/sign-up/email": true,
  "/request-password-reset": true,
  "/reset-password": true,
  "/verify-password": true,
  "/change-password": true,
  "/set-password": true,
  "/update-user": true,
  "/delete-user": true,
  "/change-email": true,
  "/send-verification-email": true,
  "/verify-email": true,
};

function isBlockedPath(request: Request) {
  const pathname = new URL(request.url).pathname;
  const authPath = pathname.slice("/api/auth".length) || "/";
  return authPath.startsWith("/organization/") || BLOCKED_PATHS[authPath] === true || authPath.startsWith("/reset-password/") || authPath.startsWith("/delete-user/");
}

async function dispatch(
  request: Request,
  handler: (request: Request) => Promise<Response>,
) {
  if (isBlockedPath(request)) {
    return Response.json(
      { error: { code: "not_found", message: "Not found" } },
      { status: 404, headers: { "Cache-Control": "private, no-store" } },
    );
  }
  const response = await omitDemoIssuerResponseRequirement(
    new URL(request.url).pathname,
    await handler(request),
  );
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}

export function GET(request: Request) {
  return dispatch(request, getBetterAuthHandlers().GET);
}

export function POST(request: Request) {
  return dispatch(request, getBetterAuthHandlers().POST);
}
