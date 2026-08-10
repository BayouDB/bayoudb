import Image from "next/image";
import { redirect } from "next/navigation";

import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { DEPLOYMENT_ADMIN_USER_ID } from "@/lib/auth/better-auth";
import { getSession } from "@/lib/auth/session";
import { PasswordChangeForm } from "./password-change-form";

type PasswordChangePageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

function firstValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default async function PasswordChangePage({ searchParams }: PasswordChangePageProps) {
  const query = await searchParams;
  const oauthQuery = firstValue(query.oauth_query);
  const session = await getSession();
  if (!session) redirect(`/login${oauthQuery ? `?oauth_query=${encodeURIComponent(oauthQuery)}` : ""}`);
  if (session.subject === DEPLOYMENT_ADMIN_USER_ID || !session.passwordChangeRequired) redirect("/");
  return (
    <main className="grid h-dvh place-items-center p-4">
      <Card className="w-full max-w-[22rem] [--card-spacing:--spacing(5)]">
        <CardHeader className="gap-2">
          <span className="flex items-center gap-2"><Image src="/brand/bayoudb-gator.png" alt="" width={40} height={40} className="size-8 shrink-0 object-contain [image-rendering:pixelated]" priority /><strong className="text-sm">BayouDB</strong></span>
          <h1 className="text-[15px] leading-snug font-semibold">Change your password</h1>
          <CardDescription className="text-xs">Your administrator provided a temporary password. Choose a new password before using the control plane.</CardDescription>
        </CardHeader>
        <CardContent><PasswordChangeForm oauthQuery={oauthQuery} /></CardContent>
      </Card>
    </main>
  );
}
