export type ApplicationErrorCode =
  | "validation"
  | "unauthenticated"
  | "forbidden"
  | "password_change_required"
  | "not_found"
  | "conflict"
  | "lifecycle_conflict"
  | "upstream"
  | "storage_not_configured"
  | "storage_unavailable";

export type FieldErrors = Record<string, string[]>;

export class ApplicationError extends Error {
  constructor(
    public readonly code: ApplicationErrorCode,
    message: string,
    public readonly fieldErrors?: FieldErrors,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ApplicationError";
  }
}

export function validationError(fieldErrors: FieldErrors): ApplicationError {
  return new ApplicationError("validation", "Request validation failed", fieldErrors);
}

export function notFound(resource: string): ApplicationError {
  return new ApplicationError("not_found", `${resource} not found`);
}

export function conflict(message: string): ApplicationError {
  return new ApplicationError("conflict", message);
}

export function lifecycleConflict(message: string, details?: Record<string, unknown>): ApplicationError {
  return new ApplicationError("lifecycle_conflict", message, undefined, details);
}
