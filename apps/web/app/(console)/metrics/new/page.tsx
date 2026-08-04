import { redirect } from "next/navigation";

import { MetricWizard } from "@/components/console/metric-wizard";
import { Surface, Toolbar, View, ViewHeader } from "@/components/console/primitives";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { getSession, type Capability } from "@/lib/auth/session";

import { firstParameter, metricDescriptors, metricNamespaces, resolveNamespace } from "../data";

export default async function NewMetricPage({
  searchParams,
}: {
  searchParams: Promise<{
    suggestion?: string | string[];
    namespace?: string | string[];
    returnTo?: string | string[];
  }>;
}) {
  const session = await getSession();
  if (!session) redirect("/login");
  const query = await searchParams;
  const suggestionId = firstParameter(query.suggestion);
  const required: Capability[] = ["definitions:write", "descriptors:read", "descriptor_samples:read"];
  if (suggestionId) required.push("suggestions:read", "suggestions:write");
  const missing = required.filter((capability) => !session.capabilities.includes(capability));
  if (missing.length) {
    return (
      <View>
        <ViewHeader title="New metric" />
        <Toolbar><span className="text-muted-foreground">Capability required</span></Toolbar>
        <Surface center label="Metric authoring unavailable">
          <Empty>
            <EmptyHeader>
              <EmptyTitle>Metric authoring unavailable</EmptyTitle>
              <EmptyDescription>This session is missing {missing.join(", ")}.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        </Surface>
      </View>
    );
  }

  const [descriptors, namespaces] = await Promise.all([metricDescriptors(), metricNamespaces()]);
  const namespace = resolveNamespace(namespaces, query.namespace);
  return (
    <MetricWizard
      descriptors={descriptors}
      namespaces={namespaces}
      initialNamespaceId={namespace?.id ?? ""}
      returnTo={firstParameter(query.returnTo) ?? null}
      canReadSamples
      suggestionId={suggestionId}
    />
  );
}
