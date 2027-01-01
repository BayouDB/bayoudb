import { expect, test } from "bun:test";
import { status } from "@grpc/grpc-js";
import { QueryError } from "./generated/query";
import { failure } from "./failure";

test("database error wrappers retain availability and deadline semantics without leaking SQL", () => {
  for (const code of [
    "57014",
    "CONNECT_TIMEOUT",
    "CONNECTION_CLOSED",
    "ECONNRESET",
    "ENOTFOUND",
    "08006",
    "42P01",
  ]) {
    const driver = Object.assign(new Error("private connection"), { code });
    const wrapper = new Error("private SQL", {
      cause: new Error("parameters", { cause: driver }),
    });
    for (const expired of [true, false]) {
      const error = failure(wrapper, expired ? 0 : Infinity);
      const unexpected = code === "42P01";
      expect(error.code).toBe(
        expired
          ? status.DEADLINE_EXCEEDED
          : unexpected
            ? status.INTERNAL
            : status.UNAVAILABLE,
      );
      const expected = expired
        ? "deadline_exceeded"
        : unexpected
          ? "internal"
          : "upstream";
      expect(error.details).toBe(expected);
      expect(
        QueryError.decode(error.metadata.get("bayou-error-bin")[0] as Buffer),
      ).toEqual({ code: expected, violations: [] });
    }
  }
});
