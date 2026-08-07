export type TestEventResult =
  | { outcome: "not_ready"; reason: "engine_snapshot_pending" | "key_not_loaded_or_invalid" }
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
  extraction_missed: number;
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
  };
};

export type IngestReport = {
  accepted: number;
  rejected: Array<{ index: number; code: string }>;
  rows: number;
  groups: Array<{ committed: boolean; buffered: boolean; row_count: number }>;
  diagnostics?: IngestDiagnostics;
};
