const { test } = require("node:test");
const assert = require("node:assert/strict");
const { IngestClient, QueueFull, DeliveryError } = require("../dist");
const fixture = require("../../conformance.json");
const config = {
  endpoint: process.env.BAYOU_TEST_ENDPOINT,
  apiKey: process.env.BAYOU_TEST_KEY,
  tls: false,
};
const live = config.endpoint ? test : test.skip;

test("reject invalid options", () => {
  assert.throws(
    () => new IngestClient({ ...config, batching: { maxEvents: 10001 } }),
    RangeError,
  );
});
test("unavailable transport settles receipts and reports failures", async () => {
  const client = new IngestClient({
    endpoint: "127.0.0.1:1",
    apiKey: "byu_test",
    tls: false,
  });
  const receipt = client.publish({});
  await assert.rejects(client.close(), DeliveryError);
  assert.equal((await receipt).status, "unknown");
});

live("indexed outcomes across batches", async () => {
  const client = new IngestClient({
    ...config,
    batching: { maxEvents: 3, lingerMs: 1000 },
    compression: true,
  });
  try {
    const pending = client.publishMany(fixture.events);
    await assert.rejects(
      client.flush(),
      (e) => e instanceof DeliveryError && e.count === 1,
    );
    const results = await pending;
    assert.deepEqual(
      results.map((r) => r.status),
      fixture.statuses,
    );
    assert.deepEqual(
      results.map((r) => r.index),
      fixture.indices,
    );
    assert.equal(results[2].code, "numeric_out_of_range");
  } finally {
    await client.close();
  }
  assert.throws(() => client.publish({}), /closed/);
});

live("capacity waiting, serialization and linger", async () => {
  const client = new IngestClient({
    ...config,
    ack: "buffered",
    batching: { queueEvents: 1 },
  });
  try {
    const event = { value: 1 };
    const receipt = client.publish(event);
    delete event.value;
    assert.throws(() => client.publish({}), QueueFull);
    const other = await client.publishWait(event);
    assert.equal((await receipt).status, "buffered");
    assert.equal(other.status, "nothing_to_write");
    assert.throws(() => client.publish({ v: NaN }), TypeError);
  } finally {
    await client.close();
  }
});
live("byte limits and close", async () => {
  const client = new IngestClient({
    ...config,
    batching: { maxBytes: 6, lingerMs: 1000 },
  });
  const receipts = client.publishMany([{}, {}, { value: 2 }]);
  await client.close();
  assert.deepEqual(
    (await receipts).map((r) => r.index),
    [0, 0, 0],
  );
});

test("out of order batches preserve partial reports and enforce capacity", async (t) => {
  const client = new IngestClient({
    endpoint: "localhost:1",
    apiKey: "key",
    tls: false,
    batching: { maxEvents: 2, queueEvents: 4, lingerMs: 10 },
  });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const calls = [];
  t.mock.method(
    client.client,
    "publish",
    (request, metadata, options, callback) =>
      calls.push({ body: JSON.parse(request.json), callback }),
  );
  assert.throws(() => client.publishMany([{}, {}, {}, {}, {}]), QueueFull);
  const pending = client.publishMany([{ id: 0 }, { id: 1 }]);
  const third = client.publish({ id: 2 });
  now = 11;
  const fourth = client.publish({ id: 3 });
  const flush = client.flush();
  assert.deepEqual(
    calls.map((c) => c.body),
    [[{ id: 0 }, { id: 1 }], { id: 2 }, { id: 3 }],
  );
  const success = { accepted: 1, groups: [], rejected: [], unwritableRows: [] };
  calls[2].callback(null, success);
  calls[1].callback(null, success);
  assert.equal((await third).index, 0);
  assert.equal((await fourth).index, 0);
  calls[0].callback(null, {
    ...success,
    accepted: 2,
    groups: [
      { eventIndices: [0], committed: true },
      { eventIndices: [0, 1], retryable: true },
    ],
    retry: { eventIndices: [0], note: "duplicates possible" },
  });
  const [a, b] = await pending;
  assert.equal(a.status, "partial");
  assert.equal(a.retryNote, "duplicates possible");
  assert.equal(b.status, "failed");
  await assert.rejects(
    flush,
    (e) => e instanceof DeliveryError && e.count === 2,
  );
  await client.close();
});

