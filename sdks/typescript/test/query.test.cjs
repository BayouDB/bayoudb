const { test } = require("node:test");
const assert = require("node:assert/strict");
const { QueryClient, last, label, QueryError } = require("../dist");
const grpc = require("@grpc/grpc-js");
const wire = require("../dist/generated/query");

test("reject truncated streams and unsigned integer wrapping", async (t) => {
  const server = new grpc.Server();
  server.addService(wire.QueryServiceService, {
    query(call) {
      assert.equal(call.request.filters[0].op, "NOT_IN");
      call.write(
        wire.Result.create({
          event: { $case: "header", value: { start: {}, end: {} } },
        }),
      );
      call.end();
    },
  });
  const port = await new Promise((resolve, reject) =>
    server.bindAsync(
      "127.0.0.1:0",
      grpc.ServerCredentials.createInsecure(),
      (err, port) => (err ? reject(err) : resolve(port)),
    ),
  );
  const client = new QueryClient({
    endpoint: "127.0.0.1:" + port,
    apiKey: "test",
    tls: false,
  });
  t.after(() => {
    client.close();
    server.forceShutdown();
  });
  const m = client.namespaceById("ns").metricById("metric");
  assert.throws(() => m.version(2 ** 32 + 1), RangeError);
  const query = m
    .sum()
    .where(label("region").notIn("eu"))
    .during(last({ hours: 1 }));
  await assert.rejects(
    client.execute(query),
    (e) => e instanceof QueryError && e.status === grpc.status.DATA_LOSS,
  );
  await assert.rejects(client.execute(query, AbortSignal.abort()), {
    name: "AbortError",
  });
});

test(
  "authenticated query over TLS",
  { skip: !process.env.BAYOU_TEST_TLS },
  async (t) => {
    const c = new QueryClient({
      endpoint: process.env.BAYOU_TEST_TLS,
      apiKey: "query-test",
      caCertificates: require("node:fs").readFileSync(
        process.env.BAYOU_TEST_CA,
      ),
    });
    t.after(() => c.close());
    assert.equal((await c.listNamespaces())[0].name, "TLS");
  },
);

test("reject credential leaks, implicit plaintext and unsupported timers", () => {
  const config = { endpoint: "localhost:1", apiKey: "query-test" };
  new QueryClient({ ...config, timeoutMs: 2_147_483_000 }).close();
  for (const tls of [null, "", 0, 1])
    assert.throws(() => new QueryClient({ ...config, tls }), TypeError);
  assert.throws(
    () => new QueryClient({ ...config, timeoutMs: 2_147_483_001 }),
    RangeError,
  );
  assert.throws(
    () => new QueryClient({ ...config, apiKey: "private-key\n" }),
    (e) => !e.message.includes("private-key"),
  );
});

test("one catalog lookup per namespace across equation inputs", async (t) => {
  const c = new QueryClient({
    endpoint: "localhost:1",
    apiKey: "test",
    tls: false,
  });
  t.after(() => c.close());
  let calls = 0;
  c.definitionRows = () => {
    calls++;
    return ["a", "b"].map((name) => ({
      name,
      definitionId: name,
      details: { $case: "metric" },
    }));
  };
  const ns = c.namespaceById("ns");
  const input = (name) => ns.metric(name).version(1).sum();
  const q = ns.equation(input("a").div(input("b"))).during(last({ hours: 1 }));
  c.rpc.queryEquation = () => {
    throw Error("compiled");
  };
  await assert.rejects(c.execute(q), /compiled/);
  assert.equal(calls, 1);
  c.refresh();
  await assert.rejects(c.execute(q), /compiled/);
  assert.equal(calls, 2);
});

const property = async (fn) => {
  const h = await import("@hegeldev/hegel");
  const gs = await import("@hegeldev/hegel/generators");
  await h.testAsync((tc) => fn(tc, gs), { testCases: 2000 });
};
function fixture(t) {
  const client = new QueryClient({
    endpoint: "localhost:1",
    apiKey: "test",
    tls: false,
  });
  t.after(() => client.close());
  return client;
}

