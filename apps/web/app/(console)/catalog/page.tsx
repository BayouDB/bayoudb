import { CatalogView } from "@/components/console/catalog-view";
import { hasPermission } from "@/lib/auth/authorization";
import { getSession } from "@/lib/auth/session";
import { listDescriptorsUsing } from "@/lib/db/control-queries";

export default async function CatalogPage() {
  const session = await getSession();
  const canReadDescriptorCatalog = session ? hasPermission(session, "descriptor_samples:read") : false;
  const canReadUnmatchedCatalog = session ? hasPermission(session, "unmatched_samples:read") : false;
  const descriptors = session && hasPermission(session, "descriptors:read") ? await listDescriptorsUsing() : [];

  return (
    <CatalogView
      descriptors={descriptors}
      canReadDescriptorCatalog={canReadDescriptorCatalog}
      canReadUnmatchedCatalog={canReadUnmatchedCatalog}
    />
  );
}
