// Live load generator for the seeded Starfall Arena demo (just demo --release).
// Reuses the demo simulation: all 18 base metrics, array fan-out, purchase
// filters, string distincts, plus catalog-only and unmatched event families.
//
// Usage:
//   k6 run -e BAYOU_INGEST_KEY=byu_… scripts/ingest-load.k6.js
//
// Knobs (all optional env vars):
//   MODE         rate (default) or max (unthrottled VU loop)
//   BASE_URL     ingest base URL          (default http://127.0.0.1:8080)
//   RATE         requests per second in rate mode (default 200)
//   VUS          concurrent loops in max mode (default 50)
//   BATCH_SIZE   events per request       (default 50 → 10k events/s at the default rate)
//   DURATION     how long to run          (default 30s)
//   ACK          optional acknowledgement mode: committed or buffered
//   SCALE        queue-wait multiplier (default 1; use 3 for SaaS Northstar)
//   PREALLOCATED_VUS / MAX_VUS override the rate-mode worker limits
// `MODE=max` does not pace requests: every VU sends the next batch as soon as
// the prior response arrives. Increase VUS until the client or endpoint
// saturates; watch `http_req_failed`, `checks_failed`, and latency.
//
// Producers are advised to batch. Requests are gzip-compressed, and the endpoint
// caps a request at 10,000 events / 16 MiB after decoding, so throughput is
// driven with BATCH_SIZE, not just RATE.
// Traffic repeats the current simulation tick at the requested load. It adds
// real metric writes to the demo: counts/sums rise, while player IDs and label
// cardinality stay bounded. This is a write-path benchmark, not gameplay replay.

import http from "k6/http";
import { check } from "k6";
import { Counter, Trend } from "k6/metrics";
import { gameEvents, TICK_MS } from "./demo-game.mjs";

const BASE_URL = (__ENV.BASE_URL || "http://127.0.0.1:8080").replace(/\/+$/, "");
const API_KEY = __ENV.BAYOU_INGEST_KEY || "";
const MODE = __ENV.MODE || "rate";
const RATE = positiveInteger("RATE", 200);
const VUS = positiveInteger("VUS", 50);
const BATCH_SIZE = positiveInteger("BATCH_SIZE", 50, 10_000);
const DURATION = __ENV.DURATION || "30s";
const ACK = __ENV.ACK || "";
const SCALE = Number(__ENV.SCALE || 1);
const PREALLOCATED_VUS = positiveInteger("PREALLOCATED_VUS", Math.max(10, Math.ceil(RATE / 10)));
const MAX_VUS = positiveInteger("MAX_VUS", Math.max(50, RATE, PREALLOCATED_VUS));

function positiveInteger(name, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  const value = Number(__ENV[name] || fallback);
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error(`${name} must be an integer between 1 and ${maximum}.`);
  }
  return value;
}

if (!API_KEY) {
  throw new Error("Set BAYOU_INGEST_KEY to an ingest API key (k6 run -e BAYOU_INGEST_KEY=byu_… …).");
}
if (MODE !== "rate" && MODE !== "max") {
  throw new Error(`MODE must be "rate" or "max", received ${MODE}.`);
}
if (ACK && ACK !== "committed" && ACK !== "buffered") {
  throw new Error(`ACK must be "committed" or "buffered", received ${ACK}.`);
}
if (!Number.isFinite(SCALE) || SCALE <= 0) throw new Error("SCALE must be a positive finite number.");
if (MAX_VUS < PREALLOCATED_VUS) throw new Error("MAX_VUS must be at least PREALLOCATED_VUS.");

const blast = MODE === "max"
  ? {
      executor: "constant-vus",
      vus: VUS,
      duration: DURATION,
      gracefulStop: "30s",
    }
  : {
      executor: "constant-arrival-rate",
      rate: RATE,
      timeUnit: "1s",
      duration: DURATION,
      preAllocatedVUs: PREALLOCATED_VUS,
      maxVUs: MAX_VUS,
    };

export const options = {
  scenarios: { blast },
  thresholds: {
    http_req_failed: ["rate==0"],
    checks: ["rate==1"],
    ...(MODE === "rate" ? { dropped_iterations: ["count==0"] } : {}),
  },
};

