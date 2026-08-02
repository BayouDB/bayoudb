import { DescriptorListView } from "@/components/console/descriptor-list-view";
import { getSession } from "@/lib/auth/session";
import { listDescriptorsUsing } from "@/lib/db/control-queries";

export default async function DescriptorsPage({
  searchParams,
}: {
  searchParams: Promise<{ deleted?: string | string[] }>;
}) {
  const [session, query] = await Promise.all([getSession(), searchParams]);
  const capabilities = session?.capabilities ?? [];
  const canRead = capabilities.includes("descriptors:read");
  const descriptors = canRead ? await listDescriptorsUsing() : [];
  const deleted = Array.isArray(query.deleted) ? query.deleted[0] : query.deleted;

  return (
    <DescriptorListView
      initialDescriptors={descriptors}
      canRead={canRead}
      canWrite={capabilities.includes("descriptors:write")}
      initialNotice={
        deleted === "1" ? "Descriptor deleted; associations and history were preserved." : undefined
      }
    />
  );
}