function stalled(t, batching = {}) {
  const client = new IngestClient({
    endpoint: "localhost:1",
    apiKey: "key",
    tls: false,
    batching: { maxEvents: 1, ...batching },
  });
  const calls = [];
  t.mock.method(
    client.client,
    "publish",
    (request, metadata, options, callback) => {
      const call = {
        body: JSON.parse(request.json),
        callback,
        cancel: t.mock.fn(),
      };
      calls.push(call);
      return call;
    },
  );
  return { client, calls };
}
const accepted = { accepted: 1, groups: [], rejected: [], unwritableRows: [] };
test("bulk rechecks capacity after generator completion", async (t) => {
  const { client, calls } = stalled(t, { queueEvents: 2 });
  function* events() {
    yield { id: 0 };
    yield { id: 1 };
    client.publish({ id: 2 });
  }
  assert.throws(() => client.publishMany(events()), QueueFull);
  assert.deepEqual(
    calls.map((c) => c.body),
    [{ id: 2 }],
  );
  calls[0].callback(null, accepted);
  await client.close();
});
test("flush excludes later failures", async (t) => {
  const { client, calls } = stalled(t);
  client.publish({});
  const barrier = client.flush();
  client.publish({});
  calls[1].callback(new Error("lost"));
  calls[0].callback(null, accepted);
  await barrier;
  await assert.rejects(client.flush(), DeliveryError);
  await client.close();
});
test("close deadline cancels active calls and settles queued receipts", async (t) => {
  const { client, calls } = stalled(t, { concurrency: 1 });
  const receipts = client.publishMany([{}, {}]);
  await assert.rejects(client.close(1), /timeout/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cancel.mock.callCount(), 1);
  assert.deepEqual(
    (await receipts).map((r) => r.status),
    ["unknown", "unknown"],
  );
});

test("a second close bounds only its own wait", async (t) => {
  const { client, calls } = stalled(t);
  const pending = client.publish({});
  const closing = client.close();
  const second = client.close(1);
  setTimeout(() => calls[0].callback(null, accepted), 40);
  await assert.rejects(second, /timeout/);
  await closing;
  assert.equal((await pending).status, "nothing_to_write");
  assert.equal(calls[0].cancel.mock.callCount(), 0);
});
test("flush timeout removes waiters without attaching receipt handlers", async (t) => {
  const { client, calls } = stalled(t);
  const pending = client.publish({});
  const then = t.mock.method(pending, "then");
  for (let i = 0; i < 3; i++) await assert.rejects(client.flush(1), /timeout/);
  assert.equal(then.mock.callCount(), 0);
  assert.equal(client.barriers.length, 0);
  calls[0].callback(null, accepted);
  await client.close();
});
live("invalid key is a definitive rejection", async () => {
  const client = new IngestClient({ ...config, apiKey: "byu_invalid" });
  const receipt = await client.publish({});
  assert.equal(receipt.status, "rejected");
  assert.equal(receipt.code, "invalid_api_key");
  await assert.rejects(client.flush(), DeliveryError);
  await client.close();
});
test("resource limits distinguish known rejection from ambiguous errors", async (t) => {
  const { client, calls } = stalled(t);
  const receipts = client.publishMany([{}, {}]);
  const { status } = require("@grpc/grpc-js");
  calls[0].callback({
    code: status.RESOURCE_EXHAUSTED,
    details: "body_too_large",
  });
  calls[1].callback({
    code: status.RESOURCE_EXHAUSTED,
    details: "transport capacity",
  });
  assert.deepEqual(
    (await receipts).map((r) => r.status),
    ["rejected", "unknown"],
  );
  await assert.rejects(
    client.flush(),
    (e) => e instanceof DeliveryError && e.count === 2,
  );
  await client.close();
});

live("TLS requires the private test CA", async () => {
  const base = {
    endpoint: process.env.BAYOU_TEST_TLS,
    apiKey: config.apiKey,
    timeoutMs: 2000,
  };
  const caCertificates = require("node:fs").readFileSync(
    process.env.BAYOU_TEST_CA,
  );
  const trusted = new IngestClient({ ...base, caCertificates });
  try {
    assert.equal((await trusted.publish({ value: 5 })).status, "committed");
  } finally {
    await trusted.close();
  }
  const untrusted = new IngestClient(base);
  assert.equal((await untrusted.publish({})).status, "unknown");
  await assert.rejects(untrusted.close(), DeliveryError);
});

