import { CatalogView } from "@/components/console/catalog-view";
import { getSession } from "@/lib/auth/session";
import { listDescriptorsUsing } from "@/lib/db/control-queries";

export default async function CatalogPage() {
  const session = await getSession();
  const capabilities = session?.capabilities ?? [];
  const descriptors = await listDescriptorsUsing();

  return (
    <CatalogView
      descriptors={descriptors}
      canReadDescriptorCatalog={capabilities.includes("descriptor_samples:read")}
      canReadUnmatchedCatalog={capabilities.includes("unmatched_samples:read")}
    />
  );
}