test("fractional millisecond intervals fail before dispatch", (t) => {
  const c = fixture(t);
  const q = c.namespaceById("ns").metricById("metric").count();
  c.rpc.query = () => {
    throw new Error("unexpected dispatch");
  };
  return property(async (tc, gs) => {
    const millis = tc.draw(gs.integers({ minValue: 0, maxValue: 2678400000 }));
    const fraction = tc.draw(gs.integers({ minValue: 1, maxValue: 999 }));
    await assert.rejects(
      c.execute(q.during(last({ seconds: (millis + fraction / 1000) / 1000 }))),
      RangeError,
    );
  });
});

test("metric builders retain filter, ranking and time semantics after encoding", (t) => {
  const c = fixture(t);
  let captured;
  const stop = new Error("captured");
  c.rpc.query = (req) => {
    captured = wire.QueryRequest.decode(wire.QueryRequest.encode(req).finish());
    throw stop;
  };
  const { minutes, hours, seconds } = require("../dist");
  return property(async (tc, gs) => {
    const choose = (arr) => tc.draw(gs.sampledFrom(arr));
    const int = (minValue, maxValue) =>
      tc.draw(gs.integers({ minValue, maxValue }));
    const name = choose([
      "sum",
      "count",
      "min",
      "max",
      "avg",
      "variance",
      "stddev",
      "first",
      "last",
      "approxDistinct",
      "percentiles",
      "topValues",
    ]);
    const metric = c
      .namespaceById("ns")
      .metricById("metric")
      .version(int(1, 4294967295));
    const n = int(1, 20);
    const q =
      name === "percentiles"
        ? metric.percentiles(n / 100)
        : name === "topValues"
          ? metric.topValues(n)
          : metric[name]();
    const predicate = choose(["eq", "in", "notIn", "notLike"]);
    const value = tc.draw(gs.text({ maxSize: 64 }));
    const group = tc.draw(gs.text({ minSize: 1, maxSize: 30 }));
    const rank = choose(["top", "bottom"]);
    const by = choose(["range", "peak", "latest"]);
    const bucket = int(1, 744);
    const offset = int(0, 366 * 24 * 60);
    const start = new Date(int(0, 4000000000000));
    const end = new Date(+start + int(1, 31 * 86400000));
    const filter = label("region")[predicate](value);
    const base = q
      .during({ start, end })
      .where(filter)
      .limits({ pointLimit: 50000 })
      .limits({ seriesLimit: 100, filters: [] })
      .groupBy(group)
      .bucket(hours(bucket))
      .offset(minutes(offset))
      .excludeInProgress();
    filter.values.length = 0;
    const request =
      name === "topValues"
        ? base
        : base[rank](n, {
            by,
            percentile: name === "percentiles" ? n / 100 : undefined,
          }).sample(200);
    await assert.rejects(c.execute(request), (e) => e === stop);
    assert.equal(captured.window.pointLimit, 50000);
    assert.equal(captured.window.seriesLimit, 100);
    assert.deepEqual(captured.groupBy, [group]);
    assert.deepEqual(captured.filters, [
      {
        label: "region",
        op: { eq: "IN", in: "IN", notIn: "NOT_IN", notLike: "NOT_LIKE" }[
          predicate
        ],
        values: [value],
      },
    ]);
    assert.equal(
      captured.window.bucket.seconds,
      seconds(bucket * 3600).seconds,
    );
    assert.equal(captured.offset.seconds, offset * 60);
    assert.equal(captured.window.excludeInProgress, true);
    assert.equal(
      captured.window.start.seconds * 1000 + captured.window.start.nanos / 1e6,
      +start,
    );
    const fn = captured.source.value.aggregation.function;
    if (name === "percentiles") assert.deepEqual(fn.value.values, [n / 100]);
    else if (name === "topValues") assert.equal(fn.value, n);
    else
      assert.equal(
        fn.value,
        name === "approxDistinct" ? "APPROX_DISTINCT" : name.toUpperCase(),
      );
    if (name !== "topValues")
      assert.deepEqual(
        [
          captured.ranking.direction,
          captured.ranking.by,
          captured.ranking.limit,
        ],
        [rank.toUpperCase(), by.toUpperCase(), n],
      );
  });
});

