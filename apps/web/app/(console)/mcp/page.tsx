import Link from "next/link";

import { Surface, Toolbar, View, ViewHeader } from "@/components/console/primitives";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { readBayouAuthConfig } from "@/lib/auth/better-auth";

export const dynamic = "force-dynamic";

export default function McpInstructionsPage() {
  const { resource } = readBayouAuthConfig();

  return (
    <View>
      <ViewHeader
        title="Connect through MCP"
        caption="Connect an OAuth-capable MCP client to this deployment"
      />
      <Toolbar>
        <Badge variant="secondary">Streamable HTTP</Badge>
        <Badge variant="secondary">OAuth 2.1</Badge>
        <Badge variant="secondary">Protocol 2026-07-28</Badge>
      </Toolbar>
      <Surface pad label="MCP connection guide">
        <div className="grid max-w-3xl gap-3">
          <Card size="sm">
            <CardHeader>
              <CardTitle>Server address</CardTitle>
            </CardHeader>
            <CardContent>
              <code className="block break-all rounded-md border bg-muted/40 p-2.5 font-mono text-xs">
                {resource}
              </code>
            </CardContent>
          </Card>

          <Card size="sm">
            <CardHeader>
              <CardTitle>Connect your client</CardTitle>
            </CardHeader>
            <CardContent>
              <ol className="grid list-decimal gap-2 pl-5 text-sm">
                <li>
                  <strong>Add server</strong> — create a remote Streamable HTTP MCP server using the
                  displayed address.
                </li>
                <li>
                  <strong>Authorize</strong> — start the connection and let the client discover
                  BayouDB OAuth and open the browser.
                </li>
                <li>
                  <strong>Approve access</strong> — sign in with the BayouDB administrator account
                  and review and approve or deny the requested scopes.
                </li>
                <li>
                  <strong>Verify</strong> — return to the client and confirm BayouDB tools are
                  available.
                </li>
              </ol>
            </CardContent>
          </Card>

          <section className="grid gap-2.5" aria-labelledby="client-examples">
            <h2 id="client-examples" className="text-sm font-semibold">
              Client examples
            </h2>

            <Card size="sm">
              <CardHeader>
                <CardTitle>Claude Code</CardTitle>
              </CardHeader>
              <CardContent className="grid gap-2">
                <p className="text-sm text-muted-foreground">
                  Add the server, then complete the browser authorization when Claude Code asks.
                </p>
                <code className="block break-all rounded-md border bg-muted/40 p-2.5 font-mono text-xs whitespace-pre-wrap">
                  {`claude mcp add --transport http bayoudb ${resource}\nclaude mcp login bayoudb`}
                </code>
              </CardContent>
            </Card>

            <Card size="sm">
              <CardHeader>
                <CardTitle>Pi</CardTitle>
              </CardHeader>
              <CardContent className="grid gap-2">
                <p className="text-sm text-muted-foreground">
                  Add this HTTP server to <code className="font-mono">.omp/mcp.json</code>, then
                  authorize it from Pi.
                </p>
                <code className="block break-all rounded-md border bg-muted/40 p-2.5 font-mono text-xs whitespace-pre-wrap">
                  {`{\n  "mcpServers": {\n    "bayoudb": {\n      "type": "http",\n      "url": "${resource}"\n    }\n  }\n}\n\n/mcp reauth bayoudb`}
                </code>
              </CardContent>
            </Card>

            <Card size="sm">
              <CardHeader>
                <CardTitle>Codex</CardTitle>
              </CardHeader>
              <CardContent className="grid gap-2">
                <p className="text-sm text-muted-foreground">
                  Add this server to <code className="font-mono">~/.codex/config.toml</code>, then
                  start its OAuth login.
                </p>
                <code className="block break-all rounded-md border bg-muted/40 p-2.5 font-mono text-xs whitespace-pre-wrap">
                  {`[mcp_servers.bayoudb]\nurl = "${resource}"\n\ncodex mcp login bayoudb`}
                </code>
              </CardContent>
            </Card>
          </section>

          <Alert>
            <AlertDescription className="text-xs">
              Your client must support remote Streamable HTTP, OAuth discovery, and protocol
              2026-07-28; legacy SSE/GET clients cannot connect. Do not paste an ingestion key or a
              <code className="mx-1 font-mono">byq_</code>
              Query API key: <code className="font-mono">/api/mcp</code> accepts only OAuth bearer
              tokens obtained by the client, not browser cookies or static BayouDB keys.
            </AlertDescription>
          </Alert>

          <Card size="sm">
            <CardHeader>
              <CardTitle>After connecting</CardTitle>
            </CardHeader>
            <CardContent className="grid gap-3">
              <p className="text-sm text-muted-foreground">
                Approved clients appear in the existing Connected MCP clients section and can be
                disconnected there.
              </p>
              <Link className={buttonVariants({ variant: "outline", size: "sm" })} href="/settings">
                Manage connected clients
              </Link>
            </CardContent>
          </Card>
        </div>
      </Surface>
    </View>
  );
}
