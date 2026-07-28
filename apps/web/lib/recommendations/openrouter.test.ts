import { afterEach, describe, expect, test } from "bun:test";

import { OPENROUTER_MODEL, OPENROUTER_TIMEOUT_MS, OpenRouterRecommendationProvider } from "./openrouter";
import type { RecommendationContext } from "./types";

const context: RecommendationContext = {
  scopeKey: "unmatched",
  availableCount: 2,
  shapeHash: "a".repeat(64),
  samples: [1, 2].map((index) => ({
    sampleId: `00000000-0000-4000-8000-00000000000${index}`,
    sampledAt: "2027-01-01T00:00:00.000Z",
    payloadText: '{"eventName":"login"}',
    value: { eventName: "login" },
    shapeHash: "b".repeat(64),
  })),
};

const previousKey = process.env.OPENROUTER_API_KEY;
afterEach(() => {
  if (previousKey === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = previousKey;
});

describe("OpenRouter recommendation adapter", () => {
  test("disables hidden retries and wires bounded ZDR structured requests", async () => {
    process.env.OPENROUTER_API_KEY = "test-only-key";
    let clientOptions: Record<string, unknown> | undefined;
    let requestOptions: Record<string, unknown> | undefined;
    let timeoutMilliseconds = 0;
    const timeout = new AbortController();
    const provider = new OpenRouterRecommendationProvider({
      createClient(options: unknown) {
        clientOptions = options as Record<string, unknown>;
        return { chatModel: (model: string) => ({ model }) } as never;
      },
      generate: (async (options: unknown) => {
        requestOptions = options as Record<string, unknown>;
        return {
          output: { proposals: [] },
          response: { headers: { "x-request-id": "request-1" } },
        };
      }) as never,
      timeoutSignal(milliseconds: number) {
        timeoutMilliseconds = milliseconds;
        return timeout.signal;
      },
    });

    const lease = new AbortController();
    const result = await provider.generate("descriptor", context, lease.signal);
    expect(result.requestId).toBe("request-1");
    expect(timeoutMilliseconds).toBe(OPENROUTER_TIMEOUT_MS);
    expect(requestOptions).toMatchObject({
      model: { model: OPENROUTER_MODEL },
      temperature: 0,
      maxOutputTokens: 4096,
      maxRetries: 0,
    });
    expect(requestOptions?.abortSignal).toBeInstanceOf(AbortSignal);
    expect(requestOptions?.output).toBeDefined();
    expect(clientOptions).toMatchObject({
      baseURL: "https://openrouter.ai/api/v1",
      supportsStructuredOutputs: true,
    });
    expect(clientOptions?.apiKey).toBe("test-only-key");
    const transform = clientOptions?.transformRequestBody as (body: Record<string, unknown>) => Record<string, unknown>;
    expect(transform({ messages: [] })).toMatchObject({
      provider: { data_collection: "deny", zdr: true, allow_fallbacks: true },
    });
  });

  test("fails closed before constructing a client when no key is configured", async () => {
    delete process.env.OPENROUTER_API_KEY;
    await expect(new OpenRouterRecommendationProvider().generate("descriptor", context, new AbortController().signal))
      .rejects.toThrow("recommendation_provider_unconfigured");
  });
});
