"use client";

import Link from "next/link";
import { ArrowDownToLine, CircleCheck, CircleX, Folder, RefreshCw, ScanSearch } from "lucide-react";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, metricBrowserUrl, type Namespace } from "./api";
import { OVERVIEW_WINDOWS, type IngestOverview, type OverviewMetric, type OverviewWindow } from "@/lib/clickhouse/overview-types";
import { Pane } from "./primitives";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

const number = (value: number) => value.toLocaleString();
const windowLabel = { hour: "Last hour", day: "Last 24 hours" };

function useOverview(window: OverviewWindow, metricId?: string) {
  return useQuery({
    queryKey: ["control", "ingest-overview", metricId ?? "all", window],
    queryFn: ({ signal }) => api<IngestOverview>(`/api/control/overview?window=${window}${metricId ? `&metricId=${metricId}` : ""}`, { signal }),
    refetchInterval: 30_000,
    retry: false,
  });
}

const errors = (metric: OverviewMetric) => metric.filterFailed + metric.extractionFailed;
const lastReceived = (value: string | null) => value ? new Date(value).toLocaleString() : "—";
const cell = "px-4 py-4 font-mono tabular-nums text-right whitespace-nowrap";
const link = "text-primary-text hover:underline focus-visible:outline-ring";

export function NamespaceOverviewPanel({ namespaces, namespaceId }: { namespaces: Namespace[]; namespaceId?: string }) {
  const [window, setWindow] = useState<OverviewWindow>("hour");
  const query = useOverview(window);
  const namespace = namespaces.find(n => n.id === namespaceId);
  // A failed refresh must not disguise old numbers as current, or failure as zero.
  const data = query.error ? undefined : query.data;
  const metrics = data?.metrics.filter(m => !namespaceId || m.namespaceId === namespaceId);
  const rate = (value: number) => value > 0 && value / OVERVIEW_WINDOWS[window] < 0.01 ? "<0.01" : (value / OVERVIEW_WINDOWS[window]).toFixed(2);
  const value = (n: number) => data ? number(n) : "—";
  const traffic = data?.traffic;

  return <section aria-label="Ingest overview" className="grid min-w-0 gap-4">
    <div className="flex flex-wrap items-center gap-2">
      <nav aria-label="Overview scope" className="flex min-w-0 items-center gap-2 text-lg font-semibold tracking-tight">
        {namespaceId ? <><Link href="/" className={link}>All namespaces</Link><span className="text-muted-foreground">/</span><span className="break-all">{namespace?.name ?? "Namespace unavailable"}</span></> : <h2>All namespaces</h2>}
      </nav>
      <span className="ml-auto hidden text-xs text-muted-foreground md:inline">{windowLabel[window]} · refreshes every 30s</span>
      <div role="group" aria-label="Summary window" className="flex gap-1 rounded-md border bg-card p-1 max-md:ml-auto">
        {(["hour", "day"] as const).map(w => <Button key={w} size="xs" variant={window === w ? "secondary" : "ghost"} aria-pressed={window === w} onClick={() => setWindow(w)}>{w === "hour" ? "Hourly" : "Daily"}</Button>)}
      </div>
      <Button variant="outline" size="icon" aria-label="Refresh overview" disabled={query.isFetching} onClick={() => void query.refetch()}>
        <RefreshCw className={query.isFetching ? "motion-safe:animate-spin" : ""} />
      </Button>
    </div>
    {query.error ? <Alert variant="warn"><AlertDescription className="flex items-center gap-2">Ingest statistics unavailable.<Button size="xs" variant="outline" onClick={() => void query.refetch()}>Retry</Button></AlertDescription></Alert> : !data ? <p role="status" className="text-xs text-muted-foreground">Loading ingest statistics…</p> : null}
    {namespaceId && !namespace ? <Alert variant="warn"><AlertDescription>This namespace is unavailable or you do not have access. Select All namespaces to continue.</AlertDescription></Alert> : <>
      {!namespaceId && traffic && (
        <dl aria-label="Organization traffic" className="grid grid-cols-2 gap-3 xl:grid-cols-4">
          {([
            ["Incoming events", traffic.received, ArrowDownToLine, "text-ring", `${rate(traffic.received)} / sec · ${window === "hour" ? "1h" : "24h"} average`],
            ["Accepted events", traffic.accepted, CircleCheck, "text-status-ok", "Valid JSON objects"],
            ["Rejected elements", traffic.rejected, CircleX, traffic.rejected ? "text-status-danger" : "text-muted-foreground", "Skipped before matching"],
            ["Unmatched events", traffic.unmatched, ScanSearch, traffic.unmatched ? "text-status-warn" : "text-status-info", "No matching descriptor"],
          ] as const).map(([label, count, Icon, tone, hint]) => (
            <div key={label} className="min-w-0 rounded-lg border bg-card p-3 sm:p-5">
              <dt className="flex items-center gap-2 text-xs font-medium text-muted-foreground"><Icon aria-hidden className={`size-4 shrink-0 ${tone}`} />{label}</dt>
              <dd className="my-1.5 text-2xl font-medium tracking-tight tabular-nums [overflow-wrap:anywhere] sm:text-3xl">{number(count)}</dd>
              <dd className="text-xs text-muted-foreground">{hint}</dd>
            </div>
          ))}
        </dl>
      )}
      {namespace ? <NamespaceSummary namespace={namespace} metrics={metrics} window={window} /> : null}
      {namespace ? <Pane title={`${namespace.name} metrics`} actions={<Link className={`${link} text-xs font-normal`} href={metricBrowserUrl({ namespaceId: namespace.id, kind: "all" })}>Open catalog →</Link>}>
        {metrics?.length ? <MetricTable metrics={metrics} window={window} /> : <p className="p-4 text-xs text-muted-foreground">{data ? "No base metrics in this namespace. Equations are calculated at query time and do not ingest observations." : "Metric statistics are unavailable until the overview loads."}</p>}
      </Pane> : <Pane title="Namespaces" aside={<span className="font-mono text-muted-foreground">{namespaces.length}</span>}>
        {namespaces.length ? <table className="w-full text-xs">
          <caption className="sr-only">Namespace ingest summaries</caption>
          <thead className="bg-surface-raised text-muted-foreground"><tr>{["Namespace", "Base metrics", "Equations", "Stored observations", "Avg / sec", "Errors", "Last received"].map((h, i) => <th key={h} scope="col" className={`px-4 py-3 font-medium whitespace-nowrap ${i ? "text-right" : "text-left"}`}>{h}</th>)}</tr></thead>
          <tbody>{namespaces.map(n => {
            const rows = data?.metrics.filter(m => m.namespaceId === n.id) ?? [];
            const stored = rows.reduce((sum, m) => sum + m.observations, 0);
            const failures = rows.reduce((sum, m) => sum + errors(m), 0);
            const last = rows.reduce<string | null>((latest, m) => m.lastSeen && (!latest || Date.parse(m.lastSeen) > Date.parse(latest)) ? m.lastSeen : latest, null);
            return <tr key={n.id} className="border-t hover:bg-muted">
              <th scope="row" className="px-4 py-4 text-left font-normal"><Link href={`/?namespace=${encodeURIComponent(n.id)}`} className={`${link} inline-flex items-center gap-2 font-mono`}><Folder className="size-4" aria-hidden />{n.name}<span aria-hidden="true">→</span></Link></th>
              <td className={cell}>{number(n.metricCount)}</td><td className={cell}>{number(n.derivedMetricCount)}</td>
              <td className={cell}>{value(stored)}</td><td className={cell}>{data ? rate(stored) : "—"}</td><td className={`${cell} ${data && failures ? "text-status-warn" : ""}`}>{value(failures)}</td><td className={cell}>{lastReceived(last)}</td>
            </tr>;
          })}</tbody>
        </table> : <p className="p-4 text-xs text-muted-foreground">No namespaces are available to you.</p>}
      </Pane>}
      <p className="text-muted-foreground text-[11px]">Stored observations across current base metric versions · {window === "hour" ? "1h" : "24h"} average. Equations do not ingest. Event and extraction counters are best effort; retries count again.</p>
    </>}
  </section>;
}

