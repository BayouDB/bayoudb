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
import { hasPermission, requireNamespacePermission } from "@/lib/auth/authorization";
import { getSession } from "@/lib/auth/session";
import { firstParameter, metricDefinition, metricDescriptors, metricNamespaces } from "../data";

export default async function EditMetricPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ returnTo?: string | string[] }>;
}) {
  return tenantPage(async () => {
    const session = await getSession();
    if (!session) redirect("/login");
    const required = ["definitions:read", "definitions:write", "descriptors:read"] as const;
    const missing = required.filter((permission) => !hasPermission(session, permission));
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

    const [{ id }, query] = await Promise.all([params, searchParams]);
    const definition = await metricDefinition(session, id);
    if (!definition) notFound();
    requireNamespacePermission(session, "definitions:write", definition.namespaceId, "Metric definition");
    const [descriptors, namespaces] = await Promise.all([
      metricDescriptors(session),
      metricNamespaces(session, "definitions:write"),
    ]);
    return (
      <MetricWizard
        descriptors={descriptors}
        namespaces={namespaces}
        // An edit route initializes from the *persisted* namespace. A `?namespace=`
        // that disagrees is a stale link, not an instruction to move the metric.
        initialNamespaceId={definition.namespaceId}
        returnTo={firstParameter(query.returnTo) ?? null}
        definition={definition}
        canReadSamples={hasPermission(session, "descriptor_samples:read")}
      />
    );
  });
}
