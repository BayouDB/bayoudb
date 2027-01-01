import { ApplicationError } from "../errors/application-error";

export function finiteNumber(value: unknown, count = false): number {
  function invalid(): never {
    throw new ApplicationError("upstream", "Aggregate query service returned invalid data");
  }
  if (typeof value !== "number" && typeof value !== "string") invalid();
  if (typeof value === "string" && (count ? !/^[0-9]+$/.test(value) : !value.trim())) invalid();
  const number = Number(value);
  if (!Number.isFinite(number) || (count && (number < 0 || !Number.isSafeInteger(number)))) invalid();
  return number;
}
