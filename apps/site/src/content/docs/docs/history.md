---
title: Versions, archives, and backfill
description: Learn which edits preserve a series and when a new metric can measure earlier events.
---

**Can a new metric answer yesterday’s question?** Only if you already collected the needed values or retained the matching events in an archive. If you just want a different grouping of existing labels or a new equation, start with a query. Those changes can use existing history.

| Stored material | What you can do with it |
| --- | --- |
| Metric aggregate states | Re-query observed values at the stored or coarser resolution. You cannot extract a different field. |
| Representative catalog samples | Inspect real event shapes and preview expressions. Samples do not represent all traffic. |
| Opt-in descriptor archive | Replay eligible, unexpired matching events into a newly created base metric. |

## Change a metric without misreading the past

The logical definition keeps its ID across edits. A version identifies compatible observations. Renaming a metric, changing an event filter or binding, or coarsening the bucket keeps its metric-version ID. A filter edit can still change the population: note when it took effect when comparing periods.

Changing the value expression or type, row source, ordered label declarations, effective timestamp source/path/encoding, or **refining** granularity creates a new version. Sixty-second history cannot become five-second history. A change to an inherited descriptor timestamp can therefore version multiple base metrics. Changing only the timestamp parse-failure behavior does not mint a version.

Disable a metric to stop collecting without removing history. Deletion hides the logical definition from normal discovery; it does not purge ClickHouse. A current-version chart and a query pinned to an older version can correctly return different windows. Review saved equations after a breaking change; their pins do not follow the latest version automatically.

## Plan for a historical question

Suppose you enable a one-day archive at noon on Monday and create a metric at 09:00 Tuesday. A 24-hour lookback cannot reach Monday morning. At most 21 hours of matching traffic could have been archived, even if the events contain older timestamps.

1. Before the traffic of interest arrives, enable archiving on the relevant descriptor. Choose **1 hour, 1 day, or 7 days**. Unlike sampling, this retains matching raw payloads; review sensitive fields and storage costs first.
2. When creating a **new enabled base metric**, choose a lookback within the configured retention of **every associated descriptor**. You cannot request this on an edit or for a derived equation. Live collection continues separately.
3. Check job progress: scanned events and acknowledged output rows measure different things. A filter may turn many scanned events into no rows; arrays may turn one into many.

Retention runs from original **arrival time**, not the timestamp inside the event. A scan uses the frozen metric configuration and committed archive rows visible to it before the creation boundary. Overlapping descriptors do not duplicate one archived occurrence; separate producer retries are still separate occurrences.

A successful job is not proof of complete history. Archiving cannot recover traffic from before it was enabled, and in-flight writes or propagation delays can leave a gap. A failed or interrupted job may already have written observations. There is **no automatic retry**: reinserting them would double-count. A job stops at its processing limits, including one million events, 1 GiB of raw payload or 15 minutes. Changing the definition later does not change a frozen job. See the [job limits and failure semantics](https://github.com/BayouDB/bayoudb/blob/main/docs/architecture/backfill.md) for the bounded scan contract.
