import { constants, type ServerHttp2Stream } from "node:http2";
import { once } from "node:events";
import type { ServerWritableStream } from "@grpc/grpc-js";
import { ResultBudget } from "../query/budget";

export function encodeResponse<T>(
  items: Iterable<T>,
  encode: (value: T) => Buffer,
  maximum?: number,
) {
  const budget = new ResultBudget(maximum);
  const messages: Buffer[] = [];
  for (const item of items) {
    const message = encode(item);
    budget.charge(message.length);
    messages.push(message);
  }
  return messages;
}

type Call = ServerWritableStream<Buffer, Buffer>;

// grpc-js does not expose a public reset API for blocked HTTP/2 writes.
export function transportOf(call: unknown) {
  return (call as { call?: { stream?: ServerHttp2Stream } }).call?.stream;
}

// The transport can cancel before grpc-js creates its writable wrapper.
export function inactiveCall(call: {
  cancelled: boolean;
  getDeadline(): number | Date;
}) {
  const stream = transportOf(call);
  return (
    call.cancelled ||
    Number(call.getDeadline()) <= Date.now() ||
    stream?.closed ||
    stream?.destroyed ||
    stream?.writableEnded
  );
}

export async function sendResponse(
  call: Call,
  messages: Iterable<Buffer> | AsyncIterable<Buffer>,
  signal: AbortSignal,
  expire: () => void,
  timeoutMs = 30000,
  progress?: { start: number; bytes: number; firstMs?: number },
  fail?: (error: unknown) => void,
) {
  // grpc-js queues trailers behind pending writes. Reset the individual
  // HTTP/2 stream on timeout so a blocked write cannot keep the RPC alive.
  const deadline = Number(call.getDeadline?.() ?? Infinity);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending = 0;
  // Count finalization as an outstanding write. Between pages the RPC
  // deadline still applies, but the transport can be completely idle.
  function beginWrite() {
    if (++pending !== 1) return;
    timer = setTimeout(
      () => {
        expire();
        transportOf(call)?.close(constants.NGHTTP2_CANCEL);
        call.destroy();
      },
      Math.max(1, Math.min(timeoutMs, deadline - Date.now())),
    );
  }
  try {
    for await (const message of messages) {
      signal.throwIfAborted();
      if (progress) progress.firstMs ??= performance.now() - progress.start;
      beginWrite();
      const writable = call.write(message, (error?: Error | null) => {
        if (--pending === 0) clearTimeout(timer);
        if (progress && !error) progress.bytes += message.length;
      });
      if (!writable) await once(call, "drain", { signal });
    }
    signal.throwIfAborted();
    const finished = once(call, "finish", { signal });
    beginWrite();
    call.end();
    await finished;
  } catch (error) {
    if (!fail || signal.aborted) throw error;
    // grpc-js queues error trailers behind earlier writes. Keep the
    // transport timer armed until those writes finish or the stream resets.
    beginWrite();
    fail(error);
    if (!call.writableFinished && !signal.aborted)
      await once(call, "finish", { signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function* catalogPages<T>(
  fetchPage: (after: T | undefined, size: number) => Promise<T[]>,
  size = 128,
) {
  let after: T | undefined;
  for (;;) {
    const rows = await fetchPage(after, size);
    for (const row of rows) {
      after = row;
      yield row;
    }
    if (rows.length < size) return;
  }
}

export function versionPages<T extends { version: number }>(
  fetchPage: (after: number, size: number) => Promise<T[]>,
  size = 128,
) {
  return catalogPages<T>(async (after, size) => {
    let cursor = after?.version ?? 0;
    const rows = await fetchPage(cursor, size);
    for (const row of rows) {
      if (row.version <= cursor) throw new Error("Invalid version order");
      cursor = row.version;
    }
    return rows;
  }, size);
}

export class ExecutionTimer {
  private elapsed = 0;
  private active?: number;
  get milliseconds() {
    return (
      this.elapsed + (this.active === undefined ? 0 : this.now() - this.active)
    );
  }
  constructor(private now = () => performance.now()) {}
  async measure<T>(work: () => Promise<T>) {
    const start = (this.active = this.now());
    try {
      return await work();
    } finally {
      this.elapsed += this.now() - start;
      this.active = undefined;
    }
  }
}
