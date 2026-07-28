#!/usr/bin/env python3
"""Bounded OTLP/JSON metric-point adapter for BayouDB dogfooding.

The collector sends standard OTLP JSON to /v1/metrics. This adapter emits only
metric metadata and numeric points; it never forwards log bodies, spans, or
arbitrary resource attributes. The internal marker prevents an export->ingest
telemetry loop in the engine.
"""

import json
import os
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MAX_BODY = 4 * 1024 * 1024
MAX_EVENTS = 1000
INGEST_URL = os.environ.get("BAYOU_DOGFOOD_INGEST_URL", "http://host.docker.internal:8080/ingest")
INGEST_KEY = os.environ.get("BAYOU_DOGFOOD_INGEST_KEY", "")


def points(payload):
    events = []
    for resource in payload.get("resourceMetrics", []):
        service = "unknown"
        attrs = resource.get("resource", {}).get("attributes", [])
        for attr in attrs:
            if attr.get("key") == "service.name":
                service = attr.get("value", {}).get("stringValue", "unknown")
        for scope in resource.get("scopeMetrics", []):
            for metric in scope.get("metrics", []):
                name = metric.get("name")
                if not isinstance(name, str) or not name.startswith("bayou."):
                    continue
                data = metric.get("sum") or metric.get("gauge") or metric.get("histogram") or {}
                for point in data.get("dataPoints", []):
                    value = point.get("asDouble", point.get("asInt", point.get("sum")))
                    if value is None:
                        continue
                    event = {
                        "eventName": "bayoudb.otel.metric",
                        "service": service,
                        "metric_name": name,
                        "value": float(value),
                        "timestamp_unix_nano": point.get("timeUnixNano", "0"),
                    }
                    # Deliberately bounded allow-list. definition_id and all
                    # unknown attributes stay out to avoid secret or unbounded
                    # label propagation.
                    for attr in point.get("attributes", []):
                        key = attr.get("key")
                        if key in ("code", "reason"):
                            raw = attr.get("value", {})
                            event[key] = raw.get("stringValue", "")
                    events.append(event)
                    if len(events) >= MAX_EVENTS:
                        return events
    return events


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        if self.path != "/v1/metrics":
            self.send_error(404)
            return
        length = int(self.headers.get("content-length", "0"))
        if length <= 0 or length > MAX_BODY:
            self.send_error(413)
            return
        try:
            batch = points(json.loads(self.rfile.read(length)))
            if batch:
                if not INGEST_KEY:
                    raise RuntimeError("BAYOU_DOGFOOD_INGEST_KEY is not configured")
                request = urllib.request.Request(
                    INGEST_URL,
                    data=json.dumps(batch, separators=(",", ":")).encode(),
                    headers={
                        "authorization": "Bearer " + INGEST_KEY,
                        "content-type": "application/json",
                        "x-bayou-otel-dogfood": "1",
                    },
                )
                with urllib.request.urlopen(request, timeout=15) as response:
                    if response.status not in (200, 207):
                        raise RuntimeError("ingest returned " + str(response.status))
            self.send_response(200)
            self.end_headers()
        except Exception as error:
            self.send_error(502, str(error))

    def log_message(self, format, *args):
        # No request bodies or credentials in logs.
        print("dogfood-adapter:", format % args)


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 8081), Handler).serve_forever()
