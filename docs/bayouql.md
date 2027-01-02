# BayouQL in Grafana

BayouQL is a text editor for one BayouDB query target. Start with a working query in **Builder**, switch to **Code**, and change the function or grouping. Use **Apply & Run** (Ctrl/Cmd+Enter) to update the panel. Switch back to Builder to refine it visually. Grafana saves the **last applied target**, not the draft in the editor. Formatting and reopening regenerate text; custom whitespace isn't part of the dashboard contract. If Grafana replaces the target or datasource, a draft with unapplied edits remains visible for copying but can't be applied to the replacement. Discard it to load the current target.

```text
namespace "production"
metric "request_duration_ms" {environment in ("prod"), region not in ("test")}
select avg(), percentiles(0.5, 0.99) by (service) top 10 by peak at 0.99
every 5m
```

This draws one overall average and both percentiles for the ten services with the largest peak p99. The winning services stay fixed over the time window. `by` and ranking apply to the preceding function, not the whole `select` list.

Autocomplete may offer no suggestions when it can't safely tell which text to replace or which catalog scope to use. Finish the ambiguous text or resolve the scope, then try again.

## Copy a query

Copy readable names to share a query with someone who has matching metrics. Paste into Code and review the namespace, variables and time picker before running. The recipient's datasource, catalog permissions and time range apply. BayouQL doesn't include credentials or the dashboard layout.

Use **Copy Pinned IDs** when the exact source matters. This action is unavailable while the namespace or any active definition selector uses a dashboard variable; use **Copy Names** to share the dynamic query. Variables in filters and other non-selector fields are not pinned. Pinning an ID does **not** pin its version. For example, this target always selects version 3, even when another version is published:

```text
namespace id("550e8400-e29b-41d4-a716-446655440000")
metric id("123e4567-e89b-12d3-a456-426614174000") @3
select count() by (region)
range
```

Use an ID if a name is ambiguous. Names are resolved in the authorized catalog when applied. Existing dashboard targets keep their IDs, even through a rename. This is an authoring language, not a new text endpoint: HTTP and gRPC still receive typed requests, and headless alerts run the saved target without a browser.

## Select data

- Begin with `namespace` and a double-quoted name, `id("…")`, or a Grafana variable. Use the same selector forms after `metric` or `derived`. Names are exact. Strings use JSON escapes such as `\"` and `\\`.
- Omit the version or write `@current` for the current version of a metric or saved equation. Use `@3` for a numbered version. Base metrics also accept `@all` for compatible history.
- Place filters after the version. Commas between predicates mean AND; `in ("eu", "us")` accepts either value. `not in` excludes the listed values. Quote labels with punctuation, e.g. `"http.status"`. These are literal values, not SQL patterns.
- After `select`, use `count()`, `min()`, `max()`, `sum()`, `avg()`, `first()`, `last()`, `variance()`, `stddev()`, `approx_distinct()`, `percentiles(0.95, 0.99)` or `top_values(5)` as supported by the metric. Percentile levels are fractions strictly between 0 and 1. String heavy hitters are approximate, limited to 1–20, and don't support ranking or sampling.
- Omit `by` for a total. Use `by (service, region)` to project labels. For [ranking](architecture/series-ranking.md), use `top` or `bottom`, a limit, then `by range`, `by peak` or `by latest`. Every ranked `percentiles()` aggregation requires `at` with one of its requested levels, even when there's only one: `percentiles(.99) by (service) top 5 by peak at .99`. Whole-window stats support only `by range`.
- `every auto` lets BayouDB select the interval; `every 5m` specifies a bucket. `range` instead produces a whole-window statistic where supported. `offset 7d` shifts the selected window back seven days. Durations use seconds or `s`, `m`, `h`, `d`, `w` suffixes. A day means 24 hours.
- `sampling off` disables automatic chart sampling on supported series. Sampling changes chart resolution, not group selection. Alerts do not sample.

Saved equations already define the aggregation. Group by their published dimensions:

```text
namespace "production"
derived "error_rate" @2 {region in ("eu")}
by (service)
every 15m
```

## Formulas

```text
namespace "production"
let A = metric "requests" @3 select count() by (service)
let B = metric "requests" @3 select count() by (service) offset 7d
formula (A - B) / B * 100
every 15m legend "Change vs last week (%)"
```

Declare up to four distinct slots A–D. Each input selects one base metric version and one scalar aggregation (a single percentile is fine). Each `let` input needs `@number` (for example, `@3`) or `@current`. Format keeps `@current` as written; Apply resolves it to a numbered pin. Standalone `metric` and `derived` queries using `@current` continue to follow newly published versions. The first input determines the result groups; the others can use subsets. Parentheses and arithmetic use the same rules as Builder. No cross-namespace joins or SQL are evaluated.

## Analyses

```text
namespace "production"
let A = metric "good_requests" @1 select count() by (service)
let B = metric "all_requests" @1 select count() by (service)
analysis slo(A, B) burn_rate objective 0.999
every 5m
```

Analysis uses the same `let` version rules as formulas. Its inputs must select the same grouping names, but their order may differ. Choose the operation that matches the inputs:

| Operation | Inputs and options |
| --- | --- |
| `analysis trend(A) slope` | Numeric series. Also `line` or `time_to_threshold threshold 90`. |
| `analysis correlation(A, B)` | Paired numeric series. |
| `analysis slo(A, B) compliance objective 0.99` | Good and total counts. Also `burn_rate` or `budget_remaining`. |
| `analysis set(A, B) intersection` | String identities. Also `union`, `difference`, `jaccard` or `intersection_ratio`. Optional `identity "user"` describes the shared identity; it does not select a field. |

See [analysis semantics](architecture/query-analysis.md) for alignment, missing data and approximation rules.

## Dashboard variables

```text
namespace $namespace
metric $metric {region in ($region)}
select count() by (service)
every $interval
```

Namespace and definition variables supply a single UUID. With a variable namespace, use a definition variable or ID rather than relying on the currently selected namespace to resolve a name. Multi-select values stay separate even if a value contains a comma or quote. Formula variables must resolve to numbers. Variables are resolved for each panel, not substituted into the BayouQL grammar. In Builder, a new metric, saved equation, Formula input, or Analysis input must resolve to an available source when you select it. An unresolved choice shows an error without changing or running the query; choose it again once it resolves. Previously saved variables stay visible and later variable changes do not rewrite the query or change its version pins. Use concrete selections for scheduled alerts. See [dashboard templating](architecture/grafana-templating.md).

For the formal syntax see the [grammar](../specs/bayouql/grammar.ebnf) and [compiler design](architecture/query-language.md).
