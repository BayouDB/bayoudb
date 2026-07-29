import { describe, expect, test } from "bun:test";

import { queryAvailableRecommendationEvidenceUsing } from "./recommendation-evidence";

const connection = { url: "http://clickhouse.test", database: "bayou", username: "user", password: "secret" };
const first = "00000000-0000-4000-8000-000000000001";
const second = "00000000-0000-4000-8000-000000000002";

describe("recommendation evidence availability", () => {
  test("checks only a bounded set of current non-expired catalog entries", async () => {
    let request: URL | undefined;
    let form: FormData | undefined;
    const available = await queryAvailableRecommendationEvidenceUsing(async (input, init) => {
      request = input as URL;
      form = init?.body as FormData;
      return new Response(`${first}\n`);
    }, connection, [first, second]);
    expect(available).toEqual(new Set([first]));
    expect(form!.get("query")).toContain("FROM event_key_samples");
    expect(form!.get("query")).toContain("GROUP BY sample_scope_kind, sample_scope_id, key_hash");
    expect(form!.get("query")).toContain("argMax(sample_id, sampled_at) AS latest_sample_id");
    expect(form!.get("query")).toContain("latest_expires_at > now64(3)");
    expect(form!.get("query")).toContain("has({evidence_ids:Array(UUID)}, latest_sample_id)");
    expect(form!.get("query")).not.toContain("FINAL");
    expect(request?.searchParams.has("param_evidence_ids")).toBeFalse();
    expect(form!.get("param_evidence_ids")).toBe(`['${first}','${second}']`);
    expect(form!.get("param_limit")).toBe("2");
  });

  test("rejects invalid IDs without ClickHouse access", async () => {
    let called = false;
    await expect(queryAvailableRecommendationEvidenceUsing(async () => {
      called = true;
      return new Response();
    }, connection, ["not-a-uuid"])).rejects.toThrow("Invalid recommendation evidence UUID");
    expect(called).toBeFalse();
  });
});
