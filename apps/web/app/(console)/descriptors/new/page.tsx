import { DescriptorWizardView } from "@/components/console/descriptor-wizard-view";
import { getSession } from "@/lib/auth/session";

type SearchParams = Promise<{
  suggestion?: string | string[];
  key?: string | string[];
  source?: string | string[];
  onboarding?: string | string[];
}>;

export default async function NewDescriptorPage({ searchParams }: { searchParams: SearchParams }) {
  const [session, query] = await Promise.all([getSession(), searchParams]);
  const capabilities = session?.capabilities ?? [];
  const suggestion = typeof query.suggestion === "string" ? query.suggestion : undefined;
  const keyHash = typeof query.key === "string" ? query.key : undefined;
  const onboarding = query.source === "test-event" && query.onboarding === "1";

  return (
    <DescriptorWizardView
      mode="create"
      initialSuggestion={suggestion}
      initialKeyHash={keyHash}
      onboarding={onboarding}
      canRead={capabilities.includes("descriptors:read")}
      canWrite={capabilities.includes("descriptors:write")}
      canReadSamples={capabilities.includes("unmatched_samples:read")}
      canWriteSampling={capabilities.includes("sampling:write")}
      canReadSuggestions={capabilities.includes("suggestions:read")}
      canWriteSuggestions={capabilities.includes("suggestions:write")}
      canWriteAi={capabilities.includes("ai_settings:write")}
    />
  );
}
