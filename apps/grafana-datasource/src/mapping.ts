import type { BayouAggregation, BayouApiResponse } from "./types";

export type GrafanaField = {
  name: string;
  type: "time" | "number";
  values: Array<number>;
  /**
   * `displayName` is the only deterministic legend control: without it Grafana
   * composes frame name, field name, and labels into `sum v1 region=eu sum eu`.
   */
  config: { displayName?: string };
  labels?: Record<string, string>;
};
export type GrafanaFrame = { name: string; refId: string; fields: GrafanaField[]; length: number };

function labelName(labels: Record<string, string>): string {
  const entries = Object.entries(labels);
  return entries.length ? entries.map(([key, value]) => `${key}=${value}`).join(", ") : "global";
}

/**
 * One target charts several functions, so the function has to lead the legend:
 * `sum v3 region=us` and `p99 v3 region=us` are separate lines from the same
 * panel. Percentile measurements name themselves; scalars use their kind.
 */
export function responseToFrames(response: BayouApiResponse, refId: string, aggregation: BayouAggregation): GrafanaFrame[] {
  return response.series.flatMap((series) => {
    const first = series.points[0]?.value;
    const measurements = typeof first === "object" && first !== null ? Object.keys(first) : ["value"];
    return measurements.map((measurement) => {
      const points = series.points.map((point) => ({
        time: Date.parse(point.bucket),
        value: typeof point.value === "number" ? point.value : point.value[measurement],
      }));
      if (points.some(({ time, value }) => !Number.isFinite(time) || !Number.isFinite(value))) {
        throw new Error("BayouDB returned a non-finite point");
      }
      const display = measurement === "value" ? aggregation.kind : `p${Number(measurement) * 100}`;
      const name = `${display} v${series.version} ${labelName(series.labels)}`;
      return {
        name,
        refId,
        length: points.length,
        fields: [
          { name: "Time", type: "time", values: points.map(({ time }) => time), config: {} },
          { name: display, type: "number", values: points.map(({ value }) => value!), config: { displayName: name }, labels: series.labels },
        ],
      };
    });
  });
}
