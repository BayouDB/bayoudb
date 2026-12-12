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
  const oauthQuery = signedOAuthQuery(params) ?? undefined;
  const email = !oauthQuery && typeof params.email === "string" ? params.email.slice(0, 254) : undefined;
  const session = await getSession();
  if (session?.passwordChangeRequired) {
    redirect(`/password/change${oauthQuery ? `?oauth_query=${encodeURIComponent(oauthQuery)}` : ""}`);
  }
  if (session) redirect("/");
  return (
    <AuthCard title="Sign in to BayouDB" description="Access your organization’s metrics workspace.">
      <LoginForm oauthQuery={oauthQuery} initialIdentifier={email} />
      {!oauthQuery && signupEnabled() && <p className="mt-4 text-center text-xs text-muted-foreground">New to BayouDB? <Link href="/signup" className="text-primary-text hover:underline">Create an organization</Link></p>}
    </AuthCard>
  );
}
