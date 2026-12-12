import { tenantPage } from "@/lib/auth/tenant";
import Link from "next/link";
import { buttonVariants } from "@/components/ui/button";
import { notFound, redirect } from "next/navigation";

import { CatalogView } from "@/components/console/catalog-view";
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
    example?: string;
    manual?: string;
    mode?: string;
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
    const canCreateDescriptor = hasPermission(session, "descriptors:write");
    if (!descriptors.some(item => item.enabled) && query.mode !== "zen") {
      const params = new URLSearchParams({ mode: "zen" });
      if (namespace) params.set("namespace", namespace.id);
      const returnTo = firstParameter(query.returnTo);
      if (returnTo) params.set("returnTo", returnTo);
      return (
        <View hasToolbar={false}>
          <ViewHeader title="New metric" />
          <Surface center label="Metric prerequisites">
            <Empty className="max-w-xl border border-solid bg-card py-10">
              <EmptyHeader>
                <EmptyTitle>Start with a descriptor</EmptyTitle>
                <EmptyDescription>A metric needs a rule for which events to measure. Create a descriptor or enable an existing one first.</EmptyDescription>
              </EmptyHeader>
              {canCreateDescriptor
                ? <div className="flex flex-wrap justify-center gap-2">
                    <Link href="/descriptors/new?example=checkout" className={buttonVariants()}>Start with an example</Link>
                    <Link href={descriptors.length ? "/descriptors" : "/descriptors/new"} className={buttonVariants({ variant: "outline" })}>{descriptors.length ? "Open descriptors" : "New descriptor"}</Link>
                  </div>
                : <p className="text-sm text-muted-foreground">Ask an administrator to enable a descriptor.</p>}
              <Link href={`/metrics/new?${params}`} className={buttonVariants({ variant: "secondary" })}>Write Zen expression</Link>
              <EmptyDescription>You can test a calculation with example JSON before setting up a descriptor.</EmptyDescription>
            </Empty>
          </Surface>
        </View>
      );
    }
    if (namespace && !requestedDescriptor && canReadSamples && query.manual !== "1" && query.mode !== "zen") {
      const returnTo = firstParameter(query.returnTo) ?? null;
      const params = new URLSearchParams({ namespace: namespace.id, manual: "1" });
      if (returnTo) params.set("returnTo", returnTo);
      return (
        <CatalogView
          descriptors={descriptors.filter(item => item.enabled)}
          canReadDescriptorCatalog
          canReadUnmatchedCatalog={false}
          canCreateMetric
          metricSetup={{ namespaces, initialNamespaceId: namespace.id, returnTo, manualUrl: `/metrics/new?${params}` }}
        />
      );
    }
    return (
      <MetricWizard
        canCreateDescriptor={canCreateDescriptor}
        startWithZen={query.mode === "zen" && !initialEventError}
        checkoutExample={Boolean(initialDescriptor && !keyHash && query.example === "checkout")}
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
