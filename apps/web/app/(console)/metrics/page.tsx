import { redirect } from "next/navigation";

import { MetricBrowser, type BrowserTab } from "@/components/console/metric-browser";
import { Surface, Toolbar, View, ViewHeader } from "@/components/console/primitives";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { getSession } from "@/lib/auth/session";

import {
  derivedMetrics,
  firstParameter,
  metricDefinitions,
  metricNamespaces,
  resolveNamespace,
} from "./data";

/**
 * The consolidated metric browser.
 *
 * Only the active namespace and the active catalog are loaded here, as React
 * Query initial data. Seeding both catalogs would double the work of every first
 * paint to populate a list the operator may never switch to.
 */
export default async function MetricsPage({
  searchParams,
}: {
  searchParams: Promise<{
    namespace?: string | string[];
    tab?: string | string[];
    q?: string | string[];
    selected?: string | string[];
  }>;
}) {
  const session = await getSession();
  if (!session) redirect("/login");
  if (!session.capabilities.includes("definitions:read")) {
    return (
      <View>
        <ViewHeader title="Metrics" />
        <Toolbar><span className="text-muted-foreground">Capability required</span></Toolbar>
        <Surface center label="Metrics unavailable">
          <Empty>
            <EmptyHeader>
              <EmptyTitle>Metrics unavailable</EmptyTitle>
              <EmptyDescription>This session is missing definitions:read.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        </Surface>
      </View>
    );
  }

  const [query, namespaces] = await Promise.all([searchParams, metricNamespaces()]);
  const namespace = resolveNamespace(namespaces, query.namespace);
  const tab: BrowserTab = firstParameter(query.tab) === "derived" ? "derived" : "metrics";
  const namespaceId = namespace?.id ?? "";
  const metrics = namespaceId && tab === "metrics" ? await metricDefinitions(namespaceId) : null;
  const derived = namespaceId && tab === "derived" ? await derivedMetrics(namespaceId) : null;

  return (
    <MetricBrowser
      initialNamespaces={namespaces}
      initialNamespaceId={namespaceId}
      initialTab={tab}
      initialMetrics={metrics}
      initialDerived={derived}
      canWrite={session.capabilities.includes("definitions:write")}
      canQuery={session.capabilities.includes("queries:read")}
    />
  );
}
