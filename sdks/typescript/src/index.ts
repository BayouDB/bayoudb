import * as grpc from "@grpc/grpc-js";
import { loadSync } from "@grpc/proto-loader";
import { join } from "node:path";

const comma = Buffer.from(",");
const maxTimerMs = 2 ** 31 - 1;
function invalidTimer(ms: number | undefined) {
  return (
    ms !== undefined && (!Number.isSafeInteger(ms) || ms < 0 || ms > maxTimerMs)
  );
}
const limit = 16 << 20;
const defaults = {
  maxEvents: 1000,
  maxBytes: 1 << 20,
  lingerMs: 5,
  concurrency: 4,
  queueEvents: 20000,
  queueBytes: 32 << 20,
};
export type BatchOptions = Partial<typeof defaults>;
export interface ClientOptions {
  endpoint: string;
  apiKey: string;
  batching?: BatchOptions;
  ack?: "committed" | "buffered";
  timeoutMs?: number;
  tls?: boolean;
  caCertificates?: Buffer;
  compression?: boolean;
}

export interface Group {
  readonly group: string;
  readonly partition: string;
  readonly eventIndices: readonly number[];
  readonly committed: boolean;
  readonly buffered: boolean;
  readonly retryable?: boolean;
  readonly errorKind?: string;
}
export interface UnwritableRow {
  eventIndex: number;
  code: string;
  message: string;
}
interface Report {
  accepted: number;
  rejected: { index: number; code: string }[];
  groups: Group[];
  unwritableRows: UnwritableRow[];
  retry?: { eventIndices: number[]; note: string };
}
export interface Receipt {
  status:
    | "committed"
    | "buffered"
    | "nothing_to_write"
    | "failed"
    | "partial"
    | "rejected"
    | "unknown";
  index: number;
  code?: string;
  groups: Group[];
  unwritableRows: UnwritableRow[];
  retryNote?: string;
}
export class QueueFull extends Error {}
export class DeliveryError extends Error {
  constructor(
    public readonly count: number,
    public readonly first: Receipt,
  ) {
    super(
      `${count} unsuccessful events, first outcome ${first.status} (${first.code})`,
    );
  }
}
type Producer = grpc.Client & {
  publish(
    payload: { json: Buffer; ack: number },
    metadata: grpc.Metadata,
    opts: grpc.CallOptions,
    callback: (err: grpc.ServiceError | null, response: Report) => void,
  ): grpc.ClientUnaryCall;
};
const definition = loadSync(join(__dirname, "ingest.proto"), {
  defaults: true,
});
const service = grpc.loadPackageDefinition(definition) as unknown as {
  bayou: {
    ingest: {
      v1: {
        IngestService: new (
          endpoint: string,
          credentials: grpc.ChannelCredentials,
          options: grpc.ChannelOptions,
        ) => Producer;
      };
    };
  };
};
const Producer = service.bayou.ingest.v1.IngestService;

function receipts(count: number, report: Report): Receipt[] {
  if (report.accepted + report.rejected.length !== count)
    throw new Error("invalid report");
  const results = Array.from({ length: count }, (_, index): Receipt => ({
    index,
    status: "nothing_to_write",
    groups: [],
    unwritableRows: [],
  }));
  for (const group of report.groups) {
    Object.freeze(group.eventIndices);
    Object.freeze(group);
    for (const i of group.eventIndices) results[i].groups.push(group);
  }
  for (const row of report.unwritableRows)
    results[row.eventIndex].unwritableRows.push(row);
  for (const result of results) {
    const successful = result.groups.filter((g) => g.committed || g.buffered);
    if (
      result.unwritableRows.length ||
      successful.length < result.groups.length
    )
      result.status = successful.length ? "partial" : "failed";
    else if (successful.length)
      result.status = successful[0].committed ? "committed" : "buffered";
  }
  for (const { index, code } of report.rejected)
    Object.assign(results[index], { status: "rejected", code });
  if (report.retry)
    for (const i of report.retry.eventIndices)
      results[i].retryNote = report.retry.note;
  return results;
}

