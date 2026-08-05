import { authorizeControlRequest } from "@/lib/auth/request";
import { getDb } from "@/lib/db/client";
import { getDefinitionUsing, listDescriptorsUsing } from "@/lib/db/control-queries";
import { errorResponse } from "@/lib/errors/http";
import type { IngestDiagnostics, IngestReport, TestEventResult } from "@/lib/ui/first-run";

const MAX_BODY_BYTES = 256 * 1024;
const DEADLINE_MS = 10_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CANONICAL_DECIMAL = /^(?:0|[1-9]\d*)$/;
const REQUEST_KEYS: Record<string, true> = {
  apiKey: true,
  keyOrigin: true,
  event: true,
  requiredSnapshotVersion: true,
  descriptorId: true,
  target: true,
};

function response(body: TestEventResult, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
}

function rejected(code: string, message: string, status = 400): Response {
  return response({ outcome: "rejected", upstreamStatus: status, code, message }, status);
}

async function readBoundedBody(request: Request): Promise<Uint8Array | null> {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validDiagnostics(value: unknown): value is IngestDiagnostics {
  return isObject(value)
    && typeof value.snapshot_version === "string"
    && CANONICAL_DECIMAL.test(value.snapshot_version)
    && typeof value.events_with_descriptor_match === "number"
    && typeof value.planned_sample_count === "number"
    && Array.isArray(value.planned_samples);
}

function validReport(value: unknown): value is IngestReport & { diagnostics: IngestDiagnostics } {
  return isObject(value)
    && typeof value.accepted === "number"
    && Array.isArray(value.rejected)
    && typeof value.rows === "number"
    && Array.isArray(value.groups)
    && validDiagnostics(value.diagnostics);
}

function ingestUrl(origin: string): URL | null {
  try {
    const url = new URL(origin);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.hash = "";
    url.search = "";
    url.searchParams.set("diagnostics", "summary");
    return url;
  } catch {
    return null;
  }
}

export async function POST(request: Request): Promise<Response> {
  try {
    await authorizeControlRequest(request, "ingestion_keys:write", true);
    const configured = process.env.BAYOU_PUBLIC_INGEST_URL;
    if (!configured) return rejected("ingest_not_configured", "Public ingestion is not configured", 503);
    const destination = ingestUrl(configured);
    if (!destination) return rejected("ingest_not_configured", "Public ingestion is not configured", 503);

    const bytes = await readBoundedBody(request);
    if (!bytes) return rejected("body_too_large", `Request body exceeds ${MAX_BODY_BYTES} bytes`, 413);
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return rejected("malformed_json", "Request body must be valid JSON");
    }
    if (!isObject(body)) return rejected("invalid_request", "Request body must be an object");
    if (typeof body.apiKey !== "string" || body.apiKey.length === 0) return rejected("invalid_api_key", "apiKey must be a non-empty string");
    if (body.keyOrigin !== "created" && body.keyOrigin !== "pasted") return rejected("invalid_key_origin", "keyOrigin must be created or pasted");
    if (!isObject(body.event)) return rejected("invalid_event", "event must be one JSON object");
    if (Object.keys(body).some((key) => !REQUEST_KEYS[key])) return rejected("invalid_request", "Request contains unknown fields");
    if (body.requiredSnapshotVersion !== null && (typeof body.requiredSnapshotVersion !== "string" || !CANONICAL_DECIMAL.test(body.requiredSnapshotVersion))) {
      return rejected("invalid_snapshot_version", "requiredSnapshotVersion must be a canonical decimal string or null");
    }
    if (body.keyOrigin === "created" && body.requiredSnapshotVersion === null) {
      return rejected("invalid_snapshot_version", "A created key requires its snapshot version");
    }
    if (body.descriptorId !== null && (typeof body.descriptorId !== "string" || !UUID.test(body.descriptorId))) {
      return rejected("invalid_descriptor_id", "descriptorId must be a UUID or null");
    }
    let target: { definitionId: string; metricId: string } | null = null;
    if (body.target !== null) {
      if (!isObject(body.target) || Object.keys(body.target).some((key) => key !== "definitionId" && key !== "metricId")
        || typeof body.target.definitionId !== "string" || !UUID.test(body.target.definitionId)
        || typeof body.target.metricId !== "string" || !UUID.test(body.target.metricId)) {
        return rejected("invalid_target", "target must contain valid definitionId and metricId UUIDs");
      }
      target = { definitionId: body.target.definitionId, metricId: body.target.metricId };
    }

    const database = getDb();
    if (body.descriptorId) {
      const descriptor = (await listDescriptorsUsing(database)).find(({ id }) => id === body.descriptorId);
      if (!descriptor || !descriptor.enabled) return rejected("descriptor_not_available", "Selected descriptor is not available");
    }
    if (target) {
      const definition = await getDefinitionUsing(database, target.definitionId);
      if (!definition || definition.metricId !== target.metricId) return rejected("metric_not_current", "Selected metric version is not current");
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), DEADLINE_MS);
    const headers = { authorization: `Bearer ${body.apiKey}`, "content-type": "application/json" };
    try {
      const preflight = await fetch(destination, {
        method: "POST",
        headers,
        body: "[]",
        redirect: "error",
        cache: "no-store",
        signal: controller.signal,
      });
      if (preflight.status === 401 || preflight.status === 403) {
        return response({ outcome: "not_ready", reason: body.keyOrigin === "created" ? "engine_snapshot_pending" : "key_not_loaded_or_invalid" });
      }
      const preflightBody: unknown = await preflight.json().catch(() => null);
      if (!validReport(preflightBody)) return rejected("malformed_upstream", "The ingestion service returned an invalid response", 502);
      if (body.requiredSnapshotVersion !== null && BigInt(preflightBody.diagnostics.snapshot_version) < BigInt(body.requiredSnapshotVersion)) {
        return response({ outcome: "not_ready", reason: "engine_snapshot_pending" });
      }

      const eventUrl = new URL(destination);
      if (body.descriptorId) eventUrl.searchParams.set("target_descriptor_id", body.descriptorId);
      if (target) {
        eventUrl.searchParams.set("target_definition_id", target.definitionId);
        eventUrl.searchParams.set("target_metric_id", target.metricId);
      }
      const upstream = await fetch(eventUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(body.event),
        redirect: "error",
        cache: "no-store",
        signal: controller.signal,
      });
      const upstreamBody: unknown = await upstream.json().catch(() => null);
      if (validReport(upstreamBody)) return response({ outcome: "report", upstreamStatus: upstream.status, report: upstreamBody });
      if (isObject(upstreamBody) && isObject(upstreamBody.error) && typeof upstreamBody.error.code === "string" && typeof upstreamBody.error.message === "string") {
        return response({ outcome: "rejected", upstreamStatus: upstream.status, code: upstreamBody.error.code, message: upstreamBody.error.message });
      }
      return rejected("malformed_upstream", "The ingestion service returned an invalid response", 502);
    } catch {
      return rejected("ingest_unavailable", "The ingestion service is unavailable", 502);
    } finally {
      clearTimeout(timeout);
    }
  } catch (error) {
    return errorResponse(error);
  }
}
