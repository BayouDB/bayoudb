import type { SeriesRanking } from "../../web/lib/query/ranking";
import { formatOffset } from "../../web/lib/query/offset";
import type { BayouApiResponse, BayouMeasurement, BayouTimeMode } from "./types";
import type { SamplingMetadata } from "../../web/lib/query/sampling";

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
export type GrafanaFrame = { name: string; refId: string; fields: GrafanaField[]; length: number;
  meta?: { notices: { severity: "info"; text: string }[]; custom: { sampling?: SamplingMetadata; ranking?: SeriesRanking } } };

export function samplingFrameMeta(sampling?: SamplingMetadata): Pick<GrafanaFrame, "meta"> {
  if (!sampling) return {};
  const notices: { severity: "info"; text: string }[] = [];
  if (sampling.applied) notices.push({ severity: "info", text: `Chart sampled: ${sampling.returnedPoints.toLocaleString()} of ${sampling.originalPoints.toLocaleString()} points. Use Sampling Off for calculations on full series.` });
  if (sampling.effectiveMaxPoints < sampling.requestedMaxPoints) notices.push({ severity: "info", text: `Display budget reduced from ${sampling.requestedMaxPoints} to ${sampling.effectiveMaxPoints} to preserve gaps and fit the query point limit.` });
  return { meta: { notices, custom: { sampling } } };
}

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
    const points: { time: number; value: number | null }[] = [];
    for (const point of series.points) {
      const time = Date.parse(point.bucket);
      if (!Number.isFinite(time) || !Number.isFinite(point.value)) throw new Error("BayouDB returned a non-finite point");
      const previous = points.at(-1)?.time;
      if (point.breakBefore && previous !== undefined) points.push({ time: previous + (time - previous) / 2, value: null });
      points.push({ time, value: point.value });
    }
    if (timeMode === "range" && points.length !== 1) throw new Error("BayouDB returned an invalid range stat");
    const name = `${display} v${series.version} ${labelName(series.labels)}${offsetSeconds ? ` · ${formatOffset(offsetSeconds)} ago` : ""}`;
    return {
      ...samplingFrameMeta(series.sampling),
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


/** Make deliberate group selection visible in Query Inspector and panel notices. */
export function rankedFrames(frames: GrafanaFrame[], ranking?: SeriesRanking): GrafanaFrame[] {
  if (!ranking) return frames;
  const basis = ranking.by === "range" ? "entire-range value" : ranking.by === "peak" ? "peak value" : "last present value";
  const text = `${ranking.direction === "top" ? "Top" : "Bottom"} ${ranking.limit} groups selected by ${ranking.percentile ? `p${ranking.percentile * 100} ${basis}` : basis}. Other groups are omitted.`;
  return frames.map(frame => ({ ...frame, meta: {
    notices: [...frame.meta?.notices ?? [], { severity: "info" as const, text }],
    custom: { ...frame.meta?.custom, ranking },
  } }));
}
