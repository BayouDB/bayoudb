---
title: Chart your first metric
description: Start the local Starfall Arena demo and measure client frame rate without editing the producer.
---

By the end you’ll have an average frame-rate chart split by platform, built from a field the producer was already sending. Use a throwaway checkout on a trusted machine: the demo starts databases, services, a traffic generator, and Grafana.

## 1. Start the demo

Install Git, Docker with Compose v2 (start the daemon), just, rustup, Bun, Node, and Go. Use the repository pins in `rust-toolchain.toml`, `.bun-version`, `.nvmrc`, and `apps/grafana-datasource/.go-version`. Bun installs the frontend dependencies; Node runs Next.js.

```sh
git clone https://github.com/BayouDB/bayoudb.git
cd bayoudb
just demo --local
```

Leave that terminal running. Wait for startup and history seeding, then open the **console and Grafana URLs printed by the launcher** and sign in with the printed credentials. `--local` advertises loopback addresses for use on this machine. The regular LAN demo uses HTTP; do not expose it to an untrusted network.

**Check:** Open *Starfall Arena · Player & Match Analytics* in Grafana. There should already be points for seeded metrics. The producer continues to send fresh events every five seconds.

## 2. Inspect a real session

In the console, open **Event catalog**. Under **Starfall Arena events**, inspect a sample with `eventName` equal to `session_ended`. Find the number under `device.fps` and the strings under `platform` and `region`. This is the shape you’ll measure, not a row you can query as history.

## 3. Define the measurement

Create a new base metric in **Metrics**. Use these settings:

| Setting | Value |
| --- | --- |
| Source events | **Starfall Arena events**, bound to `eventName = session_ended` |
| Rows and value | One row per event, numeric, `device.fps` |
| Break down by | Event paths `platform` and `region`, with the same output names |
| Filter | None |
| Time | Inherit the descriptor timestamp; store 30-second buckets |
| Metric details | Name `client_fps`, default namespace, enabled |

Preview against the session sample: its FPS number should appear as the value, with its platform and region as labels. Save the metric. Wait for the engine to pick up the definition and receive fresh sessions. In **Overview**, select the namespace and look for stored observations on `client_fps`.

## 4. Read it in Grafana

Add a time-series panel with the provisioned **BayouDB** datasource. Select the default namespace and `client_fps`, current version. Remove the default sum function; add **avg**, grouped by **platform**. Choose a one-minute granularity and the last 15 minutes. After fresh buckets complete, expect one line per reporting platform. Each point averages session-end observations; it is *not* a time-weighted average over all frames.

A mostly empty window at first is correct: creating this metric did not measure yesterday’s sessions. If no line appears, [check collection before debugging the chart](../troubleshooting/).

## 5. Stop or keep exploring

Press Ctrl-C in the demo terminal to stop traffic and application processes. Run `just demo-down` to stop the containers while preserving data. Do **not** add `--volumes` unless you intend to delete local database storage.

Next, [send your own event](../producers/) or try the [array extraction recipe](../authoring/#one-row-per-array-item).