function NamespaceSummary({ namespace, metrics, window }: {
  namespace: Namespace;
  metrics: OverviewMetric[] | undefined;
  window: OverviewWindow;
}) {
  const totals = (metrics ?? []).reduce((sum, metric) => ({
    observations: sum.observations + metric.observations,
    evaluated: sum.evaluated + metric.evaluated,
    series: sum.series + metric.series,
    errors: sum.errors + errors(metric),
    filtered: sum.filtered + metric.filterSkipped,
    missing: sum.missing + metric.valueMissed,
    activeMetrics: sum.activeMetrics + (metric.observations > 0 ? 1 : 0),
    lastSeen: metric.lastSeen && (!sum.lastSeen || Date.parse(metric.lastSeen) > Date.parse(sum.lastSeen)) ? metric.lastSeen : sum.lastSeen,
  }), { observations: 0, evaluated: 0, series: 0, errors: 0, filtered: 0, missing: 0, activeMetrics: 0, lastSeen: null as string | null });
  const value = (count: number) => metrics ? number(count) : "—";
  const perSecond = totals.observations / OVERVIEW_WINDOWS[window];
  const throughput = !metrics ? "—" : perSecond > 0 && perSecond < 0.01 ? "<0.01" : perSecond.toFixed(2);
  const statistics = [
    ["Stored observations", totals.observations, `${throughput} / sec · ${window === "hour" ? "1h" : "24h"} average`],
    ["Active series ≈", totals.series, "Label combinations counted per metric"],
    ["Metric evaluations", totals.evaluated, "An event can count toward multiple metrics"],
    ["Extraction errors", totals.errors, "Includes filter and array-item failures"],
  ] as const;

  return <Card size="sm" role="region" aria-label="Namespace activity" className="gap-4">
    <CardHeader className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="text-xs font-semibold">Namespace activity</h3>
      <p className="text-xs text-muted-foreground">{number(namespace.metricCount)} base {namespace.metricCount === 1 ? "metric" : "metrics"} · {number(namespace.derivedMetricCount)} {namespace.derivedMetricCount === 1 ? "equation" : "equations"} · {value(totals.activeMetrics)} with data</p>
    </CardHeader>
    <CardContent className="grid gap-4">
      <dl className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {statistics.map(([label, count, hint]) => <div key={label}>
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className={`mt-1 font-mono text-xl tabular-nums ${label === "Extraction errors" && metrics && count > 0 ? "text-status-warn" : ""}`}>{value(count)}</dd>
          <dd className="mt-1 text-[11px] text-muted-foreground">{hint}</dd>
        </div>)}
      </dl>
      <div className="flex flex-wrap gap-x-6 gap-y-2 border-t pt-3 text-xs text-muted-foreground">
        <span>Filtered out <strong className="font-mono font-normal text-foreground">{value(totals.filtered)}</strong></span>
        <span>Missing values <strong className="font-mono font-normal text-foreground">{value(totals.missing)}</strong></span>
        <span className="lg:ml-auto">Last received <strong className="font-mono font-normal text-foreground">{!metrics ? "—" : totals.lastSeen ? lastReceived(totals.lastSeen) : "None in this window"}</strong></span>
      </div>
    </CardContent>
  </Card>;
}

