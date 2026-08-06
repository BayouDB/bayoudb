import "server-only";

import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText, Output } from "ai";
import { z } from "zod";

import {
  isMetricName,
  METRIC_NAME_FORMAT_MESSAGE,
  normalizeMetricName,
} from "../validation/metric-name";
import type { RecommendationContext, RecommendationProvider } from "./types";

export const OPENROUTER_MODEL = "openai/gpt-4.1-mini";
export const OPENROUTER_TIMEOUT_MS = 30_000;

type OpenRouterDependencies = {
  createClient: typeof createOpenAICompatible;
  generate: typeof generateText;
  timeoutSignal: (milliseconds: number) => AbortSignal;
};

const defaultDependencies: OpenRouterDependencies = {
  createClient: createOpenAICompatible,
  generate: generateText,
  timeoutSignal: AbortSignal.timeout,
};

const taggedScalar = z.discriminatedUnion("type", [
  z.object({ type: z.literal("string"), value: z.string() }),
  z.object({ type: z.literal("number"), value: z.string() }),
  z.object({ type: z.literal("boolean"), value: z.boolean() }),
  z.object({ type: z.literal("null") }),
]);
const descriptorOutput = z.object({
  proposals: z.array(z.object({
    kind: z.literal("descriptor"),
    name: z.string(),
    // An omitted `expected` is a key selector: index by this path, whatever
    // scalar it holds. Grounding checks presence and scalar-ness for those.
    selectors: z.array(z.object({ path: z.string(), expected: taggedScalar.optional() })).min(1).max(4),
  })).max(5),
});
const definitionOutput = z.object({
  proposals: z.array(z.object({
    kind: z.literal("definition"),
    name: z.string().transform(normalizeMetricName).refine(isMetricName, METRIC_NAME_FORMAT_MESSAGE),
    valuePath: z.string(),
    valueType: z.enum(["numeric", "string"]),
    labels: z.array(z.object({ name: z.string(), path: z.string() })).max(6),
    timestamp: z.object({ path: z.string(), encoding: z.enum(["epochSeconds", "epochMillis", "iso8601"]) }).optional(),
  })).max(8),
});

function prompt(kind: "descriptor" | "definition", context: RecommendationContext): string {
  const task = kind === "descriptor"
    ? "Propose stable identity selectors shared by these unmatched event objects. A selector either matches one exact tagged scalar value with \"expected\", or omits \"expected\" entirely to declare that the path is part of the event's identity whatever scalar it holds. Prefer omitting \"expected\" for a field that varies across the samples but is always present and scalar, and use an exact \"expected\" only for a field that genuinely pins the event kind."
    : "Propose useful numeric or string metrics for this descriptor. Every definition name must match ^[a-z][a-z0-9]*(_[a-z0-9]+)*$ after trimming and contain at most 63 characters. Use static paths, low-cardinality scalar labels, and no filter expression.";
  return `${task}\nOnly use object-only dotted paths that occur in the samples. Do not use arrays, wildcards, bracket notation, or keys containing dots. Return no proposal when evidence is weak. ${context.samples.length} of ${context.availableCount} retained samples were selected.\nSAMPLES_JSONL:\n${context.samples.map((sample) => sample.payloadText).join("\n")}`;
}

export class OpenRouterRecommendationProvider implements RecommendationProvider {
  constructor(private readonly dependencies: OpenRouterDependencies = defaultDependencies) {}

  assertConfigured(): void {
    if (!process.env.OPENROUTER_API_KEY) throw new Error("recommendation_provider_unconfigured");
  }

  async generate(kind: "descriptor" | "definition", context: RecommendationContext, signal: AbortSignal) {
    this.assertConfigured();
    const apiKey = process.env.OPENROUTER_API_KEY!;
    const openrouter = this.dependencies.createClient({
      name: "openrouter",
      baseURL: "https://openrouter.ai/api/v1",
      apiKey,
      supportsStructuredOutputs: true,
      headers: { "X-Title": "BayouDB recommendations" },
      transformRequestBody: (body) => ({
        ...body,
        provider: { data_collection: "deny", zdr: true, allow_fallbacks: true },
      }),
    });
    const timeout = this.dependencies.timeoutSignal(OPENROUTER_TIMEOUT_MS);
    const combined = AbortSignal.any([signal, timeout]);
    const common = {
      model: openrouter.chatModel(OPENROUTER_MODEL),
      prompt: prompt(kind, context),
      temperature: 0,
      maxOutputTokens: 4096,
      // Durable worker retries reserve budget per provider request. Hidden SDK
      // retries would bypass that deployment-wide ceiling.
      maxRetries: 0,
      abortSignal: combined,
    };
    try {
      if (kind === "descriptor") {
        const result = await this.dependencies.generate({ ...common, output: Output.object({ schema: descriptorOutput }) });
        return {
          proposals: result.output.proposals,
          provider: "openrouter",
          model: OPENROUTER_MODEL,
          requestId: result.response.headers?.["x-request-id"],
        };
      }
      const result = await this.dependencies.generate({ ...common, output: Output.object({ schema: definitionOutput }) });
      return {
        proposals: result.output.proposals,
        provider: "openrouter",
        model: OPENROUTER_MODEL,
        requestId: result.response.headers?.["x-request-id"],
      };
    } catch (error) {
      const status = typeof error === "object" && error && "statusCode" in error ? Number(error.statusCode) : 0;
      if (signal.aborted) throw new Error("recommendation_job_lease_lost");
      if (timeout.aborted) throw new Error("recommendation_provider_timeout");
      if (status === 429) throw new Error("recommendation_provider_rate_limited");
      if (status >= 500) throw new Error("recommendation_provider_unavailable");
      throw new Error("recommendation_provider_failure");
    }
  }
}
