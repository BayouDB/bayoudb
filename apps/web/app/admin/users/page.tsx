import { notFound, redirect } from "next/navigation";
import { getSession } from "@/lib/auth/session";
import { DEPLOYMENT_ADMIN_USER_ID } from "@/lib/auth/better-auth";
import { listPlatformUsersUsing } from "@/lib/db/access-control";
import { getSystemDb } from "@/lib/db/client";
import { PlatformUsersView } from "@/components/console/platform-users-view";

export default async function PlatformUsersPage() {
  const principal = await getSession();
  if (!principal) redirect("/login");
  if (principal.passwordChangeRequired) redirect("/password/change");
  if (principal.subject !== DEPLOYMENT_ADMIN_USER_ID) notFound();
  const { users } = await listPlatformUsersUsing(getSystemDb());
  return (
    <PlatformUsersView
      initialUsers={users.map((user) => ({
        ...user,
        createdAt: String(user.createdAt),
      }))}
    />
  );
}
