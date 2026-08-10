import { expect, test } from "bun:test";

import { MIN_LOCAL_PASSWORD_LENGTH, validateLocalPassword } from "./access-control";

test("accepts the eight-character local password minimum", () => {
  expect(MIN_LOCAL_PASSWORD_LENGTH).toBe(8);
  expect(() => validateLocalPassword("12345678")).not.toThrow();
});

test("rejects local passwords shorter than eight characters", () => {
  expect(() => validateLocalPassword("1234567")).toThrow();
});
