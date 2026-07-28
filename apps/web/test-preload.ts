import { mock } from "bun:test";

// Next's server-only marker intentionally throws outside the React server
// condition. Unit tests exercise server modules under Bun, so replace only the
// marker; production builds still resolve the real package.
mock.module("server-only", () => ({}));