test("invalid credentials are redacted", () => {
  assert.throws(
    () => new IngestClient({ endpoint: "localhost:1", apiKey: "byu_marker\n" }),
    (e) => !e.message.includes("byu_marker"),
  );
});
test("timer limits are checked before admission or close", async (t) => {
  const opts = { endpoint: "localhost:1", apiKey: "key" };
  const invalid = 2 ** 31;
  assert.throws(
    () => new IngestClient({ ...opts, timeoutMs: invalid }),
    RangeError,
  );
  assert.throws(
    () => new IngestClient({ ...opts, batching: { lingerMs: invalid } }),
    RangeError,
  );
  const { client } = stalled(t);
  await assert.rejects(client.flush(invalid), RangeError);
  await assert.rejects(client.close(invalid), RangeError);
  await client.close();
});
test("unwritable rows count toward delivery failures", async (t) => {
  const { client, calls } = stalled(t, { maxEvents: 2, lingerMs: 60000 });
  const receipts = client.publishMany([{}, {}]);
  const rows = [0, 1].map((eventIndex) => ({
    eventIndex,
    code: "too_large",
    message: "row too large",
  }));
  calls[0].callback(null, {
    ...accepted,
    accepted: 2,
    groups: [{ committed: true, eventIndices: [1] }],
    unwritableRows: rows,
  });
  await assert.rejects(
    client.flush(),
    (e) => e instanceof DeliveryError && e.count === 2,
  );
  const results = await receipts;
  assert.deepEqual(
    results.map((r) => r.status),
    ["failed", "partial"],
  );
  assert.deepEqual(
    results.map((r) => r.unwritableRows),
    [[rows[0]], [rows[1]]],
  );
  await client.close();
});

test("group details shared across receipts are immutable", async (t) => {
  const { client, calls } = stalled(t, { maxEvents: 2, lingerMs: 60000 });
  const receipts = client.publishMany([{}, {}]);
  calls[0].callback(null, {
    ...accepted,
    accepted: 2,
    groups: [{ committed: true, eventIndices: [0, 1] }],
  });
  const [a, b] = await receipts;
  await client.close();
  assert.equal(Reflect.set(a.groups[0], "committed", false), false);
  assert.throws(() => a.groups[0].eventIndices.pop(), TypeError);
  assert.equal(b.groups[0].committed, true);
  assert.deepEqual(b.groups[0].eventIndices, [0, 1]);
});

test("flush reports the original failure even if the caller edits its receipt", async (t) => {
  const { client, calls } = stalled(t);
  const pending = client.publish({});
  const row = { eventIndex: 0, code: "too_large", message: "oversize" };
  calls[0].callback(null, {
    ...accepted,
    unwritableRows: [row],
    groups: [{ committed: true, eventIndices: [0] }],
  });
  const original = await pending;
  original.status = "committed";
  original.groups.length = 0;
  original.unwritableRows[0].code = "edited";
  await assert.rejects(
    client.flush(),
    (e) =>
      e.first.status === "partial" &&
      e.first.groups.length === 1 &&
      e.first.unwritableRows[0].code === "too_large",
  );
  await client.close();
});

test("shutdown preserves batch indices for active and queued entries", async (t) => {
  const { client } = stalled(t, {
    concurrency: 1,
    maxEvents: 2,
    lingerMs: 60000,
  });
  const receipts = client.publishMany([{}, {}, {}, {}]);
  await assert.rejects(client.close(1), /timeout/);
  assert.deepEqual(
    (await receipts).map((r) => r.index),
    [0, 1, 0, 1],
  );
});
test("observed failure survives a timed out flush exactly once", async (t) => {
  const { client, calls } = stalled(t);
  client.publishMany([{}, {}]);
  const flush = client.flush(1);
  calls[0].callback(new Error("lost"));
  await assert.rejects(flush, /timeout/);
  calls[1].callback(null, accepted);
  await assert.rejects(
    client.flush(),
    (e) =>
      e instanceof DeliveryError &&
      e.count === 1 &&
      e.first.status === "unknown",
  );
  await client.close();
});

live("RPC deadline releases capacity without closing the client", async () => {
  const fs = require("node:fs");
  const marker = require("node:path").join(
    require("node:path").dirname(process.env.BAYOU_TEST_CA),
    "stalled-node",
  );
  const client = new IngestClient({
    endpoint: process.env.BAYOU_TEST_TLS,
    apiKey: config.apiKey,
    caCertificates: fs.readFileSync(process.env.BAYOU_TEST_CA),
    timeoutMs: 500,
    batching: { maxEvents: 1, queueEvents: 1 },
  });
  try {
    assert.equal((await client.publish({})).status, "nothing_to_write");
    const receipt = await client.publish({ stall_rpc: true, node: true });
    assert.ok(fs.existsSync(marker));
    assert.equal(receipt.status, "unknown");
    assert.match(receipt.code, /deadline/i);
    assert.equal((await client.publish({})).status, "nothing_to_write");
    await assert.rejects(
      client.flush(),
      (e) => e instanceof DeliveryError && e.count === 1,
    );
  } finally {
    await client.close();
  }
});