interface FailureWindow {
  through: number;
  count: number;
  first?: Receipt;
}
interface Entry {
  index: number;
  sequence: number;
  data: Buffer;
  resolve: (result: Receipt) => void;
}

function encode(event: object) {
  if (!event || typeof event !== "object" || Array.isArray(event))
    throw new TypeError("expected a JSON object");
  const json = JSON.stringify(event, (_, value) => {
    if (typeof value === "number" && !Number.isFinite(value))
      throw new TypeError("non-finite number");
    return value;
  });
  if (!json?.startsWith("{")) throw new TypeError("expected a JSON object");
  const data = Buffer.from(json);
  if (data.length > limit) throw new RangeError("body_too_large");
  return data;
}

export class BayouClient {
  private readonly client: Producer;
  private readonly options: typeof defaults;
  private readonly metadata = new grpc.Metadata();
  private readonly timeout: number;
  private readonly ack: number;
  private readonly pending = new Set<Entry>();
  private readonly ready: Entry[][] = [];
  private batch: Entry[] = [];
  private size = 0;
  private bytes = 2;
  private readonly calls = new Set<grpc.ClientUnaryCall>();
  private deadline = 0;
  private timer?: NodeJS.Timeout;
  private closed = false;
  private closing?: Promise<void>;
  private sequence = 0;
  private readonly barriers: (FailureWindow & { complete: () => void })[] = [];
  private current: FailureWindow = { through: Infinity, count: 0 };
  private readonly waiters = new Set<() => void>();

  constructor(config: ClientOptions) {
    const opts = (this.options = { ...defaults, ...config.batching });
    for (const [name, value] of Object.entries(opts))
      if (!Number.isSafeInteger(value) || value < (name === "lingerMs" ? 0 : 1))
        throw new RangeError(name);
    if (invalidTimer(opts.lingerMs)) throw new RangeError("lingerMs");
    if (opts.maxEvents > 10000 || opts.maxBytes > limit)
      throw new RangeError("batch exceeds BayouDB limits");
    this.timeout = config.timeoutMs ?? 30000;
    if (invalidTimer(this.timeout) || this.timeout === 0)
      throw new RangeError("timeoutMs");
    if (!config.apiKey || !config.endpoint)
      throw new Error("endpoint and apiKey are required");
    if (
      config.ack !== undefined &&
      !["committed", "buffered"].includes(config.ack)
    )
      throw new Error("invalid ack");
    this.ack = config.ack === "buffered" ? 2 : 1;
    // grpc-js includes illegal metadata values verbatim in its error.
    if (typeof config.apiKey !== "string" || /[^ -~]/.test(config.apiKey))
      throw new Error("invalid apiKey");
    this.metadata.set("authorization", "Bearer " + config.apiKey);
    this.client = new Producer(
      config.endpoint,
      config.tls === false
        ? grpc.credentials.createInsecure()
        : grpc.credentials.createSsl(config.caCertificates),
      {
        "grpc.enable_retries": 0,
        "grpc.max_receive_message_length": 64 << 20,
        "grpc.default_compression_algorithm": config.compression
          ? grpc.compressionAlgorithms.gzip
          : grpc.compressionAlgorithms.identity,
      },
    );
  }