function MetricTable({ metrics, window }: { metrics: OverviewMetric[]; window: OverviewWindow }) {
  const rate = (value: number) => value > 0 && value / OVERVIEW_WINDOWS[window] < 0.01 ? "<0.01" : (value / OVERVIEW_WINDOWS[window]).toFixed(2);
  return <table className="w-full text-xs"><caption className="sr-only">Metric ingest statistics, {windowLabel[window].toLowerCase()}</caption>
    <thead className="bg-surface-raised text-muted-foreground"><tr>{["Metric", "Evaluated", "Stored", "Avg / sec", "Series ≈", "Errors", "Last received"].map((h, i) => <th key={h} scope="col" className={`px-4 py-3 font-medium whitespace-nowrap ${i ? "text-right" : "text-left"}`}>{h}</th>)}</tr></thead>
    <tbody>{metrics.map(m => <tr key={m.metricId} className="border-t hover:bg-muted">
      <th scope="row" className="px-4 py-4 text-left font-normal"><Link className={`${link} font-mono`} href={metricBrowserUrl({ kind: "metrics", namespaceId: m.namespaceId, selected: m.definitionId })}>{m.name}</Link></th>
      <td className={cell}>{number(m.evaluated)}</td><td className={cell}>{number(m.observations)}</td><td className={cell}>{rate(m.observations)}</td><td className={cell}>{number(m.series)}</td><td className={`${cell} ${errors(m) ? "text-status-warn" : ""}`}>{number(errors(m))}</td><td className={cell}>{lastReceived(m.lastSeen)}</td>
    </tr>)}</tbody>
  </table>;
}

