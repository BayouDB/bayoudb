import { expect, test } from "bun:test";
import { queryAddress } from "./address";

test("plaintext query listener requires explicit proxy acknowledgement off loopback", () => {
  expect(queryAddress()).toBe("127.0.0.1:9091");
  for (const addr of ["localhost:0", "[::1]:9091", "127.0.0.1:5000"])
    expect(queryAddress(addr)).toBe(addr);
  for (const addr of [
    "0.0.0.0:9091",
    "[::]:9091",
    "localhost:9091@other:9091",
  ]) {
    for (const flag of [undefined, "false", "1"])
      expect(() => queryAddress(addr, flag)).toThrow("BAYOU_TRUSTED_TLS_PROXY");
    expect(queryAddress(addr, "true")).toBe(addr);
  }
});
