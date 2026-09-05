import { DescriptorWizardView } from "@/components/console/descriptor-wizard-view";
import { hasPermission } from "@/lib/auth/authorization";
import { getSession } from "@/lib/auth/session";
type SearchParams = Promise<{
  key?: string | string[];
  source?: string | string[];
  onboarding?: string | string[];
}>;

export default async function NewDescriptorPage({ searchParams }: { searchParams: SearchParams }) {
  const [session, query] = await Promise.all([getSession(), searchParams]);
  const keyHash = typeof query.key === "string" ? query.key : undefined;
  const onboarding = query.source === "test-event" && query.onboarding === "1";

  return (
    <DescriptorWizardView
      mode="create"
      initialKeyHash={keyHash}
      onboarding={onboarding}
      canRead={session ? hasPermission(session, "descriptors:read") : false}
      canWrite={session ? hasPermission(session, "descriptors:write") : false}
      canReadSamples={session ? hasPermission(session, "unmatched_samples:read") : false}
    />
  );
}
