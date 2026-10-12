import { tenantPage } from "@/lib/auth/tenant";
import Link from "next/link";
import { redirect } from "next/navigation";
import { ChevronDown } from "lucide-react";

import {
  Surface,
  Toolbar,
  View,
  ViewHeader,
} from "@/components/console/primitives";
import { NamespaceOverviewPanel } from "@/components/console/ingest-overview";
import { OverviewSetup } from "@/components/console/overview-setup";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { buttonVariants } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";

import { getSession } from "@/lib/auth/session";
import { authorizedNamespaceIds, hasPermission } from "@/lib/auth/authorization";
import { getDb } from "@/lib/db/client";
import { cn } from "@/lib/utils";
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
    const canWriteDefinitions = hasPermission(session, "definitions:write");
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
    const activeDescriptors = descriptors.filter(({ enabled }) => enabled).length;
    const enabledMetricCount = catalog.metricCount - catalog.disabledMetricCount;
    const unscheduled = catalog.unscheduledMetrics;
    const activeKeys = keys.filter(({ revokedAt }) => !revokedAt).length;
    const ingestUrl = process.env.BAYOU_PUBLIC_INGEST_URL || "http://127.0.0.1:8080/ingest";
    const grafanaConfig = readGrafanaBridgeConfig();
    const grafanaDashboard = grafanaConfig ? grafanaDashboardUrl(grafanaConfig) : null;

    return (
      <View>
        <ViewHeader
          title="Overview"
          caption={`snapshot v${snapshot ? String(snapshot.version) : "—"} · organization overview`}
          actions={
            <>
              {canWriteDescriptors ? (
                <Link
                  className={cn(buttonVariants({ variant: "outline", size: "sm" }), "hidden sm:inline-flex")}
                  href="/descriptors/new"
                >
                  New descriptor
                </Link>
              ) : null}
              {canWriteDefinitions ? (
                <Link className={buttonVariants({ size: "sm" })} href="/metrics/new">
                  New metric
                </Link>
              ) : null}
            </>
          }
        />
        <Toolbar>
          <span className="text-muted-foreground">Signed in as</span>
          <span className="font-mono">{session?.subject}</span>
          <span className="text-muted-foreground ml-auto">Ingest</span>
          <code className="font-mono">{ingestUrl}</code>
        </Toolbar>
        <Surface pad label="Deployment state">
          <div className="grid gap-3">
            {canReadDescriptors || canReadDefinitions ? <NamespaceOverviewPanel namespaces={namespaces} namespaceId={selectedNamespace} /> : null}

            <div aria-label="Configuration" className="flex flex-wrap items-center gap-x-6 gap-y-2 border-t pt-3 text-xs text-muted-foreground">
              {canReadDescriptors ? <span><strong className="font-mono text-foreground">{activeDescriptors}</strong> active descriptors</span> : null}
              {canReadDefinitions ? <span><strong className="font-mono text-foreground">{enabledMetricCount}</strong> Base metrics enabled</span> : null}
              {canReadDefinitions ? <span><strong className="font-mono text-foreground">{catalog.derivedMetricCount}</strong> equations</span> : null}
              {canReadKeys ? <span><strong className="font-mono text-foreground">{activeKeys}</strong> active ingestion keys</span> : null}
            </div>

            {unscheduled.length ? (
              <Alert variant="warn" role="alert">
                <AlertDescription className="flex flex-wrap items-baseline gap-2 text-xs text-inherit">
                  <strong className="font-semibold">
                    {unscheduled.length} enabled metric definitions are not receiving events.
                  </strong>
                  <span>
                    They have no active descriptor:{" "}
                    {unscheduled.map(({ name }) => name).join(", ")}.
                  </span>
                  <Link className="text-primary-text ml-auto hover:underline" href="/metrics">
                    Fix
                  </Link>
                </AlertDescription>
              </Alert>
            ) : null}

            <Collapsible defaultOpen={catalog.metricCount === 0} className="overflow-hidden rounded-lg border bg-card">
              <CollapsibleTrigger className={buttonVariants({ variant: "ghost", className: "group w-full justify-start" })}>
                <ChevronDown aria-hidden="true" className="size-3 -rotate-90 group-data-panel-open:rotate-0" />
                Setup and visualization
              </CollapsibleTrigger>
              <CollapsibleContent>
              <OverviewSetup
                descriptorCount={descriptors.length}
                enabledMetricCount={enabledMetricCount}
                latestEnabledMetric={catalog.latestEnabledMetric}
                grafanaDashboardUrl={grafanaDashboard}
              />
              </CollapsibleContent>
            </Collapsible>
          </div>
        </Surface>
      </View>
    );
  });
}
