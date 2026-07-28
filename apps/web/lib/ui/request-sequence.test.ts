import { describe, expect, test } from "bun:test";

import { RequestSequence } from "./request-sequence";

describe("latest async authoring request", () => {
  test("prevents an older validation or preview response from replacing newer input", () => {
    const requests = new RequestSequence();
    const older = requests.begin();
    const newer = requests.begin();
    expect(requests.isLatest(older)).toBeFalse();
    expect(requests.isLatest(newer)).toBeTrue();
  });
});
