import { notFound, redirect } from "next/navigation";

import { MetricWizard } from "@/components/console/metric-wizard";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { Surface, Toolbar, View, ViewHeader } from "@/components/console/primitives";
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
      <View>
        <ViewHeader title="Edit metric" />
        <Toolbar><span className="text-muted-foreground">Capability required</span></Toolbar>
        <Surface center label="Metric editing unavailable">
          <Empty>
            <EmptyHeader>
              <EmptyTitle>Metric editing unavailable</EmptyTitle>
              <EmptyDescription>This session is missing {missing.join(", ")}.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        </Surface>
      </View>
    );
  }

  const [{ id }, definitions, descriptors] = await Promise.all([params, metricDefinitions(), metricDescriptors()]);
  const definition = definitions.find((candidate) => candidate.id === id);
  if (!definition) notFound();
  return <MetricWizard descriptors={descriptors} definition={definition} canReadSamples />;
}
