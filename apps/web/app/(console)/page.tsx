import Link from "next/link";
import { redirect } from "next/navigation";

import {
  Surface,
  Toolbar,
  View,
  ViewHeader,
} from "@/components/console/primitives";
import { OverviewSetup } from "@/components/console/overview-setup";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

import { getSession } from "@/lib/auth/session";
import { authorizedNamespaceIds, hasPermission } from "@/lib/auth/authorization";
import { getDb } from "@/lib/db/client";
import {
  getMetricCatalogNavigationSummaryUsing,
  listDescriptorsUsing,
  listIngestionApiKeysUsing,
} from "@/lib/db/control-queries";
import { snapshotState, unmatchedSamplingConfig } from "@/lib/db/schema";
import { readGrafanaBridgeConfig } from "@/lib/integrations/grafana-config";
import { grafanaDashboardUrl } from "@/lib/integrations/grafana";

/** The tile caption: a machine-readable label, not a heading. */
const tileLabel =
  "text-muted-foreground font-mono text-[9.5px] font-semibold tracking-[0.14em] uppercase";
/** One number, read at a glance from across the room. */
const tileValue = "font-mono text-[22px] leading-tight tracking-tight tabular-nums";
const tileFoot = "text-muted-foreground flex items-center gap-1.5 text-[11px]";

/**
 * Overview: the state of the deployment in one screen, no scrolling.
 *
 * Everything here is a Postgres read, so the view is instant and never depends
 * on ClickHouse being reachable — an operator opening the console because
 * something is wrong should not be met with a spinner.
 */
export default async function Overview() {
  const session = await getSession();
  if (!session) redirect("/login");
  const canReadDescriptors = hasPermission(session, "descriptors:read");
  const canReadDefinitions = hasPermission(session, "definitions:read");
  const canReadKeys = hasPermission(session, "ingestion_keys:read");
  const canReadUnmatched = hasPermission(session, "unmatched_samples:read")
    || hasPermission(session, "sampling:write");
  const canWriteDescriptors = hasPermission(session, "descriptors:write");
  const canWriteDefinitions = hasPermission(session, "definitions:write");
  const definitionNamespaceScope = canReadDefinitions
    ? authorizedNamespaceIds(session, "definitions:read")
    : new Set<string>();
  const database = getDb();
  const [descriptors, catalog, keys, [snapshot], [unmatched]] = await Promise.all([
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
    canReadUnmatched
      ? database
        .select({ enabled: unmatchedSamplingConfig.enabled, ttlHours: unmatchedSamplingConfig.ttlHours })
        .from(unmatchedSamplingConfig)
        .limit(1)
      : Promise.resolve([]),
  ]);
  const activeDescriptors = descriptors.filter(({ enabled }) => enabled).length;
  const retaining = descriptors.filter(({ samplingEnabled }) => samplingEnabled).length;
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
        caption={`snapshot v${snapshot ? String(snapshot.version) : "—"} · single-tenant deployment`}
        actions={
          <>
            {canWriteDescriptors ? (
              <Link
                className={buttonVariants({ variant: "outline", size: "sm" })}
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
          <div className="grid grid-cols-[repeat(auto-fit,minmax(168px,1fr))] gap-2.5">
            <Card size="sm" className="gap-1.5">
              <CardHeader>
                <CardTitle className={tileLabel}>Descriptors</CardTitle>
              </CardHeader>
              <CardContent className="grid gap-1">
                <p className={tileValue}>{activeDescriptors}</p>
                <p className={tileFoot}>
                  {descriptors.length} total · {retaining} retaining samples
                </p>
              </CardContent>
            </Card>
            <Card
              size="sm"
              className={
                unscheduled.length ? "gap-1.5 ring-status-warn-border" : "gap-1.5"
              }
            >
              <CardHeader>
                <CardTitle className={tileLabel}>Base metrics enabled</CardTitle>
              </CardHeader>
              <CardContent className="grid gap-1">
                <p
                  className={
                    unscheduled.length ? `${tileValue} text-status-warn` : tileValue
                  }
                >
                  {enabledMetricCount}
                </p>
                <div className={`${tileFoot} flex flex-wrap items-center gap-1.5`}>
                  {unscheduled.length ? (
                    <Badge variant="warn">{unscheduled.length} not receiving events</Badge>
                  ) : null}
                  <span>{catalog.metricCount} base · {catalog.derivedMetricCount} {catalog.derivedMetricCount === 1 ? "equation" : "equations"}</span>
                </div>
              </CardContent>
            </Card>
            <Card size="sm" className="gap-1.5">
              <CardHeader>
                <CardTitle className={tileLabel}>Ingestion keys</CardTitle>
              </CardHeader>
              <CardContent className="grid gap-1">
                <p className={tileValue}>{activeKeys}</p>
                <p className={tileFoot}>{keys.length - activeKeys} revoked</p>
              </CardContent>
            </Card>
            <Card size="sm" className="gap-1.5">
              <CardHeader>
                <CardTitle className={tileLabel}>Unclaimed traffic</CardTitle>
              </CardHeader>
              <CardContent className="grid gap-1">
                <p className={tileValue}>{unmatched?.enabled ? "on" : "off"}</p>
                <p className={tileFoot}>
                  {unmatched?.enabled ? (
                    <>retained {unmatched.ttlHours}h</>
                  ) : (
                    <Link className="text-primary hover:underline" href="/settings">
                      enable to see unclaimed shapes
                    </Link>
                  )}
                </p>
              </CardContent>
            </Card>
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
                <Link className="text-primary ml-auto hover:underline" href="/metrics">
                  Fix
                </Link>
              </AlertDescription>
            </Alert>
          ) : null}

          <div className="overflow-hidden rounded-lg border">
            <OverviewSetup
              descriptorCount={descriptors.length}
              enabledMetricCount={enabledMetricCount}
              latestEnabledMetric={catalog.latestEnabledMetric}
              grafanaConfig={grafanaConfig}
              grafanaDashboardUrl={grafanaDashboard}
            />
          </div>
        </div>
      </Surface>
    </View>
  );
}