const sentEvents = new Counter("ingest_sent_events");
const acceptedEvents = new Counter("ingest_accepted_events");
const rejectedEvents = new Counter("ingest_rejected_events");
const acknowledgedEvents = new Counter("ingest_acknowledged_events");
const acknowledgedRows = new Counter("ingest_acknowledged_rows");
const failedBatches = new Counter("ingest_failed_batches");
const ackLatency = new Trend("ingest_ack_ms", true);

const params = {
  compression: "gzip",
  headers: {
    Authorization: `Bearer ${API_KEY}`,
    "Content-Type": "application/json",
  },
  timeout: "30s",
  redirects: 0,
  responseCallback: http.expectedStatuses(200),
};

const ingestUrl = `${BASE_URL}/ingest${ACK ? `?ack=${ACK}` : ""}`;

// Cache one simulation tick per VU, then walk the entire mix. Restarting at
// index zero for each batch would bias small batches toward the first region.
let tick = -1;
let pool = [];
let cursor = 0;
function batch() {
  const currentTick = Math.floor(Date.now() / TICK_MS);
  if (currentTick !== tick) {
    tick = currentTick;
    pool = gameEvents(currentTick * TICK_MS, SCALE).map(event => JSON.stringify(event));
    cursor = Math.floor(Math.random() * pool.length);
  }
  const events = new Array(BATCH_SIZE);
  for (let i = 0; i < events.length; i += 1) {
    events[i] = pool[cursor];
    cursor = (cursor + 1) % pool.length;
  }
  return `[${events.join(",")}]`;
}

function report(response) {
  try { return response.json(); } catch { return null; }
}

function fullyAcknowledged(response, body, size) {
  return response.status === 200 && body !== null && body.accepted === size &&
    Array.isArray(body.rejected) && body.rejected.length === 0 &&
    Number.isSafeInteger(body.rows) && body.rows >= 0 &&
    Array.isArray(body.groups) && (body.rows === 0 || body.groups.length > 0) &&
    body.groups.every(group => ACK === "buffered" ? group.buffered === true : group.committed === true) &&
    (!body.unwritable_rows || body.unwritable_rows.length === 0);
}

export function setup() {
  // One real full-tick write detects a valid key aimed at an unseeded tenant.
  // Accepted events alone do not prove that any metric extraction happened.
  const events = gameEvents(Date.now(), SCALE);
  const response = http.post(ingestUrl, JSON.stringify(events), params);
  const body = report(response);
  if (!fullyAcknowledged(response, body, events.length) || body.rows === 0) {
    throw new Error(`Demo preflight failed (HTTP ${response.status}). Start just demo --release, wait for seeding, and use that tenant's ingest key. Response: ${String(response.body).slice(0, 300)}`);
  }
  console.log(`Starfall Arena: ${MODE} mode, batch=${BATCH_SIZE}, ack=${ACK || "committed"}; preflight extracted ${body.rows} rows from ${events.length} events.`);
}

export default function () {
  const payload = batch();
  sentEvents.add(BATCH_SIZE);
  const response = http.post(ingestUrl, payload, params);
  const body = report(response);

  const ok = check(response, {
    "status 200": (r) => r.status === 200,
    "batch fully acknowledged": (r) => fullyAcknowledged(r, body, BATCH_SIZE),
  });

  // Validation acceptance is separate from delivery. A 207 may have accepted
  // every event but failed some writes; an HTTP timeout has an unknown outcome.
  if (body && Number.isSafeInteger(body.accepted)) acceptedEvents.add(body.accepted);
  if (body && Array.isArray(body.rejected)) rejectedEvents.add(body.rejected.length);
  failedBatches.add(ok ? 0 : 1);
  if (ok) {
    acknowledgedEvents.add(BATCH_SIZE);
    acknowledgedRows.add(body.rows);
    ackLatency.add(response.timings.duration);
  }
  // Never retry or log each failed batch: retries inflate aggregates, and a
  // stream of console errors can turn a server benchmark into a client bottleneck.
}
