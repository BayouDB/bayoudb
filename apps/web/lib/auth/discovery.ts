import "server-only";

import { AUTH_BASE_PATH, MCP_PATH, readBayouAuthConfig } from "./better-auth";
import { getAuth } from "./runtime";

async function forwardMetadata(request: Request, internalPath: string): Promise<Response> {
  const target = new URL(internalPath, readBayouAuthConfig().publicUrl);
  const response = await getAuth().handler(new Request(target, {
    method: request.method,
    headers: request.headers,
  }));
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}

export function authorizationServerMetadata(request: Request): Promise<Response> {
  return forwardMetadata(
    request,
    `/.well-known/oauth-authorization-server${AUTH_BASE_PATH}`,
  );
}

export function protectedResourceMetadata(request: Request): Promise<Response> {
  return forwardMetadata(
    request,
    `/.well-known/oauth-protected-resource${MCP_PATH}`,
  );
}
