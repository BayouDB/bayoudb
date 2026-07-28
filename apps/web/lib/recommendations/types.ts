import type { DescriptorSelector, TimestampEncoding } from "../db/metadata-types";

export const PROMPT_VERSION = "phase7-v1";
export const DISCLOSURE_VERSION = "phase7-openrouter-v1";
export const AI_DISCLOSURE = "Selected raw sampled payloads may contain credentials, personal data, or any producer field. When enabled, up to 20 whole samples from the last 24 hours (maximum 256 KiB total), the scope identity, and no BayouDB deployment secrets are sent to OpenRouter and a routed zero-data-retention model provider. Disabling stops future sends but cannot retract prior third-party processing.";

export type DescriptorProposal = {
  kind: "descriptor";
  name: string;
  selectors: DescriptorSelector[];
};

export type DefinitionProposal = {
  kind: "definition";
  name: string;
  valuePath: string;
  valueType: "numeric" | "string";
  labels: { name: string; path: string }[];
  timestamp?: { path: string; encoding: TimestampEncoding };
};

export type RecommendationProposal = DescriptorProposal | DefinitionProposal;

export type RecommendationSample = {
  sampleId: string;
  sampledAt: string;
  payloadText: string;
  value: Record<string, unknown>;
  shapeHash: string;
};

export type RecommendationContext = {
  scopeKey: string;
  samples: RecommendationSample[];
  availableCount: number;
  shapeHash: string;
};

export type ProviderResult = {
  proposals: RecommendationProposal[];
  provider: string;
  model: string;
  requestId?: string;
};

export interface RecommendationProvider {
  /** Fail before budget reservation when deployment configuration is absent. */
  assertConfigured?(): void;
  generate(kind: "descriptor" | "definition", context: RecommendationContext, signal: AbortSignal): Promise<ProviderResult>;
}
