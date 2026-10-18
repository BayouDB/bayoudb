"use client";

import { CartesianGrid, Line, LineChart, XAxis, YAxis } from "recharts";
import { ChartContainer, ChartTooltip, ChartTooltipContent } from "@/components/ui/chart";

export type ResultSeries = { labels: Record<string, string>; points: { bucket: string; value: number | null; breakBefore?: boolean }[] };

export function resultChartData(series: ResultSeries[], bucketSeconds?: number) {
  const rows = new Map<number, Record<string, number | null>>();
  const keys = series.slice(0, 8).map((item, index) => {
    const key = `series${index}`;
    let previous: number | undefined;
    for (const point of [...item.points].sort((a, b) => Date.parse(a.bucket) - Date.parse(b.bucket))) {
      const time = Date.parse(point.bucket);
      if (!Number.isFinite(time)) continue;
      if (previous !== undefined && (point.breakBefore || (bucketSeconds && time - previous > bucketSeconds * 1000))) {
        const gap = previous + Math.min((time - previous) / 2, (bucketSeconds ?? 1) * 1000);
        const row = rows.get(gap) ?? { time: gap };
        row[key] = null; rows.set(gap, row);
      }
      const row = rows.get(time) ?? { time };
      row[key] = point.value; rows.set(time, row); previous = time;
    }
    return { key, label: Object.entries(item.labels).map(([name, value]) => `${name}=${value}`).join(", ") || "All groups" };
  });
  return { keys, rows: [...rows.values()].sort((a, b) => a.time! - b.time!) };
}

export function EquationResultChart({ series, bucketSeconds, label }: { series: ResultSeries[]; bucketSeconds?: number; label: string }) {
  const visiblePoints = series.slice(0, 8).reduce((count, item) => count + item.points.length, 0);
  if (visiblePoints > 5000) return <p className="text-muted-foreground text-xs">This chart has {visiblePoints.toLocaleString()} points. Narrow the time range or increase the bucket width to chart up to 5,000 points. All results remain available in the table.</p>;
  const { rows, keys } = resultChartData(series, bucketSeconds);
  const config = Object.fromEntries(keys.map(({ key, label }, index) => [key, { label, color: `var(--chart-${index % 5 + 1})` }]));
  return <div className="grid min-w-0 gap-2">
    <ChartContainer config={config} className="h-56 w-full" role="img" aria-label={label}>
      <LineChart accessibilityLayer data={rows} margin={{ left: 0, right: 12, top: 12, bottom: 4 }}>
        <CartesianGrid vertical={false} />
        <XAxis dataKey="time" type="number" domain={["dataMin", "dataMax"]} tickFormatter={(value: number) => new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} minTickGap={36} />
        <YAxis width={55} tickFormatter={(value: number) => Intl.NumberFormat(undefined, { notation: "compact" }).format(value)} />
        <ChartTooltip content={<ChartTooltipContent labelFormatter={(value) => new Date(Number(value)).toLocaleString()} />} />
        {keys.map(({ key }) => <Line key={key} dataKey={key} type="linear" stroke={`var(--color-${key})`} connectNulls={false} dot={{ r: 2 }} isAnimationActive={false} />)}
      </LineChart>
    </ChartContainer>
    <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs">{keys.map(({ key, label }, index) => <span key={key} className="flex items-center gap-1"><span className="size-2 rounded-full" style={{ background: `var(--chart-${index % 5 + 1})` }} />{label}</span>)}</div>
    {series.length > 8 ? <p className="text-muted-foreground text-xs">Chart shows the first 8 of {series.length} groups. Inspect all groups in the table.</p> : null}
  </div>;
}
