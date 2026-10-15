// Single-event-type, single-metric ingestion throughput benchmark.
// Setup and chart instructions: scripts/README.md.
//
//   k6 run -e BAYOU_INGEST_KEY=byu_… scripts/ingest-single-metric.k6.js
//
// Uses the same MODE, BASE_URL, RATE, VUS, BATCH_SIZE, DURATION, ACK,
// PREALLOCATED_VUS, and MAX_VUS knobs as ingest-load.k6.js (no SCALE).
// Batching is supported; BATCH_SIZE=1 measures one event per HTTP request.
// Every response must acknowledge exactly one extracted metric row per event.
// This validates row count, not the metric's identity or timestamp policy.

import http from "k6/http";
import { check } from "k6";
import { Counter, Trend } from "k6/metrics";

const BASE_URL = (__ENV.BASE_URL || "http://127.0.0.1:8080").replace(/\/+$/, "");
const API_KEY = __ENV.BAYOU_INGEST_KEY || "";
const MODE = __ENV.MODE || "rate";
const RATE = positiveInteger("RATE", 200);
const VUS = positiveInteger("VUS", 50);
const BATCH_SIZE = positiveInteger("BATCH_SIZE", 50, 10_000);
const DURATION = __ENV.DURATION || "30s";
const ACK = __ENV.ACK || "";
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

// No producer timestamp: configure the metric to use server wall-clock arrival
// time with granularitySeconds=1. One constant numeric observation per event,
// no labels, arrays, or simulation work. Reuse the serialized batch per VU.
const event = JSON.stringify({ eventName: "ingest_throughput", value: 1 });
const payload = `[${new Array(BATCH_SIZE).fill(event).join(",")}]`;

function report(response) {
  try { return response.json(); } catch { return null; }
}

function fullyAcknowledged(response, body, size) {
  return response.status === 200 && body !== null && body.accepted === size &&
    Array.isArray(body.rejected) && body.rejected.length === 0 &&
    body.rows === size &&
    Array.isArray(body.groups) && body.groups.length > 0 &&
    body.groups.every(group => ACK === "buffered" ? group.buffered === true : group.committed === true) &&
    (!body.unwritable_rows || body.unwritable_rows.length === 0);
}

export function setup() {
  // One real event checks the 1:1 mapping before applying load. No retries:
  // even a failed acknowledgement can mean the observation was written.
  const response = http.post(ingestUrl, `[${event}]`, params);
  const body = report(response);
  if (!fullyAcknowledged(response, body, 1)) {
    throw new Error(`Single-metric preflight failed (HTTP ${response.status}, rows=${body?.rows ?? "unknown"}). Configure exactly one enabled numeric metric for eventName=ingest_throughput with value expression value, no labels/filter, wall-clock timestamps, and 1s granularity. Wait for the engine snapshot to update and use that tenant's ingest key. See scripts/README.md.`);
  }
  console.log(`Single-metric throughput: ${MODE} mode, batch=${BATCH_SIZE}, ack=${ACK || "committed"}; preflight extracted exactly one row. Confirm the metric uses wall-clock timestamps and 1s granularity in the console.`);
}

export default function () {
  sentEvents.add(BATCH_SIZE);
  const response = http.post(ingestUrl, payload, params);
  const body = report(response);

  const ok = check(response, {
    "status 200": (r) => r.status === 200,
    "one metric row per event, fully acknowledged": (r) => fullyAcknowledged(r, body, BATCH_SIZE),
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
