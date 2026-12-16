// Run from apps/web via just benchmark-http. All output columns are numeric.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { FullStackFixture } from "../integration/full-stack-fixture";

const smoke = process.argv[2] === "--smoke";
assert(process.argv.length === (smoke ? 3 : 2), "Usage: just benchmark-http [--smoke]");
const dir = resolve("../../target/benchmark-results/http", String(Date.now()));
mkdirSync(dir, { recursive: true });
console.log("Benchmark CSVs", dir);
function write(file: string, ...fields: (string | number | undefined)[]) {
  appendFileSync(dir + "/" + file + ".csv", fields.join(",") + "\n");
}
const event = JSON.stringify({ eventName: "checkout", amount: 1 });

// Preserve the original run order, including the idle baseline and exploratory runs.
// Each tuple specifies events per POST, concurrent clients and seconds.
type Run = [number, number, number];
const runs: Run[] = smoke ? [[1, 0, 1], [10000, 2, 1]] : [
  [1,0,5], [1,32,5], [1000,16,6], [10000,32,7],
  [1,128,6], [1,224,10], [1000,192,8], [10000,64,8], [10000,128,8], [10000,192,8],
  [5000,96,10], [2500,160,10], [10000,48,10], [1,192,20], [10000,96,20],
  ...[192,128,96,1,8,16,32,48,64].map((clients): Run => [10000, clients, 30]),
];

async function configure(fixture: FullStackFixture) {
  const cookie = await fixture.login();
  const namespaceId = await fixture.defaultNamespaceId(cookie);
  const descriptor = await fixture.mutate<{ value: { descriptorId: string } }>(
    cookie, "/api/control/descriptors", {
      name: "Checkout",
      selectors: [{ path: "eventName", expected: { type: "string", value: "checkout" } }],
      timestampSource: { kind: "wallClock" },
    });
  const ids: string[] = [];
  async function addMetrics(count: number) {
    while (ids.length < count) {
      const definition = await fixture.mutate<{ value: { definitionId: string } }>(
        cookie, "/api/control/definitions", {
          namespaceId, name: "checkout_" + ids.length, enabled: true,
          descriptors: [{ descriptorId: descriptor.value.descriptorId }],
          valueExpression: "amount", filterExpression: null, valueType: "numeric",
          granularitySeconds: 30, rowSource: { kind: "event" }, labels: [],
          timestampSource: { kind: "wallClock" },
        });
      ids.push(definition.value.definitionId);
    }
  }
  await addMetrics(1);
  const producer = await fixture.mutate<{ value: { apiKey: string } }>(
    cookie, "/api/control/ingestion-keys", { name: "Producer" });
  const reader = await fixture.mutate<{ key: string }>(
    cookie, "/api/control/query-keys", { name: "Dashboard" });
  const key = producer.value.apiKey;
  await (await fixture.ingestWhenReady(key, event)).text();
  const from = new Date(Date.now() - 3600000).toISOString();
  async function query(definitionId = ids[0]): Promise<number> {
    const response = await fetch(fixture.controlOrigin + "/api/query/v1", {
      method: "POST",
      headers: { authorization: "Bearer " + reader.key, "content-type": "application/json" },
      body: JSON.stringify({
        namespaceId, source: { kind: "metric", definitionId, aggregation: { kind: "sum" } },
        from, to: new Date(Date.now() + 60000).toISOString(), bucketSeconds: 30,
        groupBy: [], excludeInProgress: false,
      }),
    });
    assert(response.ok, "Query failed with HTTP " + response.status);
    const result: { series: { points: { value: number }[] }[] } = await response.json();
    return result.series.flatMap(s => s.points).reduce((sum, p) => sum + p.value, 0);
  }
  assert.equal(await query(), 1);
  async function ready(count: number) {
    await addMetrics(count);
    for (let attempt = 0; attempt < 90; attempt++) {
      const report = await (await fixture.ingest(key, event)).json();
      if (report.rows === count) return;
      await sleep(500);
    }
    throw new Error("Timed out waiting for " + count + " matching metrics");
  }
  async function ingest(body: string) {
    const response = await fixture.ingest(key, body);
    await response.text();
    assert.equal(response.status, 200);
  }
  return { ids, query, ready, ingest };
}

