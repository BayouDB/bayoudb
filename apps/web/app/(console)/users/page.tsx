import { OrganizationMembers } from "@/components/console/organization-members";
import { tenantPage } from "@/lib/auth/tenant";
import { redirect } from "next/navigation";

import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { UsersView } from "@/components/console/users-view";
import { getSession } from "@/lib/auth/session";
import { listRolesUsing, listUsersUsing } from "@/lib/db/access-control";
import { getDb } from "@/lib/db/client";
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
          <ViewHeader title="Users" />
          <Toolbar><span className="text-muted-foreground">Capability required</span></Toolbar>
          <Surface center label="Users unavailable"><Empty><EmptyHeader><EmptyTitle>Users unavailable</EmptyTitle><EmptyDescription>Administrator permission is required to manage users.</EmptyDescription></EmptyHeader></Empty></Surface>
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
    return <UsersView initialUsers={initialUsers} initialRoles={initialRoles} canManageIdentities={session.subject === "deployment-admin"}><OrganizationMembers users={initialUsers} selfId={session.subject} /></UsersView>;
  });
}
