import { notFound } from "next/navigation";

import { DescriptorWizardView } from "@/components/console/descriptor-wizard-view";
import { hasPermission } from "@/lib/auth/authorization";
import { getSession } from "@/lib/auth/session";
import { listDescriptorsUsing } from "@/lib/db/control-queries";

type RouteParams = Promise<{ id: string }>;
type SearchParams = Promise<{ key?: string | string[]; created?: string | string[] }>;

/**
 * The closed set of creation results. Anything else in the query string is
 * ignored rather than echoed, so the notice can never carry attacker text.
 */
const CREATED_NOTICE: Record<string, { tone: "ok" | "warn"; text: string }> = {
  "ok": { tone: "ok", text: "Descriptor created and active." },
  "retention-warning": {
    tone: "warn",
    text: "Descriptor created, but retention settings were not saved. Review Retention and save again.",
  },
  "suggestion-warning": {
    tone: "warn",
    text: "Descriptor created, but the suggestion status was unchanged.",
  },
  "retention-and-suggestion-warning": {
    tone: "warn",
    text: "Descriptor created, but retention settings were not saved. Review Retention and save again. Descriptor created, but the suggestion status was unchanged.",
  },
};

export default async function DescriptorPage({
  params,
  searchParams,
}: {
  params: RouteParams;
  searchParams: SearchParams;
}) {
  const [session, { id }, query] = await Promise.all([getSession(), params, searchParams]);
  const canRead = session ? hasPermission(session, "descriptors:read") : false;
  const descriptor = canRead
    ? (await listDescriptorsUsing()).find((item) => item.id === id)
    : undefined;
  if (canRead && !descriptor) notFound();
  return (
    <DescriptorWizardView
      mode="edit"
      initialDescriptor={descriptor}
      initialKeyHash={typeof query.key === "string" ? query.key : undefined}
      initialNotice={typeof query.created === "string" ? CREATED_NOTICE[query.created] : undefined}
      canRead={canRead}
      canWrite={session ? hasPermission(session, "descriptors:write") : false}
      canReadSamples={session ? hasPermission(session, "descriptor_samples:read") : false}
      canWriteSampling={session ? hasPermission(session, "sampling:write") : false}
      canReadSuggestions={session ? hasPermission(session, "suggestions:read") : false}
      canWriteSuggestions={session ? hasPermission(session, "suggestions:write") : false}
      canWriteAi={session ? hasPermission(session, "ai_settings:write") : false}
    />
  );
}