function percentiles(ms: number[]) {
  const sorted = ms.slice().sort((a, b) => a - b);
  return [0.5, 0.95, 0.99, 1].map(p =>
    sorted.length ? sorted[Math.ceil(sorted.length * p) - 1].toFixed(2) : undefined);
}

type Stack = Awaited<ReturnType<typeof configure>>;
async function measure({ query, ingest }: Stack, [batch, clients, seconds]: Run, trial: number, metrics?: number) {
  const body = batch === 1 ? event : "[" + Array(batch).fill(event).join(",") + "]";
  const before = await query();
  const writes: number[] = [];
  const reads: number[] = [];
  const sums: number[] = [];
  const start = performance.now();
  const end = start + seconds * 1000;
  async function reader() {
    for (let t = start; t < end; t += 100) {
      const delay = t - performance.now();
      if (delay > 0) await sleep(delay);
      const sent = performance.now();
      if (sent >= end) break;
      sums.push(await query());
      reads.push(performance.now() - sent);
    }
  }
  async function worker() {
    while (performance.now() < end) {
      const sent = performance.now();
      await ingest(body);
      writes.push(performance.now() - sent);
    }
  }
  const [, elapsed] = await Promise.all([
    reader(),
    Promise.all(Array.from({ length: clients }, worker)).then(() =>
      clients ? (performance.now() - start) / 1000 : seconds),
  ]);
  const events = writes.length * batch;
  assert(reads.length && (!clients || events), "No samples");
  assert.equal((await query()) - before, events, "Query sum did not match completed events");
  const eps = Math.round(events / elapsed);
  const base = [trial, batch, clients, seconds, elapsed.toFixed(6), events, eps];
  const post = percentiles(writes);
  const api = percentiles(reads);
  if (metrics) {
    write("metrics", metrics, ...base, Math.round(events * metrics / elapsed), post[1], reads.length, ...api.slice(0,3));
  } else {
    write("ingest", ...base, ...post.slice(0,3), reads.length, ...api);
  }
  reads.forEach((ms, i) => write(metrics ? "metric-queries" : "queries",
    ...(metrics ? [metrics] : []), trial, i + 1, ms.toFixed(6), sums[i]));
  console.log({ metrics: metrics ?? 1, batch, clients, seconds, eps, queryP95ms: api[1] });
  return events;
}

async function isolated(run: (stack: Stack) => Promise<void>) {
  const fixture = await FullStackFixture.start({ release: true });
  try {
    await run(await configure(fixture));
  } finally {
    await fixture.stop();
  }
}

await isolated(async stack => {
  write("ingest", "run,batch,clients,seconds,elapsed_s,events,events_s,ingest_p50_ms,ingest_p95_ms,ingest_p99_ms,queries,api_p50_ms,api_p95_ms,api_p99_ms,api_max_ms");
  write("queries", "run,sample,latency_ms,sum");
  for (const [i, run] of runs.entries()) await measure(stack, run, i + 1);
});

await isolated(async stack => {
  write("metrics", "metrics,trial,batch,clients,seconds,elapsed_s,events,events_s,observations_s,ingest_p95_ms,queries,api_p50_ms,api_p95_ms,api_p99_ms");
  write("metric-queries", "metrics,trial,sample,latency_ms,sum");
  for (const count of smoke ? [1, 2] : [1, 2, 4, 8, 16]) {
    await stack.ready(count);
    const before = await Promise.all(stack.ids.map(stack.query));
    let events = 0;
    for (let trial = 0; trial <= (smoke ? 1 : 3); trial++) {
      const run: Run = smoke ? [4000, 2, 1] : [4000, 96, trial === 0 ? 3 : 10];
      events += await measure(stack, run, trial, count);
    }
    for (const [i, id] of stack.ids.entries()) {
      assert.equal((await stack.query(id)) - before[i], events, "Metric sum mismatch " + id);
    }
  }
});
console.log("All metric sums verified", dir);
