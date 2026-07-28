import type { BayouApiResponse } from "./types";

export type GrafanaField = {
  name: string;
  type: "time" | "number";
  values: Array<number>;
  config: Record<string, never>;
  labels?: Record<string, string>;
};
export type GrafanaFrame = { name: string; refId: string; fields: GrafanaField[]; length: number };

function labelName(labels: Record<string, string>): string {
  const entries = Object.entries(labels);
  return entries.length ? entries.map(([key, value]) => `${key}=${value}`).join(", ") : "global";
}

export function responseToFrames(response: BayouApiResponse, refId: string): GrafanaFrame[] {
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
      const suffix = measurement === "value" ? "" : ` p${Number(measurement) * 100}`;
      return {
        name: `v${series.version} ${labelName(series.labels)}${suffix}`,
        refId,
        length: points.length,
        fields: [
          { name: "Time", type: "time", values: points.map(({ time }) => time), config: {} },
          { name: measurement === "value" ? "Value" : `p${Number(measurement) * 100}`, type: "number", values: points.map(({ value }) => value!), config: {}, labels: series.labels },
        ],
      };
    });
  });
}
