import { describe, expect, test } from "bun:test";

import { GET as descriptorsGet } from "./descriptors/route";
import { GET as definitionsGet } from "./definitions/route";
import { GET as keysGet } from "./ingestion-keys/route";

describe("control API authentication boundary", () => {
  test("anonymous and engine credentials return 401 before database access", async () => {
    const previous = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      for (const handler of [descriptorsGet, definitionsGet, keysGet]) {
        const anonymous = await handler(new Request("http://localhost/api/control/test"));
        expect(anonymous.status).toBe(401);
        const engine = await handler(new Request("http://localhost/api/control/test", {
          headers: { authorization: "Bearer engine-only-token" },
        }));
        expect(engine.status).toBe(401);
      }
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
    }
  });
});
