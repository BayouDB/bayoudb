import { tenantPage } from "@/lib/auth/tenant";
import Link from "next/link";
import { redirect } from "next/navigation";
import { ChevronDown } from "lucide-react";

import { NamespaceOverviewPanel } from "@/components/console/ingest-overview";
import { GettingStarted, OverviewBanner, OverviewSetup } from "@/components/console/overview-setup";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { buttonVariants } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";

import { getSession } from "@/lib/auth/session";
import { authorizedNamespaceIds, hasPermission } from "@/lib/auth/authorization";
import { getDb } from "@/lib/db/client";
import {
  getMetricCatalogNavigationSummaryUsing,
  listDescriptorsUsing,
  listIngestionApiKeysUsing,
} from "@/lib/db/control-queries";
import { listNamespacesUsing } from "@/lib/db/namespaces";
import { snapshotState } from "@/lib/db/schema";
import { readGrafanaBridgeConfig } from "@/lib/integrations/grafana-config";
import { grafanaDashboardUrl } from "@/lib/integrations/grafana";

export default async function Overview({ searchParams }: { searchParams: Promise<{ namespace?: string | string[] }> }) {
  return tenantPage(async () => {
    const session = await getSession();
    if (!session) redirect("/login");
    const parameters = await searchParams;
    const selectedNamespace = parameters.namespace === undefined ? undefined : typeof parameters.namespace === "string" && parameters.namespace ? parameters.namespace : "invalid";
    const canReadDescriptors = hasPermission(session, "descriptors:read");
    const canReadDefinitions = hasPermission(session, "definitions:read");
    const canReadKeys = hasPermission(session, "ingestion_keys:read");
    const canWriteDescriptors = hasPermission(session, "descriptors:write");
    const canWriteDefinitions = canReadDescriptors && hasPermission(session, "definitions:write");
    const definitionNamespaceScope = canReadDefinitions
      ? authorizedNamespaceIds(session, "definitions:read")
      : new Set<string>();
    const database = getDb();
    const [descriptors, catalog, keys, [snapshot], namespaces] = await Promise.all([
      canReadDescriptors
        ? listDescriptorsUsing(database, definitionNamespaceScope)
        : Promise.resolve([]),
      canReadDefinitions
        ? getMetricCatalogNavigationSummaryUsing(database, definitionNamespaceScope)
        : Promise.resolve({
            metricCount: 0,
            derivedMetricCount: 0,
            scheduledMetricCount: 0,
            disabledMetricCount: 0,
            unscheduledMetrics: [],
            latestEnabledMetric: null,
          }),
      canReadKeys ? listIngestionApiKeysUsing(database) : Promise.resolve([]),
      // Keep the deployment snapshot visible to every authenticated operator.
      database.select({ version: snapshotState.snapshotVersion }).from(snapshotState).limit(1),
      listNamespacesUsing(database, definitionNamespaceScope),
    ]);
    const activeDescriptorIds = descriptors.filter(({ enabled }) => enabled).map(item => item.id);
    const enabledMetricCount = catalog.metricCount - catalog.disabledMetricCount;
    const unscheduled = catalog.unscheduledMetrics;
    const activeKeys = keys.filter(({ revokedAt }) => !revokedAt).length;
    const ingestUrl = process.env.BAYOU_PUBLIC_INGEST_URL || "http://127.0.0.1:8080/ingest";
    const grafanaConfig = readGrafanaBridgeConfig();
    const grafanaDashboard = grafanaConfig ? grafanaDashboardUrl(grafanaConfig) : null;

    const access = {
      send: hasPermission(session, "validation:write"),
      descriptors: canReadDescriptors && canWriteDescriptors,
      metrics: canWriteDefinitions,
      keys: canReadKeys,
    };
    const starting = !selectedNamespace && catalog.metricCount === 0 && (access.descriptors || access.metrics);
    const preferredNamespace = namespaces.find(item => item.id === selectedNamespace && hasPermission(session, "definitions:write", item.id));
    return (
      <main aria-label="Deployment state" className="min-h-0 min-w-0 overflow-auto">
        <div className="mx-auto grid max-w-[1550px] grid-cols-1 gap-6 p-(--gutter)">
          {starting
            ? <GettingStarted access={access} activeDescriptorIds={activeDescriptorIds} />
            : <OverviewBanner access={access} latest={catalog.latestEnabledMetric} namespaceId={preferredNamespace?.id} />}
          {unscheduled.length > 0 && (
            <Alert variant="warn" role="alert">
              <AlertDescription className="flex flex-wrap items-baseline gap-2 text-xs text-inherit">
                <strong>{unscheduled.length} enabled metric definitions are not receiving events.</strong>
                <span>They have no active descriptor. {unscheduled.map(({ name }) => name).join(", ")}</span>
                <Link className="ml-auto text-primary-text hover:underline" href="/metrics">Fix</Link>
              </AlertDescription>
            </Alert>
          )}
          {(canReadDescriptors || canReadDefinitions) && <NamespaceOverviewPanel namespaces={namespaces} namespaceId={selectedNamespace} />}
          <div aria-label="Configuration" className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs text-muted-foreground">
            {canReadDescriptors && <span><strong className="text-foreground">{activeDescriptorIds.length}</strong> active descriptor{activeDescriptorIds.length === 1 ? "" : "s"}</span>}
            {canReadDefinitions && <span><strong className="text-foreground">{enabledMetricCount}</strong> base metric{enabledMetricCount === 1 ? "" : "s"} enabled</span>}
            {canReadDefinitions && <span><strong className="text-foreground">{catalog.derivedMetricCount}</strong> equation{catalog.derivedMetricCount === 1 ? "" : "s"}</span>}
            {canReadKeys && <span><strong className="text-foreground">{activeKeys}</strong> active ingestion key{activeKeys === 1 ? "" : "s"}</span>}
            <span className="font-mono sm:ml-auto">snapshot v{snapshot ? String(snapshot.version) : "—"}</span>
          </div>
          <Collapsible className="overflow-hidden rounded-lg border bg-card">
            <CollapsibleTrigger className={buttonVariants({ variant: "ghost", className: "group h-12 w-full justify-start px-4" })}>
              <ChevronDown aria-hidden className="size-4 -rotate-90 group-data-panel-open:rotate-0" />
              Setup and visualization
            </CollapsibleTrigger>
            <CollapsibleContent>
              <OverviewSetup latest={catalog.latestEnabledMetric} grafanaDashboardUrl={grafanaDashboard} canSend={access.send} />
              <div className="flex flex-wrap items-center gap-2 border-t p-4 text-xs text-muted-foreground">
                <span>Ingest endpoint</span><code className="break-all">{ingestUrl}</code>
                {canReadKeys && <Link className="text-primary-text hover:underline" href="/keys">Get a key and cURL example →</Link>}
              </div>
            </CollapsibleContent>
          </Collapsible>
        </div>
      </main>
    );
  });
}
