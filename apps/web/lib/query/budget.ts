import { MAX_CLICKHOUSE_RESPONSE_BYTES } from "../clickhouse/client";
import { ResourceLimitError } from "../errors/application-error";

export const MAX_REQUEST_BYTES = 64 * 1024;
export const MAX_RESULT_BYTES = MAX_CLICKHOUSE_RESPONSE_BYTES;

export class ResultBudget {
  constructor(private remaining = MAX_RESULT_BYTES) {}

  charge(bytes: number) {
    this.remaining -= bytes;
    if (this.remaining < 0) {
      throw new ResourceLimitError({ pointLimit: ["serialized result exceeds 8 MiB"] });
    }
  }

  json(item: unknown) {
    this.charge(Buffer.byteLength(JSON.stringify(item)));
  }
}

// Count one series or frame at a time. The empty array in the envelope
// accounts for both brackets, leaving only elements and commas to add.
export function checkResult(value: unknown, max = MAX_RESULT_BYTES) {
  const budget = new ResultBudget(max);
  if (value && typeof value === "object") {
    for (const key of ["series", "frames"]) {
      const items = (value as Record<string, unknown>)[key];
      if (!Array.isArray(items)) continue;
      budget.json({ ...value, [key]: [] });
      budget.charge(Math.max(0, items.length - 1));
      for (const item of items) budget.json(item);
      return;
    }
  }
  budget.json(value);
}

export function boundedResult(value: unknown): string {
  const result = JSON.stringify(value);
  new ResultBudget().charge(Buffer.byteLength(result));
  return result;
}
