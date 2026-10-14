import "server-only";

import { evaluateExpressionSync } from "@gorules/zen-engine";

import { validationError } from "../errors/application-error";
import { isExactJsonNumber } from "../json/exact-json";

export type ZenSection = "value" | "filter" | "rowSource";
export type ZenDiagnostic = {
  code: string;
  section: ZenSection;
  start: number;
  end: number;
  message: string;
};

type VendorFailure = { type?: string; source?: string };

export function parseVendorFailureMessage(message: string): VendorFailure {
  // Linux N-API builds append a native stack backtrace after the JSON payload;
  // macOS builds currently return the JSON alone.
  const stackStart = message.search(/\r?\nStack backtrace:/);
  const payload = stackStart === -1 ? message : message.slice(0, stackStart).trim();
  try {
    return JSON.parse(payload) as VendorFailure;
  } catch {
    return { source: message };
  }
}

function vendorFailure(error: unknown): VendorFailure {
  if (!(error instanceof Error)) return { source: "Expression is invalid" };
  return parseVendorFailureMessage(error.message);
}

function diagnostic(error: unknown, source: string, section: ZenSection): ZenDiagnostic | null {
  const failure = vendorFailure(error);
  // Evaluation against an empty object is used only to force the native 0.55
  // parser/compiler. Runtime type failures are expected without an event.
  if (failure.type === "vmError") return null;
  const range = failure.source?.match(/at \((\d+),\s*(\d+)\)/);
  const point = failure.source?.match(/at (\d+)$/);
  // Native spans are UTF-8 byte offsets; browser editors index UTF-16 units.
  function editorOffset(raw: number): number {
    let bytes = 0, offset = 0;
    for (const character of source) {
      const width = Buffer.byteLength(character, "utf8");
      if (bytes + width > raw) break;
      bytes += width; offset += character.length;
    }
    return offset;
  }
  const start = editorOffset(Number(range?.[1] ?? point?.[1] ?? 0));
  const rawEnd = range ? editorOffset(Number(range[2])) : point ? start : source.length;
  return {
    code: failure.type === "parserError" ? "zen_parse_error" : "zen_compile_error",
    section,
    start,
    end: Math.max(start + (start < source.length ? 1 : 0), rawEnd),
    message: (failure.source ?? "Expression does not compile").replace(/\s+at (?:\(\d+,\s*\d+\)|\d+)$/, ""),
  };
}

export function validateZenExpression(source: string, section: ZenSection): ZenDiagnostic[] {
  if (!source.trim()) {
    return section === "filter" ? [] : [{
      code: "zen_expression_required", section, start: 0, end: 0, message: section === "rowSource" ? "Enter an array-source expression." : "Enter a value expression.",
    }];
  }
  try {
    evaluateExpressionSync(source, {});
    return [];
  } catch (error) {
    const result = diagnostic(error, source, section);
    return result ? [result] : [];
  }
}

export function validateZenExpressions(valueExpression: string, filterExpression?: string | null, rowSourceExpression?: string | null): ZenDiagnostic[] {
  return [
    ...validateZenExpression(valueExpression, "value"),
    ...(filterExpression?.trim() ? validateZenExpression(filterExpression, "filter") : []),
    ...(rowSourceExpression !== null && rowSourceExpression !== undefined ? validateZenExpression(rowSourceExpression, "rowSource") : []),
  ];
}

export function assertValidZenExpressions(valueExpression: string, filterExpression: string | null, rowSourceExpression: string | null = null): void {
  const diagnostics = validateZenExpressions(valueExpression, filterExpression, rowSourceExpression);
  if (!diagnostics.length) return;
  const fields: Record<string, string[]> = {};
  for (const item of diagnostics) {
    const field = item.section === "rowSource" ? "rowSource.expression" : item.section === "value" ? "valueExpression" : "filterExpression";
    (fields[field] ??= []).push(item.message);
  }
  throw validationError(fields);
}

function materializeZenInput(value: unknown): unknown {
  if (isExactJsonNumber(value)) return Number(value.value);
  if (Array.isArray(value)) return value.map(materializeZenInput);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, child]) => [key, materializeZenInput(child)]),
  );
}

export function evaluateZenExpression(source: string, event: Record<string, unknown>): unknown {
  return evaluateExpressionSync(source, materializeZenInput(event));
}
