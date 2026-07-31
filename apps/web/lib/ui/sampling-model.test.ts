import { describe, expect, test } from "bun:test";

import { canAccessSampling, previewSourceKey, sampleTtlHoursSchema } from "./sampling-model";

describe("sampling UI model", () => {
  test("accepts only the backend TTL range as whole hours", () => {
    expect(sampleTtlHoursSchema.safeParse("1").success).toBeTrue();
    expect(sampleTtlHoursSchema.safeParse("720").success).toBeTrue();
    expect(sampleTtlHoursSchema.safeParse("0").error?.issues).toEqual([
      { code: "custom", path: [], message: "Use 1–720 hours." },
    ]);
    expect(sampleTtlHoursSchema.safeParse("721").error?.issues[0]?.message).toContain("1–720");
    expect(sampleTtlHoursSchema.safeParse("1.5").error?.issues[0]?.message).toContain("whole number");
  });

  test("invalidates preview identity when the selected sample changes even for equal payloads", () => {
    const draft = { valueExpression: "payload.amount" };
    const first = previewSourceKey(draft, "stored", '{"payload":{"amount":49.5}}', "00000000-0000-0000-0000-000000000001");
    const second = previewSourceKey(draft, "stored", '{"payload":{"amount":49.5}}', "00000000-0000-0000-0000-000000000002");
    expect(first).not.toBe(second);
    expect(previewSourceKey(draft, "pasted", '{"payload":{"amount":49.5}}', null)).not.toBe(first);
  });

  test("projects explicit read and write capabilities independently", () => {
    expect(canAccessSampling(["descriptor_samples:read"])).toEqual({ descriptorSamples: true, unmatchedSamples: false, write: false });
    expect(canAccessSampling(["unmatched_samples:read", "sampling:write"])).toEqual({ descriptorSamples: false, unmatchedSamples: true, write: true });
  });
});
