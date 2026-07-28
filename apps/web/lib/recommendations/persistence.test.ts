import { describe, expect, test } from "bun:test";

import type { Database } from "../db/client";
import { transitionSuggestionUsing } from "./persistence";

function fakeDatabase(returned: Record<string, unknown>[], existing?: Record<string, unknown>) {
  let update: Record<string, unknown> | undefined;
  const database = {
    update: () => ({
      set: (value: Record<string, unknown>) => {
        update = value;
        return { where: () => ({ returning: async () => returned }) };
      },
    }),
    select: () => ({ from: () => ({ where: async () => existing ? [existing] : [] }) }),
  } as unknown as Database;
  return { database, update: () => update };
}

describe("suggestion lifecycle persistence", () => {
  test("dismisses a pending suggestion as a terminal transition", async () => {
    const row = { id: "suggestion", status: "dismissed" };
    const fake = fakeDatabase([row]);
    const result = await transitionSuggestionUsing(fake.database, "suggestion", "dismissed");
    expect(result.id).toBe(row.id);
    expect(result.status).toBe("dismissed");
    expect(fake.update()?.dismissedAt).toBeInstanceOf(Date);
  });

  test("rejects attempts to replace a terminal lifecycle", async () => {
    const fake = fakeDatabase([], { id: "suggestion", status: "dismissed" });
    await expect(transitionSuggestionUsing(fake.database, "suggestion", "accepted"))
      .rejects.toThrow("terminal status");
  });
});
