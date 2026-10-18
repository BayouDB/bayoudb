// Starfall Arena: a deterministic, accelerated multiplayer-game workload.
// IDs are synthetic. Player IDs are values, never high-cardinality labels.
export const GAME = "starfall_arena";
export const TICK_MS = 5_000;
export const PLAYER_DAY_MS = 24 * 60 * 60_000;
export const HISTORY_MS = PLAYER_DAY_MS;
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

// A simulated day takes one real hour, so every initial history window shows
// different local evening peaks. Offsets are fictional regional profiles, not
// civil time zones. Platform counts below exclude the shared regional players.
const SIMULATED_DAY_MS = 60 * 60_000;
const REGION_PROFILES = [
  { utcOffset: -5, shared: 40, exclusive: [260, 180, 80] }, // US: PC / console
  { utcOffset: 1, shared: 30, exclusive: [180, 90, 60] }, // Europe: PC
  { utcOffset: 5.5, shared: 60, exclusive: [120, 60, 560] }, // AP South: mobile
];
const SESSION_SECONDS = [24 * 60, 30 * 60, 14 * 60];
// Stable disjoint roster slots, with 20% eligible payers in each pool. Shared IDs
// keep distinct-state merging interesting without equalizing every platform.
const POPULATIONS = REGION_PROFILES.map(profile => {
  let cursor = 0;
  const allocate = size => {
    const payers = { start: cursor, size: size / 5 };
    const others = { start: cursor + payers.size, size: size - payers.size };
    cursor += size;
    return { payers, others, size };
  };
  return { shared: allocate(profile.shared), platforms: profile.exclusive.map(allocate) };
});
const modulo = (value, divisor) => ((value % divisor) + divisor) % divisor;

function rosterPlayer(region, slot, payer, day) {
  const seed = Math.imul(region + 1, 0x45d9f3b) ^ Math.imul(slot + 1, 0x119de1f3);
  const profile = random(seed);
  const recurring = profile() < 0.15;
  const draw = profile();
  // Payers skew toward longer stays. These are illustrative synthetic habits,
  // not industry retention targets. Lifetimes vary to avoid lockstep turnover.
  const thresholds = payer ? [0.12, 0.37, 0.70] : [0.40, 0.70, 0.90];
  const lifetime = draw < thresholds[0] ? 1 : draw < thresholds[1] ? 2 + Math.floor(profile() * 3)
    : draw < thresholds[2] ? 5 + Math.floor(profile() * 5) : 21 + Math.floor(profile() * 15);
  const phase = Math.floor(profile() * (recurring ? 7 : lifetime));
  const age = recurring ? 30 : modulo(day + phase, lifetime);
  // Recurring members take staggered weekly breaks (five days on / two off).
  // Another member fills the slot during the break; both keep their IDs on return.
  const generation = recurring ? (modulo(day + phase, 7) < 5 ? 0 : 1) : day - age;
  const traits = random(seed ^ Math.imul(generation + 1, 0x27d4eb2d));
  return {
    id: `player-${region}-${slot}-${recurring ? `regular-${generation}` : generation}`,
    level: Math.min(60, 1 + Math.floor(traits() * 10) + age * 2),
    cohort: age === 0 ? "new" : age < 7 ? "returning" : "veteran",
    acquisition: pick(traits, ["organic", "creator", "paid_social"]), battle_pass: traits() < 0.4,
  };
}

// Cache only one day's small roster. Rebuilding for an earlier timestamp is
// deterministic, so history, live traffic, restarts, and out-of-order calls agree.
let rosterDay, roster;
function playerRoster(timestamp) {
  const day = Math.floor(timestamp / PLAYER_DAY_MS);
  if (day !== rosterDay) {
    roster = POPULATIONS.map((population, region) => [population.shared, ...population.platforms].flatMap(pool =>
      Array.from({ length: pool.size }, (_, index) => rosterPlayer(region, pool.payers.start + index, index < pool.payers.size, day))));
    rosterDay = day;
  }
  return roster;
}

