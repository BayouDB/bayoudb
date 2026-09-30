import { tenantPage } from "@/lib/auth/tenant";
import { notFound, redirect } from "next/navigation";

import { MetricWizard } from "@/components/console/metric-wizard";
import { Surface, Toolbar, View, ViewHeader } from "@/components/console/primitives";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { hasPermission, type ControlPermission } from "@/lib/auth/authorization";
import { getSession } from "@/lib/auth/session";

import { firstParameter, metricDescriptors, metricNamespaces, resolveNamespace } from "../data";

export default async function NewMetricPage({
  searchParams,
}: {
  searchParams: Promise<{
    namespace?: string | string[];
    descriptor?: string | string[];
    returnTo?: string | string[];
  }>;
}) {
  return tenantPage(async () => {
    const session = await getSession();
    if (!session) redirect("/login");
    const query = await searchParams;
    const required: ControlPermission[] = ["definitions:write", "descriptors:read"];
    const missing = required.filter((permission) => !hasPermission(session, permission));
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

    const [descriptors, namespaces] = await Promise.all([metricDescriptors(session), metricNamespaces(session, "definitions:write")]);
    const requestedDescriptor = firstParameter(query.descriptor);
    const initialDescriptor = requestedDescriptor ? descriptors.find(item => item.id === requestedDescriptor && item.enabled) : undefined;
    if (requestedDescriptor && !initialDescriptor) notFound();
    const namespace = resolveNamespace(namespaces, query.namespace);
    if (query.namespace !== undefined && !namespace) notFound();
    return (
      <MetricWizard
        descriptors={descriptors}
        initialDescriptorId={initialDescriptor?.id}
        namespaces={namespaces}
        initialNamespaceId={namespace?.id ?? ""}
        returnTo={firstParameter(query.returnTo) ?? null}
        canReadSamples={hasPermission(session, "descriptor_samples:read")}
      />
    );
  });
}
