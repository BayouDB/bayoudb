import { describe, expect, test } from "bun:test";

import { GET as list } from "./route";
import { POST as dismiss } from "./[id]/dismiss/route";
import { PATCH as aiPatch } from "../ai-settings/[scope]/route";
import { POST as createDefinition } from "../definitions/route";
import { POST as createDescriptor } from "../descriptors/route";

const context = { params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000001" }) };

describe("suggestion authorization boundary", () => {
  test("listing authenticates before database access and remains private", async () => {
    const previous = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const response = await list(new Request("http://localhost/api/control/suggestions"));
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    } finally { if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous; }
  });

  test("dismissed, accepted-through-save, and consent mutations require a session before parsing or storage", async () => {
    const previous = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const dismissed = await dismiss(new Request("http://localhost/api/control/suggestions/id", { method: "POST" }), context);
      expect(dismissed.status).toBe(401);
      for (const handler of [createDefinition, createDescriptor]) {
        const accepted = await handler(new Request("http://localhost/api/control/authoring", { method: "POST", body: JSON.stringify({ suggestionId: context.params }) }));
        expect(accepted.status).toBe(401);
      }
      const response = await aiPatch(new Request("http://localhost/api/control/ai-settings/unmatched", { method: "PATCH", body: "not json" }), { params: Promise.resolve({ scope: "unmatched" }) });
      expect(response.status).toBe(401);
    } finally { if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous; }
  });
});
