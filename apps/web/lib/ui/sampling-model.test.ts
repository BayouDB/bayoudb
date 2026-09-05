import { describe, expect, test } from "bun:test";

import { previewSourceKey } from "./sampling-model";

describe("sampling UI model", () => {
  test("invalidates preview identity when the selected sample changes even for equal payloads", () => {
    const draft = { valueExpression: "payload.amount" };
    const first = previewSourceKey(draft, "stored", '{"payload":{"amount":49.5}}', "00000000-0000-0000-0000-000000000001");
    const second = previewSourceKey(draft, "stored", '{"payload":{"amount":49.5}}', "00000000-0000-0000-0000-000000000002");
    expect(first).not.toBe(second);
    expect(previewSourceKey(draft, "pasted", '{"payload":{"amount":49.5}}', null)).not.toBe(first);
  });
});
