"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";

import { Button, buttonVariants } from "@/components/ui/button";
import type { GrafanaBridgeConfig } from "@/lib/integrations/grafana";
import { grafanaExploreUrl } from "@/lib/integrations/grafana";
import { queryBrowserUrl } from "@/lib/ui/query-browser";

import { api, type DefinitionActivity } from "./api";
import { useFirstRun } from "./first-run-provider";
import { Pane, Split } from "./primitives";

export function OverviewSetup({
  descriptorCount,
  enabledMetricCount,
  latestEnabledMetric,
  grafanaConfig,
  grafanaDashboardUrl,
}: {
  descriptorCount: number;
  enabledMetricCount: number;
  latestEnabledMetric: { definitionId: string; metricId: string; name: string; namespaceId: string } | null;
  grafanaConfig: GrafanaBridgeConfig | null;
  grafanaDashboardUrl: string | null;
}) {
  const journey = useFirstRun();
  const activity = useQuery({
    queryKey: ["control", "definition-activity", latestEnabledMetric?.metricId],
    queryFn: ({ signal }) => api<DefinitionActivity>(`/api/control/definitions/${latestEnabledMetric!.metricId}/activity`, { signal }),
    enabled: Boolean(latestEnabledMetric),
  });
  const diagnostics = journey.receipt?.outcome === "report" ? journey.receipt.report.diagnostics : null;
  const targetCommitted = (diagnostics?.target?.rows_committed ?? 0) > 0;
  const sampleConfirmed = Boolean(journey.seed?.keyHash);

  let primary: React.ReactNode;
  let state: string;
  if (journey.lastSuccessfulQuery && grafanaConfig) {
    primary = <a className={buttonVariants()} href={grafanaExploreUrl(grafanaConfig, journey.lastSuccessfulQuery)} target="_blank" rel="noopener noreferrer">Open in Grafana Explore <span className="sr-only">(opens in a new tab)</span></a>;
    state = "Query returned data. Continue to visualization in Grafana.";
  } else if (journey.lastSuccessfulQuery) {
    primary = <Link className={buttonVariants()} href="/query">Continue from successful Query</Link>;
    state = "Query returned data. Configure the Grafana bridge to continue to visualization.";
  } else if (journey.seed?.metric && targetCommitted) {
    primary = <Link className={buttonVariants()} href={queryBrowserUrl({ namespaceId: journey.seed.metric.namespaceId, selection: { kind: "metric", definitionId: journey.seed.metric.definitionId } })}>Query it</Link>;
    state = "Live collection is verified for the selected metric.";
  } else if (latestEnabledMetric && activity.data?.hasRows) {
    primary = <Link className={buttonVariants()} href={queryBrowserUrl({ namespaceId: latestEnabledMetric.namespaceId, selection: { kind: "metric", definitionId: latestEnabledMetric.definitionId } })}>Query it</Link>;
    state = `Data received for ${latestEnabledMetric.name}.`;
  } else if (latestEnabledMetric && activity.isPending) {
    primary = <Button disabled>Checking collection…</Button>;
    state = "Checking collection…";
  } else if (journey.seed?.metric || enabledMetricCount > 0) {
    primary = <Button onClick={() => journey.openSender(latestEnabledMetric ? { metric: latestEnabledMetric } : {})}>Send event after activation</Button>;
    state = "Send a new event after activation; retained authoring samples are not backfilled.";
  } else if (journey.seed?.descriptorId && sampleConfirmed) {
    primary = <Link className={buttonVariants()} href={`/metrics/new?descriptor=${journey.seed.descriptorId}&key=${journey.seed.keyHash}`}>Create metric</Link>;
    state = "A matching retained sample is ready for metric authoring.";
  } else if (journey.seed?.descriptorId || descriptorCount > 0) {
    primary = <Button onClick={() => journey.openSender()}>Send matching event</Button>;
    state = "Send and retain one matching event before creating a metric.";
  } else if (diagnostics && diagnostics.events_with_descriptor_match === 0) {
    primary = <Link className={buttonVariants()} href="/descriptors/new?source=test-event&onboarding=1">Describe this event</Link>;
    state = "BayouDB accepted the event but no descriptor claimed it.";
  } else {
    primary = <Button onClick={() => journey.openSender()}>Send a sample event</Button>;
    state = "Start with one editable event. The event remains in memory only.";
  }

  return (
    <Split collapseBelow="console">
      <Pane title="Continue setup" pad>
        <div className="grid gap-3">
          <p className="text-sm text-foreground">{state}</p>
          <div className="justify-self-start">{primary}</div>
        </div>
      </Pane>
      <Pane title="Visualize in Grafana" pad>
        <div className="grid gap-3 text-sm text-muted-foreground">
          <p>BayouDB defines and collects metrics; Grafana visualizes and dashboards them.</p>
          {grafanaDashboardUrl ? (
            <a className={buttonVariants({ variant: "outline" })} href={grafanaDashboardUrl} target="_blank" rel="noopener noreferrer">
              Open demo dashboard <span className="sr-only">(opens in a new tab)</span>
            </a>
          ) : (
            <p className="rounded-md border p-2">Grafana bridge not configured. Set the server-side BAYOU_GRAFANA_* environment values.</p>
          )}
          <Button className="justify-self-start" variant="outline" onClick={() => journey.openSender(latestEnabledMetric ? { metric: latestEnabledMetric } : {})}>Open test-event sender</Button>
        </div>
      </Pane>
    </Split>
  );
}