export function IngestOverviewPanel({ metricId }: { metricId: string }) {
  const [window, setWindow] = useState<OverviewWindow>("hour");
  return <section aria-label="Metric ingest statistics" className="grid gap-3">
    <div className="flex flex-wrap items-center gap-2">
      <h2 className="text-sm font-semibold">Collection</h2>
      <div role="group" aria-label="Summary window" className="flex gap-1">
        {(["hour", "day"] as const).map(value => <Button key={value} size="xs" variant={window === value ? "secondary" : "outline"} aria-pressed={window === value} onClick={() => setWindow(value)}>{value === "hour" ? "Hourly" : "Daily"}</Button>)}
      </div>
      <span className="text-muted-foreground text-xs">{windowLabel[window]} · refreshes every 30s</span>
    </div>
    <OverviewContent metricId={metricId} window={window} />
  </section>;
}
function OverviewContent({ metricId, window }: { metricId: string; window: OverviewWindow }) {
  const query = useOverview(window, metricId);
  if (query.error) return <Alert variant="warn"><AlertDescription className="flex items-center gap-2">Ingest statistics unavailable.<Button size="xs" variant="outline" onClick={() => void query.refetch()}>Retry</Button></AlertDescription></Alert>;
  if (!query.data) return <p role="status" className="text-muted-foreground text-xs">Loading ingest statistics…</p>;
  const selected = query.data.metrics[0];
  if (!selected) return <p className="text-muted-foreground text-xs">Metric statistics unavailable.</p>;
  const seconds = OVERVIEW_WINDOWS[query.data.window];
  const rate = (value: number) => value > 0 && value / seconds < 0.01 ? "<0.01" : (value / seconds).toFixed(2);
  const average = query.data.window === "hour" ? "1h average" : "24h average";
  const tiles: [string, number, string][] = [
    ["Events evaluated", selected.evaluated, "Candidate events before filtering"],
    ["Stored observations", selected.observations, `${rate(selected.observations)} / sec · ${average}`],
    ["Active series ≈", selected.series, "Distinct label combinations"],
    ["Filtered out", selected.filterSkipped, "Events skipped by the filter"],
    ["Extraction errors", selected.extractionFailed + selected.filterFailed, "Includes array-item failures"],
    ["Missing values", selected.valueMissed, `${number(selected.emitted)} observations extracted`],
  ];
  return <>
    <div className="grid grid-cols-2 xl:grid-cols-3 gap-2.5">
      {tiles.map(([label, value, hint]) => <Card size="sm" className="gap-1.5" key={label}>
        <CardHeader><CardTitle className="text-muted-foreground text-[10px] uppercase tracking-wide">{label}</CardTitle></CardHeader>
        <CardContent className="grid gap-1"><p className="font-mono text-xl tabular-nums">{number(value)}</p><p className="text-muted-foreground text-[11px]">{hint}</p></CardContent>
      </Card>)}
    </div>
    <p className="text-muted-foreground text-xs">Last stored observation: {selected.lastSeen ? new Date(selected.lastSeen).toLocaleString() : "None in this window"}</p>
    <p className="text-muted-foreground text-[11px]">Ingest-time statistics. Event and extraction counters are best effort; retries count again.</p>
  </>;
}
