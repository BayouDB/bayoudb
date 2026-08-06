export const METRIC_NAME_MAX_LENGTH = 63;
export const METRIC_NAME_PATTERN = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;
export const METRIC_NAME_FORMAT_MESSAGE =
  "Use 1–63 lowercase letters, digits, and single underscores; start with a letter and end with a letter or digit.";

export function normalizeMetricName(value: string): string {
  return value.trim();
}

export function isMetricName(value: string): boolean {
  const normalized = normalizeMetricName(value);
  return normalized.length <= METRIC_NAME_MAX_LENGTH && METRIC_NAME_PATTERN.test(normalized);
}
