import { expect, test } from "bun:test";

import { createClientId } from "./client-id";

test("creates a version 4 UUID using random bytes available on insecure origins", () => {
  const id = createClientId((bytes) => {
    bytes.fill(0);
    return bytes;
  });

  expect(id).toBe("00000000-0000-4000-8000-000000000000");
});
