import { metricNamespaces, resolveNamespace } from "../metrics/data";
import { tenantPage } from "@/lib/auth/tenant";
import { CatalogView } from "@/components/console/catalog-view";
import { hasPermission } from "@/lib/auth/authorization";
import { getSession } from "@/lib/auth/session";
import { listDescriptorsUsing } from "@/lib/db/control-queries";

export default async function CatalogPage({
  searchParams,
}: {
  searchParams: Promise<{
    scope?: string | string[];
    descriptor?: string | string[];
    key?: string | string[];
  }>;
}) {
  return tenantPage(async () => {
    const [session, query] = await Promise.all([getSession(), searchParams]);
    const canReadDescriptorCatalog = session ? hasPermission(session, "descriptor_samples:read") : false;
    const canReadUnmatchedCatalog = session ? hasPermission(session, "unmatched_samples:read") : false;
    const descriptors = session && hasPermission(session, "descriptors:read") ? await listDescriptorsUsing() : [];

    const canCreateMetric = !!session && hasPermission(session, "descriptors:read") && hasPermission(session, "definitions:write");
    const namespaces = session && canReadDescriptorCatalog && canCreateMetric ? await metricNamespaces(session, "definitions:write") : [];
    const namespace = resolveNamespace(namespaces, undefined);
    return (
      <CatalogView
        descriptors={descriptors}
        canReadDescriptorCatalog={canReadDescriptorCatalog}
        canReadUnmatchedCatalog={canReadUnmatchedCatalog}
        canCreateDescriptor={!!session && hasPermission(session, "descriptors:read") && hasPermission(session, "descriptors:write")}
        canCreateMetric={canCreateMetric}
        metricSetup={namespace ? { namespaces, initialNamespaceId: namespace.id, returnTo: null } : undefined}
        canSendTestEvent={session ? hasPermission(session, "validation:write") : false}
        initialScope={query.scope === "descriptor" || query.scope === "unmatched" ? query.scope : undefined}
        initialDescriptorId={typeof query.descriptor === "string" ? query.descriptor : undefined}
        initialKeyHash={typeof query.key === "string" && query.key.length <= 128 ? query.key : undefined}
      />
    );
  });
}