function playerSlot(region, platform, tick, index) {
  const shared = (tick + index) % 4 === 0;
  const payer = index === 0;
  const population = shared ? POPULATIONS[region].shared : POPULATIONS[region].platforms[platform];
  const pool = population[payer ? "payers" : "others"];
  const sequence = shared ? Math.floor(tick / 4) : Math.floor(tick * 3 / 4);
  // Count positions within each pool so a large match cannot repeat an ID.
  const sharedSlots = Math.floor((index + tick % 4) / 4);
  const position = shared ? sharedSlots : index - sharedSlots;
  return pool.start + (sequence + platform * 7 + position) % pool.size;
}

/** A complete tick is also the replay unit. History and live use this same model. */
export function gameEvents(timestamp = Date.now(), scale = 1) {
  const at = Math.floor(timestamp / TICK_MS) * TICK_MS;
  const tick = at / TICK_MS;
  const activeRoster = playerRoster(at);
  const minute = (tick % 240) / 12;
  const festival = minute >= 11 && minute < 17;
  const events = [];
  for (const [r, region] of REGIONS.entries()) for (const [p, platform] of PLATFORMS.entries()) {
    const rng = random(tick * 31 + r * 307 + p * 101);
    const incident = region === "eu-west" && platform === "mobile" && minute >= 5 && minute < 10;
    const localHour = (at % SIMULATED_DAY_MS) / SIMULATED_DAY_MS * 24 + REGION_PROFILES[r].utcOffset;
    const dailyActivity = 0.35 + 0.65 * (1 + Math.cos((localHour - 20) * Math.PI / 12)) / 2;
    const pulse = 1 + 0.06 * Math.sin(tick / 17 + r + p) + 0.03 * Math.sin(tick / 7 + p * 2);
    const population = POPULATIONS[r].shared.size + POPULATIONS[r].platforms[p].size;
    const concurrent = Math.round(population * (0.18 + 0.32 * dailyActivity) * pulse * (festival ? 1.3 : 1) * (incident ? 0.72 : 1));
    const capacity = Math.ceil(population * 0.75 / 10) * 10;
    const utilization = concurrent / capacity;
    // Expected departures follow CCU and mean session length in accelerated
    // game time. Keep three sessions so every tick has live-authoring samples.
    const gameSecondsPerTick = TICK_MS / SIMULATED_DAY_MS * 24 * 60 * 60;
    const sessionCount = Math.max(3, Math.floor(concurrent * gameSecondsPerTick / SESSION_SECONDS[p] + rng()));
    const context = { game: GAME, timestamp: at, region, platform, build: "1.8.2", season: "eclipse", live_event: festival ? "double_xp" : "standard" };
    const base = (eventName) => ({ ...context, eventName });
    const players = Array.from({ length: sessionCount }, (_, i) => ({ ...activeRoster[r][playerSlot(r, p, tick, i)] }));
    for (const player of players) events.push({
      ...base("session_ended"), player,
      session: { duration_seconds: round(SESSION_SECONDS[p] * (0.6 + rng() * 0.8)), crashed: rng() < (incident ? 0.24 : 0.025),
        matches_played: 1 + Math.floor(rng() * 5), tutorial_completed: rng() > 0.18 },
      device: { tier: platform === "mobile" ? pick(rng, ["low", "mid", "high"]) : "high", fps: round(incident ? 23 + rng() * 15 : 50 + rng() * 70), memory_mb: Math.round(700 + rng() * 1200) },
      network: { rtt_ms: round(25 + r * 25 + rng() * 30 + (incident ? 140 : 0)), packet_loss_pct: round(rng() * (incident ? 8 : 0.5)) },
    });
    for (let offset = 0; offset < players.length; offset += 6) {
      const mode = pick(rng, ["ranked", "casual", "arena"]);
      events.push({
        ...base("match_completed"),
        match: { id: `match-${tick}-${r}-${p}-${offset / 6}`, mode, map: pick(rng, ["sky_forge", "moon_ruins", "ember_port"]), duration_seconds: round(360 + rng() * 600), overtime: rng() < 0.12 },
        matchmaking: { wait_ms: round((700 + rng() * 3000 + utilization * 3500 + (incident ? 20_000 : 0)) * scale), skill_spread: Math.round(30 + rng() * (incident ? 500 : 120)), backfill: rng() < 0.15 },
        results: players.slice(offset, offset + 6).map((player, i) => ({ player_id: player.id, hero: pick(rng, ["nova", "bastion", "wraith", "sol"]), role: pick(rng, ["damage", "support", "tank"]),
          won: i % 2 === tick % 2, damage: round(800 + rng() * 4200), healing: round(rng() * 2000), kills: Math.floor(rng() * 15), deaths: Math.floor(rng() * 9), assists: Math.floor(rng() * 18), afk_seconds: rng() < 0.1 ? Math.floor(rng() * 90) : 0, rewards: { xp: festival ? 800 : 400, coins: 120 } })),
      });
    }
    // One successful purchase per tick keeps a freshly started demo queryable in
    // every segment. Extra attempts and offer mix shift during double XP.
    const attempts = 1 + Math.floor(players.length * (festival ? 0.14 : 0.07) + rng());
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
    const requests = Math.round(concurrent * (1.8 + rng() * 0.4));
    events.push({ ...base("server_heartbeat"), server: {
      shard: `${region}-${platform}-01`, concurrent_players: concurrent, capacity,
      cpu_percent: round(incident ? 89 + rng() * 9 : 15 + utilization * 70 + rng() * 5),
      tick_ms: round(incident ? 35 + rng() * 25 : 7 + utilization * 9 + rng() * 4), requests,
      errors: Math.round(requests * (incident ? 0.06 + rng() * 0.04 : rng() * 0.006)),
      memory_mb: Math.round(900 + concurrent * 3 + rng() * 80), bandwidth_mbps: round(concurrent * (0.07 + rng() * 0.02)), deployments: { ring: "canary", version: "1.8.2" },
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
  metric("match_players", "match_completed", "item.player_id", "One string per result; approximate distinct players across match results.", { valueType: "string", rowSource: { kind: "array", expression: "results" }, labels: [...common, label("hero", "hero", "item"), label("mode", "match.mode")] }),
  metric("hero_damage", "match_completed", "item.damage", "Array extraction: one damage value per player, with event and item labels.", { rowSource: { kind: "array", expression: "results" }, labels: [...common, label("hero", "hero", "item"), label("role", "role", "item")] }),
  metric("hero_wins", "match_completed", "item.won ? 1 : 0", "Array results become 0/1 values; average × 100 is win rate.", { rowSource: { kind: "array", expression: "results" }, labels: [...common, label("hero", "hero", "item")] }),
  metric("net_revenue_usd", "purchase_attempted", "commerce.net_usd", "Net receipts after discount and platform fee; declined purchases are filtered out.", { filterExpression: 'commerce.status == "completed"', labels: [...common, label("offer", "commerce.offer")] }),
  metric("paying_players", "purchase_attempted", "player.id", "Distinct successful purchasers; a subset of the session population.", { valueType: "string", filterExpression: 'commerce.status == "completed"' }),
  metric("purchased_offers", "purchase_attempted", "commerce.offer", "Successful purchase offer names; top values show purchase frequency, not revenue.", { valueType: "string", filterExpression: 'commerce.status == "completed"' }),
  metric("server_tick_ms", "server_heartbeat", "server.tick_ms", "Server frame-time distribution; compare p99 with the 16.67 ms budget."),
  metric("concurrent_players", "server_heartbeat", "server.concurrent_players", "Sampled gauge per region/platform shard. Use last per shard, not sum across time."),
  metric("server_capacity", "server_heartbeat", "server.capacity", "Capacity gauge for each region/platform shard."),
  metric("server_cpu_pct", "server_heartbeat", "server.cpu_percent", "CPU gauge; eu-west/mobile deteriorates during the recurring incident."),
  metric("server_errors", "server_heartbeat", "server.errors", "Errors during this five-second interval (a delta, not a cumulative counter)."),
  metric("server_requests", "server_heartbeat", "server.requests", "Requests during this five-second interval; sums remain meaningful across rollups."),
  metric("crash_free_sessions", "session_ended", "session.crashed ? 0 : 1", "One observation per session: sum counts crash-free sessions, count counts all sessions. Both SLO inputs share identical coverage."),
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
