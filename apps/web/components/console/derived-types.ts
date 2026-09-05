import type { DerivedMetricAuthoringView } from "@/lib/db/derived";
import type { DerivedStepId } from "@/lib/ui/derived-authoring-model";

/**
 * The shapes the derived authoring components exchange with the control plane.
 *
 * They live apart from `derived-wizard.tsx` only so the panel, the review step,
 * and the wizard can all name them without importing each other's rendering.
 */

/** A derived authoring view as it crosses the wire, where dates are strings. */
export type DerivedView = Omit<DerivedMetricAuthoringView, "deletedAt" | "createdAt" | "updatedAt"> & {
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type DerivedPreviewColumn = {
  slot: number;
  alias: string;
  alignmentByDimension: Record<string, "match" | "broadcast">;
};

type PreviewRowBase = {
  bucket: string;
  labels: Record<string, string>;
  inputs: { slot: number; value: number | null }[];
};

/**
 * The two preview answers, discriminated by the stage that was asked for.
 *
 * Alignment carries no `value` at all rather than a null one: its SQL never
 * compiled a formula, and reporting `value: null` would be indistinguishable
 * from a real omission.
 */
export type DerivedPreviewResponse =
  | {
    stage: "alignment";
    columns: DerivedPreviewColumn[];
    rows: PreviewRowBase[];
    coverage: { driverRows: number; byInput: Record<string, { presentRows: number; totalDriverRows: number }> };
  }
  | {
    stage: "calculation";
    columns: DerivedPreviewColumn[];
    rows: (PreviewRowBase & {
      value: number | null;
      omissionReason: "missing_input" | "division_by_zero" | null;
    })[];
    coverage: {
      driverRows: number;
      outputRows: number;
      byInput: Record<string, { presentRows: number; totalDriverRows: number }>;
    };
  };

/** One reason the preview cannot run yet, addressed to the step that owns it. */
export type PreviewIssue = { step: DerivedStepId; field: string; message: string };

/**
 * Preview freshness as one value.
 *
 * `previous` exists so a refresh — or an edit — keeps the last real table on
 * screen instead of blanking it. It is only ever shown beside an explicit
 * `Out of date` marker: stale data presented as current is worse than none.
 */
export type PreviewStatus =
  | { kind: "idle" }
  | { kind: "blocked"; reasons: readonly PreviewIssue[]; previous?: DerivedPreviewResponse | null }
  | { kind: "loading"; previous: DerivedPreviewResponse | null }
  | { kind: "success"; result: DerivedPreviewResponse; fingerprint: string }
  | { kind: "error"; message: string; fields?: Record<string, string[]>; previous: DerivedPreviewResponse | null };
