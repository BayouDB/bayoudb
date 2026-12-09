---
title: BayouDB documentation
description: Turn live JSON events into queryable metrics. Start with a working demo, connect a producer, or learn how BayouDB stores and reads your data.
---

Suppose your game already sends a session-end event with the frame rate, region, and platform. To see whether mobile players in one region are getting a worse frame rate, you don’t need a new SDK call. Tell BayouDB which events to match, which number to extract, and which labels to keep. Subsequent matching events begin filling the chart. Fields you never sent can’t be reconstructed.

**[Run the demo and chart your first metric →](./quickstart/)**

## Choose a starting point

| If you want to… | Start here |
| --- | --- |
| Understand what is stored and what is discarded | [Follow one event through the system](./how-it-works/) |
| Instrument a service you own | [Send JSON and interpret the acknowledgement](./producers/) |
| Turn a field or an array into observations | [Author descriptors and base metrics](./authoring/) |
| Collect a metric from earlier traffic | [Check archive and backfill eligibility](./history/) |
| Read data from a script | [Discover IDs and make a query](./query-api/) |
| Compute a ratio or build a dashboard | [Equations](./equations/) · [Grafana panels and alerts](./grafana/) |
| Compare player populations or measure SLO burn | [Audience, reliability, and trend analysis](./analysis/) |
| Give teammates or tools access | [Organizations, keys, and MCP](./access/) |
| Run the service or diagnose a gap | [Deployment](./deployment/) · [Troubleshooting](./troubleshooting/) |

## Before you choose BayouDB

BayouDB is for questions that can be answered from bucketed observations: distributions, counts, totals, and comparisons across declared labels. It is not a general-purpose log search engine. A chart can roll up 30-second buckets into minutes; it cannot split yesterday’s 30-second buckets into individual requests. The event catalog contains examples for authoring, not an audit log. [Archives](./history/) are a separate, bounded opt-in.
