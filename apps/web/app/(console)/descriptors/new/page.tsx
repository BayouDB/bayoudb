import { tenantPage } from "@/lib/auth/tenant";
import { DescriptorWizardView } from "@/components/console/descriptor-wizard-view";
import { hasPermission } from "@/lib/auth/authorization";
import { getSession } from "@/lib/auth/session";
type SearchParams = Promise<{
  key?: string | string[];
  example?: string;
}>;

export default async function NewDescriptorPage({ searchParams }: { searchParams: SearchParams }) {
  return tenantPage(async () => {
    const [session, query] = await Promise.all([getSession(), searchParams]);
    const keyHash = typeof query.key === "string" ? query.key : undefined;

    return (
      <DescriptorWizardView
        mode="create"
        checkoutExample={!keyHash && query.example === "checkout"}
        initialKeyHash={keyHash}
        canRead={session ? hasPermission(session, "descriptors:read") : false}
        canWrite={session ? hasPermission(session, "descriptors:write") : false}
        canReadSamples={session ? hasPermission(session, "unmatched_samples:read") || hasPermission(session, "descriptor_samples:read") : false}
      />
    );
  });
}
