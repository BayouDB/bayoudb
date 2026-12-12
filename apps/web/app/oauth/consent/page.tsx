import { listOrganizations } from "@/lib/auth/organizations";
import { eq } from "drizzle-orm";
import { AuthCard } from "@/components/auth-card";
import { notFound, redirect } from "next/navigation";

import {
  ALL_MCP_SCOPES,
  MCP_SCOPE_DESCRIPTIONS,
  type McpScope,
} from "@/lib/auth/better-auth";
import { signedOAuthQuery, type OAuthSearchParams } from "@/lib/auth/oauth-query";
import { hasPermission } from "@/lib/auth/authorization";
import { getSession } from "@/lib/auth/session";
import { getSystemDb } from "@/lib/db/client";
import { oauthClient } from "@/lib/db/schema";
import { ConsentForm, type ConsentScope } from "./consent-form";

type ConsentPageProps = {
  searchParams: Promise<OAuthSearchParams>;
};

function firstValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function isMcpScope(value: string): value is McpScope {
  return ALL_MCP_SCOPES.some((scope) => scope === value);
}

function requestedScopes(value: string | undefined): ConsentScope[] | null {
  const names = value?.split(" ").filter(Boolean) ?? [...ALL_MCP_SCOPES];
  const scopes: ConsentScope[] = [];
  for (const name of names) {
    if (name === "offline_access") {
      scopes.push({
        name,
        description: "Reconnect without asking for authorization again.",
      });
    } else if (isMcpScope(name)) {
      scopes.push({ name, description: MCP_SCOPE_DESCRIPTIONS[name] });
    } else {
      return null;
    }
  }
  return scopes;
}

function hostname(value: string): string | null {
  try {
    return new URL(value).hostname;
  } catch {
    return null;
  }
}

export default async function ConsentPage({ searchParams }: ConsentPageProps) {
  const query = await searchParams;
  const oauthQuery = signedOAuthQuery(query);
  const clientId = firstValue(query.client_id);
  const scopes = requestedScopes(firstValue(query.scope));
  if (!oauthQuery || !clientId || !scopes) notFound();
  const principal = await getSession();
  if (!principal) redirect(`/login?oauth_query=${encodeURIComponent(oauthQuery)}`);
  if (principal.passwordChangeRequired) {
    redirect(`/password/change?oauth_query=${encodeURIComponent(oauthQuery)}`);
  }
  const bayouScopes = scopes.filter((scope) => scope.name !== "offline_access");
  const eligible = bayouScopes.length > 0 && bayouScopes.every((scope) =>
    scope.name === "definitions:write"
      ? hasPermission(principal, "definitions:write") || hasPermission(principal, "namespaces:manage")
      : isMcpScope(scope.name) && hasPermission(principal, scope.name),
  );
  if (!eligible) notFound();

  const [client] = await getSystemDb()
    .select({ name: oauthClient.name, uri: oauthClient.uri })
    .from(oauthClient)
    .where(eq(oauthClient.clientId, clientId))
    .limit(1);
  if (!client) notFound();
  const clientName = client.name ?? hostname(clientId) ?? "MCP client";
  const clientHost = client.uri ? hostname(client.uri) : hostname(clientId);

  return (
    <AuthCard title={`Authorize ${clientName}`} description={clientHost ? `${clientHost} requests access to this organization.` : "An MCP client requests access to this organization."}>
      <p className="mb-3 text-sm">Organization: {(await listOrganizations(principal.subject)).find(org => org.id === principal.tenantId)?.name}</p>
      <ConsentForm oauthQuery={oauthQuery} scopes={scopes} />
    </AuthCard>
  );
}
