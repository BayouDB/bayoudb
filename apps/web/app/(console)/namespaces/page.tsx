import { redirect } from "next/navigation";

import { NamespaceManager } from "@/components/console/namespace-manager";
import { getSession } from "@/lib/auth/session";
import { getDb } from "@/lib/db/client";
import { listNamespacesUsing } from "@/lib/db/namespaces";

export default async function NamespacesPage() {
  const session = await getSession();
  if (!session) redirect("/login");

  const canRead = session.capabilities.includes("definitions:read");
  const canWrite = canRead && session.capabilities.includes("definitions:write");
  const initialNamespaces = canRead ? await listNamespacesUsing(getDb()) : [];

  return <NamespaceManager initialNamespaces={initialNamespaces} canRead={canRead} canWrite={canWrite} />;
}
