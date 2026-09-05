import { describe, expect, test } from "bun:test";

import {
  beginAuthoringEvidence,
  failAuthoringEvidence,
  isAuthoringEvidenceStale,
  scheduleAuthoringValidation,
  validAuthoringEvidence,
  type AuthoringEvidence,
} from "./authoring-evidence";

describe("authoring evidence", () => {
  test("replacement work keeps the last valid result and marks it stale", () => {
    const valid: AuthoringEvidence<number> = { kind: "valid", fingerprint: "draft-a", value: 42 };
    const pending = beginAuthoringEvidence(valid, "draft-b");

    expect(validAuthoringEvidence(pending)).toEqual({ fingerprint: "draft-a", value: 42 });
    expect(isAuthoringEvidenceStale(pending, "draft-b")).toBeTrue();
  });

  test("a replacement failure preserves the previous result", () => {
    const valid: AuthoringEvidence<string> = { kind: "valid", fingerprint: "draft-a", value: "row" };
    const failed = failAuthoringEvidence(beginAuthoringEvidence(valid, "draft-b"), "draft-b", "offline");

    expect(failed).toEqual({
      kind: "error",
      fingerprint: "draft-b",
      message: "offline",
      previous: { fingerprint: "draft-a", value: "row" },
    });
  });

  test("validation waits exactly 200ms and cancellation rejects superseded work", () => {
    let now = 0;
    let nextId = 0;
    const tasks = new Map<number, { at: number; callback: () => void }>();
    const scheduler = {
      set(callback: () => void, delay: number) {
        const id = ++nextId;
        tasks.set(id, { at: now + delay, callback });
        return id;
      },
      clear(handle: unknown) {
        tasks.delete(Number(handle));
      },
    };
    const advanceTo = (target: number) => {
      now = target;
      for (const [id, task] of [...tasks]) {
        if (task.at <= now) {
          tasks.delete(id);
          task.callback();
        }
      }
    };
    const calls: string[] = [];
    const cancelOld = scheduleAuthoringValidation(() => calls.push("old"), scheduler);
    advanceTo(199);
    expect(calls).toEqual([]);
    cancelOld();
    scheduleAuthoringValidation(() => calls.push("current"), scheduler);
    advanceTo(399);
    expect(calls).toEqual(["current"]);
  });
});