test("expression identity survives mixed UUID case and explicit input ordering", (t) => {
  const c = fixture(t);
  c.namespaceRows = () => [{ name: "production", id: "abcd" }];
  const ns = c.namespaceById("ABCD");
  const a = c.namespace("production").metricById("a").version(1).sum();
  const b = ns.metricById("b").version(2).avg();
  const { constant } = require("../dist");
  let captured;
  const stop = new Error("captured");
  c.rpc.queryEquation = (req) => {
    captured = wire.EquationRequest.decode(
      wire.EquationRequest.encode(req).finish(),
    );
    throw stop;
  };
  return property(async (tc, gs) => {
    const reverse = tc.draw(gs.booleans());
    const op = tc.draw(gs.sampledFrom(["add", "sub", "mul", "div"]));
    const number = tc.draw(
      gs.floats({ allowNan: false, allowInfinity: false }),
    );
    const order = reverse ? [b, a] : [a, b];
    const expr = constant(number).sub(a[op](b)).div(a.negate());
    await assert.rejects(
      c.execute(ns.equation(expr, order).during(last({ days: 1 }))),
      (e) => e === stop,
    );
    assert.deepEqual(
      captured.inputs.map((i) => i.definitionId),
      reverse ? ["b", "a"] : ["a", "b"],
    );
    const root = captured.formula.node.value;
    assert.equal(root.op, "DIVIDE");
    assert.equal(root.left.node.value.left.node.value, number);
    assert.equal(root.right.node.value.node.value, Number(reverse));
    const inner = root.left.node.value.right.node.value;
    assert.equal(
      inner.op,
      { add: "ADD", sub: "SUBTRACT", mul: "MULTIPLY", div: "DIVIDE" }[op],
    );
    assert.deepEqual(
      [inner.left.node.value, inner.right.node.value],
      [Number(reverse), Number(!reverse)],
    );
  });
});

