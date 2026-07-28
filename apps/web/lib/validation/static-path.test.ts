import { describe, expect, test } from "bun:test";

import { normalizeStaticPath } from "./static-path";

describe("static path validation", () => {
  test("accepts established unrooted and optional root notation", () => {
    expect(normalizeStaticPath("payload.region", "path")).toBe("payload.region");
    expect(normalizeStaticPath(" $.payload.region ", "path")).toBe("payload.region");
    expect(normalizeStaticPath("payload.event-name", "path")).toBe("payload.event-name");
  });

  test("rejects arrays, wildcards, and empty segments", () => {
    for (const path of ["", "$", "payload..region", "payload[0]", "payload.*", ".payload"]) {
      expect(() => normalizeStaticPath(path, "path")).toThrow("Request validation failed");
    }
  });
});
