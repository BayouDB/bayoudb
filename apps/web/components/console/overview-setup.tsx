"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { ArrowRight, ArrowUpRight, ChartNoAxesCombined, Check, CodeXml, Plus, ScanLine, Send, Zap } from "lucide-react";
import { Bayou } from "@/components/bayou";
import { checkoutJson } from "@/lib/ui/checkout-example";
import { Button, buttonVariants } from "@/components/ui/button";
import { api, metricBrowserUrl, type DefinitionActivity } from "./api";
import { useFirstRun } from "./first-run-provider";
import { MatchingExample } from "./event-guide";

type Latest = { definitionId: string; metricId: string; name: string; namespaceId: string };
type Access = { send: boolean; descriptors: boolean; metrics: boolean; keys: boolean };

export function OverviewBanner({ starting = false, access, latest, namespaceId, nextMetric }: {
  starting?: boolean;
  nextMetric?: string;
  access: Access;
  latest: Latest | null;
  namespaceId?: string;
}) {
  const journey = useFirstRun();
  return (
    <header className="overview-banner relative isolate flex min-h-48 flex-col items-start justify-center overflow-hidden rounded-xl border px-5 py-6 sm:px-8">
      <Bayou still className="-z-10" />
      <h1 className={starting ? "mb-2 text-xs font-semibold tracking-widest text-primary-text uppercase" : "font-display text-4xl tracking-tight"}>Overview</h1>
      {starting ? <h2 className="font-display text-[clamp(1.7rem,3vw,2.5rem)] leading-tight tracking-tight">Welcome to BayouDB</h2> : null}
      <p className="mt-1 max-w-md text-sm text-foreground/90">{starting ? "Turn your first JSON event into a metric." : "Track incoming events and the metrics they feed."}</p>
      <div className="mt-5 flex flex-wrap gap-2">
        {starting && (nextMetric
          ? <Link className={buttonVariants()} href={nextMetric}>Create your first metric <ArrowRight /></Link>
          : access.descriptors && <Link className={buttonVariants()} href="/descriptors/new?example=checkout">Start with an example <ArrowRight /></Link>)}
        {!starting && access.metrics && <Link className={buttonVariants()} href={namespaceId ? `/metrics/new?namespace=${namespaceId}` : "/metrics/new"}><Plus />New metric</Link>}
        {access.send && <Button variant="outline" onClick={() => journey.openSender(latest && !journey.seed?.metric ? { metric: latest } : {})}><Send />Send test event</Button>}
        {!starting && access.descriptors && <Link className={buttonVariants({ variant: "outline", className: "max-sm:hidden" })} href="/descriptors/new">New descriptor</Link>}
      </div>
    </header>
  );
}

