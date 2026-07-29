import { notFound } from "next/navigation";

import { DescriptorWizardView } from "@/components/console/descriptor-wizard-view";
import { getSession } from "@/lib/auth/session";
import { listDescriptorsUsing } from "@/lib/db/control-queries";

type RouteParams = Promise<{ id: string }>;
type SearchParams = Promise<{ key?: string | string[] }>;

export default async function DescriptorPage({
  params,
  searchParams,
}: {
  params: RouteParams;
  searchParams: SearchParams;
}) {
  const [session, { id }, query] = await Promise.all([getSession(), params, searchParams]);
  const capabilities = session?.capabilities ?? [];
  const canRead = capabilities.includes("descriptors:read");
  const descriptor = canRead
    ? (await listDescriptorsUsing()).find((item) => item.id === id)
    : undefined;
  if (canRead && !descriptor) notFound();

  return (
    <DescriptorWizardView
      mode="edit"
      initialDescriptor={descriptor}
      initialKeyHash={typeof query.key === "string" ? query.key : undefined}
      canRead={canRead}
      canWrite={capabilities.includes("descriptors:write")}
      canReadSamples={capabilities.includes("descriptor_samples:read")}
      canWriteSampling={capabilities.includes("sampling:write")}
      canReadSuggestions={capabilities.includes("suggestions:read")}
      canWriteSuggestions={capabilities.includes("suggestions:write")}
      canWriteAi={capabilities.includes("ai_settings:write")}
    />
  );
}
