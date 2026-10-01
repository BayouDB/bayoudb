import { MembersView } from "@/components/console/members-view";
import { listInvitationsUsing } from "@/lib/auth/onboarding";
import { listOrganizations } from "@/lib/auth/organizations";
import { tenantPage } from "@/lib/auth/tenant";
import { redirect } from "next/navigation";

import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { getSession } from "@/lib/auth/session";
import { listRolesUsing, listUsersUsing } from "@/lib/db/access-control";
import { getDb, getSystemDb } from "@/lib/db/client";
import { Surface, Toolbar, View, ViewHeader } from "@/components/console/primitives";
import type { ManagedUser, Role } from "@/components/console/api";

export default async function UsersPage() {
  return tenantPage(async () => {
    const session = await getSession();
    if (!session) redirect("/login");
    if (session.passwordChangeRequired) redirect("/password/change");
    const isAdministrator = session.roles.some((role) => role.systemKey === "administrator");
    if (!isAdministrator) {
      return (
        <View>
          <ViewHeader title="Members" />
          <Toolbar><span className="text-muted-foreground">Capability required</span></Toolbar>
          <Surface center label="Members unavailable"><Empty><EmptyHeader><EmptyTitle>Members unavailable</EmptyTitle><EmptyDescription>Administrator permission is required to manage organization members.</EmptyDescription></EmptyHeader></Empty></Surface>
        </View>
      );
    }
    const [{ users }, { roles }] = await Promise.all([
      listUsersUsing(getDb()),
      listRolesUsing(getDb()),
    ]);
    const initialUsers: ManagedUser[] = users.map((user) => ({
      ...user,
      createdAt: user.createdAt instanceof Date ? user.createdAt : String(user.createdAt),
    }));
    const initialRoles: Role[] = roles.map((role) => ({
      ...role,
      namespaceAccess: role.namespaceAccess.kind === "selected"
        ? { kind: "selected", namespaceIds: [...role.namespaceAccess.namespaceIds] }
        : { kind: "all" },
    }));
    const [{ invitations }, organizations] = await Promise.all([
      listInvitationsUsing(getSystemDb(), session.tenantId), listOrganizations(session.subject),
    ]);
    return <MembersView initialUsers={initialUsers} initialRoles={initialRoles}
      initialInvitations={invitations.map(invite => ({ ...invite, expiresAt: invite.expiresAt.toISOString() }))}
      selfId={session.subject} organizationName={organizations.find(org => org.id === session.tenantId)?.name ?? "Organization"} />;
  });
}
