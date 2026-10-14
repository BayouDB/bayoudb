"use client";

import { useEffect, useState } from "react";
import type { ExpressionReadout } from "./path-field";

/** Presentation only: server validation, save gates, and completion remain immediate. */
export const EDITOR_FEEDBACK_DELAY_MS = 450;

export function useEditorFeedback({
  source, checking, evaluation, contextKey,
}: {
  source: string;
  checking: boolean;
  evaluation?: ExpressionReadout | null;
  contextKey: object | string;
}) {
  const [settledSource, setSettledSource] = useState(source);
  const [previous, setPrevious] = useState<{
    contextKey: object | string;
    key: string;
    evaluation: ExpressionReadout;
  } | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => setSettledSource(source), EDITOR_FEEDBACK_DELAY_MS);
    return () => clearTimeout(timer);
  }, [source]);
  const editing = source !== settledSource;
  const pending = editing || checking;
  const current = !pending && !evaluation?.stale ? evaluation : null;
  // Local path readouts can have a new identity on every parent render.
  const snapshotKey = current ? JSON.stringify(current) : null;
  // Conditional render-time history avoids an effect-driven extra commit for
  // every result; equality guards local readouts with unstable object identity.
  if (current && snapshotKey && (previous?.contextKey !== contextKey || previous.key !== snapshotKey)) {
    setPrevious({ contextKey, key: snapshotKey, evaluation: current });
  }
  const retained = previous?.contextKey === contextKey ? previous.evaluation : null;
  const displayed = current ?? (source.trim() && retained ? { ...retained, stale: true } : null);
  return { editing, pending, evaluation: displayed };
}