export function GettingStarted({ access, activeDescriptorIds }: { access: Access; activeDescriptorIds: string[] }) {
  const journey = useFirstRun();
  const hasDescriptor = activeDescriptorIds.length > 0;
  const recent = journey.seed?.descriptorId;
  const descriptorId = recent && activeDescriptorIds.includes(recent) ? recent : activeDescriptorIds.length === 1 ? activeDescriptorIds[0] : null;
  const checkout = recent === descriptorId && journey.seed?.eventJson === checkoutJson;
  const nextMetric = access.metrics && hasDescriptor
    ? descriptorId ? `/metrics/new?descriptor=${descriptorId}${checkout ? "&example=checkout" : ""}` : "/metrics/new"
    : undefined;
  const sent = journey.receipt?.outcome === "report" && journey.receipt.report.accepted > 0;
  const steps = [
    {
      title: "Choose an event", icon: Send, done: sent,
      text: "An event is one JSON object, like a completed checkout. Use the example here or send your own data with an ingestion key.",
      link: access.keys && <Link href="/keys"><CodeXml />Connect your app</Link>,
    },
    {
      title: "Match events with a descriptor", icon: ScanLine, done: hasDescriptor,
      text: "A descriptor is a reusable rule. Match only completed checkouts, or group events by a shared field.",
      link: hasDescriptor ? <Link href="/descriptors">View descriptors <ArrowRight /></Link> : access.descriptors && <Link href="/descriptors/new">Create descriptor <ArrowRight /></Link>,
    },
    {
      title: "Measure a value", icon: ChartNoAxesCombined, done: false,
      text: "Count each match or record a field like amount. Activate the metric and send a new event to see it in Activity.",
      link: nextMetric && <Link href={nextMetric}>Create metric <ArrowRight /></Link>,
    },
  ];
  return (<>
    <OverviewBanner access={access} starting latest={null} nextMetric={nextMetric} />
    <section aria-label="Getting started" className="grid min-w-0 items-start gap-5 min-[1120px]:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
      <div className="grid gap-4 py-1">
        <h2 className="text-xl font-semibold tracking-tight">Your first metric</h2>
        <ol className="grid gap-5">
          {steps.map(({ title, text, icon: Icon, done, link }) => <li key={title} className="flex items-start gap-4">
            <span className={`grid size-9 shrink-0 place-items-center rounded-lg border ${done ? "border-status-ok-border bg-status-ok-bg text-status-ok" : "border-border bg-card text-ring"}`}>
              {done ? <Check className="size-4" aria-label="Complete" /> : <Icon className="size-4" aria-hidden />}
            </span>
            <div className="grid max-w-lg gap-1.5">
              <h3 className="text-[15px] font-semibold">{title}</h3>
              <p className="text-sm leading-relaxed text-muted-foreground">{text}</p>
              {link && <div className="text-xs font-medium text-primary-text [&_a]:inline-flex [&_a]:items-center [&_a]:gap-1.5 [&_a:hover]:underline [&_svg]:size-3.5">{link}</div>}
            </div>
          </li>)}
        </ol>
      </div>
      <MatchingExample />
    </section>
  </>);
}

export function OverviewSetup({ latest, grafanaDashboardUrl, canSend }: {
  latest: Latest | null;
  grafanaDashboardUrl: string | null;
  canSend: boolean;
}) {
  const journey = useFirstRun();
  const activity = useQuery({
    queryKey: ["control", "definition-activity", latest?.metricId],
    queryFn: ({ signal }) => api<DefinitionActivity>(`/api/control/definitions/${latest!.metricId}/activity`, { signal }),
    enabled: Boolean(latest),
  });
  const committed = journey.receipt?.outcome === "report" && (journey.receipt.report.diagnostics.target?.rows_committed ?? 0) > 0;
  const verified = committed && journey.seed?.metric ? journey.seed.metric : activity.data?.hasRows ? latest : null;
  return (
    <div className="grid gap-5 border-t p-5 text-sm sm:grid-cols-2">
      <div className="grid content-start justify-items-start gap-3">
        <h3 className="flex items-center gap-2 font-semibold"><Zap className="size-4 text-primary" />Verify collection</h3>
        {verified ? <>
          <p className="text-muted-foreground">Data received for {verified.name}.</p>
          <Link className={buttonVariants()} href={metricBrowserUrl({ kind: "metrics", namespaceId: verified.namespaceId, selected: verified.definitionId })}>View metric</Link>
        </> : <>
          <p className="text-muted-foreground">{latest ? activity.isError ? "Could not check collection. Open the metric to inspect Activity." : "After activation, send a fresh matching event. Earlier samples are for testing." : "Enable a metric to start collecting values from new events."}</p>
          {canSend && latest && <Button onClick={() => journey.openSender({ metric: latest })}>Send event after activation</Button>}
        </>}
      </div>
      <div className="grid content-start justify-items-start gap-3">
        <h3 className="font-semibold">Visualize in Grafana</h3>
        <p className="text-muted-foreground">{grafanaDashboardUrl ? "Explore your metrics in the demo dashboard." : "Connect Grafana to the Query API to build dashboards. The demo bridge is not configured."}</p>
        {grafanaDashboardUrl && <a className={buttonVariants({ variant: "outline" })} href={grafanaDashboardUrl} target="_blank" rel="noopener noreferrer">Open demo dashboard <ArrowUpRight /></a>}
        {canSend && <Button variant="outline" onClick={() => journey.openSender(latest ? { metric: latest } : {})}>Open test-event sender</Button>}
      </div>
    </div>
  );
}
