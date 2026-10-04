// Starfall Arena: a deterministic, accelerated multiplayer-game workload.
// IDs are synthetic. Player IDs are values, never high-cardinality labels.
export const GAME = "starfall_arena";
export const TICK_MS = 5_000;
export const HISTORY_MS = 60 * 60_000;
export const GRANULARITY_SECONDS = 30;
export const TIMESTAMP_SOURCE = { kind: "field", path: "timestamp", encoding: "epochMillis", onFailure: "rejectOutput" };
export const REGIONS = ["us-east", "eu-west", "ap-south"];
export const PLATFORMS = ["pc", "console", "mobile"];
export const EVENT_NAMES = ["session_ended", "match_completed", "purchase_attempted", "server_heartbeat", "quest_completed", "economy_transaction"];

const round = (n) => Math.round(n * 100) / 100;
function random(seed) {
  let n = seed >>> 0;
  return () => {
    n += 0x6D2B79F5;
    let t = Math.imul(n ^ n >>> 15, 1 | n);
    t ^= t + Math.imul(t ^ t >>> 7, 61 | t);
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
const pick = (rng, values) => values[Math.floor(rng() * values.length)];

// Each region has 240 IDs, with 20% payers in every population. The 30 shared
// players demonstrate distinct-state merging without making every platform's
// entire population identical. Remaining IDs belong to just one platform.
const PLATFORM_POPULATIONS = [
  { payers: { start: 6, size: 18 }, others: { start: 72, size: 72 } }, // PC: 120 total
  { payers: { start: 24, size: 14 }, others: { start: 144, size: 56 } }, // console: 100
  { payers: { start: 38, size: 10 }, others: { start: 200, size: 40 } }, // mobile: 80
];
function playerId(region, platform, tick, index) {
  const shared = tick % 4 === 0;
  const payer = index === 0;
  const pool = shared
    ? { start: payer ? 0 : 48, size: payer ? 6 : 24 }
    : PLATFORM_POPULATIONS[platform][payer ? "payers" : "others"];
  const sequence = shared ? Math.floor(tick / 4) : Math.floor(tick * 3 / 4);
  return `player-${region}-${pool.start + (sequence + platform * 7 + index * 17) % pool.size}`;
}

/** A complete tick is also the replay unit. History and live use this same model. */
export function gameEvents(timestamp = Date.now(), scale = 1) {
  const at = Math.floor(timestamp / TICK_MS) * TICK_MS;
  const tick = at / TICK_MS;
  const minute = (tick % 240) / 12;
  const festival = minute >= 11 && minute < 17;
  const events = [];
  for (const [r, region] of REGIONS.entries()) for (const [p, platform] of PLATFORMS.entries()) {
    const rng = random(tick * 31 + r * 307 + p * 101);
    const incident = region === "eu-west" && platform === "mobile" && minute >= 5 && minute < 10;
    const wave = 1 + 0.2 * Math.sin(tick / 55 + r);
    const context = { game: GAME, timestamp: at, region, platform, build: "1.8.2", season: "eclipse", live_event: festival ? "double_xp" : "standard" };
    const base = (eventName) => ({ ...context, eventName });
    const players = Array.from({ length: festival ? 5 : 3 }, (_, i) => ({
      id: playerId(r, p, tick, i),
      level: 1 + Math.floor(rng() * 60), cohort: pick(rng, ["new", "returning", "veteran"]),
      acquisition: pick(rng, ["organic", "creator", "paid_social"]), battle_pass: rng() < 0.4,
    }));
    for (const player of players) events.push({
      ...base("session_ended"), player,
      session: { duration_seconds: round((300 + rng() * 1800) * wave), crashed: rng() < (incident ? 0.24 : 0.025),
        matches_played: 1 + Math.floor(rng() * 5), tutorial_completed: rng() > 0.18 },
      device: { tier: platform === "mobile" ? pick(rng, ["low", "mid", "high"]) : "high", fps: round(incident ? 23 + rng() * 15 : 50 + rng() * 70), memory_mb: Math.round(700 + rng() * 1200) },
      network: { rtt_ms: round(25 + r * 25 + rng() * 30 + (incident ? 140 : 0)), packet_loss_pct: round(rng() * (incident ? 8 : 0.5)) },
    });
    const mode = pick(rng, ["ranked", "casual", "arena"]);
    events.push({
      ...base("match_completed"),
      match: { id: `match-${tick}-${r}-${p}`, mode, map: pick(rng, ["sky_forge", "moon_ruins", "ember_port"]), duration_seconds: round(360 + rng() * 600), overtime: rng() < 0.12 },
      matchmaking: { wait_ms: round((1800 + rng() * 7000 + (incident ? 20_000 : 0)) * scale), skill_spread: Math.round(30 + rng() * (incident ? 500 : 120)), backfill: rng() < 0.15 },
      results: players.map((player, i) => ({ player_id: player.id, hero: pick(rng, ["nova", "bastion", "wraith", "sol"]), role: pick(rng, ["damage", "support", "tank"]),
        won: i % 2 === tick % 2, damage: round(800 + rng() * 4200), healing: round(rng() * 2000), kills: Math.floor(rng() * 15), deaths: Math.floor(rng() * 9), assists: Math.floor(rng() * 18), afk_seconds: rng() < 0.1 ? Math.floor(rng() * 90) : 0, rewards: { xp: festival ? 800 : 400, coins: 120 } })),
    });
    // One successful purchase per tick keeps a freshly started demo queryable in
    // every segment. Extra attempts and offer mix shift during double XP.
    const attempts = 1 + (rng() < (festival ? 0.85 : 0.25) ? 1 : 0);
    for (let attempt = 0; attempt < attempts; attempt++) {
      const offer = pick(rng, festival ? ["event_bundle", "event_bundle", "battle_pass"] : ["skin", "battle_pass", "coin_pack"]);
      const gross = { event_bundle: 14.99, battle_pass: 9.99, skin: 4.99, coin_pack: 2.99 }[offer];
      events.push({ ...base("purchase_attempted"), player: players[0], commerce: {
        transaction_id: `order-${tick}-${r}-${p}-${attempt}`, offer, status: attempt === 0 || rng() > 0.35 ? "completed" : "declined",
        currency: "USD", gross_usd: gross, discount_usd: festival ? 1 : 0,
        net_usd: round((gross - (festival ? 1 : 0)) * 0.7), payment_provider: platform === "mobile" ? "app_store" : "direct",
        items: [{ sku: offer, quantity: 1, rarity: offer === "skin" ? "legendary" : "standard" }],
      } });
    }
    events.push({ ...base("server_heartbeat"), server: {
      shard: `${region}-${platform}-01`, concurrent_players: Math.round((450 + p * 100) * wave * (festival ? 1.5 : 1)), capacity: 1600,
      cpu_percent: round(incident ? 89 + rng() * 9 : 38 + rng() * 20 + (festival ? 15 : 0)),
      tick_ms: round(incident ? 35 + rng() * 25 : 9 + rng() * 6), requests: 150 + Math.floor(rng() * 120),
      errors: incident ? 15 + Math.floor(rng() * 25) : Math.floor(rng() * 3),
      memory_mb: Math.round(1800 + rng() * 400), bandwidth_mbps: round(30 + rng() * 20), deployments: { ring: "canary", version: "1.8.2" },
    } });
    // Deliberately unmeasured event families for live authoring from the catalog.
    events.push({ ...base("quest_completed"), player: players[1], quest: {
      id: pick(rng, ["first_victory", "heal_allies", "daily_matches"]), difficulty: pick(rng, ["normal", "heroic"]),
      duration_seconds: round(60 + rng() * 900), attempts: 1 + Math.floor(rng() * 5), rewards: { xp: festival ? 1000 : 500, coins: 250 },
    } });
    events.push({ ...base("economy_transaction"), player: players[2], economy: {
      currency: "coins", direction: tick % 2 === 0 ? "source" : "sink", amount: tick % 2 === 0 ? 120 : 90,
      reason: tick % 2 === 0 ? "match_reward" : "crafting", balance: 1000 + Math.floor(rng() * 4000), item_rarity: pick(rng, ["common", "rare", "epic"]),
    } });
  }
  // No game/eventName keys: retained as an unmatched shape for descriptor demos.
  events.push({ telemetry: "player_feedback", timestamp: at, feedback: { category: "match_quality", rating: 1 + tick % 5, region: REGIONS[tick % 3], comment: "Synthetic playtest feedback" } });
  return events;
}

const label = (name, path = name, source = "event") => ({ name, path, source });
const common = [label("region"), label("platform")];
function metric(name, eventName, valueExpression, description, extra = {}) {
  return { name, eventName, valueExpression, description, valueType: "numeric", rowSource: { kind: "event" }, labels: common, filterExpression: null, ...extra };
}
export const METRICS = [
  metric("session_minutes", "session_ended", "session.duration_seconds / 60", "Session length in minutes; numeric extraction with unit conversion.", { labels: [...common, label("cohort", "player.cohort")] }),
  metric("active_players", "session_ended", "player.id", "Distinct players with a completed session in the selected window; not concurrent users or retention.", { valueType: "string", labels: [...common, label("cohort", "player.cohort")] }),
  metric("crashed_sessions", "session_ended", "session.crashed ? 1 : 0", "One observation per session: 1 for a crash, 0 otherwise. Sum counts crashes; count counts sessions."),
  metric("queue_seconds", "match_completed", "matchmaking.wait_ms / 1000", "Matchmaking wait; percentile distributions by region, platform, and mode.", { labels: [...common, label("mode", "match.mode")] }),
  metric("match_minutes", "match_completed", "match.duration_seconds / 60", "Completed match duration, split by mode or map.", { labels: [...common, label("mode", "match.mode"), label("map", "match.map")] }),
  metric("match_players", "match_completed", "item.player_id", "One string per result; approximate distinct players across match results.", { valueType: "string", rowSource: { kind: "array", path: "results" }, labels: [...common, label("hero", "hero", "item"), label("mode", "match.mode")] }),
  metric("hero_damage", "match_completed", "item.damage", "Array extraction: one damage value per player, with event and item labels.", { rowSource: { kind: "array", path: "results" }, labels: [...common, label("hero", "hero", "item"), label("role", "role", "item")] }),
  metric("hero_wins", "match_completed", "item.won ? 1 : 0", "Array results become 0/1 values; average × 100 is win rate.", { rowSource: { kind: "array", path: "results" }, labels: [...common, label("hero", "hero", "item")] }),
  metric("net_revenue_usd", "purchase_attempted", "commerce.net_usd", "Net receipts after discount and platform fee; declined purchases are filtered out.", { filterExpression: 'commerce.status == "completed"', labels: [...common, label("offer", "commerce.offer")] }),
  metric("paying_players", "purchase_attempted", "player.id", "Distinct successful purchasers; a subset of the session population.", { valueType: "string", filterExpression: 'commerce.status == "completed"' }),
  metric("server_tick_ms", "server_heartbeat", "server.tick_ms", "Server frame-time distribution; compare p99 with the 16.67 ms budget."),
  metric("concurrent_players", "server_heartbeat", "server.concurrent_players", "Sampled gauge per region/platform shard. Use last per shard, not sum across time."),
  metric("server_capacity", "server_heartbeat", "server.capacity", "Capacity gauge for each region/platform shard."),
  metric("server_cpu_pct", "server_heartbeat", "server.cpu_percent", "CPU gauge; eu-west/mobile deteriorates during the recurring incident."),
  metric("server_errors", "server_heartbeat", "server.errors", "Errors during this five-second interval (a delta, not a cumulative counter)."),
  metric("server_requests", "server_heartbeat", "server.requests", "Requests during this five-second interval; sums remain meaningful across rollups."),
];

export function metricDraft(spec, namespaceId, descriptorId) {
  const { eventName, ...definition } = spec;
  return { ...definition, namespaceId, enabled: true, granularitySeconds: GRANULARITY_SECONDS,
    timestampSource: null, descriptors: [{ descriptorId, keyBinding: [{ path: "eventName", values: [{ type: "string", value: eventName }] }] }] };
}
const input = (slot) => ({ kind: "input", slot });
const binary = (op, left, right) => ({ kind: "binary", op, left, right });
const ratio = binary("/", input(0), input(1));
export const EQUATIONS = [
  { name: "crash_rate_pct", description: "Crashed sessions / all completed sessions × 100. Whole-range stats merge inputs before division.", outputUnit: "percent", sources: [["crashed_sessions", "sum"], ["crashed_sessions", "count"]], formulaAst: binary("*", ratio, { kind: "constant", value: 100 }) },
  { name: "revenue_per_payer_usd", description: "Net revenue / distinct successful purchasers. Distinct states merge at the requested grouping.", outputUnit: "currencyUSD", sources: [["net_revenue_usd", "sum"], ["paying_players", "approx_distinct"]], formulaAst: ratio },
  { name: "server_error_rate_pct", description: "Error deltas / request deltas × 100; aligned by region and platform.", outputUnit: "percent", sources: [["server_errors", "sum"], ["server_requests", "sum"]], formulaAst: binary("*", ratio, { kind: "constant", value: 100 }) },
];
export function equationDraft(spec, namespaceId, metrics) {
  const { sources, ...definition } = spec;
  const dimensions = ["region", "platform"];
  return { ...definition, namespaceId, enabled: true, driverSlot: 0,
    outputDimensions: dimensions.map((name) => ({ id: name, name, driverSourceLabelName: name, driverMappingConfirmed: true })),
    inputs: sources.map(([name, aggregation], slot) => ({ slot, alias: `input_${slot}`, sourceDefinitionId: metrics[name].id,
      sourceMetricVersionId: metrics[name].metricId, aggregation, percentileLevel: null, aggregationConfirmed: true,
      filters: [], labelMappings: dimensions.map((name) => ({ outputDimensionId: name, sourceLabelName: name })),
      confirmedBroadcastDimensionIds: [], missingPolicy: "omit" })),
  };
}
