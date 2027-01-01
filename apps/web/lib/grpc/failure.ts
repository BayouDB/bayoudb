import * as grpc from "@grpc/grpc-js";
import {
  ApplicationError,
  ResourceLimitError,
  UpstreamLimitError,
  validationError,
} from "../errors/application-error";
import { QueryValidationError } from "../query/contract";
import { QueryError } from "./generated/query";
const status = grpc.status;
const codes = {
  validation: status.INVALID_ARGUMENT,
  unauthenticated: status.UNAUTHENTICATED,
  forbidden: status.PERMISSION_DENIED,
  password_change_required: status.PERMISSION_DENIED,
  not_found: status.NOT_FOUND,
  conflict: status.FAILED_PRECONDITION,
  lifecycle_conflict: status.FAILED_PRECONDITION,
  upstream: status.UNAVAILABLE,
  storage_not_configured: status.FAILED_PRECONDITION,
  storage_unavailable: status.UNAVAILABLE,
};
const temporary = new Set([
  "57014",
  "55P03",
  "53300",
  "57P01",
  "57P02",
  "57P03",
  "08000",
  "08001",
  "08003",
  "08006",
  "CONNECT_TIMEOUT",
  "CONNECTION_DESTROYED",
  "CONNECTION_CLOSED",
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "ETIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
]);

// Drizzle wraps driver errors in a query error containing SQL and parameters.
// Inspect only codes and never echo the wrapper or the driver's message.
function unavailable(error: unknown) {
  const seen = new Set<Error>();
  while (error instanceof Error && !seen.has(error)) {
    seen.add(error);
    if (
      "code" in error &&
      typeof error.code === "string" &&
      temporary.has(error.code)
    )
      return true;
    error = error.cause;
  }
  return false;
}

export function failure(error: unknown, deadline: number) {
  const e =
    error instanceof QueryValidationError
      ? validationError(error.fields)
      : error;
  const expired = Date.now() >= deadline;
  const code = expired
    ? "deadline_exceeded"
    : e instanceof ApplicationError
      ? e.code
      : unavailable(e)
        ? "upstream"
        : "internal";
  const violations = Object.entries(
    !expired && e instanceof ApplicationError ? (e.fieldErrors ?? {}) : {},
  ).map(([field, messages]) => ({ field, messages }));
  const exhausted =
    e instanceof ResourceLimitError || e instanceof UpstreamLimitError;
  const metadata = new grpc.Metadata();
  const detail = QueryError.encode({ code, violations }).finish();
  metadata.set(
    "bayou-error-bin",
    Buffer.from(
      detail.length <= 4096
        ? detail
        : QueryError.encode({ code, violations: [] }).finish(),
    ),
  );
  return {
    code:
      code === "deadline_exceeded"
        ? status.DEADLINE_EXCEEDED
        : exhausted
          ? status.RESOURCE_EXHAUSTED
          : code === "internal"
            ? status.INTERNAL
            : codes[code],
    details: code,
    metadata,
  };
}
