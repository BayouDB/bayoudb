"use client";

import { useEffect, useRef, useState } from "react";
import { api } from "./api";

/** A single mounted, cancellable preview. No query cache retains draft results. */
export function useEquationPreview<T>(url: string, body: object | null, automatic: boolean, enabled = true) {
  const key = body === null ? null : JSON.stringify(body);
  const [run, setRun] = useState(0);
  const consumedRun = useRef(0);
  const [state, setState] = useState<{
    result: T | null; resultKey: string | null; pendingKey: string | null;
    error: Error | null; errorKey: string | null;
  }>({ result: null, resultKey: null, pendingKey: null, error: null, errorKey: null });
  useEffect(() => {
    const manual = run !== consumedRun.current;
    consumedRun.current = run;
    if (!enabled || key === null || (!automatic && !manual)) return;
    const controller = new AbortController();
    let active = true;
    const timer = setTimeout(() => {
      setState((previous) => ({ ...previous, pendingKey: key, error: null, errorKey: null }));
      void api<T>(url, { method: "POST", body: key, signal: controller.signal }).then((result) => {
        if (active) setState({ result, resultKey: key, pendingKey: null, error: null, errorKey: null });
      }).catch((cause: unknown) => {
        if (active) setState((previous) => ({ ...previous, pendingKey: null, errorKey: key, error: cause instanceof Error ? cause : new Error("Preview failed") }));
      });
    }, manual ? 0 : 400);
    return () => {
      active = false; clearTimeout(timer); controller.abort();
      setState((previous) => previous.pendingKey === key ? { ...previous, pendingKey: null } : previous);
    };
  }, [url, key, run, automatic, enabled]);
  return {
    result: state.result,
    resultKey: state.resultKey,
    loading: enabled && key !== null && state.pendingKey === key && state.errorKey !== key,
    stale: state.result !== null && (key === null || state.resultKey !== key),
    error: state.errorKey === key ? state.error : null,
    run: () => setRun((value) => value + 1),
  };
}
