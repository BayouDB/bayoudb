import "server-only";

import { hostname } from "node:os";
import { readBayouAuthConfig } from "./better-auth";
import { ApplicationError } from "../errors/application-error";
import { requireSession, type BrowserPrincipal } from "./session";

function isHttpLauncher(publicUrl: URL) {
  return process.env.BAYOU_DEMO_MODE === "1" && publicUrl.protocol === "http:"
    && process.env.BAYOU_DEMO_HOST?.toLowerCase() === publicUrl.hostname;
}

export function demoHosts(publicUrl: URL): string[] {
  const hosts = [publicUrl.host];
  if (isHttpLauncher(publicUrl)) {
    const port = publicUrl.port ? `:${publicUrl.port}` : "";
    hosts.push("localhost" + port, "127.0.0.1" + port);
    if (!["127.0.0.1", "localhost"].includes(publicUrl.hostname)) {
      const name = hostname().toLowerCase();
      if (/^[a-z0-9][a-z0-9.-]*$/.test(name)) hosts.push(name + port);
    }
  }
  return hosts;
}

export function requireSameOrigin(request: Request): void {
  const origin = request.headers.get("origin");
  const { publicUrl } = readBayouAuthConfig();
  if (isHttpLauncher(publicUrl)) {
    const host = request.headers.get("host")?.toLowerCase() ?? new URL(request.url).host;
    if (demoHosts(publicUrl).includes(host) && origin === `http://${host}`) return;
  } else if (origin === publicUrl.origin) return;
  throw new ApplicationError("forbidden", "Same-origin request required");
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