  publish(event: object): Promise<Receipt> {
    return this.enqueue(encode(event));
  }
  publishMany(events: Iterable<object>): Promise<Receipt[]> {
    const encoded: Buffer[] = [];
    let bytes = 0;
    for (const event of events) {
      const data = encode(event);
      bytes += data.length;
      if (
        bytes + this.size > this.options.queueBytes ||
        encoded.length + this.pending.size >= this.options.queueEvents
      )
        throw new QueueFull("queue full");
      encoded.push(data);
    }
    if (this.closed) throw new Error("closed");
    // The iterator can reenter publish even after yielding its final item.
    if (
      bytes + this.size > this.options.queueBytes ||
      encoded.length + this.pending.size > this.options.queueEvents
    )
      throw new QueueFull("queue full");
    return Promise.all(encoded.map((data) => this.enqueue(data)));
  }
  async publishWait(event: object): Promise<Receipt> {
    const data = encode(event);
    if (data.length > this.options.queueBytes)
      throw new QueueFull("event exceeds queue capacity");
    while (!this.closed && this.full(data))
      await new Promise<void>((resolve) => this.waiters.add(resolve));
    return this.enqueue(data);
  }
  private full(data: Buffer) {
    return (
      this.pending.size >= this.options.queueEvents ||
      this.size + data.length > this.options.queueBytes
    );
  }
  private enqueue(data: Buffer) {
    if (this.closed) throw new Error("closed");
    if (this.full(data)) throw new QueueFull("queue full");
    const opts = this.options;
    if (this.batch.length && performance.now() >= this.deadline) this.seal();
    if (this.bytes + data.length + Number(!!this.batch.length) > opts.maxBytes)
      this.seal();
    if (!this.batch.length) {
      this.deadline = performance.now() + opts.lingerMs;
      this.timer = setTimeout(() => this.seal(), opts.lingerMs);
    }
    let resolve!: (receipt: Receipt) => void;
    const promise = new Promise<Receipt>((r) => {
      resolve = r;
    });
    const entry = {
      data,
      resolve,
      index: this.batch.length,
      sequence: ++this.sequence,
    };
    this.pending.add(entry);
    this.size += data.length;
    this.bytes += data.length + Number(!!this.batch.length);
    this.batch.push(entry);
    if (this.batch.length >= opts.maxEvents || this.bytes >= opts.maxBytes)
      this.seal();
    return promise;
  }

  private seal() {
    if (!this.batch.length) return;
    clearTimeout(this.timer);
    this.ready.push(this.batch);
    this.batch = [];
    this.bytes = 2;
    this.pump();
  }
  private closeDeadline?: number;
  private shutdownExpired() {
    return (
      this.closeDeadline !== undefined &&
      performance.now() >= this.closeDeadline
    );
  }
  private pump() {
    if (this.shutdownExpired()) return;
    while (this.ready.length && this.calls.size < this.options.concurrency) {
      const batch = this.ready.shift()!;

      const json =
        batch.length === 1
          ? batch[0].data
          : Buffer.concat([
              Buffer.from("["),
              ...batch.flatMap((e, i) => (i ? [comma, e.data] : [e.data])),
              Buffer.from("]"),
            ]);
      if (this.shutdownExpired()) return;
      const call = this.client.publish(
        { json, ack: this.ack },
        this.metadata,
        { deadline: Date.now() + this.timeout },
        (err, report) => {
          if (this.shutdownExpired()) return;
          let results: Receipt[] | undefined;
          if (!err) {
            try {
              results = receipts(batch.length, report);
            } catch {
              /* malformed response leaves delivery uncertain */
            }
          }
          const rejected =
            (err &&
              [
                grpc.status.INVALID_ARGUMENT,
                grpc.status.UNAUTHENTICATED,
              ].includes(err.code)) ||
            (err?.code === grpc.status.RESOURCE_EXHAUSTED &&
              [
                "body_too_large",
                "batch_too_large",
                "archive_limit_exceeded",
                "extracted_rows_limit_exceeded",
                "extracted_rows_bytes_limit_exceeded",
              ].includes(err.details));
          for (let index = 0; index < batch.length; index++) {
            if (this.shutdownExpired()) return;
            this.finish(
              batch[index],
              results?.[index] ?? {
                index,
                status: rejected ? "rejected" : "unknown",
                code: err?.details ?? "invalid_report",
                groups: [],
                unwritableRows: [],
              },
            );
          }
          this.finishBatch();
          this.calls.delete(call);
          this.pump();
        },
      );
      this.calls.add(call);
    }
  }
  private wake() {
    for (const resolve of this.waiters) resolve();
    this.waiters.clear();
  }
  private finish(entry: Entry, result: Receipt) {
    if (!this.pending.delete(entry)) return;
    this.size -= entry.data.length;
    if (
      !["committed", "buffered", "nothing_to_write"].includes(result.status)
    ) {
      const window =
        this.barriers.find((b) => entry.sequence <= b.through) ?? this.current;
      window.count++;
      // Only groups are shared and frozen. Preserve the original failure even
      // when a caller changes its receipt before flushing.
      window.first ??= {
        ...result,
        groups: [...result.groups],
        unwritableRows: result.unwritableRows.map((row) => ({ ...row })),
      };
    }
    entry.resolve(result);
  }

