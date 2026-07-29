import { DescriptorListView } from "@/components/console/descriptor-list-view";
import { getSession } from "@/lib/auth/session";
import { listDescriptorsUsing } from "@/lib/db/control-queries";

export default async function DescriptorsPage() {
  const session = await getSession();
  const capabilities = session?.capabilities ?? [];
  const canRead = capabilities.includes("descriptors:read");
  const descriptors = canRead ? await listDescriptorsUsing() : [];

  return (
    <DescriptorListView
      initialDescriptors={descriptors}
      canRead={canRead}
      canWrite={capabilities.includes("descriptors:write")}
    />
  );
}
