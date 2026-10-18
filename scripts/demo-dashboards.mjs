// Grafana targets use the same contracts as the shipped datasource editor.
export const DATASOURCE_UID = "bayoudb-demo";
const DASHBOARDS = [
  ["bayoudb-demo-dashboard", "Starfall Arena · Player & Match Analytics"],
  ["bayoudb-demo-economy", "Starfall Arena · Economy"],
  ["bayoudb-demo-live-ops", "Starfall Arena · Live Ops"],
];
const filters = () => [
  { label: "region", op: "in", values: ["$region"] },
  { label: "platform", op: "in", values: ["$platform"] },
];

export function buildDemoDashboards(namespaceId, catalog, datasourceUid = DATASOURCE_UID) {
  const datasource = { type: "bayoudb-datasource", uid: datasourceUid };
  const metric = (name, aggregations, groupBy = []) => ({ refId: "A", namespaceId: "$namespace", sourceKind: "metric", definitionId: catalog.metrics[name].id,
    version: { mode: "current" }, bucketSeconds: "$granularity", aggregations: aggregations.map((a) => ({ ...(typeof a === "string" ? { kind: a } : a), groupBy })), filters: filters() });
  const saved = (name, groupBy = []) => ({ refId: "A", namespaceId: "$namespace", sourceKind: "derived_metric", definitionId: catalog.equations[name].id,
    version: { mode: "current" }, bucketSeconds: "$granularity", groupBy, filters: filters() });
  const formula = (expression, name, sources) => ({ refId: "A", namespaceId: "$namespace", sourceKind: "inline_equation", equation: {
    expression, name, bucketSeconds: "$granularity", inputs: sources.map(([key, kind, groupBy = []], slot) => ({ slot, definitionId: catalog.metrics[key].id,
      version: catalog.metrics[key].version, aggregation: { kind }, groupBy, filters: filters() })),
  } });
  const analysis = (operation, name, sources, groupBy = []) => ({ refId: "A", namespaceId: "$namespace", sourceKind: "analysis", analysis: {
    operation, name, bucketSeconds: "$granularity", inputs: sources.map(([key, kind], slot) => ({ slot, definitionId: catalog.metrics[key].id,
      version: catalog.metrics[key].version, aggregation: { kind }, groupBy, filters: filters() })),
  } });
  const panel = (id, title, description, x, y, w, h, unit, target, { stat = false, repeat, thresholds, decimals = 1, min = 0, max } = {}) => {
    // Correlation and trend scalars still require bucketed inputs.
    if (stat && !["trend", "correlation"].includes(target.analysis?.operation.kind)) {
      target = { ...target, timeMode: "range" };
      delete target.bucketSeconds;
      if (target.equation) {
        target.equation = { ...target.equation };
        delete target.equation.bucketSeconds;
      }
      if (target.analysis) {
        target.analysis = { ...target.analysis };
        delete target.analysis.bucketSeconds;
      }
    }
    return { id, title, description, type: stat ? "stat" : "timeseries", datasource, gridPos: { x, y, w, h },
      ...(repeat ? { repeat, repeatDirection: "h", maxPerRow: 3 } : {}),
      fieldConfig: { defaults: { unit, decimals, min, ...(max === undefined ? {} : { max }),
        color: { mode: stat && thresholds ? "thresholds" : "palette-classic" },
        ...(thresholds ? { thresholds: { mode: "absolute", steps: [{ color: "green", value: null }, ...thresholds] } } : {}),
        ...(!stat ? { custom: { lineWidth: 2, fillOpacity: 10, showPoints: "never", spanNulls: false } } : {}),
      }, overrides: [] },
      options: stat ? { reduceOptions: { calcs: ["lastNotNull"], fields: "", values: false }, colorMode: "value", graphMode: "none", textMode: "auto" }
        : { legend: { displayMode: "table", placement: "bottom", calcs: ["lastNotNull"] }, tooltip: { mode: "multi", sort: "desc" } },
      targets: [target],
    };
  };
  const note = (id, title, content, y = 0, h = 4) => ({ id, title, type: "text", gridPos: { x: 0, y, w: 24, h }, options: { mode: "markdown", content } });
  const binding = (name, value) => ({ name, type: "constant", hide: 2, query: value, current: { text: value, value }, options: [{ text: value, value, selected: true }] });
  function variables(anchor) {
    const query = (name, label, queryType, extra = {}, multi = true) => ({ name, label, type: "query", datasource, refresh: 2, sort: 1,
      query: { refId: name, namespaceId: "$namespace", definitionId: "$metric", queryType, ...extra },
      multi, includeAll: multi, allValue: null, options: [], current: multi ? { text: ["All"], value: ["$__all"] } : { text: "region", value: "region" } });
    return { list: [binding("namespace", namespaceId), binding("metric", catalog.metrics[anchor].id),
      query("region", "Region", "label_values", { label: "region" }),
      query("platform", "Platform", "label_values", { label: "platform", filters: [{ label: "region", op: "in", values: ["$region"] }] }),
      query("split", "Split by", "labels", {}, false),
      { name: "granularity", label: "Granularity", type: "interval", query: "30s,1m,5m,15m,1h", auto: false,
        current: { text: "1m", value: "1m" }, options: ["30s", "1m", "5m", "15m", "1h"].map(value => ({ text: value, value, selected: value === "1m" })) },
    ] };
  }
  function dashboard(index, anchor, description, panels) {
    return { uid: DASHBOARDS[index][0], title: DASHBOARDS[index][1], description, tags: ["bayoudb", "starfall-arena", "demo"],
      timezone: "browser", schemaVersion: 39, refresh: "30s", time: { from: "now-1h", to: "now" },
      links: DASHBOARDS.map(([uid, title]) => ({ title, type: "link", url: `/d/${uid}?${"${region:queryparam}"}&${"${platform:queryparam}"}&${"${granularity:queryparam}"}`, keepTime: true, includeVars: false, targetBlank: false })),
      templating: variables(anchor), panels };
  }
  const analytics = dashboard(0, "match_minutes", "Player populations, distributions, array extraction, and chart formulas from the same game events.", [
    note(100, "Welcome to Starfall Arena", "A fictional multiplayer game: **US leans PC/console, Europe PC, AP South mobile**. A day runs in one hour, with staggered evening peaks. Every 20 minutes a **double-XP event** lifts activity (minutes 11–17); **eu-west / mobile** suffers an incident (minutes 5–10). The cycle follows epoch time.\n\nUse **Region → Platform**, **Split by**, and **Granularity**. Stats merge the whole selected range. Switch dashboards above; filters travel with you. All values are synthetic demo traffic."),
    panel(1, "Active players", "Distinct players with completed sessions in the selected time range, not concurrent users (CCU). Platform populations partly overlap, so filtering reduces the count while distinct totals still merge rather than sum. See Live Ops for concurrency.", 0, 4, 6, 4, "none", metric("active_players", ["approx_distinct"]), { stat: true, decimals: 0 }),
    panel(2, "Completed sessions", "Count observations from a numeric metric across the whole range.", 6, 4, 6, 4, "short", metric("session_minutes", ["count"]), { stat: true, decimals: 0 }),
    panel(3, "p95 session length", "Distribution across the entire range, not an average of bucket percentiles.", 12, 4, 6, 4, "m", metric("session_minutes", [{ kind: "percentiles", values: [0.95] }]), { stat: true }),
    panel(4, "Crash rate · saved equation", "100 × sum(crashed_sessions) / count(crashed_sessions). Open the equation in BayouDB to inspect its pins and alignment.", 18, 4, 6, 4, "percent", saved("crash_rate_pct"), { stat: true, thresholds: [{ color: "orange", value: 3 }, { color: "red", value: 8 }] }),
    panel(5, "Session activity by cohort", "Counts by an event-scoped label; double XP increases activity.", 0, 8, 12, 8, "short", metric("session_minutes", ["count"], ["cohort"])),
    panel(6, "Match duration by ${split:text}", "Dynamic grouping with average and maximum; choose mode, map, region, or platform.", 12, 8, 12, 8, "m", metric("match_minutes", ["avg", "max"], ["$split"])),
    panel(7, "Damage per hero", "One match event fans out over results[]. Values and hero labels are item-scoped; region/platform are copied from the event.", 0, 16, 12, 8, "short", metric("hero_damage", ["avg"], ["hero"])),
    panel(8, "Win rate by hero · chart formula", "Panel-owned formula A × 100, where A is avg(hero_wins). Edit Formula to experiment without creating a catalog equation.", 12, 16, 12, 8, "percent", formula("A * 100", "Win rate", [["hero_wins", "avg", ["hero"]]]), { max: 100 }),
    panel(9, "Player share of selected population · chart formula", "A = distinct players per region/platform; B = distinct players across the selected population. B broadcasts to every A group. Players overlap across platforms, so shares need not sum to 100%.", 0, 24, 12, 8, "percent", formula("A / B * 100", "Player share", [["active_players", "approx_distinct", ["region", "platform"]], ["active_players", "approx_distinct", []]])),
    panel(10, "Unique match players by hero", "String values extracted from results[] become distinct players per hero. Players can appear on multiple heroes.", 12, 24, 12, 8, "short", metric("match_players", ["approx_distinct"], ["hero"])),
    note(102, "Audience intelligence · find the conversion gap", "**Where is the active audience that has not purchased?** Compare player identities across session and purchase streams, within the selected time range and filters. Use the regional gap to size a promotion audience.\n\nThese are approximate set counts, not a list of people or an ordered conversion funnel. A purchase may occur before or after a session. Small intersections can have larger relative error.", 32, 5),
    panel(20, "Active players without a purchase", "Approximate set difference: session player IDs minus successful-purchase player IDs, by region. This measures the selected window, not lifetime non-payers.", 0, 37, 8, 6, "short", analysis({ kind: "set", output: "difference", identityDomain: "starfall_player_id" }, "Active non-payers", [["active_players", "approx_distinct"], ["paying_players", "approx_distinct"]], ["region"]), { stat: true, decimals: 0 }),
    panel(21, "Active players with a purchase", "Approximate intersection of session and successful-purchase identities by region. Both inputs use the same player ID domain and dashboard filters.", 8, 37, 8, 6, "short", analysis({ kind: "set", output: "intersection", identityDomain: "starfall_player_id" }, "Active payers", [["active_players", "approx_distinct"], ["paying_players", "approx_distinct"]], ["region"]), { stat: true, decimals: 0 }),
    panel(22, "Players who purchased (%)", "Distinct paying players / distinct active players × 100 by region, merged over the selected range with the same filters. Demo purchasers come from the active population. This measures purchases during this window, not lifetime conversion. Distinct estimates may differ slightly from the adjacent set counts.", 16, 37, 8, 6, "percent", formula("A / B * 100", "Payer conversion", [["paying_players", "approx_distinct", ["region"]], ["active_players", "approx_distinct", ["region"]]]), { stat: true, max: 100 }),
    note(101, "Build a metric live", "In BayouDB, open **Starfall Arena events** and pick **session_ended**. Create `client_fps` from `device.fps`, labeled by `region`, `platform`, and `device.tier`. Or choose **match_completed**, array **results**, value `item.healing`, with item label `hero`. These fields already stream every five seconds. New metrics collect from creation onward; the catalog is a sample, not an event replay store.", 43),
  ]);
  const economy = dashboard(1, "net_revenue_usd", "Revenue, paying populations, stored equations, and new economy metrics from existing events.", [
    note(100, "Economy & monetization", "**Completed purchases only:** net revenue excludes declined transactions and deducts discounts plus a 30% platform fee. Purchasers come from the session population. The double-XP window shifts the offer mix toward event bundles.\n\nSaved equations live in BayouDB; chart formulas live in this dashboard. Edit either to explore the same data."),
    panel(1, "Net revenue", "Sum of net USD receipts over the selected range.", 0, 4, 6, 4, "currencyUSD", metric("net_revenue_usd", ["sum"]), { stat: true, decimals: 2 }),
    panel(2, "Paying players", "Approximate distinct player IDs from successful purchases.", 6, 4, 6, 4, "short", metric("paying_players", ["approx_distinct"]), { stat: true, decimals: 0 }),
    panel(3, "Revenue per payer · saved equation", "Range revenue divided by range distinct payers, not the average of time-bucket ratios.", 12, 4, 6, 4, "currencyUSD", saved("revenue_per_payer_usd"), { stat: true, decimals: 2 }),
    panel(4, "Payer conversion · chart formula", "Distinct payers / distinct active players × 100 within the same range and filters.", 18, 4, 6, 4, "percent", formula("A / B * 100", "Payer conversion", [["paying_players", "approx_distinct"], ["active_players", "approx_distinct"]]), { stat: true }),
    panel(5, "Revenue by ${split:text}", "Sum net receipts by offer, region, or platform. Revenue per bucket changes with Granularity.", 0, 8, 12, 8, "currencyUSD", metric("net_revenue_usd", ["sum"], ["$split"])),
    panel(6, "Revenue per payer by region", "Saved equation with aligned regional dimensions; inputs are pinned to metric versions.", 12, 8, 12, 8, "currencyUSD", saved("revenue_per_payer_usd", ["region"])),
    panel(7, "Net transaction value · p50 / p95", "Percentiles are merged from stored distributions, independent of revenue sums.", 0, 16, 12, 8, "currencyUSD", metric("net_revenue_usd", [{ kind: "percentiles", values: [0.5, 0.95] }])),
    panel(8, "Revenue per active player · chart formula", "A = sum revenue; B = distinct players; both grouped by region. A / B is a panel-owned formula.", 12, 16, 12, 8, "currencyUSD", formula("A / B", "Revenue per active player", [["net_revenue_usd", "sum", ["region"]], ["active_players", "approx_distinct", ["region"]]])),
    note(102, "Offer intelligence · what sells during double XP?", "**Does the promotion change what players buy?** The popular-offer panels count successful purchases. During minutes 11–17 of each 20-minute cycle, event bundles replace skins and coin packs. Compare their timing with revenue above to separate purchase frequency from dollars earned.\n\nTop values are estimated heavy hitters; absent categories are unknown, not zero. The new offer metric begins collecting on the next demo seed; existing history is not replayed.", 24, 5),
    panel(20, "Most purchased offers", "Estimated successful-purchase count per offer across the selected range, not revenue or unique buyers. Top values carry estimate error and total observations in query metadata.", 0, 29, 12, 8, "none", metric("purchased_offers", [{ kind: "top_values", limit: 4 }]), { stat: true, decimals: 0 }),
    panel(21, "Offer mix through the promotion", "Top offer counts per bucket. Look for event_bundle during double XP; gaps indicate no returned category, not a zero observation. Counts depend on the selected granularity.", 12, 29, 12, 8, "short", metric("purchased_offers", [{ kind: "top_values", limit: 4 }])),
    note(101, "Live demo: currency sources and sinks", "The catalog already contains **economy_transaction**. Create `coin_sources`: value `economy.amount`, filter `economy.direction == \"source\"`; then `coin_sinks` with `\"sink\"`. Label by `region` and `platform`. Add a chart formula **A − B** with sum inputs to measure net currency creation.\n\nOther untouched fields: purchase gross/discount amounts, payment provider, quest attempts/rewards, and player acquisition channel. No producer changes are needed.", 37, 5),
  ]);
  const operations = dashboard(2, "queue_seconds", "Latency, error budgets, sampled gauges, and a recurring regional game-service incident.", [
    note(100, "Live operations · find the incident", "Every 20 minutes, **eu-west / mobile** develops high server frame time, CPU pressure, queue delay, and crashes for five minutes. Filter to that segment and correlate the signals. **Double XP** (minutes 11–17) raises activity without the same error spike.\n\nConcurrency and capacity are sampled gauges: use **last per shard**. Requests and errors are interval deltas: sum them across time."),
    panel(1, "p99 queue wait", "99th percentile wait over the selected range.", 0, 4, 6, 4, "s", metric("queue_seconds", [{ kind: "percentiles", values: [0.99] }]), { stat: true, thresholds: [{ color: "orange", value: 10 }, { color: "red", value: 20 }] }),
    panel(2, "Server error rate · saved equation", "100 × sum error deltas / sum request deltas.", 6, 4, 6, 4, "percent", saved("server_error_rate_pct"), { stat: true, thresholds: [{ color: "orange", value: 1 }, { color: "red", value: 5 }] }),
    panel(3, "p99 server frame time", "16.67 ms is the target budget for a 60 Hz server.", 12, 4, 6, 4, "ms", metric("server_tick_ms", [{ kind: "percentiles", values: [0.99] }]), { stat: true, thresholds: [{ color: "orange", value: 16.67 }, { color: "red", value: 33.33 }] }),
    panel(4, "Crash rate · saved equation", "Session crashes track the same regional incident as queue and server pressure.", 18, 4, 6, 4, "percent", saved("crash_rate_pct"), { stat: true }),
    panel(5, "Queue latency by ${split:text}", "Dynamic grouping; p50 and p99 show tail behavior beyond averages.", 0, 8, 12, 8, "s", metric("queue_seconds", [{ kind: "percentiles", values: [0.5, 0.99] }], ["$split"])),
    panel(6, "Server errors by region and platform", "Stored equation aligns both deltas on region and platform before division.", 12, 8, 12, 8, "percent", saved("server_error_rate_pct", ["region", "platform"])),
    panel(7, "CPU pressure by shard", "Maximum sampled CPU in each bucket; three platforms per region.", 0, 16, 12, 8, "percent", metric("server_cpu_pct", ["max"], ["region", "platform"]), { max: 100 }),
    panel(8, "Capacity used · chart formula", "last(concurrent_players) / last(server_capacity) × 100 at each region/platform shard. This does not sum gauge observations.", 12, 16, 12, 8, "percent", formula("A / B * 100", "Capacity used", [["concurrent_players", "last", ["region", "platform"]], ["server_capacity", "last", ["region", "platform"]]]), { max: 100 }),
    panel(9, "Concurrent players by shard", "Regional populations and platform preferences set the scale; staggered local evenings and double XP drive activity. Latest gauge per shard and bucket, never summed over time.", 0, 24, 12, 8, "short", metric("concurrent_players", ["last"], ["region", "platform"])),
    panel(10, "Server frame-time variability", "Standard deviation demonstrates distribution spread during the incident.", 12, 24, 12, 8, "ms", metric("server_tick_ms", ["stddev"], ["region"])),
    note(102, "Incident intelligence · impact, diagnosis, and direction", "**Filter Region to eu-west and Platform to mobile.** A 95% crash-free-session objective allows 5% crashes: burn above **1×** spends that allowance faster than the target rate. The recurring incident should stand out in the burn chart.\n\nCPU/queue correlation helps choose what to investigate; it does not establish causation. The fitted CPU line summarizes direction over the selected window, not a capacity forecast. Both SLO inputs come from the same 0/1 session metric, so their coverage matches. The new metric collects from the next demo seed.", 32, 5),
    panel(20, "Crash-free · target 95%", "Sum of crash-free 0/1 session observations divided by their count over the selected range. Counts merge before division; both inputs have identical coverage, including on an upgraded demo.", 0, 37, 6, 6, "percentunit", analysis({ kind: "slo", output: "compliance", objective: .95 }, "Crash-free sessions", [["crash_free_sessions", "sum"], ["crash_free_sessions", "count"]]), { stat: true, max: 1, decimals: 2 }),
    panel(21, "Budget burn · limit 1×", "(1 − crash-free sessions / all sessions) / (1 − 0.95). Above 1× means the selected range exceeds the allowed crash fraction. This is a selected-window calculation, not a monthly budget forecast.", 6, 37, 6, 6, "suffix:×", analysis({ kind: "slo", output: "burn_rate", objective: .95 }, "Burn rate", [["crash_free_sessions", "sum"], ["crash_free_sessions", "count"]]), { stat: true, decimals: 2, thresholds: [{ color: "orange", value: 1 }, { color: "red", value: 5 }] }),
    panel(22, "Does CPU track queue delay?", "Pearson correlation between bucket-average CPU and bucket-average queue wait by region. +1 is positive association, 0 little linear association, −1 negative association. At least three paired buckets are required; constant series have no result. Filter Platform=mobile to isolate the affected population.", 12, 37, 12, 6, "none", analysis({ kind: "correlation" }, "CPU / queue correlation", [["server_cpu_pct", "avg"], ["queue_seconds", "avg"]], ["region"]), { stat: true, min: -1, max: 1, decimals: 2 }),
    panel(23, "When did we overspend the crash allowance?", "Burn rate per region/platform shard. The 1× line is the allowed rate; eu-west/mobile spikes during the recurring incident. The 95% objective is a demo target; small samples can be noisy even outside the incident.", 0, 43, 12, 8, "suffix:×", analysis({ kind: "slo", output: "burn_rate", objective: .95 }, "Burn rate", [["crash_free_sessions", "sum"], ["crash_free_sessions", "count"]], ["region", "platform"]), { thresholds: [{ color: "orange", value: 1 }, { color: "red", value: 5 }] }),
    panel(24, "CPU pressure · observed and fitted", "Average CPU by region plus a fitted linear trend over the same buckets. Use a short window to distinguish a sustained rise from an isolated spike. The accelerated daily cycle means extrapolating this line is not a reliable forecast.", 12, 43, 12, 8, "percent", metric("server_cpu_pct", ["avg"], ["region"]), { max: 100 }),
    panel(11, "Queue wait · ${region:text}", "Repeated panel with a scoped regional filter; Platform remains active.", 0, 51, 8, 8, "s", metric("queue_seconds", ["avg", "max"], ["platform"]), { repeat: "region" }),
    note(101, "Live demo: investigate a fresh signal", "Create `packet_loss_pct` from **session_ended → network.packet_loss_pct** or `match_skill_spread` from **match_completed → matchmaking.skill_spread**. Both correlate with the incident. For a descriptor demo, inspect the unmatched **player_feedback** shape and index `telemetry`; its `feedback.rating` is ready to measure.", 59),
  ]);
  const cpuTrend = operations.panels.find(panel => panel.id === 24);
  cpuTrend.targets.push({ ...analysis({ kind: "trend", output: "line" }, "Fitted CPU", [["server_cpu_pct", "avg"]], ["region"]), refId: "B" });
  cpuTrend.fieldConfig.overrides.push({ matcher: { id: "byFrameRefID", options: "B" }, properties: [
    { id: "custom.lineStyle", value: { fill: "dash", dash: [6, 4] } }, { id: "custom.fillOpacity", value: 0 },
  ] });
  // Explicit overrides take precedence over datasource-provided display names.
  const labelNames = (panel, label) => panel.fieldConfig.overrides.push({ matcher: { id: "byType", options: "number" }, properties: [
    { id: "displayName", value: `\${__field.labels.${label}}` },
  ] });
  for (const id of [20, 21, 22]) labelNames(analytics.panels.find(panel => panel.id === id), "region");
  for (const id of [20, 21]) labelNames(economy.panels.find(panel => panel.id === id), "bayou_category");
  labelNames(operations.panels.find(panel => panel.id === 22), "region");
  for (const [region, color] of [["ap-south", "green"], ["eu-west", "yellow"], ["us-east", "blue"]]) {
    cpuTrend.fieldConfig.overrides.push({ matcher: { id: "byRegexp", options: `.*region=${region}.*` }, properties: [
      { id: "color", value: { mode: "fixed", fixedColor: color } },
    ] });
  }
  operations.panels.find(panel => panel.id === 23).fieldConfig.defaults.custom.thresholdsStyle = { mode: "line" };
  return [analytics, economy, operations];
}
