import { expect, test } from "bun:test";
import { Writable } from "node:stream";
import { encodeResponse, sendResponse } from "./response";
import { checkResult } from "../query/budget";
import { ResourceLimitError } from "../errors/application-error";
import { Admission } from "./admission";

test("protobuf payloads share one budget before transmission", () => {
  const messages = [Buffer.alloc(2), Buffer.alloc(3)];
  expect(encodeResponse(messages, (x) => x, 5)).toEqual(messages);
  expect(() => encodeResponse(messages, (x) => x, 4)).toThrow(
    ResourceLimitError,
  );
});

test("incremental JSON limits include envelope, separators and multi-byte labels", () => {
  for (const key of ["frames", "series"]) {
    const body = { name: "☀", [key]: [{ name: "x" }, { name: "ø" }] };
    const size = Buffer.byteLength(JSON.stringify(body));
    checkResult(body, size);
    expect(() => checkResult(body, size - 1)).toThrow(ResourceLimitError);
  }
});

for (const highWaterMark of [1, 16])
  test(
    "stalled response expires and returns capacity at high water mark " +
      highWaterMark,
    async () => {
      const pool = new Admission(1);
      const held = Array.from({ length: 4 }, () => pool.reserve());
      const controller = new AbortController();
      const call = new Writable({
        objectMode: true,
        highWaterMark,
        write() {},
      });
      const sending = sendResponse(
        call as unknown as Parameters<typeof sendResponse>[0],
        [Buffer.from("x")],
        controller.signal,
        () => controller.abort(new Error("expired")),
        10,
      );
      expect(pool.reserve()).toBeUndefined();
      await expect(sending.finally(held[0])).rejects.toThrow();
      expect(call.destroyed).toBe(true);
      expect(pool.reserve()).toBeDefined();
    },
  );

test("response metrics record completed writes and omit first-write time on empty streams", async () => {
  for (const empty of [true, false]) {
    const progress = {
      start: performance.now(),
      bytes: 0,
      firstMs: undefined as number | undefined,
    };
    const controller = new AbortController();
    const call = new Writable({
      objectMode: true,
      write(data, _, done) {
        if (data.length === 2) done();
      },
    });
    const sending = sendResponse(
      call as unknown as Parameters<typeof sendResponse>[0],
      empty ? [] : [Buffer.alloc(2), Buffer.alloc(5)],
      controller.signal,
      () => controller.abort(),
      20,
      progress,
    );
    if (empty) await sending;
    else await expect(sending).rejects.toThrow();
    expect(progress.bytes).toBe(empty ? 0 : 2);
    expect(progress.firstMs === undefined).toBe(empty);
  }
});

import { versionPages } from "./response";
test("history advances only when a full page has drained", async () => {
  const history = [1, 2, 4, 6].map((version) => ({ version }));
  const calls: number[] = [];
  const stream = versionPages(async (after, size) => {
    calls.push(after);
    return history.filter((row) => row.version > after).slice(0, size);
  }, 2);
  const first = await stream.next();
  expect(calls).toEqual([0]);
  expect([first.value, ...(await Array.fromAsync(stream))]).toEqual(history);
  expect(calls).toEqual([0, 2, 6]);
});

import { ExecutionTimer } from "./response";
test("execution timing includes every history lookup but excludes time between reads", async () => {
  let now = 0;
  const timer = new ExecutionTimer(() => now);
  const versions = versionPages(
    (after) =>
      timer.measure(async () => {
        now += 12;
        return after === 0 ? [{ version: 1 }] : [];
      }),
    1,
  );
  await versions.next();
  expect(timer.milliseconds).toBe(12);
  now += 500;
  await versions.next();
  expect(timer.milliseconds).toBe(24);
});

test("cancellation snapshots include unsettled database time", async () => {
  let now = 0;
  const timer = new ExecutionTimer(() => now);
  const pending = Promise.withResolvers<void>();
  const active = timer.measure(() => pending.promise);
  now = 1500;
  expect(timer.milliseconds).toBe(1500);
  pending.resolve();
  await active;
  now = 2000;
  expect(timer.milliseconds).toBe(1500);
});

import { catalogPages } from "./response";
test("namespace pages wait for the reader before loading the next batch", async () => {
  const names = [
    { id: "z", isDefault: true },
    { id: "a", isDefault: false },
    { id: "b", isDefault: false },
  ];
  let calls = 0;
  const pages = catalogPages<(typeof names)[number]>(async (after, size) => {
    calls++;
    const i = after ? names.indexOf(after) + 1 : 0;
    return names.slice(i, i + size);
  }, 1);
  expect((await pages.next()).value).toEqual(names[0]);
  await Promise.resolve();
  expect(calls).toBe(1);
  expect(await Array.fromAsync(pages)).toEqual(names.slice(1));
  expect(calls).toBe(4);
});

test("slow catalog fetches do not spend the response drain timeout", async () => {
  const controller = new AbortController();
  const writes: string[] = [];
  const call = new Writable({
    write(data, _, done) {
      writes.push(data.toString());
      done();
    },
  });
  async function* pages() {
    for (const name of ["first", "second"]) {
      await Bun.sleep(25);
      yield Buffer.from(name);
    }
  }
  await sendResponse(
    call as unknown as Parameters<typeof sendResponse>[0],
    pages(),
    controller.signal,
    () => controller.abort(),
    10,
  );
  expect(writes).toEqual(["first", "second"]);
});
