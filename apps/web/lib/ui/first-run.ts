export type TestEventResult =
  | { outcome: "not_ready"; reason: "engine_snapshot_pending" }
  | { outcome: "report"; upstreamStatus: number; report: IngestReport & { diagnostics: IngestDiagnostics } }
  | { outcome: "rejected"; upstreamStatus: number; code: string; message: string };

export type IngestDiagnostics = {
  snapshot_version: string;
  events_with_descriptor_match: number;
  descriptor_matches: number;
  candidate_evaluations: number;
  filter_passed: number;
  filter_skipped: number;
  filter_failed: number;
  source_missed: number;
  value_misses: number;
  array_item_candidates: number;
  array_items_missed: number;
  array_items_failed: number;
  rows_emitted: number;
  empty_arrays: number;
  extraction_failures: Record<string, number>;
  planned_sample_count: number;
  planned_samples: Array<{ event_index: number; scope_kind: "descriptor" | "unmatched"; key_hash: string }>;
  planned_samples_truncated: boolean;
  target_sample?: { outcome: "not_matched" | "retention_disabled" | "not_planned" | "planned"; key_hash?: string };
  target?: {
    outcome: "not_loaded" | "not_candidate" | "filter_skipped" | "filter_failed" | "extraction_missed" | "extraction_failed" | "row_planned";
    rows_planned: number;
    rows_committed: number;
    rows_buffered: number;
    rows_failed: number;
    rows_unwritable: number;
    array_item_candidates: number;
    array_items_missed: number;
    array_items_failed: number;
  };
};

export type IngestReport = {
  accepted: number;
  rejected: Array<{ index: number; code: string }>;
  rows: number;
  groups: Array<{ committed: boolean; buffered: boolean; row_count: number }>;
  diagnostics?: IngestDiagnostics;
};
