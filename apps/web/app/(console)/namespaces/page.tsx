import { tenantPage } from "@/lib/auth/tenant";
import { redirect } from "next/navigation";

import { NamespaceManager } from "@/components/console/namespace-manager";
import { hasPermission } from "@/lib/auth/authorization";
import { getSession } from "@/lib/auth/session";
import { getDb } from "@/lib/db/client";
import { listNamespacesUsing } from "@/lib/db/namespaces";
export default async function NamespacesPage() {
  return tenantPage(async () => {
    const session = await getSession();
    if (!session) redirect("/login");

    const canRead = hasPermission(session, "definitions:read") || hasPermission(session, "namespaces:manage");
    const canWrite = hasPermission(session, "namespaces:manage");
    const initialNamespaces = canRead ? await listNamespacesUsing(getDb()) : [];

    return <NamespaceManager initialNamespaces={initialNamespaces} canRead={canRead} canWrite={canWrite} />;
  });
}
