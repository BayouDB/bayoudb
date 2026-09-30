import { tenantPage } from "@/lib/auth/tenant";
import { redirect } from "next/navigation";

import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { RolesView } from "@/components/console/roles-view";
import { getSession } from "@/lib/auth/session";
import { getDb } from "@/lib/db/client";
import { listRolesUsing } from "@/lib/db/access-control";
import { listNamespacesUsing } from "@/lib/db/namespaces";
import { Surface, Toolbar, View, ViewHeader } from "@/components/console/primitives";
import type { Role } from "@/components/console/api";

export default async function RolesPage() {
  return tenantPage(async () => {
    const session = await getSession();
    if (!session) redirect("/login");
    if (session.passwordChangeRequired) redirect("/password/change");
    const isAdministrator = session.roles.some((role) => role.systemKey === "administrator");
    if (!isAdministrator) {
      return (
        <View>
          <ViewHeader title="Roles" />
          <Toolbar><span className="text-muted-foreground">Capability required</span></Toolbar>
          <Surface center label="Roles unavailable"><Empty><EmptyHeader><EmptyTitle>Roles unavailable</EmptyTitle><EmptyDescription>Administrator permission is required to manage roles.</EmptyDescription></EmptyHeader></Empty></Surface>
        </View>
      );
    }
    const [{ roles }, namespaces] = await Promise.all([
      listRolesUsing(getDb()),
      listNamespacesUsing(getDb()),
    ]);
    const initialRoles: Role[] = roles.map((role) => ({
      ...role,
      namespaceAccess: role.namespaceAccess.kind === "selected"
        ? { kind: "selected", namespaceIds: [...role.namespaceAccess.namespaceIds] }
        : { kind: "all" },
    }));
    return <RolesView initialRoles={initialRoles} initialNamespaces={namespaces} />;
  });
}
