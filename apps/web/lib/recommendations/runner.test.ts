import { describe, expect, test } from "bun:test";

import { recommendationFailureDisposition, runFiniteRecommendationSlotsUsing } from "./runner";

describe("recommendation worker slots", () => {
  test("runs exactly two durable jobs concurrently and releases failed slots", async () => {
    const releases: Array<() => void> = [];
    const entered: number[] = [];
    const finished: number[] = [];
    let next = 0;
    let active = 0;
    let maximumActive = 0;

    const runOne = async () => {
      const job = next++;
      if (job >= 4) return false;
      entered.push(job);
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      try {
        await new Promise<void>((resolve, reject) => releases[job] = job === 1 ? () => reject(new Error("provider failed")) : resolve);
      } catch {
        // Production runOneRecommendationJobUsing persists failure before the slot returns.
      } finally {
        active -= 1;
        finished.push(job);
      }
      return true;
    };

    const running = runFiniteRecommendationSlotsUsing(runOne, "test-worker");
    await Bun.sleep(0);
    expect(entered).toEqual([0, 1]);
    expect(maximumActive).toBe(2);

    releases[0]!();
    await Bun.sleep(0);
    expect(entered).toEqual([0, 1, 2]);

    releases[1]!(); // A provider failure must release this slot.
    await Bun.sleep(0);
    expect(entered).toEqual([0, 1, 2, 3]);
    releases[2]!();
    releases[3]!();
    await running;

    expect(maximumActive).toBe(2);
    expect(finished.toSorted()).toEqual([0, 1, 2, 3]);
  });
});

describe("recommendation durable retry classes", () => {
  test.each([
    ["recommendation_provider_timeout", false, true],
    ["recommendation_provider_rate_limited", false, true],
    ["recommendation_provider_unavailable", false, true],
  ])("allows only one durable provider retry for %s", (kind, firstTerminal, secondTerminal) => {
    expect(recommendationFailureDisposition(new Error(kind), 1, 4).terminal).toBe(firstTerminal);
    expect(recommendationFailureDisposition(new Error(kind), 2, 4).terminal).toBe(secondTerminal);
  });

  test.each([
    "recommendation_provider_failure",
    "recommendation_provider_unconfigured",
    "recommendation_budget_exhausted",
    "recommendation_job_lease_lost",
  ])("fails %s terminally without queue churn", (kind) => {
    expect(recommendationFailureDisposition(new Error(kind), 1, 4)).toEqual({ errorKind: kind, terminal: true });
  });

  test("retains the bounded queue policy for non-provider worker failures", () => {
    expect(recommendationFailureDisposition(new Error("provider_or_worker_failure"), 3, 4).terminal).toBeFalse();
    expect(recommendationFailureDisposition(new Error("provider_or_worker_failure"), 4, 4).terminal).toBeTrue();
  });
});
