import { GET as storageGet, POST as storageSave } from "./storage/connections/route";
import { POST as storageTest } from "./storage/connections/test/route";
import { describe, expect, test } from "bun:test";

import { DELETE as descriptorDelete } from "./descriptors/[id]/route";
import { GET as descriptorsGet } from "./descriptors/route";
import { GET as definitionsGet } from "./definitions/route";
import { PATCH as derivedEnabledPatch } from "./derived/[id]/enabled/route";
import { POST as derivedReviewSourcePost } from "./derived/[id]/review-source-update/route";
import {
  DELETE as derivedDelete,
  GET as derivedGet,
  PATCH as derivedPatch,
} from "./derived/[id]/route";
import { POST as derivedPreviewPost } from "./derived/preview/route";
import { GET as derivedListGet, POST as derivedCreatePost } from "./derived/route";
import { POST as derivedValidatePost } from "./derived/validate/route";
import { GET as keysGet } from "./ingestion-keys/route";
import { POST as testEventPost } from "./test-event/route";

const descriptorId = "11111111-1111-1111-1111-111111111111";
const derivedId = "cccccccc-3333-4333-8333-333333333333";

/**
 * Revisioned routes take a params context; authorization runs before it is
 * awaited, so the matrix can treat them as plain request handlers.
 */
const handlers: ((request: Request) => Promise<Response>)[] = [
  storageGet, storageSave, storageTest,
  descriptorsGet,
  definitionsGet,
  keysGet,
  testEventPost,
  (request) => descriptorDelete(request, { params: Promise.resolve({ id: descriptorId }) }),
  derivedListGet,
  derivedCreatePost,
  derivedValidatePost,
  derivedPreviewPost,
  (request) => derivedGet(request, { params: Promise.resolve({ id: derivedId }) }),
  (request) => derivedPatch(request, { params: Promise.resolve({ id: derivedId }) }),
  (request) => derivedDelete(request, { params: Promise.resolve({ id: derivedId }) }),
  (request) => derivedEnabledPatch(request, { params: Promise.resolve({ id: derivedId }) }),
  (request) => derivedReviewSourcePost(request, { params: Promise.resolve({ id: derivedId }) }),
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
