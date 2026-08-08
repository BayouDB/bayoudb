#!/usr/bin/env python3
"""One-time transactional control-plane bootstrap for OTel dogfooding.

Run only against a deployment that does not already have the named dogfood
objects. Every mutation uses the normal authenticated control API and therefore
the same snapshot transaction/version bump as UI authoring.
"""

import json
import os
import sys
import urllib.error
import urllib.request

ORIGIN = os.environ.get("BAYOU_CONTROL_PLANE_URL", "http://127.0.0.1:3000").rstrip("/")
USER = os.environ.get("BAYOU_ADMIN_USERNAME")
PASSWORD = os.environ.get("BAYOU_ADMIN_PASSWORD")
if not USER or not PASSWORD:
    sys.exit("BAYOU_ADMIN_USERNAME and BAYOU_ADMIN_PASSWORD are required")


def request(path, body, cookie=None):
    headers = {"content-type": "application/json", "origin": ORIGIN}
    if cookie:
        headers["cookie"] = cookie
    req = urllib.request.Request(
        ORIGIN + path,
        data=json.dumps(body, separators=(",", ":")).encode(),
        headers=headers,
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as response:
            return response, json.load(response)
    except urllib.error.HTTPError as error:
        sys.exit(f"{path} failed ({error.code}): {error.read().decode(errors='replace')}")


def get(path, cookie):
    req = urllib.request.Request(ORIGIN + path, headers={"cookie": cookie}, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=15) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        sys.exit(f"{path} failed ({error.code}): {error.read().decode(errors='replace')}")


def default_namespace_id(cookie):
    """The namespace a machine caller means. `default` is whichever row carries
    `isDefault`; the seeded UUID is generated per deployment and must never be
    written down here."""
    namespaces = get("/api/control/namespaces", cookie)["namespaces"]
    for namespace in namespaces:
        if namespace["isDefault"]:
            return namespace["id"]
    sys.exit("the deployment has no default namespace")


login, _ = request("/api/auth/login", {"username": USER, "password": PASSWORD})
cookie = login.headers.get("set-cookie", "").split(";", 1)[0]
if not cookie:
    sys.exit("login did not return a session cookie")

_, descriptor = request("/api/control/descriptors", {
    "name": "BayouDB OTel metric point",
    "selectors": [{"path": "eventName", "expected": {"type": "string", "value": "bayoudb.otel.metric"}}],
}, cookie)
descriptor_id = descriptor["value"]["descriptorId"]

_, definition = request("/api/control/definitions", {
    "namespaceId": default_namespace_id(cookie),
    "name": "BayouDB self telemetry",
    "enabled": True,
    "descriptorIds": [descriptor_id],
    "valueExpression": "value",
    "valueType": "numeric",
    "granularitySeconds": 30,
    "rowSource": {"kind": "event"},
    "labels": [
        {"name": "metric_name", "path": "metric_name", "source": "event"},
        {"name": "service", "path": "service", "source": "event"},
    ],
    "timestampSource": {"kind": "wallClock"},
}, cookie)

_, key = request("/api/control/ingestion-keys", {"name": "OTel dogfood adapter"}, cookie)
print(f"definition_metric_id={definition['value']['metricId']}")
print("Set this once in your secret manager; it will not be shown again:")
print("export BAYOU_DOGFOOD_INGEST_KEY=" + json.dumps(key["value"]["apiKey"]))
