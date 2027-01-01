import type { Timestamp } from "./generated/google/protobuf/timestamp";

export function timestamp(date: Date): Timestamp {
  const seconds = Math.floor(date.getTime() / 1000);
  return { seconds, nanos: (date.getTime() - seconds * 1000) * 1_000_000 };
}

export function instant(value: Timestamp): Date {
  if (
    value.nanos < 0 ||
    value.nanos >= 1e9 ||
    value.nanos % 1_000_000 ||
    value.seconds < -62135596800 ||
    value.seconds > 253402300799
  )
    throw new RangeError("Expected a timestamp at millisecond precision");
  return new Date(value.seconds * 1000 + value.nanos / 1_000_000);
}