function pythonOracle(t) {
  if (!process.env.BAYOU_SDK_PYTHON) return;
  const child = require("node:child_process").spawn(
    process.env.BAYOU_SDK_PYTHON,
    [require.resolve("../../python/test_query.py")],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const lines = require("node:readline")
    .createInterface({ input: child.stdout })
    [Symbol.asyncIterator]();
  t.after(() => child.stdin.end());
  return async (events, terminal) => {
    child.stdin.write(
      JSON.stringify({
        ...terminal,
        events: events.map((e) =>
          Buffer.from(wire.Result.encode(e).finish()).toString("base64"),
        ),
      }) + "\n",
    );
    const line = await lines.next();
    assert.equal(line.done, false);
    return JSON.parse(line.value);
  };
}
const event = ($case, value) => wire.Result.create({ event: { $case, value } });
function partition(tc, gs) {
  const arrays = tc.draw(
    gs.arrays(
      gs.arrays(gs.integers({ minValue: -100000, maxValue: 100000 }), {
        maxSize: 32,
      }),
      { maxSize: 5 },
    ),
  );
  const size = tc.draw(gs.integers({ minValue: 1, maxValue: 32 }));
  const events = [event("header", { start: {}, end: { seconds: 100 } })];
  let count = 0;
  for (const values of arrays) {
    events.push(event("series", { pointCount: values.length }));
    for (let i = 0; i < values.length; i += size)
      events.push(
        event("chunk", {
          points: values
            .slice(i, i + size)
            .map((value, j) => ({ timestamp: { seconds: i + j }, value })),
        }),
      );
    count += values.length;
  }
  events.push(event("summary", { series: arrays.length, points: count }));
  return { events, arrays };
}
for (const valid of [true, false])
  test(
    valid
      ? "all clients collect the same values for arbitrary point partitions"
      : "all clients reject broken stream framing",
    async (t) => {
      const c = fixture(t),
        oracle = pythonOracle(t);
      const q = c
        .namespaceById("ns")
        .metricById("metric")
        .count()
        .during(last({ hours: 1 }));
      await property(async (tc, gs) => {
        const { events, arrays } = partition(tc, gs);
        if (!valid) {
          const bad = tc.draw(
            gs.sampledFrom([
              "duplicate",
              "short",
              "count",
              "missing",
              "empty",
              "timestamp",
              "nanos",
              "order",
              "extra",
            ]),
          );
          switch (bad) {
            case "duplicate":
              events.unshift(events[0]);
              break;
            case "short":
              events.pop();
              break;
            case "count":
              events.at(-1).event.value.series++;
              break;
            case "missing":
              events[0] = event("header", { end: {} });
              break;
            case "empty":
              events.splice(1, 0, event("chunk", {}));
              break;
            case "order":
              events.push(events.shift());
              break;
            case "extra":
              events.push(events.at(-1));
              break;
            default:
              events.splice(
                1,
                0,
                event("series", { pointCount: 1 }),
                event("chunk", {
                  points: [
                    bad === "timestamp" ? {} : { timestamp: { nanos: 1 } },
                  ],
                }),
              );
              events.at(-1).event.value.series++;
              events.at(-1).event.value.points++;
          }
        }
        c.rpc.query = () => ({
          cancel() {},
          async *[Symbol.asyncIterator]() {
            yield* events;
          },
        });
        const project = (series) =>
          series.map((s) => s.points.map((p) => p.value));
        if (valid) {
          assert.deepEqual(project((await c.execute(q)).series), arrays);
          assert.deepEqual(project(await Array.fromAsync(c.stream(q))), arrays);
        } else {
          await assert.rejects(c.execute(q), { status: grpc.status.DATA_LOSS });
          await assert.rejects(Array.fromAsync(c.stream(q)), {
            status: grpc.status.DATA_LOSS,
          });
        }
        if (oracle)
          assert.deepEqual(
            await oracle(events),
            Array(4).fill(valid ? arrays : "DATA_LOSS"),
          );
      });
    },
  );

test("analysis builders preserve input ordering, selection and operation values", (t) => {
  const c = fixture(t),
    ns = c.namespaceById("namespace");
  let captured;
  const stop = new Error("captured");
  c.rpc.analyze = (req) => {
    captured = wire.AnalysisRequest.decode(
      wire.AnalysisRequest.encode(req).finish(),
    );
    throw stop;
  };
  return property(async (tc, gs) => {
    const choose = (arr) => tc.draw(gs.sampledFrom(arr));
    const kind = choose(["trend", "correlation", "set", "slo"]);
    const version = tc.draw(gs.integers({ minValue: 1, maxValue: 4294967295 }));
    const input = (id) =>
      ns
        .metricById(id)
        .version(version)
        [kind === "set" ? "approxDistinct" : "sum"]()
        .groupBy("region");
    const a = input("a"),
      b = input("b");
    const output = choose(
      {
        trend: ["line", "slope", "time_to_threshold"],
        set: [
          "union",
          "intersection",
          "difference",
          "jaccard",
          "intersection_ratio",
        ],
        slo: ["budget_remaining", "compliance", "burn_rate"],
        correlation: [undefined],
      }[kind],
    );
    const objective = tc.draw(
      gs.floats({ minValueExclusive: 0, maxValueExclusive: 1 }),
    );
    const threshold =
      output === "time_to_threshold"
        ? tc.draw(gs.floats({ allowNan: false, allowInfinity: false }))
        : undefined;
    const q =
      kind === "set"
        ? ns.set(a, b, output, "users")
        : kind === "trend"
          ? ns.trend(a, output, threshold)
          : kind === "slo"
            ? ns.slo(a, b, objective, output)
            : ns.correlation(a, b);
    await assert.rejects(
      c.execute(q.during(last({ hours: 1 }))),
      (e) => e === stop,
    );
    assert.deepEqual(
      captured.inputs.map((x) => [x.definitionId, x.slot, x.version]),
      kind === "trend"
        ? [["a", 0, version]]
        : [
            ["a", 0, version],
            ["b", 1, version],
          ],
    );
    const op = captured.operation.operation;
    assert.equal(op.$case, kind);
    assert.equal(op.value.output, output?.toUpperCase());
    if (kind === "slo") assert.equal(op.value.objective, objective);
    if (kind === "trend") assert.equal(op.value.threshold, threshold);
  });
});

test("terminal failures override a successful summary, even with a malformed trailer", (t) => {
  const c = fixture(t);
  const oracle = pythonOracle(t);
  return property(async (tc, gs) => {
    const metadata = new grpc.Metadata();
    metadata.set(
      "bayou-error-bin",
      Buffer.alloc(tc.draw(gs.integers({ minValue: 1, maxValue: 5000 })), 255),
    );
    const status = tc.draw(gs.integers({ minValue: 1, maxValue: 16 }));
    const events = [
      event("header", { start: {}, end: { seconds: 1 } }),
      event("summary", {}),
    ];
    if (oracle)
      assert.deepEqual(
        await oracle(events, {
          status: grpc.status[status],
          size: metadata.get("bayou-error-bin")[0].length,
        }),
        Array(4).fill(grpc.status[status]),
      );
    c.rpc.query = () => ({
      cancel() {},
      async *[Symbol.asyncIterator]() {
        yield* events;
        throw Object.assign(Error("failed"), { metadata, code: status });
      },
    });
    await assert.rejects(
      c.execute(
        c
          .namespaceById("n")
          .metricById("m")
          .sum()
          .during(last({ days: 1 })),
      ),
      { status },
    );
  });
});

test("decimal seconds preserve millisecond precision", () => {
  assert.equal(last({ seconds: 1.001 }).lastMs, 1001);
  assert.ok(!Number.isInteger(last({ seconds: 1.0015 }).lastMs));
  return property((tc, gs) => {
    const millis = tc.draw(gs.integers({ minValue: 1, maxValue: 2678400000 }));
    assert.equal(last({ seconds: millis / 1000 }).lastMs, millis);
  });
});

test("receive a series descriptor over four MiB", async (t) => {
  const server = new grpc.Server();
  const region = "x".repeat(5 * 1024 * 1024);
  server.addService(wire.QueryServiceService, {
    query(call) {
      call.write(event("header", { start: {}, end: {} }));
      call.write(event("series", { labels: { region } }));
      call.write(event("summary", { series: 1, points: 0 }));
      call.end();
    },
  });
  const port = await new Promise((resolve, reject) =>
    server.bindAsync(
      "127.0.0.1:0",
      grpc.ServerCredentials.createInsecure(),
      (e, p) => (e ? reject(e) : resolve(p)),
    ),
  );
  t.after(() => server.forceShutdown());
  const c = new QueryClient({
    endpoint: "127.0.0.1:" + port,
    apiKey: "test",
    tls: false,
  });
  t.after(() => c.close());
  const q = c
    .namespaceById("ns")
    .metricById("metric")
    .count()
    .during(last({ hours: 1 }));
  assert.equal((await c.execute(q)).series[0].labels.region, region);
});

test("duration conversions preserve exact whole seconds", () => {
  const { minutes, hours } = require("../dist");
  assert.equal(minutes(4.1).seconds, 246);
  assert.ok(!Number.isInteger(minutes(4.101).seconds));
  return property((tc, gs) => {
    const n = tc.draw(gs.integers({ minValue: 1, maxValue: 31622400 }));
    assert.equal(minutes(n / 60).seconds, n);
    assert.equal(hours(n / 3600).seconds, n);
  });
});

test("aborting buffered series preserves the caller's reason", async (t) => {
  const c = fixture(t);
  const q = c
    .namespaceById("ns")
    .metricById("m")
    .count()
    .during(last({ hours: 1 }));
  const events = [
    event("header", { start: {}, end: {} }),
    event("series", {}),
    event("series", {}),
    event("summary", { series: 2 }),
  ];
  c.rpc.query = () => ({
    cancel() {},
    async *[Symbol.asyncIterator]() {
      yield* events;
    },
  });
  for (const method of ["chunks", "stream"]) {
    const controller = new AbortController();
    const iter = c[method](q, controller.signal);
    assert.equal((await iter.next()).done, false);
    const reason = new Error("stop");
    controller.abort(reason);
    await assert.rejects(iter.next(), (e) => e === reason);
  }
});

test("derived and base metrics can share a catalog name", async (t) => {
  const c = fixture(t);
  const ns = c.namespaceById("ns");
  let calls = 0;
  c.definitionRows = () => {
    calls++;
    return ["metric", "derived"].map((kind) => ({
      name: "same",
      definitionId: kind,
      details: { $case: kind },
    }));
  };
  let source;
  c.rpc.query = (req) => {
    source = wire.QueryRequest.decode(
      wire.QueryRequest.encode(req).finish(),
    ).source;
    throw Error("captured");
  };
  for (const [q, kind, version] of [
    [ns.derived("same"), "derived"],
    [ns.metric("same").sum(), "metric"],
    [ns.derived("same", 2), "derived", 2],
    [ns.derivedById("derived", 3), "derived", 3],
  ]) {
    if (version === 3) c.refresh();
    await assert.rejects(c.execute(q.during(last({ hours: 1 }))), /captured/);
    assert.equal(source.$case, kind);
    assert.equal(source.value.definitionId, kind);
    if (kind === "derived") assert.equal(source.value.version, version);
  }
  assert.equal(calls, 1);
});

test("shared subexpressions count each occurrence against the formula budget", (t) => {
  const ns = fixture(t).namespaceById("ns");
  let expr = ns.metricById("m").version(1).sum();
  for (let i = 0; i < 5; i++) expr = expr.add(expr);
  assert.equal(ns.equation(expr.negate()).plan.inputs.length, 1);
  assert.throws(() => expr.add(expr), RangeError);
  assert.throws(() => expr.negate().negate(), RangeError);
});

test("mutating query snapshots cannot reorder equation inputs or change filters", async (t) => {
  const c = fixture(t);
  const ns = c.namespaceById("ns");
  const a = ns.metricById("a").version(1).sum().where(label("region").eq("eu"));
  const b = ns.metricById("b").version(1).count();
  const q = ns
    .equation(a.div(b))
    .during({ start: new Date(0), end: new Date(1000) });
  q.plan.inputs.reverse();
  q.options.interval.start.setTime(10);
  a.options.filters[0].values[0] = "us";
  a.plan.source.aggregation.function.value = "COUNT";
  let captured;
  c.rpc.queryEquation = (req) => {
    captured = req;
    throw Error("captured");
  };
  await assert.rejects(c.execute(q), /captured/);
  assert.deepEqual(
    captured.inputs.map((i) => i.definitionId),
    ["a", "b"],
  );
  assert.deepEqual(captured.inputs[0].filters[0].values, ["eu"]);
  assert.equal(captured.inputs[0].aggregation.function.value, "SUM");
  assert.equal(captured.window.start.nanos, 0);
});

test("filters and grouping reject isolated surrogates without replacing valid Unicode", (t) => {
  const q = fixture(t).namespaceById("ns").metricById("metric").count();
  for (const invalid of ["\ud83d", "x\udc00", "\ud800x"]) {
    assert.throws(() => q.where(label(invalid).eq("x")), TypeError);
    assert.throws(() => q.where(label("x").eq(invalid)), TypeError);
    assert.throws(() => q.groupBy(invalid), TypeError);
  }
  for (const text of ["🚀", "�"]) {
    const options = q.where(label(text).eq(text)).groupBy(text).options;
    assert.deepEqual(options.groupBy, [text]);
    assert.deepEqual(options.filters[0].values, [text]);
    assert.equal(options.filters[0].label, text);
  }
});

test("leaving a stream cancels its call before the deadline", async (t) => {
  const client = fixture(t);
  const q = client
    .namespaceById("ns")
    .metricById("m")
    .count()
    .during(last({ hours: 1 }));
  for (const method of ["chunks", "stream"]) {
    let cancelled = 0;
    client.rpc.query = () => ({
      cancel() {
        cancelled++;
      },
      async *[Symbol.asyncIterator]() {
        yield event("header", { start: {}, end: {} });
        yield event("series", {});
        throw Error("unexpected read");
      },
    });
    for await (const value of client[method](q)) {
      assert.ok(value);
      break;
    }
    assert.equal(cancelled, 1);
  }
});

test("a failed catalog stream leaves no partial name index", async (t) => {
  const c = fixture(t);
  const q = c
    .namespaceById("ns")
    .derived("same")
    .during(last({ hours: 1 }));
  let calls = 0;
  c.definitionRows = async function* () {
    calls++;
    yield { name: "same", definitionId: "base", details: { $case: "metric" } };
    if (calls === 1) throw Error("interrupted");
    yield {
      name: "same",
      definitionId: "derived",
      details: { $case: "derived" },
    };
  };
  c.rpc.query = (req) => {
    assert.equal(req.source.value.definitionId, "derived");
    throw Error("captured");
  };
  for (const expected of [/interrupted/, /captured/, /captured/])
    await assert.rejects(c.execute(q), expected);
  assert.equal(calls, 2);
});

for (const refresh of [false, true])
  test(
    "overlapping discovery respects cache generation, refresh=" + refresh,
    async (t) => {
      const c = fixture(t);
      const q = c
        .namespace("default")
        .metric("same")
        .sum()
        .during(last({ hours: 1 }));
      const started = Promise.withResolvers();
      const wait = Promise.withResolvers();
      let calls = 0;
      c.namespaceRows = async function* () {
        if (++calls === 1) {
          started.resolve();
          await wait.promise;
        }
        yield { name: "default", id: refresh ? "ns" : id };
      };
      let id = "new";
      c.definitionRows = () => [
        { name: "same", definitionId: id, details: { $case: "metric" } },
      ];
      const seen = [];
      c.rpc.query = (req) => {
        seen.push(req.source.value.definitionId);
        throw Error("captured");
      };
      const run = () => assert.rejects(c.execute(q), /captured/);
      const slow = run();
      await started.promise;
      if (refresh) c.refresh();
      await run();
      id = "old";
      wait.resolve();
      await slow;
      await run();
      assert.deepEqual(seen, ["new", refresh ? "old" : "new", "new"]);
    },
  );

test("set operations preserve Unicode identity domains", (t) => {
  const ns = fixture(t).namespaceById("ns");
  const q = ns.metricById("a").count();
  assert.throws(() => ns.set(q, q, "union", "\ud800"), TypeError);
  for (const identity of ["", "🚀", "�", undefined]) {
    const operation = ns.set(q, q, "union", identity).plan.operation;
    const decoded = wire.Operation.decode(
      wire.Operation.encode(operation).finish(),
    );
    assert.equal(decoded.operation.value.identityDomain, identity);
  }
});

test("missing filter values never become literal strings", (t) => {
  const q = fixture(t).namespaceById("ns").metricById("m").count();
  const regions = [];
  for (const missing of [regions[0], null, 0, false, {}])
    assert.throws(() => q.where(label("region").notIn(missing)), TypeError);
  const filter = q.where(label("region").notIn("", "undefined")).options
    .filters[0];
  assert.deepEqual(filter.values, ["", "undefined"]);
});

test("a missing explicit pin cannot select current", (t) => {
  const m = fixture(t).namespaceById("ns").metricById("m");
  const versions = [];
  for (const invalid of [versions[0], null, 0, false])
    assert.throws(() => m.version(invalid), RangeError);
  assert.equal(m.sum().plan.source.version, undefined);
  for (const selection of [1, "all"])
    assert.equal(m.version(selection).sum().plan.source.version, selection);
});

test("trend thresholds preserve numeric zero without coercing configuration values", async (t) => {
  const c = fixture(t);
  const ns = c.namespaceById("ns");
  const a = ns.metricById("m").version(1).sum();
  for (const invalid of [null, false, "0", NaN, Infinity, undefined])
    assert.throws(() => ns.trend(a, "time_to_threshold", invalid), TypeError);
  for (const output of ["slope", "line", "time_to_threshold"]) {
    const threshold = output === "time_to_threshold" ? 0 : undefined;
    const q = ns.trend(a, output, threshold).during(last({ hours: 1 }));
    let seen;
    c.rpc.analyze = (req) => {
      seen = wire.AnalysisRequest.decode(
        wire.AnalysisRequest.encode(req).finish(),
      ).operation.operation;
      throw Error("captured");
    };
    await assert.rejects(c.execute(q), /captured/);
    assert.equal(seen.value.threshold, threshold);
  }
});

test("fractional wire durations cannot be truncated to seconds", (t) => {
  const q = fixture(t).namespaceById("ns").metricById("m").count();
  for (const method of ["bucket", "offset"]) {
    const fractional = { seconds: 30, nanos: 500000000 };
    assert.throws(() => q[method](fractional), RangeError);
    assert.deepEqual(
      q[method]({ seconds: 30, nanos: 0, extra: true }).options[method],
      { seconds: 30, nanos: 0 },
    );
  }
});

test("version discovery rejects unknown kinds before dispatch", async (t) => {
  const c = fixture(t);
  const calls = [];
  c.catalog.listVersions = (req) => {
    calls.push(req.kind);
    return { cancel() {}, async *[Symbol.asyncIterator]() {} };
  };
  for (const invalid of ["Metric", "derived", null, 1])
    await assert.rejects(c.listVersions("ns", "m", invalid), TypeError);
  assert.equal(calls.length, 0);
  await c.listVersions("ns", "m");
  await c.listVersions("ns", "m", "metric");
  await c.listVersions("ns", "m", "derived_metric");
  assert.deepEqual(calls, [
    wire.Kind.METRIC,
    wire.Kind.METRIC,
    wire.Kind.DERIVED_METRIC,
  ]);
});
