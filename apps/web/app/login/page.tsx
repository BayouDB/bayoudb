import { demoHosts } from "@/lib/auth/request";
import { headers } from "next/headers";
import { readBayouAuthConfig } from "@/lib/auth/better-auth";
import Link from "next/link";
import { signupEnabled } from "@/lib/auth/onboarding";
import { AuthCard } from "@/components/auth-card";
import { redirect } from "next/navigation";

import { signedOAuthQuery, type OAuthSearchParams } from "@/lib/auth/oauth-query";
import { getSession } from "@/lib/auth/session";
import { LoginForm } from "./login-form";

type LoginPageProps = {
  searchParams: Promise<OAuthSearchParams>;
};

export default async function LoginPage({ searchParams }: LoginPageProps) {
  const params = await searchParams;
  const oauthQuery = signedOAuthQuery(params) ?? (typeof params.oauth_query === "string" ? params.oauth_query : undefined);
  const email = !oauthQuery && typeof params.email === "string" ? params.email.slice(0, 254) : undefined;
  if (process.env.BAYOU_DEMO_MODE === "1") {
    // Navigate before credentials are entered. Keep internal readiness probes
    // on the loopback port, including when the public origin terminates TLS.
    const request = await headers();
    const { publicUrl } = readBayouAuthConfig();
    const host = request.get("host")?.toLowerCase() ?? "";
    if ((request.get("accept")?.includes("text/html") || request.has("sec-fetch-dest") || oauthQuery)
        && host !== publicUrl.host && (oauthQuery || !demoHosts(publicUrl).includes(host))) {
      const login = new URL("/login", publicUrl);
      if (oauthQuery) login.searchParams.set("oauth_query", oauthQuery);
      else if (email) login.searchParams.set("email", email);
      redirect(login.href);
    }
  }
  const session = await getSession();
  if (session?.passwordChangeRequired) {
    redirect(`/password/change${oauthQuery ? `?oauth_query=${encodeURIComponent(oauthQuery)}` : ""}`);
  }
  if (session && !oauthQuery) redirect("/");
  return (
    <AuthCard title="Sign in to BayouDB" description="Access your organization’s metrics workspace.">
      <LoginForm oauthQuery={oauthQuery} initialIdentifier={email} />
      {!oauthQuery && signupEnabled() && <p className="mt-4 text-center text-xs text-muted-foreground">New to BayouDB? <Link href="/signup" className="text-primary-text hover:underline">Create an organization</Link></p>}
    </AuthCard>
  );
}
