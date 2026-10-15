import { formatOffset } from "../../web/lib/query/offset";
import type { BayouApiResponse, BayouMeasurement, BayouTimeMode } from "./types";

export type GrafanaField = {
  name: string;
  type: "time" | "number";
  values: Array<number | null>;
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
 * The legend name of one measurement. A derived series has no aggregation
 * suffix at all: there is exactly one value field and calling it `sum` would
 * name an aggregate the caller never chose.
 */
function measurementName(measurement: BayouMeasurement): string {
  if (measurement.kind === "derived") return "value";
  return measurement.kind === "percentile" ? `p${measurement.level * 100}` : measurement.aggregation;
}

/**
 * The envelope already carries one scalar series per measurement, so a frame is
 * a direct projection: no unpacking of percentile objects, and no branch on the
 * point's value type.
 */
export function responseToFrames(response: BayouApiResponse, refId: string, timeMode: BayouTimeMode = "series", offsetSeconds = 0): GrafanaFrame[] {
  return response.series.map((series) => {
    const display = measurementName(series.measurement);
    const points = series.points.map((point) => ({ time: Date.parse(point.bucket), value: point.value }));
    if (timeMode === "range" && points.length !== 1) throw new Error("BayouDB returned an invalid range stat");
    if (points.some(({ time, value }) => !Number.isFinite(time) || !Number.isFinite(value))) {
      throw new Error("BayouDB returned a non-finite point");
    }
    const name = `${display} v${series.version} ${labelName(series.labels)}${offsetSeconds ? ` · ${formatOffset(offsetSeconds)} ago` : ""}`;
    return {
      name,
      refId,
      length: points.length,
      fields: [
        ...(timeMode === "range" ? [] : [{ name: "Time", type: "time" as const, values: points.map(({ time }) => time), config: {} }]),
        { name: display, type: "number" as const, values: points.map(({ value }) => value), config: { displayName: name }, labels: series.labels },
      ],
    };
  });
}
