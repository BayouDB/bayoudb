import { AuthCard } from "@/components/auth-card";
import { redirect } from "next/navigation";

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
    <AuthCard title="Change your password" description="Replace your temporary password to open the workspace.">
      <PasswordChangeForm oauthQuery={oauthQuery} />
    </AuthCard>
  );
}
