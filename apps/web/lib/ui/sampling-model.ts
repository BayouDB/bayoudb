import { z } from "zod";

export const MIN_SAMPLE_TTL_HOURS = 1;
export const MAX_SAMPLE_TTL_HOURS = 720;

export type SampleSource = {
  sampleId: string;
  sampledAt: string;
  expiresAt: string;
  payload: string;
};

/**
 * Shared TTL refinement, so the standalone retention editor and the descriptor
 * wizard's combined form emit byte-identical messages.
 */
export function refineSampleTtlHours(
  value: string,
  ctx: z.RefinementCtx,
  path: PropertyKey[],
): void {
  if (!/^\d+$/.test(value)) {
    ctx.addIssue({ code: "custom", path, message: "Use a whole number of hours." });
    return;
  }
  const hours = Number(value);
  if (!Number.isSafeInteger(hours) || hours < MIN_SAMPLE_TTL_HOURS || hours > MAX_SAMPLE_TTL_HOURS) {
    ctx.addIssue({
      code: "custom",
      path,
      message: `Use ${MIN_SAMPLE_TTL_HOURS}–${MAX_SAMPLE_TTL_HOURS} hours.`,
    });
  }
}

export const sampleTtlHoursSchema = z
  .string()
  .superRefine((value, ctx) => refineSampleTtlHours(value, ctx, []));

export function previewSourceKey(
  draftPayload: unknown,
  source: "stored" | "pasted",
  eventJson: string,
  sampleId: string | null,
): string {
  return JSON.stringify({ draft: draftPayload, source, eventJson, sampleId });
}

export function canAccessSampling(capabilities: readonly string[]) {
  return {
    descriptorSamples: capabilities.includes("descriptor_samples:read"),
    unmatchedSamples: capabilities.includes("unmatched_samples:read"),
    write: capabilities.includes("sampling:write"),
  };
}
