import { describe, expect, test } from "bun:test";

import type { ClickHouseFetcher } from "./client";
import { queryRecommendationCorpusUsing } from "./recommendation-corpus";
import { exactNumberText } from "../recommendations/exact-json";

const connection = { url: "http://clickhouse.test", database: "bayou", username: "user", password: "secret" };

describe("recommendation corpus", () => {
  test("keeps output aliases distinct from filtered columns and selects valid whole objects", async () => {
    let sql = "";
    const fetcher: ClickHouseFetcher = async (input, init) => {
      const form = init?.body as FormData;
      sql = String(form.get("query"));
      const url = new URL(String(input));
      expect(url.searchParams.has("param_kind")).toBeFalse();
      expect(form.get("param_kind")).toBe("unmatched");
      expect(form.get("param_candidate_limit")).toBe("32");
      return new Response([
        { sampled_at_text: "2026-07-30T00:00:02.000Z", sample_id_text: "00000000-0000-4000-8000-000000000002", payload_base64: Buffer.from('{"eventName":"login","duration":9007199254740993}').toString("base64"), available_count: "2" },
        { sampled_at_text: "2026-07-30T00:00:01.000Z", sample_id_text: "00000000-0000-4000-8000-000000000001", payload_base64: Buffer.from('{"eventName":"login","duration":1}').toString("base64"), available_count: "2" },
      ].map((row) => JSON.stringify(row)).join("\n"));
    };

    const context = await queryRecommendationCorpusUsing(fetcher, connection, "unmatched", "00000000-0000-4000-8000-000000000099", "unmatched");
    expect(sql).toContain("AS sampled_at_text");
    expect(sql).not.toContain("AS sampled_at,");
    expect(context.availableCount).toBe(2);
    expect(context.samples.map(({ sampleId }) => sampleId)).toEqual([
      "00000000-0000-4000-8000-000000000002",
      "00000000-0000-4000-8000-000000000001",
    ]);
    expect(exactNumberText(context.samples[0]?.value.duration)).toBe("9007199254740993");
    expect(context.shapeHash).toMatch(/^[0-9a-f]{64}$/);
  });
});
