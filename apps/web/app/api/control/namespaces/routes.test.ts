import { describe, expect, test } from "bun:test";

import { DELETE, PATCH } from "./[id]/route";
import { GET, POST } from "./route";

const NAMESPACE_ID = "018f47a8-20cf-7af7-8f14-4fe57df09800";
const context = { params: Promise.resolve({ id: NAMESPACE_ID }) };

describe("namespace control routes", () => {
  test("authenticates GET before namespace storage and marks errors no-store", async () => {
    const previous = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const response = await GET(new Request("http://localhost/api/control/namespaces"));
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
    }
  });

  test("write routes authenticate before validating name, revision, or touching storage", async () => {
    const previous = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const create = await POST(new Request("http://localhost/api/control/namespaces", {
        method: "POST",
        body: JSON.stringify({ name: "   " }),
      }));
      const rename = await PATCH(new Request(`http://localhost/api/control/namespaces/${NAMESPACE_ID}`, {
        method: "PATCH",
        body: JSON.stringify({ name: "", revision: 0 }),
      }), context);
      const remove = await DELETE(new Request(`http://localhost/api/control/namespaces/${NAMESPACE_ID}?revision=0`, {
        method: "DELETE",
      }), context);
      for (const response of [create, rename, remove]) {
        expect(response.status).toBe(401);
        expect(response.headers.get("cache-control")).toBe("private, no-store");
      }
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
    }
  });
});
