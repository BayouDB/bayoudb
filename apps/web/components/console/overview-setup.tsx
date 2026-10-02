"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";

import { Button, buttonVariants } from "@/components/ui/button";

import { api, metricBrowserUrl, type DefinitionActivity } from "./api";
import { useFirstRun } from "./first-run-provider";
import { Pane, Split } from "./primitives";

export function OverviewSetup({
  descriptorCount,
  enabledMetricCount,
  latestEnabledMetric,
  grafanaDashboardUrl,
}: {
  descriptorCount: number;
  enabledMetricCount: number;
  latestEnabledMetric: { definitionId: string; metricId: string; name: string; namespaceId: string } | null;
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

  let primary: React.ReactNode;
  let state: string;
  if (journey.seed?.metric && targetCommitted) {
    primary = <Link className={buttonVariants()} href={metricBrowserUrl({ kind: "metrics", namespaceId: journey.seed.metric.namespaceId, selected: journey.seed.metric.definitionId })}>View metric</Link>;
    state = "Live collection is verified for the selected metric.";
  } else if (latestEnabledMetric && activity.data?.hasRows) {
    primary = <Link className={buttonVariants()} href={metricBrowserUrl({ kind: "metrics", namespaceId: latestEnabledMetric.namespaceId, selected: latestEnabledMetric.definitionId })}>View metric</Link>;
    state = `Data received for ${latestEnabledMetric.name}.`;
  } else if (latestEnabledMetric && activity.isPending) {
    primary = <Button disabled>Checking collection…</Button>;
    state = "Checking collection…";
  } else if (journey.seed?.metric || enabledMetricCount > 0) {
    primary = <Button onClick={() => journey.openSender(latestEnabledMetric ? { metric: latestEnabledMetric } : {})}>Send event after activation</Button>;
    state = "Send a new event after activation; retained authoring samples are not backfilled.";
  } else if (journey.seed?.descriptorId || descriptorCount > 0) {
    primary = <Link className={buttonVariants()} href={journey.seed?.descriptorId ? `/metrics/new?descriptor=${journey.seed.descriptorId}` : "/metrics/new"}>Create metric</Link>;
    state = "Choose the event values and measurements for your metric.";
  } else if (diagnostics && diagnostics.events_with_descriptor_match === 0) {
    primary = <Link className={buttonVariants()} href="/descriptors/new">Define shared event fields</Link>;
    state = "BayouDB accepted the event but no descriptor claimed it.";
  } else {
    primary = <Link className={buttonVariants()} href="/descriptors/new">Create descriptor</Link>;
    state = "Define the shared identity fields in your events. Examples are optional.";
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
