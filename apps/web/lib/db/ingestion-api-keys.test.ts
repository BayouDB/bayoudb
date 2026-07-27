import { describe, expect, test } from "bun:test";

import type { Database, DatabaseTransaction } from "./client";
import {
  addIngestionApiKeyUsing,
  hashIngestionApiKey,
  INGESTION_API_KEY_RANDOM_BYTES,
  revokeIngestionApiKeyUsing,
} from "./ingestion-api-keys";
import { ingestionApiKeys } from "./schema";

type CapturedValues = { name: string; keyPrefix: string; sha256: string };

function fakeDatabase(trace: string[], captured: CapturedValues[]): Database {
  const tx = {
    insert: () => ({
      values: (values: CapturedValues) => {
        trace.push("key-insert");
        captured.push(values);
        return {
          returning: async () => [{ id: "11111111-1111-1111-1111-111111111111", name: values.name }],
        };
      },
    }),
    update: (table: unknown) => {
      if (table === ingestionApiKeys) {
        return {
          set: () => ({
            where: () => ({
              returning: async () => {
                trace.push("key-revoke");
                return [{
                  id: "11111111-1111-1111-1111-111111111111",
                  revokedAt: new Date("2026-01-01T00:00:00Z"),
                }];
              },
            }),
          }),
        };
      }
      return {
        set: () => ({
          where: () => ({
            returning: async () => {
              trace.push("version-bump");
              return [{ snapshotVersion: BigInt(4) }];
            },
          }),
        }),
      };
    },
  } as unknown as DatabaseTransaction;

  return {
    transaction: async (callback: (tx: DatabaseTransaction) => Promise<unknown>) => {
      trace.push("begin");
      const result = await callback(tx);
      trace.push("commit");
      return result;
    },
  } as unknown as Database;
}

describe("ingestion API keys", () => {
  test("creates a 256-bit key, persists only its digest, and bumps afterward", async () => {
    const trace: string[] = [];
    const captured: CapturedValues[] = [];
    const random = (size: number) => {
      expect(size).toBe(INGESTION_API_KEY_RANDOM_BYTES);
      return new Uint8Array(size).fill(7);
    };

    const result = await addIngestionApiKeyUsing(
      fakeDatabase(trace, captured),
      " producer ",
      random,
    );

    expect(result.snapshotVersion).toBe("4");
    expect(result.value.apiKey).toStartWith("byu_");
    expect(result.value.apiKey.length).toBe(47);
    expect(captured).toHaveLength(1);
    expect(captured[0].name).toBe("producer");
    expect(captured[0].sha256).toBe(hashIngestionApiKey(result.value.apiKey));
    expect(captured[0].sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(captured[0])).not.toContain(result.value.apiKey);
    expect(trace).toEqual(["begin", "key-insert", "version-bump", "commit"]);
  });

  test("revokes and bumps in the same transaction", async () => {
    const trace: string[] = [];
    const result = await revokeIngestionApiKeyUsing(
      fakeDatabase(trace, []),
      "11111111-1111-1111-1111-111111111111",
    );

    expect(result.value.id).toBe("11111111-1111-1111-1111-111111111111");
    expect(result.snapshotVersion).toBe("4");
    expect(trace).toEqual(["begin", "key-revoke", "version-bump", "commit"]);
  });
});
