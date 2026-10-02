export type IngestCounters = {
  received: number; accepted: number; rejected: number; unmatched: number;
  evaluated: number; filterSkipped: number; filterFailed: number;
  extractionFailed: number; valueMissed: number; emitted: number;
};
export type MetricSummary = IngestCounters & {
  observations: number; series: number; lastSeen: string | null;
};
export type OverviewMetric = MetricSummary & {
  metricId: string; definitionId: string; namespaceId: string;
  namespaceName: string; name: string;
};
export type IngestOverview = {
  window: OverviewWindow; from: string; to: string; traffic: IngestCounters | null; metrics: OverviewMetric[];
};
export const OVERVIEW_WINDOWS = { hour: 3600, day: 86400 } as const;
export type OverviewWindow = keyof typeof OVERVIEW_WINDOWS;
