import { describe, expect, test } from "bun:test";

import { createSnapshotHandler } from "./snapshot-route";
import type { SnapshotStore } from "./snapshot-store";

const snapshot = { tenants: [{ tenantId: "default", descriptors: [], definitions: [], ingestionApiKeys: [] }],
  storage: null, schemaVersion: 5 as const,
  snapshotVersion: "7",



};

function storeReturning(result: Awaited<ReturnType<SnapshotStore["read"]>>) {
  let reads = 0;
  const store: SnapshotStore = {
    async read() {
      reads += 1;
      return result;
    },
  };
  return { store, reads: () => reads };
}

describe("engine snapshot route", () => {
  test("rejects missing, malformed, and wrong credentials before reading", async () => {
    for (const authorization of [undefined, "Basic secret", "Bearer wrong"]) {
      const fake = storeReturning({ kind: "snapshot", snapshot });
      const handler = createSnapshotHandler(fake.store, "correct-secret");
      const headers = authorization ? { authorization } : undefined;
      const response = await handler(new Request("http://local/snapshot", { headers }));
      expect(response.status).toBe(401);
      expect(fake.reads()).toBe(0);
    }
  });

  test("returns a complete authenticated snapshot with a strong ETag", async () => {
    const fake = storeReturning({ kind: "snapshot", snapshot });
    const response = await createSnapshotHandler(fake.store, "secret")(
      new Request("http://local/snapshot", {
        headers: { authorization: "Bearer secret" },
      }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("etag")).toBe('"bayou-snapshot-7"');
    expect(response.headers.get("vary")).toBe("Authorization");
    expect(await response.json()).toEqual(snapshot);
  });

  test("passes a matching ETag through and returns an empty 304", async () => {
    let expected: string | undefined;
    const store: SnapshotStore = {
      async read(value) {
        expected = value;
        return { kind: "not-modified", version: "7" };
      },
    };
    const response = await createSnapshotHandler(store, "secret")(
      new Request("http://local/snapshot", {
        headers: {
          authorization: "Bearer secret",
          "if-none-match": '"bayou-snapshot-7"',
        },
      }),
    );

    expect(expected).toBe("7");
    expect(response.status).toBe(304);
    expect(response.headers.get("etag")).toBe('"bayou-snapshot-7"');
    expect(await response.text()).toBe("");
  });
});
