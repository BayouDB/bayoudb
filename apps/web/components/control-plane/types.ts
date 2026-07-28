import type { DescriptorSelector, LabelDeclaration } from "@/lib/db/metadata-types";

export type DefinitionSummary = { id: string; name: string; enabled: boolean };
export type Descriptor = {
  id: string;
  name: string;
  selectors: DescriptorSelector[];
  enabled: boolean;
  samplingEnabled: boolean;
  samplingTtlHours: number;
  revision: number;
  definitions: DefinitionSummary[];
};
export type DescriptorSummary = { id: string; name: string; enabled: boolean };
export type Definition = {
  id: string;
  name: string;
  description: string | null;
  enabled: boolean;
  revision: number;
  metricId: string;
  version: number;
  valueExpression: string;
  filterExpression: string | null;
  valueType: "numeric" | "string";
  granularitySeconds: number;
  labels: LabelDeclaration[];
  timestampSource: "wall_clock" | "field";
  timestampPath: string | null;
  timestampEncoding: "epoch_seconds" | "epoch_millis" | "iso8601" | null;
  timestampFailurePolicy: "wall_clock_fallback" | "reject_output" | null;
  descriptors: DescriptorSummary[];
  schedulingStatus: "scheduled" | "unscheduled" | "disabled";
};
export type DefinitionActivity = {
  hasRows: boolean;
  rowCount: number;
  latestBucket: string | null;
};

export type EventSample = {
  sampledAt: string;
  sampleId: string;
  payloadBase64: string;
  expiresAt: string;
};
export type SamplePage = {
  samples: EventSample[];
  nextCursor: string | null;
  oversizedSample: { sampledAt: string; sampleId: string; encodedBytes: number } | null;
};

export function samplePayload(sample: EventSample): string {
  const binary = atob(sample.payloadBase64);
  return new TextDecoder().decode(Uint8Array.from(binary, (character) => character.charCodeAt(0)));
}
export type UnmatchedSamplingConfig = { enabled: boolean; ttlHours: number; sampleScopeId: string };

export type IngestionKey = {
  id: string;
  name: string;
  keyPrefix: string;
  createdAt: string;
  revokedAt: string | null;
};

export type ZenDiagnostic = { code: string; section: "value" | "filter"; start: number; end: number; message: string };
export type PreviewResult = {
  diagnostics: ZenDiagnostic[];
  filter: { outcome: "passed" | "skipped" | "error"; message?: string };
  extraction?: {
    value: { type: "numeric" | "string"; value: string };
    labels: Array<{ name: string; value: string }>;
    timestamp: { resolvedUnixSeconds: number; bucketUnixSeconds: number; granularitySeconds: number; source: string };
  };
  failure?: { code: string; section: string; message: string };
};

export type ApiError = { error?: { message?: string; fields?: Record<string, string[]> } };

export class ApiRequestError extends Error {
  constructor(message: string, readonly status: number, readonly fields?: Record<string, string[]>) {
    super(message);
    this.name = "ApiRequestError";
  }
}

export async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: init?.body ? { "Content-Type": "application/json", ...init.headers } : init?.headers,
  });
  const body = await response.json().catch(() => ({})) as T & ApiError;
  if (!response.ok) {
    if (response.status === 401 && typeof window !== "undefined") {
      window.dispatchEvent(new Event("bayou:session-expired"));
    }
    throw new ApiRequestError(
      body.error?.message ?? `Request failed (${response.status})`,
      response.status,
      body.error?.fields,
    );
  }
  return body;
}
