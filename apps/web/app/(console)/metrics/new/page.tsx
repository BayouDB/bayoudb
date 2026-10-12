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
import { readDescriptorSample } from "@/lib/catalog/service";
import { newMetricAssociation } from "@/lib/ui/metric-scope";

import { firstParameter, metricDescriptors, metricNamespaces, resolveNamespace } from "../data";

export default async function NewMetricPage({
  searchParams,
}: {
  searchParams: Promise<{
    namespace?: string | string[];
    descriptor?: string | string[];
    key?: string | string[];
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
    let initialAssociation = initialDescriptor ? newMetricAssociation(initialDescriptor) : undefined;
    let initialEventError: string | undefined;
    const keyHash = firstParameter(query.key);
    const canReadSamples = hasPermission(session, "descriptor_samples:read");
    if (keyHash !== undefined) {
      if (!initialDescriptor) notFound();
      if (!canReadSamples) {
        initialEventError = "Preselecting this event requires sample read permission. Choose event values manually.";
      } else {
        try {
          const sample = await readDescriptorSample(initialDescriptor.id, keyHash);
          if ("oversized" in sample) throw new Error("Retained sample exceeds the size limit.");
          initialAssociation = newMetricAssociation(initialDescriptor, sample.keyValues);
        } catch {
          initialEventError = "Could not preselect the catalog event. It may have expired or changed. Choose event values manually or reopen it from the catalog.";
        }
      }
    }
    return (
      <MetricWizard
        descriptors={descriptors}
        initialAssociation={initialAssociation}
        initialEventError={initialEventError}
        namespaces={namespaces}
        initialNamespaceId={namespace?.id ?? ""}
        returnTo={firstParameter(query.returnTo) ?? null}
        canReadSamples={canReadSamples}
      />
    );
  });
}
