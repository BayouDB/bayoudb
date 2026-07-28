import { describe, expect, test } from "bun:test";

import { canAccessSampling, previewSourceKey, validateSampleTtlHours } from "./sampling-model";

describe("sampling UI model", () => {
  test("accepts only the backend TTL range as whole hours", () => {
    expect(validateSampleTtlHours("1")).toBeNull();
    expect(validateSampleTtlHours("720")).toBeNull();
    expect(validateSampleTtlHours("0")).toContain("1–720");
    expect(validateSampleTtlHours("721")).toContain("1–720");
    expect(validateSampleTtlHours("1.5")).toContain("whole number");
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
