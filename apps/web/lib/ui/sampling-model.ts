export const MIN_SAMPLE_TTL_HOURS = 1;
export const MAX_SAMPLE_TTL_HOURS = 720;

export type SampleSource = {
  sampleId: string;
  sampledAt: string;
  expiresAt: string;
  payload: string;
};

export function validateSampleTtlHours(value: string): string | null {
  if (!/^\d+$/.test(value)) return "Use a whole number of hours.";
  const hours = Number(value);
  if (!Number.isSafeInteger(hours) || hours < MIN_SAMPLE_TTL_HOURS || hours > MAX_SAMPLE_TTL_HOURS) {
    return `Use ${MIN_SAMPLE_TTL_HOURS}–${MAX_SAMPLE_TTL_HOURS} hours.`;
  }
  return null;
}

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
