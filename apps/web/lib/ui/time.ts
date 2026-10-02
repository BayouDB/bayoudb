export type TimestampInput =
  | { kind: "iso"; value: string }
  | { kind: "epochSeconds"; value: number };

const STRICT_RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function timestampDate(input: TimestampInput): Date | null {
  if (input.kind === "epochSeconds") {
    if (!Number.isFinite(input.value) || !Number.isInteger(input.value)) return null;
    const date = new Date(input.value * 1_000);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  if (!STRICT_RFC3339.test(input.value)) return null;
  const date = new Date(input.value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function formatLocalTimestamp(input: TimestampInput): string {
  const date = timestampDate(input);
  if (!date) return "Invalid timestamp";
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "short",
  }).format(date);
}

export function technicalUtcTimestamp(input: TimestampInput): string {
  const date = timestampDate(input);
  if (!date) return "Invalid timestamp";
  return `${date.toISOString()} · ${Math.trunc(date.getTime() / 1_000)}`;
}

/** Compact local time for dense chart axes; full UTC remains in table mode. */
export function formatChartTimestamp(value: string): string {
  const date = timestampDate({ kind: "iso", value });
  if (!date) return value;
  return new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

/** Format a Date for a local datetime input. */
export function localDateTime(date: Date): string {
  const offset = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 16);
}
