import { timingSafeEqual } from "node:crypto";

import {
  snapshotEtag,
  versionFromEtag,
  type SnapshotReadResult,
} from "./snapshot";
import type { SnapshotStore } from "./snapshot-store";

const COMMON_HEADERS = {
  "Cache-Control": "private, no-store",
  Vary: "Authorization",
};

export function createSnapshotHandler(store: SnapshotStore, syncToken: string) {
  if (!syncToken) throw new Error("BAYOU_ENGINE_SYNC_TOKEN must not be empty");

  return async function GET(request: Request): Promise<Response> {
    if (!authorized(request.headers.get("authorization"), syncToken)) {
      return new Response(null, {
        status: 401,
        headers: { ...COMMON_HEADERS, "WWW-Authenticate": "Bearer" },
      });
    }

    const expectedVersion = versionFromEtag(request.headers.get("if-none-match"));
    const result = await store.read(expectedVersion);
    return snapshotResponse(result);
  };
}

export function authorized(header: string | null, expected: string): boolean {
  const prefix = "Bearer ";
  const supplied = header?.startsWith(prefix) ? header.slice(prefix.length) : "";
  const expectedBytes = Buffer.from(expected);
  const suppliedBytes = Buffer.from(supplied);

  // timingSafeEqual requires equal lengths. Compare the expected value with
  // itself on a length mismatch so malformed credentials still execute the
  // constant-time primitive before rejection.
  const candidate =
    suppliedBytes.length === expectedBytes.length ? suppliedBytes : expectedBytes;
  const equal = timingSafeEqual(candidate, expectedBytes);
  return suppliedBytes.length === expectedBytes.length && equal;
}

function snapshotResponse(result: SnapshotReadResult): Response {
  const version =
    result.kind === "not-modified"
      ? result.version
      : result.snapshot.snapshotVersion;
  const headers = { ...COMMON_HEADERS, ETag: snapshotEtag(version) };

  if (result.kind === "not-modified") {
    return new Response(null, { status: 304, headers });
  }

  return Response.json(result.snapshot, { status: 200, headers });
}
