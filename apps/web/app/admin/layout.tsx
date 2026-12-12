import { Wordmark } from "@/components/bayou";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { getSession } from "@/lib/auth/session";
import { DEPLOYMENT_ADMIN_USER_ID } from "@/lib/auth/better-auth";
import { SignOut } from "@/components/console/sign-out";

export default async function PlatformLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const principal = await getSession();
  if (!principal) redirect("/login");
  if (principal.passwordChangeRequired) redirect("/password/change");
  if (principal.subject !== DEPLOYMENT_ADMIN_USER_ID) notFound();
  return (
    <div className="fixed inset-0 grid grid-rows-[auto_minmax(0,1fr)]">
      <header className="flex flex-wrap items-center gap-4 border-b bg-sidebar px-4 py-3 text-sm">
        <Wordmark /><strong>Platform administration</strong>
        <Link href="/admin/users" className="text-primary-text">
          All users
        </Link>
        <Link
          href="/"
          className="ml-auto text-xs text-muted-foreground hover:underline"
        >
          Back to organization
        </Link>
        <SignOut />
      </header>
      {children}
    </div>
  );
}
