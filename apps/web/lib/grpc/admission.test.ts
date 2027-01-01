import { expect, test } from "bun:test";
import { Admission } from "./admission";

test("cancelled waiters leave a saturated pool before the active transaction ends", async () => {
  const pool = new Admission(1);
  const signal = new AbortController().signal;
  const stalled = Promise.withResolvers<void>();
  const active = pool.run(signal, () => stalled.promise);
  const cancelled = new AbortController();
  const calls: number[] = [];
  const queued = pool.run(cancelled.signal, async () => calls.push(1));
  const live = pool.run(signal, async () => calls.push(2));
  cancelled.abort(new Error("expired"));
  await expect(queued).rejects.toThrow("expired");
  expect(calls).toEqual([]);
  stalled.resolve();
  await Promise.all([active, live]);
  expect(calls).toEqual([2]);
});

test("stalled readers retain bounded reservations without holding transactions", async () => {
  const pool = new Admission(1);
  const readers = Array.from({ length: 4 }, () => pool.reserve());
  const signal = new AbortController().signal;
  for (const reader of readers) {
    expect(reader).toBeDefined();
    await pool.run(signal, async () => 1);
  }
  expect(pool.reserve()).toBeUndefined();
  readers[0]!();
  readers[0]!();
  expect(pool.reserve()).toBeDefined();
  expect(pool.reserve()).toBeUndefined();
});

test("aborted system lookup returns its RPC reservation before a blocked lookup ends", async () => {
  const calls = new Admission(1),
    system = new Admission(1);
  const active = Promise.withResolvers<void>();
  const first = system.run(new AbortController().signal, () => active.promise);
  const releases = Array.from({ length: 4 }, () => calls.reserve());
  const controller = new AbortController();
  const second = system
    .run(controller.signal, async () => {
      throw Error("unexpected transaction");
    })
    .finally(releases[3]);
  expect(calls.reserve()).toBeUndefined();
  controller.abort(new Error("cancelled lookup"));
  await expect(second).rejects.toThrow("cancelled lookup");
  expect(calls.reserve()).toBeDefined();
  active.resolve();
  await first;
});
