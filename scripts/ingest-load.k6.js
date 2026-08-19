// Load generator for the BayouDB ingest endpoint.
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
// `MODE=max` does not pace requests: every VU sends the next batch as soon as
// the prior response arrives. Increase VUS until the client or endpoint
// saturates; watch `http_req_failed`, `checks_failed`, and latency.
//
// Producers are advised to batch. Requests are gzip-compressed, and the endpoint
// caps a request at 10,000 events / 16 MiB after decoding, so throughput is
// driven with BATCH_SIZE, not just RATE.

import http from "k6/http";
import { check } from "k6";
import { Counter, Trend } from "k6/metrics";

const BASE_URL = __ENV.BASE_URL || "http://127.0.0.1:8080";
const API_KEY = __ENV.BAYOU_INGEST_KEY || "";
const MODE = __ENV.MODE || "rate";
const RATE = Number(__ENV.RATE || 200);
const VUS = Number(__ENV.VUS || 50);
const BATCH_SIZE = Number(__ENV.BATCH_SIZE || 50);
const DURATION = __ENV.DURATION || "30s";
const ACK = __ENV.ACK || "";

if (!API_KEY) {
  throw new Error("Set BAYOU_INGEST_KEY to an ingest API key (k6 run -e BAYOU_INGEST_KEY=byu_… …).");
}
if (MODE !== "rate" && MODE !== "max") {
  throw new Error(`MODE must be "rate" or "max", received ${MODE}.`);
}
if (ACK && ACK !== "committed" && ACK !== "buffered") {
  throw new Error(`ACK must be "committed" or "buffered", received ${ACK}.`);
}

const blast = MODE === "max"
  ? {
      executor: "constant-vus",
      vus: VUS,
      duration: DURATION,
      gracefulStop: "0s",
    }
  : {
      executor: "constant-arrival-rate",
      rate: RATE,
      timeUnit: "1s",
      duration: DURATION,
      preAllocatedVUs: Math.max(10, Math.ceil(RATE / 10)),
      maxVUs: Math.max(50, RATE),
    };

export const options = { scenarios: { blast } };

const acceptedEvents = new Counter("ingest_accepted_events");
const rejectedEvents = new Counter("ingest_rejected_events");
const commitLatency = new Trend("ingest_commit_ms", true);

const params = {
  compression: "gzip",
  headers: {
    Authorization: `Bearer ${API_KEY}`,
    "Content-Type": "application/json",
  },
  timeout: "30s",
};

const ingestUrl = `${BASE_URL}/ingest${ACK ? `?ack=${ACK}` : ""}`;

function batch(size) {
  const events = new Array(size);
  const now = Date.now();
  for (let i = 0; i < size; i += 1) {
    events[i] = {
      eventName: "checkout.success",
      appName: "storefront",
      duration: 20 + Math.floor(Math.random() * 200),
      timestamp: now,
    };
  }
  return JSON.stringify(events);
}

export default function () {
  const response = http.post(ingestUrl, batch(BATCH_SIZE), params);

  const ok = check(response, {
    "status 200": (r) => r.status === 200,
    "every event accepted": (r) => {
      const body = r.json();
      return body && body.accepted === BATCH_SIZE && body.rejected.length === 0;
    },
  });

  if (ok) {
    acceptedEvents.add(BATCH_SIZE);
    commitLatency.add(response.timings.duration);
  } else {
    rejectedEvents.add(BATCH_SIZE);
    if (response.status !== 200) {
      console.error(`status ${response.status}: ${response.body.slice(0, 300)}`);
    }
  }
}
