import Link from "next/link";
import { signupEnabled } from "@/lib/auth/onboarding";
import Image from "next/image";
import { redirect } from "next/navigation";

import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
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
    <main className="grid h-dvh place-items-center p-4">
      <Card className="w-full max-w-[22rem] [--card-spacing:--spacing(5)]">
        <CardHeader className="gap-2">
          <span className="flex items-center gap-2">
            <Image
              src="/brand/bayoudb-gator.png"
              alt=""
              width={40}
              height={40}
              className="size-8 shrink-0 object-contain [image-rendering:pixelated]"
              priority
            />
            <strong className="text-sm">BayouDB</strong>
          </span>
          <h1 className="text-[15px] leading-snug font-semibold">Sign in to BayouDB</h1>
          <CardDescription className="text-xs">
            Sign in to your organization’s metrics workspace.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <LoginForm oauthQuery={oauthQuery} initialIdentifier={email} />
          {!oauthQuery && signupEnabled() && <p className="mt-4 text-center text-xs text-muted-foreground">New to BayouDB? <Link href="/signup" className="text-primary-text hover:underline">Create an organization</Link></p>}
        </CardContent>
      </Card>
    </main>
  );
}
