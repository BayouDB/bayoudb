import { tenantPage } from "@/lib/auth/tenant";
import { DescriptorListView } from "@/components/console/descriptor-list-view";
import { hasPermission } from "@/lib/auth/authorization";
import { getSession } from "@/lib/auth/session";
import { listDescriptorsUsing } from "@/lib/db/control-queries";

export default async function DescriptorsPage({
  searchParams,
}: {
  searchParams: Promise<{ deleted?: string | string[] }>;
}) {
  return tenantPage(async () => {
    const [session, query] = await Promise.all([getSession(), searchParams]);
    const canRead = session ? hasPermission(session, "descriptors:read") : false;
    const descriptors = canRead ? await listDescriptorsUsing() : [];
    const deleted = Array.isArray(query.deleted) ? query.deleted[0] : query.deleted;

    return (
      <DescriptorListView
        initialDescriptors={descriptors}
        canRead={canRead}
        canWrite={session ? hasPermission(session, "descriptors:write") : false}
        initialNotice={
          deleted === "1" ? "Descriptor deleted; associations and history were preserved." : undefined
        }
      />
    );
  });
}
