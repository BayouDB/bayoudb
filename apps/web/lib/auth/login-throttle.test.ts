import { describe, expect, test } from "bun:test";

import {
  LOGIN_FAILURES_BEFORE_LOCKOUT,
  MAX_LOGIN_LOCKOUT_SECONDS,
  lockoutSeconds,
} from "./login-throttle";

describe("administrator login throttling", () => {
  test("repeated failures trigger progressive bounded lockout", () => {
    expect(lockoutSeconds(LOGIN_FAILURES_BEFORE_LOCKOUT - 1)).toBe(0);
    expect(lockoutSeconds(LOGIN_FAILURES_BEFORE_LOCKOUT)).toBe(1);
    expect(lockoutSeconds(LOGIN_FAILURES_BEFORE_LOCKOUT + 1)).toBe(2);
    expect(lockoutSeconds(100)).toBe(MAX_LOGIN_LOCKOUT_SECONDS);
  });
});
