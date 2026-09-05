/** One server-backed result and the draft fingerprint that produced it. */
export type ValidAuthoringEvidence<T> = {
  fingerprint: string;
  value: T;
};

/**
 * Async authoring evidence keeps the last valid result during replacement
 * work. The caller owns request cancellation; this type owns truthful display.
 */
export type AuthoringEvidence<T> =
  | { kind: "idle" }
  | { kind: "pending"; fingerprint: string; previous: ValidAuthoringEvidence<T> | null }
  | { kind: "valid"; fingerprint: string; value: T }
  | { kind: "error"; fingerprint: string; message: string; previous: ValidAuthoringEvidence<T> | null };

export const AUTHORING_VALIDATION_DELAY_MS = 200;

export type AuthoringScheduler = {
  set(callback: () => void, delay: number): unknown;
  clear(handle: unknown): void;
};

const browserScheduler: AuthoringScheduler = {
  set: (callback, delay) => globalThis.setTimeout(callback, delay),
  clear: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Schedule one replaceable validation/evidence request at the family-wide delay. */
export function scheduleAuthoringValidation(
  callback: () => void,
  scheduler: AuthoringScheduler = browserScheduler,
): () => void {
  const handle = scheduler.set(callback, AUTHORING_VALIDATION_DELAY_MS);
  return () => scheduler.clear(handle);
}

export function validAuthoringEvidence<T>(evidence: AuthoringEvidence<T>): ValidAuthoringEvidence<T> | null {
  if (evidence.kind === "valid") return { fingerprint: evidence.fingerprint, value: evidence.value };
  if (evidence.kind === "pending" || evidence.kind === "error") return evidence.previous;
  return null;
}

export function beginAuthoringEvidence<T>(
  evidence: AuthoringEvidence<T>,
  fingerprint: string,
): AuthoringEvidence<T> {
  return { kind: "pending", fingerprint, previous: validAuthoringEvidence(evidence) };
}

export function failAuthoringEvidence<T>(
  evidence: AuthoringEvidence<T>,
  fingerprint: string,
  message: string,
): AuthoringEvidence<T> {
  return { kind: "error", fingerprint, message, previous: validAuthoringEvidence(evidence) };
}

export function isAuthoringEvidenceStale<T>(
  evidence: AuthoringEvidence<T>,
  currentFingerprint: string,
): boolean {
  const shown = validAuthoringEvidence(evidence);
  return shown !== null && shown.fingerprint !== currentFingerprint;
}
