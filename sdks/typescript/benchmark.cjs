const { IngestClient } = require("./dist");
const event = { value: 42.5, region: "us", eventName: "checkout" };
async function bench(batch) {
  const ack = process.env.ACK ?? "committed",
    linger = Number(process.env.LINGER ?? 5),
    concurrency = Number(process.env.CONCURRENCY ?? 4);
  const events = Number(process.env.EVENTS ?? (batch === 1 ? 100 : 10000));
  const client = new IngestClient({
    endpoint: process.env.BAYOU_TEST_ENDPOINT,
    apiKey: process.env.BAYOU_TEST_KEY,
    tls: false,
    ack,
    batching: { maxEvents: batch, lingerMs: linger, concurrency },
  });
  try {
    function checkAck(receipt) {
      if (receipt.status !== ack)
        throw new Error(`expected ${ack}, received ${receipt.status}`);
    }
    checkAck(await client.publish(event));
    const start = performance.now(),
      cpu = process.cpuUsage();
    const timings = [];
    let calls = 0;
    const futures = Array.from({ length: events }, () =>
      client.publish(event).then((r) => {
        timings.push(performance.now() - start);
        return r;
      }),
    );
    await client.flush();
    const receipts = await Promise.all(futures);
    const elapsed = (performance.now() - start) / 1000,
      usage = process.cpuUsage(cpu);
    for (const receipt of receipts) {
      checkAck(receipt);
      if (!receipt.index) calls++;
    }
    timings.sort((a, b) => a - b);
    console.log(
      JSON.stringify({
        client: "node",
        ack,
        batch,
        linger,
        concurrency,
        events,
        events_s: Math.round(events / elapsed),
        rpc_s: calls / elapsed,
        mean_batch: events / calls,
        cpu_ms: Math.round((usage.user + usage.system) / 1000),
        peak_rss_kib: process.resourceUsage().maxRSS,
        latency_ms: [0.5, 0.95, 0.99].map((q) =>
          Number(timings[Math.floor(q * (events - 1))].toFixed(2)),
        ),
      }),
    );
  } finally {
    await client.close();
  }
}
(async () => {
  for (const size of (process.env.BATCHES ?? "1,100,1000,10000").split(","))
    await bench(Number(size));
})();
