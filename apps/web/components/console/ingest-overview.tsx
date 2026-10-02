"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { api, metricBrowserUrl } from "./api";
import type { IngestOverview } from "@/lib/clickhouse/overview-types";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

const number = (value: number) => value.toLocaleString();
const rate = (value: number) => value > 0 && value / 86400 < 0.01 ? "<0.01" : (value / 86400).toFixed(2);
export function IngestOverviewPanel({ metricId }: { metricId?: string }) {
  const query = useQuery({
    queryKey: ["control", "ingest-overview", metricId ?? "all"],
    queryFn: ({ signal }) => api<IngestOverview>(`/api/control/overview${metricId ? `?metricId=${metricId}` : ""}`, { signal }),
    refetchInterval: 30_000,
    retry: false,
  });
  if (query.error) return <Alert variant="warn"><AlertDescription className="flex items-center gap-2">Ingest statistics unavailable.<Button size="xs" variant="outline" onClick={() => void query.refetch()}>Retry</Button></AlertDescription></Alert>;
  if (!query.data) return <p role="status" className="text-muted-foreground text-xs">Loading ingest statistics…</p>;
  const { traffic, metrics } = query.data;
  const stored = metrics.reduce((sum, m) => sum + m.observations, 0);
  const selected = metricId ? metrics[0] : null;
  const tiles: [string, number, string][] = selected ? [
    ["Events evaluated", selected.evaluated, "Candidate events before filtering"],
    ["Stored observations", selected.observations, `${rate(selected.observations)} / sec · 24h average`],
    ["Active series ≈", selected.series, "Distinct label combinations"],
    ["Filtered out", selected.filterSkipped, "Events skipped by the filter"],
    ["Extraction errors", selected.extractionFailed + selected.filterFailed, "Includes array-item failures"],
    ["Missing values", selected.valueMissed, `${number(selected.emitted)} observations extracted`],
  ] : [
    ...(traffic ? [
      ["Incoming events", traffic.received, `${rate(traffic.received)} / sec · 24h average`],
      ["Accepted events", traffic.accepted, "Valid objects before extraction"],
      ["Rejected elements", traffic.rejected, "Invalid elements in parsed batches"],
      ["Unmatched events", traffic.unmatched, "No descriptor matched"],
    ] as [string, number, string][] : []),
    ["Stored observations", stored, "Visible current metric versions"],
  ];
  return <section aria-label={metricId ? "Metric ingest statistics" : "Ingest overview"} className="grid gap-3">
    <div className="flex items-center gap-2"><h2 className="text-sm font-semibold">{metricId ? "Collection" : "Ingest activity"}</h2><span className="text-muted-foreground text-xs">Last 24 hours · refreshes every 30s</span></div>
    <div className={metricId ? "grid grid-cols-2 xl:grid-cols-3 gap-2.5" : "grid grid-cols-[repeat(auto-fit,minmax(155px,1fr))] gap-2.5"}>
      {tiles.map(([label, value, hint]) => <Card size="sm" className="gap-1.5" key={label}>
        <CardHeader><CardTitle className="text-muted-foreground text-[10px] uppercase tracking-wide">{label}</CardTitle></CardHeader>
        <CardContent className="grid gap-1"><p className="font-mono text-xl tabular-nums">{number(value)}</p><p className="text-muted-foreground text-[11px]">{hint}</p></CardContent>
      </Card>)}
    </div>
    {selected ? <p className="text-muted-foreground text-xs">Last stored observation: {selected.lastSeen ? new Date(selected.lastSeen).toLocaleString() : "None in this window"}</p> : metrics.length ? <div className="overflow-auto rounded-md border max-h-72">
      <table className="w-full text-xs"><caption className="sr-only">Current metric versions, last 24 hours</caption><thead className="text-muted-foreground bg-muted"><tr>{["Metric", "Evaluated", "Stored", "Avg / sec", "Series ≈", "Errors", "Last received"].map(h => <th className="p-2 text-left font-medium" key={h}>{h}</th>)}</tr></thead>
        <tbody>{metrics.map(m => <tr key={m.metricId} className="border-t">
          <td className="p-2"><Link className="text-primary-text hover:underline font-mono" href={metricBrowserUrl({ kind: "metrics", namespaceId: m.namespaceId, selected: m.definitionId })}>{m.namespaceName}/{m.name}</Link></td>
          {[m.evaluated, m.observations].map((n, i) => <td key={i} className="p-2 font-mono tabular-nums">{number(n)}</td>)}
          <td className="p-2 font-mono">{rate(m.observations)}</td><td className="p-2 font-mono">{number(m.series)}</td><td className="p-2 font-mono">{number(m.filterFailed + m.extractionFailed)}</td><td className="p-2 whitespace-nowrap">{m.lastSeen ? new Date(m.lastSeen).toLocaleString() : "—"}</td>
        </tr>)}</tbody>
      </table>
    </div> : <p className="text-muted-foreground text-xs">No visible base metrics yet. Incoming events are tracked before metrics are created.</p>}
    <p className="text-muted-foreground text-[11px]">Ingest-time statistics. Event and extraction counters are best effort; retries count again.</p>
  </section>;
}
