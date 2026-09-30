import { tenantRoute } from "@/lib/auth/tenant";
import { authenticateControlRequest } from "@/lib/auth/request";
import { requireNamespacePermission } from "@/lib/auth/authorization";
import type { BrowserPrincipal } from "@/lib/auth/session";
import { getDb } from "@/lib/db/client";
import { getDefinitionUsing } from "@/lib/db/control-queries";
import { notFound } from "@/lib/errors/application-error";
import { errorResponse } from "@/lib/errors/http";
import { publishValidationEvent, type PublishValidationEventInput } from "@/lib/ingestion/validation-event";
import type { TestEventResult } from "@/lib/ui/first-run";
const MAX_BODY_BYTES = 256 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CANONICAL_DECIMAL = /^(?:0|[1-9]\d*)$/;
const REQUEST_KEYS: Record<string, true> = {
  event: true,
  requiredSnapshotVersion: true,
  descriptorId: true,
  target: true,
};

type Authorize = (request: Request, capability: "validation:write", mutation: true) => Promise<unknown>;
type Publisher = (input: PublishValidationEventInput) => Promise<TestEventResult>;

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

export async function POSTUsing(request: Request, authorize: Authorize, publish: Publisher): Promise<Response> {
  try {
    const principal = await authorize(request, "validation:write", true) as BrowserPrincipal | undefined;
    const bytes = await readBoundedBody(request);
    if (!bytes) return rejected("body_too_large", `Request body exceeds ${MAX_BODY_BYTES} bytes`, 413);

    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return rejected("malformed_json", "Request body must be valid JSON");
    }
    if (!isObject(body)) return rejected("invalid_request", "Request body must be an object");
    const requestKeys = Object.keys(body);
    if (requestKeys.some((key) => !REQUEST_KEYS[key]) || requestKeys.length !== 4) {
      return rejected("invalid_request", "Request contains unknown fields");
    }
    if (!isObject(body.event)) return rejected("invalid_event", "event must be one JSON object");
    if (body.requiredSnapshotVersion !== null
      && (typeof body.requiredSnapshotVersion !== "string" || !CANONICAL_DECIMAL.test(body.requiredSnapshotVersion))) {
      return rejected("invalid_snapshot_version", "requiredSnapshotVersion must be a canonical decimal string or null");
    }
    if (body.descriptorId !== null && (typeof body.descriptorId !== "string" || !UUID.test(body.descriptorId))) {
      return rejected("invalid_descriptor_id", "descriptorId must be a UUID or null");
    }

    let target: PublishValidationEventInput["target"] = null;
    if (body.target !== null) {
      if (!isObject(body.target)) {
        return rejected("invalid_target", "target must contain valid definitionId and metricId UUIDs");
      }
      const targetKeys = Object.keys(body.target);
      if (targetKeys.some((key) => key !== "definitionId" && key !== "metricId")
        || targetKeys.length !== 2
        || typeof body.target.definitionId !== "string"
        || !UUID.test(body.target.definitionId)
        || typeof body.target.metricId !== "string"
        || !UUID.test(body.target.metricId)) {
        return rejected("invalid_target", "target must contain valid definitionId and metricId UUIDs");
      }
      target = { definitionId: body.target.definitionId, metricId: body.target.metricId };
    }
    if (target && principal) {
      const definition = await getDefinitionUsing(getDb(), target.definitionId);
      if (!definition) throw notFound("Metric definition");
      requireNamespacePermission(principal, "definitions:read", definition.namespaceId, "Metric definition");
    }

    const result = await publish({
      event: body.event,
      requiredSnapshotVersion: body.requiredSnapshotVersion,
      descriptorId: body.descriptorId,
      target,
    });
    return response(result, result.outcome === "rejected" ? result.upstreamStatus : 200);
  } catch (error) {
    return errorResponse(error);
  }
}

export function POST(request: Request): Promise<Response> {
  return tenantRoute(request, async () => {
    return POSTUsing(request, async (input) => authenticateControlRequest(input, true), publishValidationEvent);
  });
}
