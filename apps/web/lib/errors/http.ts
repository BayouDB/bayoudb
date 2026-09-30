import { ApplicationError } from "./application-error";

const STATUS_BY_CODE = {
  validation: 400,
  unauthenticated: 401,
  forbidden: 403,
  password_change_required: 403,
  not_found: 404,
  conflict: 409,
  lifecycle_conflict: 409,
  upstream: 502,
  storage_not_configured: 503,
  storage_unavailable: 503,
} as const;

export function errorResponse(error: unknown): Response {
  if (error instanceof ApplicationError) {
    return Response.json(
      {
        error: {
          code: error.code,
          message: error.message,
          ...(error.fieldErrors ? { fields: error.fieldErrors } : {}),
          ...(error.details ? { details: error.details } : {}),
        },
      },
      { status: STATUS_BY_CODE[error.code], headers: { "Cache-Control": "private, no-store" } },
    );
  }
  console.error("Unhandled control-plane error", error);
  return Response.json(
    { error: { code: "internal", message: "Internal server error" } },
    { status: 500, headers: { "Cache-Control": "private, no-store" } },
  );
}

export async function controlHandler<T>(handler: () => Promise<T>): Promise<Response> {
  try {
    return Response.json(await handler(), { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}
