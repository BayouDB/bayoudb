# BayouDB Grafana datasource

A Grafana datasource for BayouDB Query API v1. Grafana's datasource proxy and Go backend use the `byq_` machine credential from encrypted `secureJsonData`; dashboards never receive the key.

## BayouQL

Switch from **Builder** to **Code** to edit or paste a [BayouQL query](https://github.com/BayouDB/bayoudb/blob/main/docs/bayouql.md). **Apply & Run** (Ctrl/Cmd+Enter) updates the structured target used by dashboards and alerts. Unapplied drafts are not saved. Copy with IDs when sharing a query that must select the same namespace and definition.

## Build and test

Install the Go version in `.go-version` (Go 1.27.2) and Bun 1.3.14. From the repository root:

```sh
cd apps/grafana-datasource
bun install --frozen-lockfile
bun run check
```

The build writes `dist/module.js`, `dist/plugin.json`, the logo, source map, this README, and static Go backend executables for Linux amd64 and arm64. Keep the executable permission bits when copying `dist`. For another host, set `BAYOU_GRAFANA_PLATFORMS=darwin_arm64` (or a comma-separated platform list) when building. Backend tests run with `bun run test:backend`. Grafana supplies `react`, `@grafana/data`, `@grafana/runtime`, `@grafana/ui`, and `rxjs` at runtime through its SystemJS import map, so they remain external rather than being bundled — the editor's dropdowns are Grafana's own `Combobox` and cost the bundle nothing. `plugin.json` therefore pins `grafanaDependency: ">=12.4.0"`, the version whose `Combobox` API this editor targets.

The generated `plugin.json` appends the bundle's SHA-256 digest to `info.version` as semver build metadata (`0.1.0+9565fd7471ec`). Grafana busts its plugin-module cache with `module.js?_cache=<info.version>` and serves that asset with `Cache-Control: max-age=3600`, so a fixed version keeps loading a stale editor after a rebuild. The digest makes the URL change exactly when the bundle changes, and identical input still yields an identical version.

## Install for local Grafana

1. Build the plugin.
2. Copy or mount `apps/grafana-datasource/dist` as `<grafana-plugins-dir>/bayoudb-datasource`.
3. This repository does not sign release artifacts. For local development only, set `GF_PLUGINS_ALLOW_LOADING_UNSIGNED_PLUGINS=bayoudb-datasource`, then restart Grafana. Sign the plugin before production distribution.
4. Add a **BayouDB** datasource and configure:
   - **BayouDB API origin**: an HTTP(S) origin reachable from the Grafana server;
   - **Query gRPC origin** (optional, `jsonData.grpcUrl`): use `https://query.example.com` for TLS with system certificate verification. For a trusted local plaintext listener use `http://127.0.0.1:9091` from the Grafana server. Specify the query listener, not the ingest port.
   - **Query key**: an organization-scoped `byq_` credential created in the BayouDB Keys page.
5. Choose **Save & test**. The health check discovers namespaces over HTTP and checks the authenticated gRPC listener when configured.

Setting a gRPC origin routes panels, label-value queries and scheduled alerts through the Go backend. Leave it blank for HTTP queries. Catalog metadata still uses HTTP for full version history. A failed gRPC stream fails the query without an HTTP retry. Use a trusted HTTP/2 proxy with TLS for remote gRPC connections. Both origins receive the same machine key.

The demo Compose stack provisions `jsonData.apiUrl` from `BAYOU_GRAFANA_API_URL`, defaulting to `http://host.docker.internal:3100`. The datasource remains editable in Grafana, so an administrator can override that origin without rebuilding the plugin.

Each panel target selects a metric definition by name, a current/specific/all-history version, any number of aggregation functions, an optional output granularity, and label filters — all through dropdowns and toggles, with the resulting query shown as a one-line expression. Every dropdown is a `Combobox`: it filters as you type, virtualizes its menu, and carries a description under each option. The `+ function` picker stays pinned beside the row label and the selected functions sit on the row beneath it, flowing left to right. Grafana's dashboard time range supplies the Query API's half-open UTC bounds.

Picking a metric has two paths, because a dropdown menu is not a reading surface — its menu is only as wide as the longest metric name and each option's description is one ellipsized line. The dropdown is the fast path, and its option description leads with the definition's shape (`v3 · numeric · 1m · region platform`) so the part that distinguishes two similarly named metrics always reads, with the prose description trailing it. The **search button beside the metric dropdown** opens the catalog drawer: half the viewport wide, searching name *and* description, giving every definition a name line, a full wrapped description, and its shape. The drawer renders at most 200 matches and reports how many it withheld, so a catalog of thousands is searched rather than scrolled.

Every function carries its own arguments. A chip reads as that function's call and clicking the label opens its editor, so one panel charts a global `avg()` beside `max(region)` and `percentiles(0.5, 0.99; platform)` — parentheses hold grouping labels for a scalar, percentiles for `percentiles`, and both separated by `;` when a percentile function is also grouped. There is no target-wide group-by: grouping is chosen per function, keys follow the metric's declared-label order, and no keys charts one line across every series.

Choosing a metric seeds a default function — `sum`, or `approx_distinct` for a string metric — and **every chip removes, including the last one**. A target with no function selected charts nothing and says so beside the picker rather than refusing the click; applying a function restores the panel. Each option in the `+ function` menu glosses what it computes on a dimmed second line (`count()` over `How many values in the bucket`), the way the metric dropdown reads. That gloss is only readable because the picker carries a fixed width: a `Combobox` menu is `max(measured longest option label, the input's own width)` and descriptions are never measured, so short labels like `sum()` buy no room and every gloss would ellipsize. Width 30 (240px) leaves 216px of text, which is what these glosses are written to fit.

A filter is set membership: pick `in` or `not in`, then build a value set from the values discovered in the panel time range. Chosen values are removable chips and the picker offers only the ones not yet chosen; a row with no values is ignored rather than sent. The editor does not offer `not_like`, because a discovered literal containing `%` or `_` would silently widen into a wildcard — author pattern filters through the Query API or the control-plane console.

Selecting several functions charts several lines from one target: the frozen Query API takes one aggregation per request, so the target issues one bounded request per function and the function leads each frame's pinned display name (`sum v3 region=us`, `p99 v3 region=us`). Each BayouDB series — and each requested percentile — becomes its own Grafana time-series frame with labels on the numeric field.

## Grafana alerting

The plugin supports **Grafana-managed alert rules** for metric functions,
saved equations, and chart formulas. Install the complete rebuilt `dist`
directory and restart Grafana to load the native backend. The configured API
origin must be reachable from the Grafana server; the backend uses the encrypted
query key already configured on the datasource. Deploy the matching BayouDB query listener for gRPC or the web build for HTTP.

1. Open **Alerting → Alert rules → New alert rule** and select the BayouDB datasource,
   or choose **New alert rule** from an existing panel.
2. Select an explicit namespace, metric/equation, functions, and filters. Replace
   dashboard variables with fixed selections; scheduled rules have no dashboard
   variable context.
3. For a statistic over the evaluation window, choose **Entire range (stat)**.
   BayouDB merges aggregate states before calculating averages or percentiles.
   For per-bucket evaluation, choose a granularity and add Grafana **Reduce**
   (for example Last or Max), followed by a **Threshold** expression.
4. Set the threshold expression as the alert condition. Configure the lookback,
   evaluation interval, pending period, and **No Data / Error** behavior, then
   select a contact point and save the rule.

Grouping creates one alert instance per returned group. Alert field labels retain
metric labels (for example `region`) and add `bayou_function`,
`bayou_measurement`, and `bayou_version` for catalog sources so multiple functions,
percentiles, and versions stay distinct. These three label names are reserved
for backend evaluations. A formula has no catalog version label. Top/Bottom
ranking limits monitoring to the returned groups and may change the selected
instances each evaluation; use All groups to monitor every group.

Backend evaluation always uses **unsampled** results, regardless of a panel's
Sampling or Max data points settings. Query limits produce errors instead of
silently reducing the data used by the condition. Empty results remain No Data;
failed queries and revoked keys remain Error. The datasource's
`excludeInProgress` setting also applies to alert queries. Grafana owns
scheduling and notification delivery, even with every browser closed.

Isolated runtime acceptance, with the shared databases running and Grafana
12.4.6 unpacked locally:

```sh
(cd apps/grafana-datasource && bun run build)
(cd apps/web && GRAFANA_HOME=/path/to/grafana-12.4.6 bun ../grafana-datasource/scripts/alerting-live.mjs)
```

This starts a separate Grafana instance and isolated BayouDB databases, verifies
backend health, real metric/formula queries, distinct percentile identities,
and scheduled firing/recovery through a local webhook. It also checks No Data
and credential revocation, removes all fixtures, and writes evidence to
`target/benchmark-results/grafana-alerting.json`.

## Top / Bottom groups

Click a function chip, choose **Group by**, then set **Limit groups → Top** or **Bottom**.
The limit section appears only after a grouping key is selected, including for
saved equations and formulas.
Enter a whole group count and press Enter or leave the field to apply. **All groups** is
unchanged by default. Active ranking stays visible in the function chip.
Saved equations show the same controls beside grouping; formulas rank their
calculated output using the controls below the formula.

**Rank by → Entire range** ranks the selected function over the full range:
weighted averages and merged percentiles, not averages of bucket averages or
percentiles. **Peak** finds the largest chart value; **Latest** uses each group's
last present point. One set of groups stays on the chart across the requested
range, and refreshing may change the winners. Entire-range stats always rank
by their stat value. Missing values never become zero for Bottom-N.

For multiple percentiles, **Rank percentile** chooses the score (initially the
highest selected percentile). All selected percentiles for each winning group
stay together. The count is groups, so Top 10 with p50 and p99 can return 20
lines. Each function selects independently. Panel notices and Query Inspector
identify active ranking and that other groups are omitted.

Ranking happens on the server before chart sampling and response limits. It
supports more than 1,000 candidate groups while returning a bounded selection;
existing execution and output budgets still apply.

Runtime acceptance, with the database stack and Grafana running:

```sh
(cd apps/grafana-datasource && bun run build)
(cd apps/web && bun --env-file ../../.env ../grafana-datasource/scripts/ranking-live.mjs)
```

The isolated fixture checks real controls, custom/invalid counts, Top and Bottom
results, formula automatic updates, and dashboard save/reload. Screenshots and
results are written under `target/benchmark-results/grafana-ranking*`.

## Chart sampling

**Query options → Max data points** sets the display budget per returned series.
Targets default to **Advanced → Sampling → Auto**, which sends that budget to
BayouDB for LTTB sampling. This works for metrics, saved equations, and chart
formulas. It keeps the selected Granularity/Interval: five-second buckets remain
five-second calculations even when viewing a week. If Grafana supplies no
budget, the plugin uses 1,000; budgets above 50,000 are capped at the API limit.

Small results return every point. Larger results retain selected original
points and real gaps, with sampling details in frame notices and Query
Inspector metadata. The API can reduce the allowance further to fit its total
50,000-point limit; gap markers consume that allowance. A budget too small to
preserve all series, gaps, and endpoints produces an error.

Choose **Sampling → Off** when Grafana calculations or transformations need
the full series, or when stacks and bands need aligned timestamps. Independent
LTTB selections can have different timestamps. Entire-range stats and variable
discovery are always unsampled. Sampling reduces result transfer and browser
work; it does not remove the server's aggregation or memory limits.

## Dashboard variables

In **Dashboard settings → Variables**, add a **Query** variable and choose the
BayouDB datasource. The query editor offers:

| Query type | Variable values |
| --- | --- |
| Namespaces | Namespace IDs, displayed by name |
| Metrics | Metric definition IDs in a namespace, displayed by name |
| Saved equations | Saved-equation IDs in a namespace, displayed by name |
| Label names | Current metric labels or saved-equation dimensions |
| Label values | Values observed in the dashboard time range, optionally filtered |

For a reusable dashboard, create `namespace` with **Namespaces**, then `metric`
with **Metrics** and namespace `$namespace`. Create `region` with **Label values**,
namespace `$namespace`, metric `$metric`, and label `region`. Enable **Multi-value**
and **Include All** for `region`, leaving **Custom all value** blank. Use **On time
range change** refresh for label values. To chain a `host` variable, use the same
metric, label `host`, and a filter `region in $region`. Grafana manages dependency
refresh, Regex, sorting, URL selections, and repeated panels.

Panel selectors offer dashboard variables alongside discovered names. Choose
`$namespace` and `$metric`, then add `$region` as a filter value. Formula inputs
and saved equations support the same filters. Grouping controls accept label-name
variables; formula expressions accept numeric variables (`A * $scale`), and
formula legends accept text substitutions (`Rate for ${region:text}`). The saved
query retains its references when selections change or the dashboard reloads.

`$name`, `${name}`, and `[[name]]` work, including embedded references such as
`service-${region}`. Unformatted multi-value variables expand into separate exact
values. Commas, quotes, backslashes, `%`, and `_` stay literal; there is no SQL
interpolation or implicit regex matching. Explicit Grafana formats such as
`${region:csv}` deliberately produce **one** formatted string, so use the plain
variable for set membership. Default All expands the available options; custom
All values (including `.*`) remain literals. Repeated panels use their own scoped
selection rather than the whole dashboard selection.

Namespace and metric selectors require one value. Empty variable selections,
unknown references, and filter expansions above 50 unique values produce a clear
error. The existing query budgets also apply to variable discovery. Versions,
aggregation kinds, and percentiles remain explicit controls; ad hoc filters are
not supported.

Granularity and formula Interval controls also accept a single dashboard variable,
such as `$granularity`. Use a Grafana **Interval** variable with values such as
`30s,1m,5m,15m,1h`, or a custom variable containing seconds. Durations accept
`s`, `m`, `h`, `d`, or `w` and must resolve to a positive whole number of seconds
within 31 days, compatible with the metric’s stored resolution. Entire-range
stats ignore granularity. Dashboard auto-refresh is a separate Grafana setting.

The isolated runtime test covers real Grafana 12.4.6, authenticated Query API
requests, chained variables, All, comma-containing labels, repeated panels,
formulas, custom editing, and save/reload:

```sh
(cd apps/grafana-datasource && bun run build)
(cd apps/web && bun --env-file ../../.env ../grafana-datasource/scripts/templating-live.mjs)
```

It requires the shared database stack and Grafana already running, creates and
removes its fixture resources, and writes `target/benchmark-results/grafana-templating*`.

## Stat panels

Choose Grafana's **Stat** visualization, then **Granularity → Entire range (stat)**
in a Metrics query. For a Formula query, choose **Interval → Entire range (stat)**
and the chart updates automatically. Select `sum`, `avg`, `percentiles` (for example p99), or
`approx_distinct` for unique users stored as a string metric. With no grouping,
each selected function produces one stat; grouping produces one stat per group.

BayouDB merges states over the dashboard range before computing the result.
Averages are weighted by observations, unique users are deduplicated across
buckets, and percentiles come from merged sketches. Equations evaluate their
merged inputs once. Grafana receives one numeric value per field without a time
field, so its normal Stat calculation needs no additional transformation.
Empty ranges show no data. Range edges follow the metric's stored bucket
resolution; individual observations cannot be recovered from a partial bucket.

## Runtime acceptance

After building, run `BAYOUQL_BROWSER=1 GRAFANA_HOME=/path/to/grafana bun ../grafana-datasource/scripts/alerting-live.mjs` from `apps/web` with Playwright Chromium and Grafana 12.4.6 installed. This exercises both transports in an isolated Grafana, saves and reloads the edited targets, then schedules an alert from the saved gRPC target.

With the shared database stack running, exercise the plugin through pinned Grafana 12.4.6:

```sh
just up
just test-grafana-live
```

The harness builds the plugin for an isolated control-plane fixture, force-recreates Grafana, provisions the datasource with `secureJsonData`, verifies the key is absent from Grafana's datasource JSON, and sends scalar and percentile requests through the real datasource proxy. Headless Chromium then runs **Save & test** in Grafana 12.4.6 and verifies the multi-function (`sum`, `max`) and percentile (`p50`, `p99`) frame legends in real time-series panels before the harness proves key revocation after a control-plane restart. It writes evidence to `target/benchmark-results/grafana-runtime-local.json` and stops Grafana afterward.

## Chart equations

Choose **Formula** in a BayouDB query to calculate a value just for that
panel. **Metrics** browses existing metrics and saved equations. Pick metrics for **A** and **B**, choose an aggregate for each, then write
`A / B * 100` or select a Percentage, Ratio, Difference, or Sum example. Valid
changes update the chart automatically after a 400 ms pause. Incomplete formulas
pause updates until repaired. Enter adds a line; **Run now** or Ctrl/Cmd+Enter
runs immediately. The optional **Legend**
field names the result. Save the dashboard to keep the equation; it creates no BayouDB
catalog object and requires only the datasource's existing query credential.

Up to four inputs are supported. Remove B to scale one metric (for example
`A / 1000`), or add C/D for more arithmetic. Letters refer to inputs inside this
equation, not Grafana query reference IDs. Each input pins the current metric
version when added. Rarely needed version changes are under **Advanced**; older
pins are noted beside its collapsed label. An input accepts one aggregate, including a single percentile.
**+ Filter** on an input row narrows only that input: choose a label and
`in`/`not in`, then search and select values discovered for that metric version
in the panel time range. Selected values are removable chips. Suggestions refresh
when the source or time range changes; empty filter rows are ignored.

**Split by** offers labels declared by every input. Each input is aggregated at
that split before the formula runs, so a ratio of sums stays a ratio of sums.
With no split, the equation produces one global line. **Auto** chooses the
smallest interval compatible with every input's stored resolution. Missing
inputs and zero denominators omit points; the plugin inserts null markers
between discontinuous buckets so Grafana can show gaps (unless the panel is
configured to connect nulls).

Chart equations deliberately omit saved equations as inputs, label renaming,
broadcasting, missing-as-zero policies, and cross-version reads. Use a stored
BayouDB equation when you need those alignment controls or a reusable catalog
entry.

With the shared databases and Grafana already running, run the isolated live
acceptance (from `apps/web`; credentials can come from the root `.env`):

```sh
(cd ../grafana-datasource && bun run build)
bun --env-file ../../.env scripts/grafana-equation-live.ts
```

It creates and removes its own datasource, dashboard, and fixture databases.
Evidence is written under `target/benchmark-results/grafana-chart-equation*`.
It also selects entire-range mode in real metric and formula Stat panels and
verifies save/reload, with screenshots in `grafana-range-stat.png` and
`grafana-range-formula-stat.png`. Chromium loads the just-built local bundle;
discovery and query requests pass through Grafana's real authenticated proxy.

### Compare with an earlier period

In **Metrics → Advanced → Time offset**, choose `1d`, `1w`, or a custom duration.
Duplicate a target and offset one copy to overlay yesterday or last week. Shifted
series include the offset in their legend and keep the panel's time axis.

In **Formula**, choose **+ Time offset** on an input to compare it with earlier data. Select CCU twice, leave A
unshifted, set B to `1d`, and enter `A - B`. Choose **Entire range (stat)** to show
one difference per group; use `last` for both inputs to compare closing readings.
Offsets also work on saved equations and accept single-valued dashboard variables.
The Advanced offset on a formula adds to every input offset.

Durations use fixed UTC seconds (`1d` = 24 hours, `1w` = 7 days), up to 366 days,
and must be multiples of the stored metric resolution. Missing history produces
gaps in chart equations. BayouDB aligns timestamps and evaluates the formula on
the server, before Grafana receives the result.

## Analysis and string insights

Choose **Analysis** beside Metrics and Formula. Select an operation, pinned metric
inputs, filters, and grouping. Valid changes update automatically; **Run analysis**
runs immediately. Save the dashboard to preserve the inputs and options.

- **Trend:** slope per second, fitted line, or estimated seconds to an upper
  threshold. Uses at least three unsampled buckets. A reached threshold returns
  zero; a flat or falling fit below it returns no value.
- **Correlation:** Pearson correlation of at least three paired buckets. Constant
  inputs return no value. This measures bucket relationships, not causation.
- **SLO:** A counts good observations; B counts total observations. Choose `count`
  for filtered observation metrics or `sum` for extracted counters/0–1 values.
  Objective is a fraction such as `0.999`. Compliance and budget remaining use
  Grafana percent units; burn rate is a multiple of the allowed error rate.
  Budget remaining describes this query window and can be negative.
- **Set comparison:** choose two string metric inputs extracting the same type of
  ID. Union, intersection, A-minus-B, Jaccard (intersection / union), and
  **Intersection / B** (the fraction of B also present in A) use approximate Theta
  sketches. Jaccard and Intersection / B use Grafana percent units. Bayou does not
  normalize different IDs. Use **Legend** to name the result.

Both inputs share grouping names; filters and time offsets remain independent.
SLO and sets support **Entire range (stat)** in **Interval**. Each input's full
window is merged before the operation, producing one stat per group; choose
**None · total** for one overall stat. Both inputs may use the same metric with
different filters or offsets. For example, A with no offset and B with `1d`
compare the selected window against the same window 24 hours earlier. Intersection
returns the shared-member count; Intersection / B returns its share of B.
An empty reference set yields no ratio. Analysis always uses unsampled data.
Missing counterparts leave gaps. Metric/filter/grouping/interval/offset variables
work as in formulas; operation, objective, and threshold use explicit controls.
Backend alerts use the same contract and require explicit values instead of
dashboard variables.

For string metrics in **Metrics**, add **top_values()**, open its chip, and choose
1–20 values plus optional grouping. Counts are approximate. Category identity is
carried in `bayou_category`; Query Inspector frame metadata includes count errors
and observation totals. Categories can enter and leave the result, so use a
fixed-category count metric for stable alerts. Top values is unsampled and does
not combine with Top/Bottom group ranking. String **count()** counts all extracted
observations; **approx_distinct()** continues to estimate unique values.

String counts, TopK, and sets require storage schema v5. Stop ingestion and run
`bun run storage:migrate` from `apps/web` for an existing local database. New
provisioning uses v5 automatically. Old distinct-only history remains readable by
`approx_distinct`, but cannot supply the new states; queries needing incomplete
history fail. New string metrics store bounded TopK and Theta sketches, increasing
storage and ingestion cost.

Runtime acceptance (shared databases and Grafana running):

```sh
(cd apps/grafana-datasource && bun run build)
(cd apps/web && bun --env-file ../../.env ../grafana-datasource/scripts/analysis-live.mjs)
```

The fixture checks five rendered modes, threshold/SLO/TopK controls, automatic
queries, and save/reload. It removes its dashboard, datasource, and databases and
writes screenshots/results under `target/benchmark-results/query-analysis/`.
