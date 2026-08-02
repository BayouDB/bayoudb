import { describe, expect, test } from "bun:test";

import { DELETE as descriptorDelete } from "./descriptors/[id]/route";
import { GET as descriptorsGet } from "./descriptors/route";
import { GET as definitionsGet } from "./definitions/route";
import { GET as keysGet } from "./ingestion-keys/route";

const descriptorId = "11111111-1111-1111-1111-111111111111";

/**
 * Revisioned routes take a params context; authorization runs before it is
 * awaited, so the matrix can treat them as plain request handlers.
 */
const handlers: ((request: Request) => Promise<Response>)[] = [
  descriptorsGet,
  definitionsGet,
  keysGet,
  (request) => descriptorDelete(request, { params: Promise.resolve({ id: descriptorId }) }),
];

describe("control API authentication boundary", () => {
  test("anonymous and engine credentials return 401 before database access", async () => {
    const previous = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      for (const handler of handlers) {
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