test("bulk capacity includes in-flight bytes", async (t) => {
  const client = new IngestClient({
    endpoint: "localhost:1",
    apiKey: "key",
    tls: false,
    batching: { queueBytes: 4, maxEvents: 1 },
  });
  const calls = [];
  const success = { accepted: 1, groups: [], rejected: [], unwritableRows: [] };
  t.mock.method(
    client.client,
    "publish",
    (request, metadata, options, callback) => {
      calls.push(callback);
      if (calls.length > 1) queueMicrotask(() => callback(null, success));
    },
  );
  const first = client.publish({});
  await new Promise(setImmediate);
  assert.equal(calls.length, 1);
  assert.throws(() => client.publishMany([{}, {}]), QueueFull);
  calls[0](null, success);
  await first;
  await client.publishMany([{}, {}]);
  await client.close();
  assert.equal(calls.length, 3);
});

test("close deducts dispatch time before waiting and defers bulk settlement", async (t) => {
  const { client, calls } = stalled(t, { maxEvents: 100, lingerMs: 60000 });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const receipt = client.publish({});
  const seal = client.seal.bind(client);
  t.mock.method(client, "seal", () => {
    seal();
    now += 31000;
  });
  const closing = client.close(30000);
  assert.equal(calls.length, 1);
  await assert.rejects(
    Promise.race([closing, new Promise(setImmediate)]),
    /timeout/,
  );
  assert.equal(client.pending.size, 1);
  calls[0].callback(null, accepted);
  assert.equal((await receipt).status, "unknown");
  assert.equal(client.pending.size, 0);
});

test("zero-timeout close checks pending work before same-turn delivery", async (t) => {
  const { client, calls } = stalled(t, { maxEvents: 2 });
  const finished = t.mock.method(client, "finishBatch");
  const pending = client.publishMany([{}, {}]);
  const owner = client.close();
  const second = client.close(0);
  calls[0].callback(null, { ...accepted, accepted: 2 });
  await client.close(0);
  await assert.rejects(second, /timeout/);
  await owner;
  assert.equal((await pending).length, 2);
  assert.equal(finished.mock.callCount(), 1);
  assert.equal(calls[0].cancel.mock.callCount(), 0);
});

test("expired shutdown stops dispatch before promise cleanup", async (t) => {
  const { client, calls } = stalled(t, { concurrency: 1 });
  const pending = client.publishMany([{}, {}]);
  const closing = client.close(0);
  calls[0].callback(null, accepted);
  assert.equal(calls.length, 1);
  await assert.rejects(closing, /timeout/);
  assert.deepEqual(
    (await pending).map((r) => r.status),
    ["unknown", "unknown"],
  );
});

test("expired shutdown never dispatches a lingering batch", async (t) => {
  const { client, calls } = stalled(t, { maxEvents: 2, lingerMs: 60000 });
  const pending = client.publish({});
  await assert.rejects(client.close(0), /close timeout/);
  assert.equal(calls.length, 0);
  assert.equal((await pending).status, "unknown");
});

test("late failure transfers past a delayed flush timer", async (t) => {
  const { client, calls } = stalled(t);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  client.publish({});
  const drain = client.flush(100);
  now = 101;
  calls[0].callback(new Error("lost"));
  await assert.rejects(drain, /flush timeout/);
  await assert.rejects(client.flush(0), DeliveryError);
  await client.close();
});

test("late close waiter times out independently before timer turn", async (t) => {
  const { client, calls } = stalled(t);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  client.publish({});
  const owner = client.close();
  const second = client.close(100);
  now = 101;
  calls[0].callback(null, accepted);
  await assert.rejects(second, /timeout/);
  await owner;
});

test("bulk serialization failure admits no prefix", async (t) => {
  const { client, calls } = stalled(t);
  assert.throws(() => client.publishMany([{}, { value: NaN }]), TypeError);
  await client.flush(0);
  assert.equal(calls.length, 0);
  const pending = client.publishMany([{}]);
  calls[0].callback(null, accepted);
  await pending;
  await client.close();
});

test("shutdown expiration during conversion abandons pending receipts", async (t) => {
  const { client, calls } = stalled(t);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const pending = client.publish({});
  const closing = client.close(20);
  calls[0].callback(null, {
    ...accepted,
    get groups() {
      now = 21;
      return [];
    },
  });
  await assert.rejects(closing, /close timeout/);
  assert.equal((await pending).status, "unknown");
});

test("a completed RPC releases the only slot for the next batch", async (t) => {
  const { client, calls } = stalled(t, { concurrency: 1, maxEvents: 1 });
  const pending = client.publishMany([{ id: 1 }, { id: 2 }]);
  const drain = client.flush(1000);
  assert.deepEqual(
    calls.map((c) => c.body),
    [{ id: 1 }],
  );
  calls[0].callback(null, accepted);
  assert.deepEqual(
    calls.map((c) => c.body),
    [{ id: 1 }, { id: 2 }],
  );
  calls[1].callback(null, accepted);
  await drain;
  assert.deepEqual(
    (await pending).map((r) => r.status),
    ["nothing_to_write", "nothing_to_write"],
  );
  await client.close();
});
