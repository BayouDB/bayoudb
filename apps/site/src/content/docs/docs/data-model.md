---
title: Data model
description: The identities and units used in BayouDB configuration, storage, and queries.
---

BayouDB measures **observations**, not HTTP requests. One request can contain many events; one event can produce zero, one, or many observations.

| Term | Meaning | Example |
| --- | --- | --- |
| Event | A JSON object sent to the engine | A match with a region, queue time, and an array of hero results |
| Descriptor | Selectors that identify a family of events | Match the game name and index by `eventName` |
| Base metric | A named rule for extracting values and labels | For completed matches, measure `matchmaking.wait_ms / 1000` |
| Observation | One extracted numeric or string value with its time and labels | 2.5 seconds, region = eu-west |
| Bucket | An epoch-aligned interval at the metric’s stored resolution | The 30 seconds beginning at 10:00:00 UTC |
| Series | A sequence for a version, measurement, and projected labels | p95 queue wait for eu-west by minute |
| Equation | A versioned calculation over aggregated inputs | Total errors divided by total requests |

## Stored and selectable dimensions

A definition chooses its labels **at ingest**. Storing region and platform lets a query group by both, roll up to region only, or drop all labels for one global result. A query cannot recover an undeclared label from historical buckets. A raw value such as a player ID can be measured as a string for distinct counts without making each player a separate labeled series.

## Ownership and identity

An organization owns its traffic. Descriptors sit at organization scope; each metric or saved equation belongs to a namespace within that organization. The logical definition ID identifies the named metric across edits. A metric-version ID identifies observations produced under compatible extraction rules. Discover the logical ID through the [Query API](../query-api/), and see [version boundaries](../history/) before comparing data across an edit.

## The three clocks

- **Arrival time:** when the engine received the event. Overview uses arrival activity to answer “is traffic arriving now?”
- **Metric time:** the configured event timestamp or arrival time, rounded down to a bucket. An event arriving now can produce a point days back.
- **Configuration time:** when an engine installs a snapshot. Saving a definition is not a simultaneous cutover across replicas.
