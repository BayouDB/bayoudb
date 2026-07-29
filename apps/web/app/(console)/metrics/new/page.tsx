import { redirect } from "next/navigation";

import { MetricWizard } from "@/components/console/metric-wizard";
import { EmptyState, Surface, Toolbar, ViewHeader } from "@/components/console/primitives";
import { getSession, type Capability } from "@/lib/auth/session";

import { metricDescriptors } from "../data";

export default async function NewMetricPage({
  searchParams,
}: {
  searchParams: Promise<{ suggestion?: string | string[] }>;
}) {
  const session = await getSession();
  if (!session) redirect("/login");
  const query = await searchParams;
  const suggestionId = Array.isArray(query.suggestion) ? query.suggestion[0] : query.suggestion;
  const required: Capability[] = ["definitions:write", "descriptors:read", "descriptor_samples:read"];
  if (suggestionId) required.push("suggestions:read", "suggestions:write");
  const missing = required.filter((capability) => !session.capabilities.includes(capability));
  if (missing.length) {
    return (
      <main className="view">
        <ViewHeader title="New metric" />
        <Toolbar><span className="faint">Capability required</span></Toolbar>
        <Surface center label="Metric authoring unavailable">
          <EmptyState title="Metric authoring unavailable" detail={`This session is missing ${missing.join(", ")}.`} />
        </Surface>
      </main>
    );
  }

  const descriptors = await metricDescriptors();
  return <MetricWizard descriptors={descriptors} canReadSamples suggestionId={suggestionId} />;
}
