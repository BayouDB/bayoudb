// Compare loopback endpoints over a fixed time window using a known metric.
const { execFileSync } = require("node:child_process");
const {
  BAYOU_QUERY_ENDPOINT: endpoint,
  BAYOU_QUERY_KEY: apiKey,
  BAYOU_HTTP_ORIGIN: origin,
  BAYOU_NAMESPACE_ID: namespaceId,
  BAYOU_DEFINITION_ID: definitionId,
} = process.env;
const start = new Date(process.env.FROM),
  end = new Date(process.env.TO);
if (
  ![endpoint, apiKey, origin, definitionId, namespaceId].every(Boolean) ||
  !(end > start)
)
  throw Error("See docs/benchmarks/grpc.md for benchmark variables");
if (!process.argv[2]) {
  for (const range of [true, false])
    for (const concurrency of [1, 4])
      for (const protocol of ["http", "grpc"])
        execFileSync(
          process.execPath,
          [__filename, protocol, String(range), String(concurrency)],
          { stdio: "inherit" },
        );
} else {
  const protocol = process.argv[2];
  const range = process.argv[3] === "true";
  const concurrency = Number(process.argv[4]);
  let client, base;
  if (protocol === "grpc") {
    const { QueryClient } = require("./dist");
    client = new QueryClient({
      endpoint,
      apiKey,
      tls: process.env.BAYOU_LOCAL !== "1",
    });
    base = client
      .namespaceById(namespaceId)
      .metricById(definitionId)
      .sum()
      .during({ start, end });
  }
  async function measure(protocol, range) {
    const t = performance.now();
    let first,
      points = 0;
    if (protocol === "grpc") {
      for await (const e of client.chunks(range ? base.range() : base)) {
        first ??= performance.now();
        if (e.$case === "chunk") points += e.value.points.length;
      }
    } else {
      const response = await fetch(new URL("/api/query/v1", origin), {
        method: "POST",
        redirect: "error",
        headers: {
          authorization: "Bearer " + apiKey,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          namespaceId,
          source: {
            kind: "metric",
            definitionId,
            aggregation: { kind: "sum" },
          },
          timeMode: range ? "range" : "series",
          from: start,
          to: end,
        }),
      });
      if (!response.ok) throw Error("HTTP " + response.status);
      const data = await response.json();
      first = performance.now();
      points = data.series.reduce((n, s) => n + s.points.length, 0);
    }
    return { firstMs: first - t, totalMs: performance.now() - t, points };
  }

  async function scenario() {
    await measure(protocol, range);
    const runs = [];
    const baselineRssBytes = process.memoryUsage.rss();
    let peakRssBytes = baselineRssBytes;
    const sample = () => {
      peakRssBytes = Math.max(peakRssBytes, process.memoryUsage.rss());
    };
    const sampler = setInterval(sample, 5);
    try {
      for (let i = 0; i < 5; i++) {
        runs.push(
          ...(await Promise.all(
            Array.from({ length: concurrency }, () => measure(protocol, range)),
          )),
        );
        sample();
      }
    } finally {
      clearInterval(sampler);
    }
    console.log(
      JSON.stringify({
        protocol,
        range,
        concurrency,
        runs,
        baselineRssBytes,
        peakRssBytes,
      }),
    );
  }
  scenario().finally(() => client?.close());
}
