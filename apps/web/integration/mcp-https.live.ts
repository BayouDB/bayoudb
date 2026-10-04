import { expect, test } from "bun:test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { FullStackFixture, PHASE4_ADMIN } from "./full-stack-fixture";

// Operator-run acceptance: requires mkcert, Caddy, and the shared database stack.
// The CA is private to this fixture; nothing is installed in a system trust store.
test("HTTPS demo supports discovery, secure login, OAuth, and authenticated MCP through Caddy", async () => {
  const savedEnvironment = { ...process.env };
  const directory = await mkdtemp(path.join(tmpdir(), "bayou-mcp-https-"));
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const publicOrigin = `https://127.0.0.1:${probe.port}`;
  probe.stop(true);
  const certFile = path.join(directory, "cert.pem");
  const keyFile = path.join(directory, "key.pem");
  let fixture: FullStackFixture | undefined;
  let proxy: ChildProcess | undefined;
  let proxyLogs = "";
  try {
    execFileSync("mkcert", ["-cert-file", certFile, "-key-file", keyFile, "127.0.0.1"], {
      env: { ...process.env, CAROOT: directory }, stdio: "pipe",
    });
    const caFile = path.join(directory, "rootCA.pem");
    const ca = await readFile(caFile, "utf8");
    process.env.NODE_EXTRA_CA_CERTS = caFile;
    process.env.BAYOU_DEMO_MODE = "1";
    fixture = await FullStackFixture.start({ configureStorage: false, publicOrigin });
    proxy = spawn("caddy", ["run", "--config", "../../scripts/demo.Caddyfile", "--adapter", "caddyfile"], {
      env: {
        ...process.env,
        XDG_DATA_HOME: directory,
        XDG_CONFIG_HOME: directory,
        BAYOU_PUBLIC_URL: publicOrigin,
        BAYOU_CONTROL_PLANE_URL: fixture.controlOrigin,
        BAYOU_DEMO_TLS_CERT: certFile,
        BAYOU_DEMO_TLS_KEY: keyFile,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    proxy.on("error", error => { proxyLogs += String(error); });
    proxy.stdout?.on("data", chunk => { proxyLogs = (proxyLogs + String(chunk)).slice(-16000); });
    proxy.stderr?.on("data", chunk => { proxyLogs = (proxyLogs + String(chunk)).slice(-16000); });
    const request = (pathname: string, init: RequestInit = {}) =>
      fetch(new URL(pathname, publicOrigin), { ...init, redirect: "manual", tls: { ca } });
    const deadline = Date.now() + 30_000;
    while (true) {
      if (proxy.exitCode !== null || Date.now() > deadline) throw new Error(`Caddy did not become ready: ${proxyLogs}`);
      try {
        if ((await request("/login")).ok) break;
      } catch { /* TLS listener is starting. */ }
      await Bun.sleep(100);
    }

    // Prove verification is enabled; this isolated CA is not in system roots.
    const untrusted = Bun.spawn(["node", "-e", "fetch(process.argv[1]).then(() => process.exit(1), () => process.exit(0))", publicOrigin], {
      env: { ...process.env, NODE_EXTRA_CA_CERTS: "" }, stdout: "pipe", stderr: "pipe",
    });
    expect(await untrusted.exited).toBe(0);
    const metadata = await (await request("/.well-known/oauth-authorization-server/api/auth")).json();
    expect(metadata.issuer).toBe(`${publicOrigin}/api/auth`);
    expect(metadata.token_endpoint).toBe(`${publicOrigin}/api/auth/oauth2/token`);
    expect(metadata.registration_endpoint).toBe(`${publicOrigin}/api/auth/oauth2/register`);
    expect(await (await request("/.well-known/oauth-protected-resource/api/mcp")).json()).toMatchObject({
      resource: `${publicOrigin}/api/mcp`, authorization_servers: [`${publicOrigin}/api/auth`],
    });

    const login = await request("/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json", origin: publicOrigin },
      body: JSON.stringify({ identifier: PHASE4_ADMIN.username, password: PHASE4_ADMIN.password }),
    });
    expect(login.status).toBe(200);
    expect(login.headers.get("set-cookie")).toContain("Secure");
    const cookie = login.headers.getSetCookie().map(value => value.split(";", 1)[0]).join("; ");
    const registration = await request(metadata.registration_endpoint, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "pi", redirect_uris: ["http://127.0.0.1:39679/callback"],
        grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    expect(registration.status).toBe(201);
    const client = await registration.json();
    expect(client.application_type).toBe("native");
    const verifier = "https-demo-pkce-verifier-abcdefghijklmnopqrstuvwxyz0123456789";
    const authorizeUrl = new URL(metadata.authorization_endpoint);
    authorizeUrl.search = new URLSearchParams({
      response_type: "code", client_id: client.client_id, redirect_uri: client.redirect_uris[0],
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
      scope: "queries:read offline_access", resource: `${publicOrigin}/api/mcp`, state: "https-demo-state",
    }).toString();
    const authorize = await request(authorizeUrl.href, { headers: { cookie } });
    expect(authorize.status).toBe(302);
    const consentUrl = new URL(authorize.headers.get("location")!, publicOrigin);
    expect(consentUrl.origin).toBe(publicOrigin);
    expect(consentUrl.pathname).toBe("/oauth/consent");
    const consent = await request("/api/auth/oauth2/consent", {
      method: "POST", headers: { "content-type": "application/json", cookie, origin: publicOrigin },
      body: JSON.stringify({ accept: true, oauth_query: consentUrl.search.slice(1) }),
    });
    expect(consent.status).toBe(200);
    const callback = new URL((await consent.json()).url);
    expect(callback.origin + callback.pathname).toBe(client.redirect_uris[0]);
    expect(callback.searchParams.get("state")).toBe("https-demo-state");
    const token = await request(metadata.token_endpoint, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code", client_id: client.client_id, code: callback.searchParams.get("code")!,
        code_verifier: verifier, redirect_uri: client.redirect_uris[0], resource: `${publicOrigin}/api/mcp`,
      }),
    });
    expect(token.status).toBe(200);
    const credentials = await token.json();
    const mcpRequest = (origin?: string) => request("/api/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json", accept: "application/json, text/event-stream",
        authorization: `Bearer ${credentials.access_token}`, "mcp-protocol-version": "2025-06-18",
        ...(origin ? { origin } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const tools = await mcpRequest();
    expect(tools.status).toBe(200); // Includes Node's remote HTTPS JWKS verification.
    expect(await tools.text()).toContain("query_metric");
    expect((await mcpRequest("https://untrusted.example")).status).toBe(403);
    const refresh = await request(metadata.token_endpoint, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token", client_id: client.client_id,
        refresh_token: credentials.refresh_token, resource: `${publicOrigin}/api/mcp`,
      }),
    });
    expect(refresh.status).toBe(200);
  } finally {
    if (proxy && proxy.exitCode === null) {
      proxy.kill("SIGTERM");
      await new Promise<void>(resolve => proxy!.once("exit", () => resolve()));
    }
    await fixture?.stop();
    process.env = savedEnvironment;
    await rm(directory, { recursive: true, force: true });
  }
}, 180_000);
