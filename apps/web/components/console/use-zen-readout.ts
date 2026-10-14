"use client";

import { useEffect, useMemo, useState } from "react";
import type { DefinitionDraftModel } from "@/lib/ui/authoring-model";
import {
  MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT,
  rowPathReadout,
  createPayloadLookup,
  type RowContextDiscovery,
} from "@/lib/ui/payload-paths";
import { api, type ZenEvaluateResult } from "./api";
import type { ExpressionReadout } from "./path-field";
import { scheduleAuthoringValidation } from "./authoring-evidence";

function readoutOf(result: ZenEvaluateResult): ExpressionReadout {
  switch (result.outcome) {
    case "value":
      return { state: "value", kind: result.kind, text: result.text, truncated: result.truncated, discovery: result.discovery };
    case "values": {
      const successful = Math.max(
        0,
        result.evaluated - result.missing - result.failed,
      );
      const kind =
        result.kind === "number" ||
        result.kind === "string" ||
        result.kind === "mixed"
          ? result.kind
          : null;
      const count =
        kind === "number"
          ? `${successful} numeric value${successful === 1 ? "" : "s"}`
          : kind === "string"
            ? `${successful} string value${successful === 1 ? "" : "s"}`
            : kind === "mixed"
              ? `${successful} mixed value${successful === 1 ? "" : "s"}`
              : "No successful values";
      const examples =
        successful > 0 && result.examples.length
          ? ` · ${result.examples.join(", ")}`
          : "";
      const failures = [
        result.missing ? `${result.missing} missing` : null,
        result.failed ? `${result.failed} failed` : null,
      ].filter((value): value is string => value !== null);
      return {
        state: "values",
        kind,
        text: `${count}${examples}${failures.length ? ` · ${failures.join(" · ")}` : ""}`,
        candidates: result.candidates,
        evaluated: result.evaluated,
        missing: result.missing,
        failed: result.failed,
      };
    }
    case "missing":
      return { state: "missing" };
    case "invalid":
      return {
        state: "invalid",
        start: result.diagnostic.start,
        end: result.diagnostic.end,
        message: result.diagnostic.message,
      };
    default:
      return { state: "error", message: result.message };
  }
}
/** Debounced server-side evaluation for a non-path Zen expression. */
export function useZenReadout({
  lookup,
  expression,
  eventJson,
  payloadError,
  hasDiagnostics,
  section,
  rowSource,
  rowDiscovery,
}: {
  lookup: ReturnType<typeof createPayloadLookup>;
  expression: string;
  eventJson: string;
  payloadError: string | null;
  hasDiagnostics: boolean;
  section: "value" | "filter" | "rowSource";
  rowSource: DefinitionDraftModel["rowSource"];
  rowDiscovery?: RowContextDiscovery | null;
}): ExpressionReadout | null {
  const localItemPath = useMemo(
    () =>
      section === "value" &&
      rowSource.kind === "array" &&
      rowDiscovery?.sourceState === "array" &&
      (rowDiscovery.candidates ?? 0) <= MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT &&
      expression.startsWith("item.")
        ? (rowDiscovery.itemPaths.find((path) => path.path === expression) ??
          null)
        : null,
    [expression, rowDiscovery, rowSource, section],
  );
  const localItemReadout = useMemo<ExpressionReadout | null>(() => {
    if (!localItemPath || !rowDiscovery) return null;
    const missing = localItemPath.missingCount;
    const failed =
      localItemPath.failedCount +
      Math.max(0, rowDiscovery.candidates - rowDiscovery.itemObjects);
    const failures = [
      missing ? `${missing} missing` : null,
      failed ? `${failed} failed` : null,
    ].filter((value): value is string => value !== null);
    return {
      state: "values",
      kind: localItemPath.successfulKind,
      text: `${rowPathReadout(localItemPath)}${failures.length ? ` · ${failures.join(" · ")}` : ""}`,
      candidates: rowDiscovery.candidates,
      evaluated: rowDiscovery.candidates,
      missing,
      failed,
    };
  }, [localItemPath, rowDiscovery]);
  const locallyResolved = useMemo(
    () => {
      if (localItemReadout) return true;
      if (section === "rowSource") return false;
      if (rowSource.kind !== "event" || !eventJson || !expression.trim()) return false;
      const local = lookup(expression);
      // Containers and strings need a bounded actual value, not the path picker summary.
      return local.found && (local.kind === "number" || local.kind === "boolean" || local.kind === "null");
    },
    [eventJson, expression, localItemReadout, lookup, rowSource, section],
  );
  const liveInput = useMemo(
    () => ({ expression, eventJson, section, rowSource }),
    [eventJson, expression, rowSource, section],
  );
  const debouncedInput = useDebouncedValue(liveInput);
  const current = debouncedInput === liveInput;
  const sourceReady = section !== "value" || rowSource.kind !== "array" || Boolean(rowSource.expression.trim());
  const enabled =
    sourceReady &&
    current &&
    Boolean(debouncedInput.expression.trim() && debouncedInput.eventJson) &&
    !payloadError &&
    !hasDiagnostics &&
    !locallyResolved;
  const inputKey = JSON.stringify(debouncedInput);
  const [result, setResult] = useState<{
    key: string;
    contextKey: string;
    readout: ExpressionReadout;
  } | null>(null);
  const contextKey = JSON.stringify({ eventJson: debouncedInput.eventJson, section: debouncedInput.section, rowSource: debouncedInput.rowSource });
  const liveContextKey = JSON.stringify({ eventJson, section, rowSource });
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void api<ZenEvaluateResult>("/api/control/definitions/evaluate", {
      method: "POST",
      signal: controller.signal,
      body: inputKey,
    })
      .then((value) => {
        if (!controller.signal.aborted)
          setResult({ key: inputKey, contextKey, readout: readoutOf(value) });
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setResult({
            key: inputKey,
            contextKey,
            readout: {
              state: "error",
              message:
                cause instanceof Error
                  ? cause.message
                  : "Evaluation unavailable.",
            },
          });
      });
    return () => controller.abort();
  }, [enabled, inputKey, contextKey]);
  if (!sourceReady || !expression.trim() || !eventJson || payloadError) return null;
  if (localItemReadout) return localItemReadout;
  if (locallyResolved) {
    const local = lookup(expression);
    if (local.found && local.kind) return local.kind === "null"
      ? { state: "missing" }
      : { state: "value", kind: local.kind, text: local.text };
  }
  if (enabled && result?.key === inputKey) return result.readout;
  return result?.contextKey === liveContextKey ? { ...result.readout, stale: true } : null;
}

export function useDebouncedValue<T>(value: T): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    return scheduleAuthoringValidation(() => setDebounced(value));
  }, [value]);
  return debounced;
}
