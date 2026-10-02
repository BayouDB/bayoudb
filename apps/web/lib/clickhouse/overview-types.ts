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
  from: string; to: string; traffic: IngestCounters | null; metrics: OverviewMetric[];
};
