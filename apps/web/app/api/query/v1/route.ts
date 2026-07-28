import { authorizeQueryRequest } from "@/lib/auth/query";
import { MAX_CLICKHOUSE_RESPONSE_BYTES } from "@/lib/clickhouse/client";
import { ApplicationError, validationError } from "@/lib/errors/application-error";
import { errorResponse } from "@/lib/errors/http";
import { parseQueryRequest, QueryValidationError } from "@/lib/query/contract";
import { executeMetricQuery } from "@/lib/query/service";

const MAX_REQUEST_BYTES = 64 * 1024;

async function boundedRequestText(request: Request): Promise<string> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) throw validationError({ body: ["exceeds 64 KiB"] });
  if (!request.body) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_REQUEST_BYTES) {
        await reader.cancel();
        throw validationError({ body: ["exceeds 64 KiB"] });
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } catch (error) {
    if (error instanceof ApplicationError) throw error;
    throw validationError({ body: ["must be valid UTF-8 JSON"] });
  }
}

export type QueryRouteDependencies = {
  authorize: typeof authorizeQueryRequest;
  execute: typeof executeMetricQuery;
};

export async function POSTUsing(request: Request, dependencies: QueryRouteDependencies): Promise<Response> {
  try {
    await dependencies.authorize(request);
    const text = await boundedRequestText(request);
    let body: unknown;
    try { body = JSON.parse(text); } catch { throw validationError({ body: ["must be valid JSON"] }); }
    let parsed;
    try { parsed = parseQueryRequest(body); } catch (error) {
      if (error instanceof QueryValidationError) throw validationError(error.fields);
      throw error;
    }
    const result = JSON.stringify(await dependencies.execute(parsed));
    if (Buffer.byteLength(result) > MAX_CLICKHOUSE_RESPONSE_BYTES) {
      throw validationError({ pointLimit: ["serialized result exceeds 8 MiB"] });
    }
    return new Response(result, {
      headers: { "Cache-Control": "private, no-store", "Content-Type": "application/json" },
    });
  } catch (error) {
    if (error instanceof ApplicationError) return errorResponse(error);
    return errorResponse(error);
  }
}

export function POST(request: Request): Promise<Response> {
  return POSTUsing(request, { authorize: authorizeQueryRequest, execute: executeMetricQuery });
}
