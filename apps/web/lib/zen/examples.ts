import type { ZenReferenceEntry } from "./language";

// Bayou examples, exercised against the installed native Zen engine in tests.
const functions: Record<string, string> = {
  len: 'len("checkout")',
  contains: 'contains(["web", "mobile"], "web")',
  flatten: "flatten([[1, 2], [3]])",
  merge: "merge([{a: 1}, {b: 2}])",
  mergeDeep: 'mergeDeep([{context: {region: "us"}}, {context: {app: "web"}}])',
  upper: 'upper("web")',
  lower: 'lower("WEB")',
  trim: 'trim(" web ")',
  startsWith: 'startsWith("checkout.completed", "checkout")',
  endsWith: 'endsWith("checkout.completed", "completed")',
  matches: 'matches("event42", "event[0-9]+")',
  extract: 'extract("event42", "([0-9]+)")',
  fuzzyMatch: 'fuzzyMatch("checkout", "checkout")',
  split: 'split("us,europe", ",")',
  abs: "abs(-36.6)",
  sum: "sum([10, 20, 30])",
  avg: "avg([10, 20, 30])",
  min: "min([10, 20, 30])",
  max: "max([10, 20, 30])",
  rand: "rand(10)",
  median: "median([1, 2, 9])",
  mode: "mode([1, 1, 2])",
  floor: "floor(36.6)",
  ceil: "ceil(36.6)",
  round: "round(36.646, 2)",
  trunc: "trunc(36.6)",
  isNumeric: 'isNumeric("36.6")',
  string: "string(36.6)",
  number: 'number("36.6")',
  bool: "bool(1)",
  type: "type(36.6)",
  keys: 'keys({region: "us", app: "web"})',
  values: 'values({region: "us", app: "web"})',
  d: 'd("2026-09-05T12:30:00Z").timestamp()',
  date: 'date("2026-09-05T12:30:00Z")',
  time: 'time("12:30:00")',
  duration: 'duration("1h30min")',
  year: 'year("2026-09-05")',
  dayOfWeek: 'dayOfWeek("2026-09-05")',
  dayOfMonth: 'dayOfMonth("2026-09-05")',
  dayOfYear: 'dayOfYear("2026-09-05")',
  weekOfYear: 'weekOfYear("2026-09-05")',
  monthOfYear: 'monthOfYear("2026-09-05")',
  monthString: 'monthString("2026-09-05")',
  dateString: 'dateString("2026-09-05")',
  weekdayString: 'weekdayString("2026-09-05")',
  startOf: 'startOf("2026-09-05", "month")',
  endOf: 'endOf("2026-09-05", "month")',
  all: "all([10, 20, 30], # > 0)",
  none: "none([10, 20, 30], # < 0)",
  some: "some([10, 20, 30], # > 15)",
  one: "one([10, 20, 30], # > 25)",
  filter: "filter([10, 20, 30], # > 15)",
  map: "map([{price: 10}, {price: 20}], #.price)",
  flatMap: "flatMap([[1, 2], [3]], #)",
  count: "count([10, 20, 30], # > 15)",
};
const date = 'd("2026-09-05T12:30:00Z")';
const methods: Record<string, string> = {
  add: `${date}.add(2, "day").day()`,
  sub: `${date}.sub(2, "day").day()`,
  set: `${date}.set("day", 1).day()`,
  format: `${date}.format("%Y-%m-%d")`,
  startOf: `${date}.startOf("month").day()`,
  endOf: `${date}.endOf("month").day()`,
  diff: `${date}.diff(d("2026-09-04T12:30:00Z"), "hour")`,
  tz: `${date}.tz("America/Chicago").hour()`,
};
export function referenceExample(entry: ZenReferenceEntry): string | null {
  if (!entry.methodFor) return functions[entry.label] ?? null;
  if (methods[entry.label]) return methods[entry.label]!;
  if (
    [
      "isSame",
      "isBefore",
      "isAfter",
      "isSameOrBefore",
      "isSameOrAfter",
    ].includes(entry.label)
  )
    return `${date}.${entry.label}(d("2026-09-06T12:30:00Z"))`;
  return `${date}.${entry.label}()`;
}
