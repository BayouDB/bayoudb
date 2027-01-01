const { QueryClient, label } = require("./dist");
const assert = require("node:assert/strict");
async function main() {
  const c = new QueryClient({
    endpoint: process.env.BAYOU_QUERY_ENDPOINT,
    apiKey: process.env.BAYOU_QUERY_KEY,
    tls: false,
  });
  try {
    const [ns] = await c.listNamespaces();
    const [d] = await c.listDefinitions(ns.id);
    assert.equal((await c.listVersions(ns.id, d.definitionId))[0].version, 1);
    const n = c.namespace(ns.name);
    const a = n
      .metric("durations")
      .version(1)
      .sum()
      .where(label("region").eq("eu"));
    const t = { start: new Date("2026-01-01"), end: new Date("2026-01-02") };
    const r = await c.execute(a.during(t));
    assert.equal(r.series[0].points.length, 2100);
    assert.equal(r.series[0].points[0].value, 0.5);
    assert.equal(
      (await c.execute(n.equation(a.div(a).mul(100)).during(t).range()))
        .series[0].points[0].value,
      100,
    );
    assert.ok(
      (await c.execute(n.trend(a, "slope").during(t))).series[0].points[0]
        .value > 0,
    );
    await assert.rejects(c.execute(a.during(t).groupBy("missing")), {
      code: "validation",
    });
  } finally {
    c.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
