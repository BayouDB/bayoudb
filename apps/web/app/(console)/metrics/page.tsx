import { tenantPage } from "@/lib/auth/tenant";
import { notFound, redirect } from "next/navigation";

import { MetricBrowser } from "@/components/console/metric-browser";
import { Surface, Toolbar, View, ViewHeader } from "@/components/console/primitives";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { hasPermission } from "@/lib/auth/authorization";
import { getSession } from "@/lib/auth/session";
import { readGrafanaBridgeConfig } from "@/lib/integrations/grafana-config";

import {
  derivedMetrics,
  metricDefinitions,
  metricNamespaces,
  resolveNamespace,
} from "./data";

/**
 * The consolidated metric browser seeds both catalogs in the resolved namespace
 * so its first paint shows the complete namespace-scoped catalog.
 */
export default async function MetricsPage({
  searchParams,
}: {
  searchParams: Promise<{
    namespace?: string | string[];
    kind?: string | string[];
    q?: string | string[];
    selected?: string | string[];
  }>;
}) {
  return tenantPage(async () => {
    const session = await getSession();
    if (!session) redirect("/login");
    if (!hasPermission(session, "definitions:read")) {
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

    const [query, namespaces] = await Promise.all([searchParams, metricNamespaces(session)]);
    const namespace = resolveNamespace(namespaces, query.namespace);
    if (query.namespace !== undefined && !namespace) notFound();
    const namespaceId = namespace?.id ?? "";
    const [metrics, derived] = namespaceId
      ? await Promise.all([metricDefinitions(session, namespaceId), derivedMetrics(session, namespaceId)])
      : [[], []];

    return (
      <MetricBrowser
        initialNamespaces={namespaces}
        initialNamespaceId={namespaceId}
        initialMetrics={metrics}
        initialDerived={derived}
        canWrite={namespaceId ? hasPermission(session, "definitions:write", namespaceId) : false}
        canSend={hasPermission(session, "validation:write")}
        canQuery={namespaceId ? hasPermission(session, "queries:read", namespaceId) : false}
        grafanaConfig={readGrafanaBridgeConfig()}
      />
    );
  });
}
