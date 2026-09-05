export type SampleSource = {
  sampleId: string;
  sampledAt: string;
  expiresAt: string;
  payload: string;
};

export function previewSourceKey(
  draftPayload: unknown,
  source: "stored" | "pasted",
  eventJson: string,
  sampleId: string | null,
): string {
  return JSON.stringify({ draft: draftPayload, source, eventJson, sampleId });
}
