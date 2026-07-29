import { notFound, redirect } from "next/navigation";

import { MetricWizard } from "@/components/console/metric-wizard";
import { EmptyState, Surface, Toolbar, ViewHeader } from "@/components/console/primitives";
import { getSession } from "@/lib/auth/session";

import { metricDefinitions, metricDescriptors } from "../data";

export default async function EditMetricPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const session = await getSession();
  if (!session) redirect("/login");
  const required = ["definitions:read", "definitions:write", "descriptors:read", "descriptor_samples:read"] as const;
  const missing = required.filter((capability) => !session.capabilities.includes(capability));
  if (missing.length) {
    return (
      <main className="view">
        <ViewHeader title="Edit metric" />
        <Toolbar><span className="faint">Capability required</span></Toolbar>
        <Surface center label="Metric editing unavailable">
          <EmptyState title="Metric editing unavailable" detail={`This session is missing ${missing.join(", ")}.`} />
        </Surface>
      </main>
    );
  }

  const [{ id }, definitions, descriptors] = await Promise.all([params, metricDefinitions(), metricDescriptors()]);
  const definition = definitions.find((candidate) => candidate.id === id);
  if (!definition) notFound();
  return <MetricWizard descriptors={descriptors} definition={definition} canReadSamples />;
}