  private finishBatch() {
    // A flush seals its batch, so no barrier can split an RPC.
    this.wake();
    // Set iteration follows admission order, even if RPCs finish out of order.
    if (this.barriers.length) {
      const oldest = this.pending.values().next().value?.sequence ?? Infinity;
      while (this.barriers.length && this.barriers[0].through < oldest)
        this.barriers[0].complete();
    }
  }
  flush(timeoutMs?: number): Promise<void> {
    if (invalidTimer(timeoutMs))
      return Promise.reject(new RangeError("timeoutMs"));
    return this.drain(
      timeoutMs === undefined ? undefined : performance.now() + timeoutMs,
    );
  }

  private drain(deadline?: number, shutdown = false): Promise<void> {
    this.seal();
    const window = this.current;
    this.current = { through: Infinity, count: 0 };
    return new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const pending = this.pending.size > 0;
      const expire = () => {
        if (shutdown) this.closeDeadline = -Infinity;
        // Late results and any failures already observed belong to the next flush.
        const i = this.barriers.indexOf(barrier);
        this.barriers.splice(i, 1);
        const next = this.barriers[i] ?? this.current;
        next.count += barrier.count;
        next.first = barrier.first ?? next.first;
        reject(new Error(shutdown ? "close timeout" : "flush timeout"));
      };
      const barrier = {
        ...window,
        through: this.sequence,
        complete: () => {
          clearTimeout(timer);
          if (pending) {
            if (deadline !== undefined && performance.now() >= deadline)
              return expire();
            this.barriers.shift();
          }
          if (barrier.first)
            reject(new DeliveryError(barrier.count, barrier.first));
          else resolve();
        },
      };
      if (!pending) return barrier.complete();
      this.barriers.push(barrier);
      if (deadline !== undefined) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) expire();
        else timer = setTimeout(expire, Math.ceil(remaining));
      }
    });
  }

  private readonly closeWaiters = new Set<(result: Promise<void>) => void>();
  private closeFinished = false;

  close(timeoutMs?: number): Promise<void> {
    if (invalidTimer(timeoutMs))
      return Promise.reject(new RangeError("timeoutMs"));
    if (!this.closing) {
      const deadline =
        timeoutMs === undefined ? undefined : performance.now() + timeoutMs;
      this.closeDeadline = deadline;
      this.closed = true;
      this.wake();
      this.closing = this.drain(deadline, true).finally(() => {
        this.closeFinished = true;
        this.ready.length = 0;
        if (this.pending.size)
          setImmediate(() => {
            for (const entry of this.pending)
              this.finish(entry, {
                index: entry.index,
                status: "unknown",
                code: "shutdown",
                groups: [],
                unwritableRows: [],
              });
            this.finishBatch();
          });
        for (const call of this.calls) call.cancel();
        this.calls.clear();
        this.client.close();
        for (const done of this.closeWaiters) done(this.closing!);
        this.closeWaiters.clear();
      });
      return this.closing;
    }
    if (this.closeFinished || timeoutMs === undefined || !this.pending.size)
      return this.closing;
    if (timeoutMs === 0) return Promise.reject(new Error("close timeout"));
    return new Promise<void>((resolve, reject) => {
      const deadline = performance.now() + timeoutMs;
      const done = (result: Promise<void>) => {
        clearTimeout(timer);
        if (performance.now() >= deadline) reject(new Error("close timeout"));
        else resolve(result);
      };
      const timer = setTimeout(() => {
        this.closeWaiters.delete(done);
        reject(new Error("close timeout"));
      }, timeoutMs);
      this.closeWaiters.add(done);
    });
  }
}
