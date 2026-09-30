import { currentTenantId } from "../db/client";
import "server-only";

import { getDb } from "../db/client";
import type { Database } from "../db/client";
import { getDefinitionUsing, listDescriptorsUsing } from "../db/control-queries";
import type { IngestDiagnostics, IngestReport, TestEventResult } from "../ui/first-run";

const MAX_EVENT_BYTES = 256 * 1024;
const DEADLINE_MS = 10_000;
const CANONICAL_DECIMAL = /^(?:0|[1-9]\d*)$/;

export type PublishValidationEventInput = {
  event: Record<string, unknown>;
  requiredSnapshotVersion: string | null;
  descriptorId: string | null;
  target: { definitionId: string; metricId: string } | null;
};

export type ValidationIngestConfig = {
  url: URL;
  token: string;
  deadlineMs: number;
};

function rejected(code: string, message: string, upstreamStatus: number): TestEventResult {
  return { outcome: "rejected", upstreamStatus, code, message };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number"
    && Number.isFinite(value)
    && Number.isInteger(value)
    && value >= 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isSampleScopeKind(value: unknown): value is "descriptor" | "unmatched" {
  return value === "descriptor" || value === "unmatched";
}

function isTargetSampleOutcome(
  value: unknown,
): value is NonNullable<IngestDiagnostics["target_sample"]>["outcome"] {
  return value === "not_matched"
    || value === "retention_disabled"
    || value === "not_planned"
    || value === "planned";
}

function isTargetOutcome(value: unknown): value is NonNullable<IngestDiagnostics["target"]>["outcome"] {
  return value === "not_loaded"
    || value === "not_candidate"
    || value === "filter_skipped"
    || value === "filter_failed"
    || value === "extraction_missed"
    || value === "extraction_failed"
    || value === "row_planned";
}

function validPlannedSample(value: unknown): value is IngestDiagnostics["planned_samples"][number] {
  return isObject(value)
    && isNonNegativeInteger(value.event_index)
    && isSampleScopeKind(value.scope_kind)
    && isNonEmptyString(value.key_hash);
}

function validExtractionFailureMap(value: unknown): value is Record<string, number> {
  return isObject(value) && Object.values(value).every(isNonNegativeInteger);
}

const DIAGNOSTIC_COUNTER_FIELDS = [
  "events_with_descriptor_match",
  "descriptor_matches",
  "candidate_evaluations",
  "filter_passed",
  "filter_skipped",
  "filter_failed",
  "source_missed",
  "value_misses",
  "array_item_candidates",
  "array_items_missed",
  "array_items_failed",
  "rows_emitted",
  "empty_arrays",
  "planned_sample_count",
] as const;

const TARGET_COUNTER_FIELDS = [
  "rows_planned",
  "rows_committed",
  "rows_buffered",
  "rows_failed",
  "rows_unwritable",
  "array_item_candidates",
  "array_items_missed",
  "array_items_failed",
] as const;

function validTargetSample(value: unknown): value is NonNullable<IngestDiagnostics["target_sample"]> {
  return isObject(value)
    && isTargetSampleOutcome(value.outcome)
    && (value.key_hash === undefined || isNonEmptyString(value.key_hash));
}

function validTargetAttribution(value: unknown): value is NonNullable<IngestDiagnostics["target"]> {
  return isObject(value)
    && isTargetOutcome(value.outcome)
    && TARGET_COUNTER_FIELDS.every((field) => isNonNegativeInteger(value[field]));
}

function validDiagnostics(value: unknown): value is IngestDiagnostics {
  return isObject(value)
    && typeof value.snapshot_version === "string"
    && CANONICAL_DECIMAL.test(value.snapshot_version)
    && DIAGNOSTIC_COUNTER_FIELDS.every((field) => isNonNegativeInteger(value[field]))
    && validExtractionFailureMap(value.extraction_failures)
    && Array.isArray(value.planned_samples)
    && value.planned_samples.every(validPlannedSample)
    && typeof value.planned_samples_truncated === "boolean"
    && (value.target_sample === undefined || validTargetSample(value.target_sample))
    && (value.target === undefined || validTargetAttribution(value.target));
}

function validReport(value: unknown): value is IngestReport & { diagnostics: IngestDiagnostics } {
  return isObject(value)
    && typeof value.accepted === "number"
    && Array.isArray(value.rejected)
    && typeof value.rows === "number"
    && Array.isArray(value.groups)
    && validDiagnostics(value.diagnostics);
}

function validatedReport(
  value: unknown,
  token: string,
  eventJson: string,
): (IngestReport & { diagnostics: IngestDiagnostics }) | null {
  if (!validReport(value)) return null;
  const serialized = JSON.stringify(value);
  if (serialized.includes(token) || (eventJson !== "{}" && serialized.includes(eventJson))) return null;
  return value;
}

function safeUpstreamRejection(value: unknown, status: number, token: string, eventJson: string): TestEventResult | null {
  if (!isObject(value) || !isObject(value.error)
    || typeof value.error.code !== "string"
    || typeof value.error.message !== "string") {
    return null;
  }
  const serializedError = `${value.error.code}\n${value.error.message}`;
  if (serializedError.includes(token) || (eventJson !== "{}" && serializedError.includes(eventJson))) return null;
  return rejected(value.error.code, value.error.message, status);
}

function requestUrl(configured: URL): URL {
  const url = new URL(configured);
  url.hash = "";
  url.search = "";
  url.searchParams.set("diagnostics", "summary");
  return url;
}

export function validationIngestConfigFromEnvironment(): ValidationIngestConfig | null {
  const token = process.env.BAYOU_VALIDATION_INGEST_TOKEN;
  const configuredUrl = process.env.BAYOU_VALIDATION_INGEST_URL;
  if (!token || !token.trim() || !configuredUrl) return null;
  try {
    const url = new URL(configuredUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.search = "";
    url.hash = "";
    return { url, token, deadlineMs: DEADLINE_MS };
  } catch {
    return null;
  }
}

export async function publishValidationEventUsing(
  database: Database,
  fetcher: typeof fetch,
  config: ValidationIngestConfig,
  input: PublishValidationEventInput,
  tenantId: string,
): Promise<TestEventResult> {
  if (input.descriptorId) {
    const descriptor = (await listDescriptorsUsing(database)).find(({ id }) => id === input.descriptorId);
    if (!descriptor || !descriptor.enabled) {
      return rejected("descriptor_not_available", "Selected descriptor is not available", 400);
    }
  }
  if (input.target) {
    const definition = await getDefinitionUsing(database, input.target.definitionId);
    if (!definition || definition.metricId !== input.target.metricId) {
      return rejected("metric_not_current", "Selected metric version is not current", 400);
    }
  }

  let eventJson: string;
  try {
    eventJson = JSON.stringify(input.event);
  } catch {
    return rejected("invalid_event", "event must be one JSON object", 400);
  }
  const eventBytes = new TextEncoder().encode(eventJson);
  if (eventBytes.byteLength > MAX_EVENT_BYTES) {
    return rejected("body_too_large", `Request body exceeds ${MAX_EVENT_BYTES} bytes`, 413);
  }

  const destination = requestUrl(config.url);
  const headers = { "x-bayou-tenant-id": tenantId, authorization: `Bearer ${config.token}`, "content-type": "application/json" };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.deadlineMs);
  try {
    const preflight = await fetcher(destination, {
      method: "POST",
      headers,
      body: "[]",
      redirect: "error",
      cache: "no-store",
      signal: controller.signal,
    });
    if (preflight.status === 401 || preflight.status === 403) {
      return rejected("validation_ingest_unauthorized", "Validation ingestion is not authorized", 502);
    }
    const preflightBody: unknown = await preflight.json().catch(() => null);
    if (preflight.status === 503 && isObject(preflightBody) && isObject(preflightBody.error)) {
      const code = preflightBody.error.code;
      if (code === "storage_not_configured" || code === "storage_unavailable") return rejected(code, "ClickHouse storage is not ready", 503);
    }
    const preflightReport = validatedReport(preflightBody, config.token, eventJson);
    if (!preflightReport) {
      return rejected("malformed_upstream", "The ingestion service returned an invalid response", 502);
    }
    if (input.requiredSnapshotVersion !== null
      && BigInt(preflightReport.diagnostics.snapshot_version) < BigInt(input.requiredSnapshotVersion)) {
      return { outcome: "not_ready", reason: "engine_snapshot_pending" };
    }

    const eventUrl = new URL(destination);
    if (input.descriptorId) eventUrl.searchParams.set("target_descriptor_id", input.descriptorId);
    if (input.target) {
      eventUrl.searchParams.set("target_definition_id", input.target.definitionId);
      eventUrl.searchParams.set("target_metric_id", input.target.metricId);
    }
    const upstream = await fetcher(eventUrl, {
      method: "POST",
      headers,
      body: eventBytes,
      redirect: "error",
      cache: "no-store",
      signal: controller.signal,
    });
    if (upstream.status === 401 || upstream.status === 403) {
      return rejected("validation_ingest_unauthorized", "Validation ingestion is not authorized", 502);
    }
    const upstreamBody: unknown = await upstream.json().catch(() => null);
    const report = validatedReport(upstreamBody, config.token, eventJson);
    if (report) return { outcome: "report", upstreamStatus: upstream.status, report };
    const upstreamRejection = safeUpstreamRejection(upstreamBody, upstream.status, config.token, eventJson);
    if (upstreamRejection) return upstreamRejection;
    return rejected("malformed_upstream", "The ingestion service returned an invalid response", 502);
  } catch {
    return rejected("ingest_unavailable", "The ingestion service is unavailable", 502);
  } finally {
    clearTimeout(timeout);
  }
}

export async function publishValidationEvent(input: PublishValidationEventInput): Promise<TestEventResult> {
  const config = validationIngestConfigFromEnvironment();
  if (!config) {
    return rejected("validation_ingest_not_configured", "Validation ingestion is not configured", 503);
  }
  return publishValidationEventUsing(getDb(), fetch, config, input, currentTenantId());
}
