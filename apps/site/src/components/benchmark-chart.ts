import { init, use, type ComposeOption } from "echarts/core";
import { LineChart, type LineSeriesOption } from "echarts/charts";
import {
  GridComponent, LegendComponent, TooltipComponent, MarkLineComponent,
  type LegendComponentOption, type GridComponentOption, type TooltipComponentOption, type MarkLineComponentOption,
} from "echarts/components";
import { SVGRenderer } from "echarts/renderers";

use([LineChart, GridComponent, LegendComponent, TooltipComponent, MarkLineComponent, SVGRenderer]);
export { init };
type Option = ComposeOption<LineSeriesOption | LegendComponentOption | GridComponentOption | TooltipComponentOption | MarkLineComponentOption>;

export interface Benchmark {
  title: string;
  positions: number[];
  axis: string;
  unit: "rate" | "ms";
  step: number;
  series: { name: string; values: number[]; ranges?: number[][] }[];
}

export function options({ positions, axis, unit, step, series }: Benchmark, dark: boolean, width: number): Option {
  const compact = width < 500;
  const colors = dark ? ["#70d1b3", "#83bfff", "#ffb060"] : ["#137153", "#2655aa", "#a24400"];
  const highest = Math.max(...series.flatMap(s => s.ranges?.flat() ?? s.values));
  const last = Math.max(...positions);
  const max = Math.ceil(highest / step) * step;
  const format = (v: number) => unit === "ms" ? v.toFixed(2) + " ms" : v.toLocaleString("en-US") + "/s";
  const endpoint = (v: number) => {
    if (unit === "ms") return v.toFixed(1) + " ms";
    return v >= 1e6 ? (v / 1e6).toFixed(2) + "M" : Math.round(v / 1000) + "K";
  };
  const label = { color: dark ? "#ced8db" : "#3d4b52", fontFamily: "IBM Plex Mono, monospace", fontSize: compact ? 11 : 13 };
  return {
    animation: false,
    color: colors,
    legend: {
      show: series.length > 1, top: 0, right: 0, textStyle: label, itemGap: 16,
    },
    grid: { left: 42, right: compact ? 66 : 88, top: series.length > 1 ? 42 : 20, bottom: 36 },
    xAxis: {
      type: "value", min: 0, max: last, interval: last === 192 ? (compact ? 32 : 16) : 1,
      axisLabel: { ...label, formatter: n => n === 0 || positions.includes(n) ? String(n) : "" },
      splitLine: { show: false }, axisTick: { show: false },
      axisLine: { lineStyle: { color: label.color } },
    },
    yAxis: {
      axisLine: { show: false },
      type: "value", min: 0, max, interval: step,
      axisLabel: { ...label, formatter: n => unit === "rate" && n ? n / 1e6 + "M" : String(n) },
      splitLine: { lineStyle: { color: dark ? "#354147" : "#dce2e3" } },
    },
    tooltip: {
      trigger: "axis", confine: true, transitionDuration: 0, renderMode: "richText",
      axisPointer: { type: "line", snap: true, label: { show: false } },
      backgroundColor: dark ? "#1e2c31" : "#ffffff",
      borderColor: dark ? "#64767c" : "#c5cdd0",
      textStyle: { color: label.color, fontSize: compact ? 11 : 13 },
      formatter(params) {
        const points = Array.isArray(params) ? params : [params];
        if (!points.length) return "";
        const i = points[0].dataIndex;
        const rows = points.map(point => {
          const s = series[point.seriesIndex!];
          const range = s.ranges?.[i];
          const detail = range ? "\n  " + range.map(format).join(" – ") : "";
          return s.name + "   " + format(s.values[i]) + detail;
        });
        return [axis + "   " + positions[i], ...rows].join("\n");
      },
    },
    series: series.map((s, i): LineSeriesOption => ({
      type: "line", name: s.name, symbol: "circle", symbolSize: compact ? 6 : 8,
      lineStyle: { width: 2.5, type: (["solid", "dashed", "dotted"] as const)[i] },
      data: s.values.map((v, j) => [positions[j], v]),
      endLabel: {
        ...label, show: true, color: colors[i], distance: 8,
        formatter: endpoint(s.values[s.values.length - 1]),
      },
      markLine: s.ranges && {
        silent: true, symbol: ["rect", "rect"],
        label: { show: false }, lineStyle: { width: 1.5, type: "solid", color: colors[i] },
        data: s.ranges.map(([low, high], j) => [
          { coord: [positions[j], low], symbolSize: [9, 1.5] }, { coord: [positions[j], high], symbolSize: [9, 1.5] },
        ]),
      },
    })),
  };
}
