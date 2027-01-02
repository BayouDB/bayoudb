# Starfall Arena demo

For prebuilt images use the [quickstart](https://bayoudb.github.io/bayoudb/docs/quickstart/). To build local changes instead, run `./demo.sh` from a checkout with Docker and Compose v2. Both load an hour of traffic and print the login. The web console, Grafana and engine listen on loopback ports 13100, 13001 and 18081. Override them with `TRY_WEB_PORT`, `TRY_GRAFANA_PORT` and `TRY_ENGINE_PORT`. The launcher uses its own Compose project, named volumes and private `.demo/try.env`. Keep that file to resume. Use `./demo.sh stop` to stop or `./demo.sh remove` to delete the trial data and credentials.

## Publishing the Docker trial

[Demo images](../.github/workflows/demo-images.yml) runs on relevant pushes to `main` or manually on that branch. Native amd64 and arm64 jobs push the web, engine, Grafana and traffic images as separate tags of `ghcr.io/bayoudb/bayoudb-demo`. The workflow token needs package write access. On first publication, an organization admin must set the [package visibility](https://github.com/orgs/BayouDB/packages/container/bayoudb-demo/settings) to **Public** for anonymous pulls.

Each [installer image](../docker/Dockerfile.demo) returns a tar archive containing the launcher, simulator and Compose files. Its image overlay pins the matching application and Node producer digests. The source checkout has a build overlay instead. Each platform starts the packaged stack and checks the provisioned Grafana datasource. Only after both pass does the workflow publish the combined `latest` and `sha-<commit>` tags. Keep the referenced application images available for users who resume older trials.

To verify public access from a signed-out Docker client, run `docker pull ghcr.io/bayoudb/bayoudb-demo:latest` and try the website command in a new directory. To inspect a release before starting, run `docker run --rm --network none ghcr.io/bayoudb/bayoudb-demo:sha-<commit> | tar -tf -` with the full commit hash.

## Contributor demo

For a full day of traffic and local development, run `just demo` (or `just demo --release`). The options and host files below apply to this workflow. Open the printed Grafana URL. The home dashboard is **Starfall Arena · Player & Match Analytics**, with links to
**Economy** and **Live Ops**. The console contains **Starfall Arena events**, 18
base metrics, and three saved equations in the default namespace.

For HTTP sign-in, use the printed URL, localhost, 127.0.0.1 or the machine
hostname (for example, `http://omarchy:3100` if it resolves on your network).
Each host has a separate session. Use the printed URL for HTTPS and OAuth.
`just demo --local` advertises loopback URLs and limits HTTP login hosts to
loopback. Services still listen on network interfaces. Use a trusted network.

If another service uses port 8080, run `just demo --local --engine-port 8081`.
This overrides the engine port from `BAYOU_ENGINE_ADDR` for one run. The test
sender, demo traffic and advertised ingest URL use the chosen port. The saved
port in `.env` and the console and Grafana ports stay unchanged.

The contributor demo, SaaS tenants and Docker trial backfill history through
the TypeScript gRPC ingestion client. The launchers configure the local endpoint
automatically. The Docker trial keeps gRPC inside the shared network namespace.
Snapshot readiness probes and live ticks use HTTP. See the
[original batching benchmark](benchmarks/demo-backfill-2026-10-17.md) for the
choice of request size and concurrency.

For SDK ingestion, copy `BAYOU_INGEST_KEY` and set `BAYOU_INGEST_ENDPOINT` to the gRPC
address printed at startup. Disable TLS in the SDK and run it on the demo host.
The same key works as a Bearer token at the printed HTTP `/ingest` URL. No
console setup is needed.

For queries, copy the printed `BAYOU_QUERY_KEY` and gRPC query address. The
read-only key belongs to the default tenant and is also used by Grafana.
Keep the startup output private because it contains both keys and passwords. See the [SDK guides](grpc.md).

Run `just demo --no-events` to start the stack without automated event ingestion.
This skips historical backfill, startup ticks, and continuous traffic while still
provisioning the demo definitions, ingestion key, and Grafana dashboards. It also disables
customer event generation when combined with `--saas`, and works with `--https`,
`--local`, and `--release`. Existing stored events and history checkpoints are kept;
this flag does not reset the database. Stop the current demo with Ctrl-C before
restarting with the flag. Omit it to resume the normal history and live generators.

Add `--no-sampling` to disable engine event sampling for a run, including matched
and unmatched events. For a throughput test:

```sh
just demo --release --no-events --no-sampling
```

The flag overrides `BAYOU_SAMPLING_ENABLED` after loading `.env`, without changing
the file. Metric extraction continues normally and existing samples are retained.
Stop the current demo with Ctrl-C before restarting; omit `--no-sampling` to use
the configured sampling policy again (enabled by default).

The engine allows 192 concurrent metric-write calls by default. Set
`CLICKHOUSE_WRITE_CONCURRENCY` in `.env` to compare limits such as 128, 192, and
256, then restart the demo. The engine startup line in `.demo/logs/engine.log`
prints the effective `write_concurrency`. Compare throughput and latency as well
as CPU and memory; a higher limit is not necessarily faster.

## Python query notebook

Start `just demo` and wait for the connection details. On the same machine,
open a second terminal in this checkout and run the notebook command.

```sh
just demo-notebook
```

Open the tokenized URL printed by marimo. The first run uses
[uv](https://docs.astral.sh/uv/) to install Python 3.13 if needed, the local
Python SDK and notebook dependencies in an isolated environment. The notebook
uses the running demo's loopback gRPC port and read-only default tenant key.
It also works with `--saas` for the default tenant. The standalone Docker
trial does not expose this listener.

1. Compare **Matchmaking p95** on mobile and PC. Switch to **Server error rate**
   to investigate the same recurring incident. **Refresh data** moves the window
   forward. Chart points are available to inspect or download below the plot.
2. Expand the live catalog. Edit the chart query and press **Shift+Enter**.
   Leave `client.execute(query)` as the last expression in a new cell to
   render a result. For example, inside `with connect() as client:` assign
   `data = client.execute(query)`, then display `data` outside the block.
   Try `data.table()`, `data.plot()` or `data.to_dataframe()` for more control.
3. Change the ranking query from the five slowest segments to the slowest one.
   The whole-window percentile merges distributions across the window.

The editor executes Python on your machine. Keep its URL private and only run
trusted code. The launcher copies [the example](../notebooks/starfall.py) to
`.demo/notebooks/starfall.py` on first use and preserves your edits. To start
fresh, stop the editor and rename your copy before relaunching. Keep keys out
of cells and saved outputs. If the demo restarts, stop the notebook with Ctrl-C
and rerun `just demo-notebook` to pick up the new port. A fresh `--no-events`
demo has definitions but no points to plot.

## Connecting Pi over HTTPS

Pi 1.0.2 permits HTTP token exchange only on loopback. To use the LAN address,
install [mkcert](https://github.com/FiloSottile/mkcert#installation) and
[Caddy](https://caddyserver.com/docs/install), then trust mkcert's local CA once:

```sh
# Arch Linux: sudo pacman -S --needed mkcert caddy
# macOS: brew install mkcert caddy
mkcert -install
```

Stop the running demo and launch `just demo --https`. Combine with `--saas`,
`--release`, or `--local` as needed. The console, OAuth endpoints, and MCP now
use the printed HTTPS origin, by default port 3443. Substitute that origin for
`https://demo.example:3443` below:

```sh
export NODE_EXTRA_CA_CERTS="$PWD/.demo/tls/rootCA.pem"
pi mcp add bayoudb --url https://demo.example:3443/api/mcp
pi mcp login bayoudb
pi
```

Keep `NODE_EXTRA_CA_CERTS` set
when starting Pi, including later sessions, so tool calls and token refresh
continue to trust the local CA. Restart an already-running Pi after changing
the URL or trust configuration. The HTTPS launcher also passes the CA to the
web process for its own JWKS fetches. It never disables certificate validation
and does not install certificates into system trust stores automatically.

On another client machine, securely copy **only** `.demo/tls/rootCA.pem`, import
it into that machine's system/browser trust store, and point Pi's
`NODE_EXTRA_CA_CERTS` at the copied file. Never copy mkcert's `rootCA-key.pem` or
the demo's `.demo/tls/key.pem`. The login browser must trust the same root; restart
it after installing the CA if needed. The OAuth callback itself remains HTTP
loopback on the machine running Pi, as required for this native client flow.

Set `BAYOU_DEMO_HTTPS_PORT` in `.env` to change the public TLS port; it must differ
from the control-plane, engine, and Grafana ports. Allow that port through the
demo host's firewall. Caddy runs as a child of `just demo` and stops with Ctrl-C;
its output is in `.demo/logs/https.log`. Leaf certificates are regenerated for
the selected host on startup; the mkcert root persists in mkcert's own store.
Grafana, ingestion, and the internal control-plane listener still use the
existing trusted-LAN HTTP ports. This option adds TLS to the console and MCP.

For a same-machine demo without certificate setup, use `just demo --local`:

```sh
pi mcp add bayoudb --url http://127.0.0.1:3100/api/mcp
pi mcp login bayoudb
```

`--local` advertises loopback URLs throughout the demo; open its console and
Grafana on the same machine. Demo registration infers the native client type for
public clients that omit it and use only HTTP loopback callbacks. No Pi
installation patch is needed.

## Workload

Everything is synthetic. Three regions (`us-east`, `eu-west`, `ap-south`) and
three platforms (`pc`, `console`, `mobile`) share a deterministic five-second
simulation. Startup loads one day using exactly the same cadence as live traffic.
There is no change in event density at the history/live boundary.

Regional populations and platform preferences are deliberately unequal:

| Region | Distinct players | PC | Console | Mobile | Shared across platforms |
| --- | ---: | ---: | ---: | ---: | ---: |
| US East | 560 | 300 | 220 | 120 | 40 |
| EU West | 360 | 210 | 120 | 90 | 30 |
| AP South | 800 | 180 | 120 | 620 | 60 |

These are daily roster sizes, before approximate-counting error, not concurrent
users. A full hour within one UTC day visits the roster. Membership changes on
actual UTC days: players have short, medium, or long participation lifetimes,
while a smaller recurring population takes weekly breaks and returns with the
same IDs. Eligible purchasers tend to stay longer. New arrivals replace departed
members, preserving traffic volume and the regional/platform mix. Shared players
keep the same identity across platforms. Acquisition and battle-pass ownership
stay fixed per identity; level and new/returning/veteran cohort follow its age.
This creates illustrative D1/D3/D7 overlap, not an empirical retention benchmark.
Ranges crossing UTC midnight can contain more than one day's roster.

The activity clock is separate: one simulated activity day takes one real hour. Fictional local clocks
(UTC−5, UTC+1, UTC+5:30) stagger evening peaks across regions, with smaller smooth
fluctuations per platform. Concurrency drives session departures, match volume,
purchase opportunities, requests, CPU, memory, and bandwidth. Mobile sessions
are shorter than PC and console sessions; shard capacity scales with population.
The simulation keeps a small traffic floor so live authoring always has samples.

The accelerated scenario repeats every 20 minutes, measured from the Unix epoch:
minutes 5–10 degrade eu-west/mobile (queues, crashes, CPU, frame time, packet loss);
minutes 11–17 activate double XP (more sessions and event-bundle purchases).
Every initial day contains 72 complete cycles, regardless of launch time.
The traffic is illustrative rather than a balanced game or production capacity
benchmark. Session IDs measure observed activity; concurrent-player gauges are
generated separately.

## Walkthrough

1. **Player & Match Analytics:** show count, distinct strings, numeric averages
   and percentiles. Change Region, Platform, and Split by. Explain that a match's
   `results[]` yields several hero-damage rows with both event and item labels.
2. Open **Win rate by hero → Edit → Formula**: `A * 100` converts the mean of
   0/1 wins into a percentage without authoring a saved metric. The player-share
   formula divides grouped distinct players by a broadcast population total.
3. **Economy:** show filtered net receipts and the saved `revenue_per_payer_usd`
   equation. Open that equation in the console to inspect pinned inputs and
   region/platform alignment. Contrast it with the dashboard's editable payer
   conversion and revenue-per-active-player formulas.
4. **Live Ops:** select eu-west and mobile; correlate queue tails, server errors,
   CPU, and crashes. Change Granularity from 1m to 5m. Whole-range stats retain
   their meaning; they merge source states before evaluating equations.
5. Create a fresh metric from an existing catalog sample using a recipe below.
   Keep the producer running; the first new points arrive after the engine's
   next metadata poll and a live tick. No JSON editing or redeployment is needed.

Each dashboard also has an intelligence section beneath its core charts:

- **Audience intelligence:** approximate intersections and differences between
  active-player and payer identities size the regional conversion gap. Beside the
  counts, **Players who purchased (%)** divides distinct payers by distinct active
  players per region over the selected range. Demo purchasers come from the active
  population; distinct estimates may differ slightly from the set counts. These
  are selected-window populations, not lifetime customer segments or ordered funnels.
- **Offer intelligence:** TopK purchase counts reveal the event-bundle shift during
  double XP. Compare purchase frequency with revenue; they answer different questions.
- **Incident intelligence:** a 95% crash-free-session SLO shows compliance and budget
  burn. Filter to eu-west/mobile to find the recurring incident, then inspect
  CPU/queue correlation and the observed versus fitted CPU trend. Correlation is
  not causation, and a fitted line over cyclic traffic is not a capacity forecast.

The seed now authors `purchased_offers` and `crash_free_sessions` in addition to
the original metrics. Existing demos collect these after the updated seed installs
them; acknowledged history is never replayed. Both SLO inputs use the same 0/1
metric (sum for crash-free sessions, count for all sessions), so partial historical
coverage cannot create a false burn rate by mixing old totals with new successes.
New installations backfill all 18 metrics together.

Dashboard links preserve Region, Platform, Granularity, and time. Split by is
local to each dashboard, so a match-map split does not become an invalid economy
split. Each dashboard refreshes every 30 seconds. The provisioned datasource excludes
still-filling buckets so the live edge does not manufacture a traffic trough.

## Feature map

| Feature | Seeded example |
| --- | --- |
| Numeric values and ingest expressions | `session_minutes`, `queue_seconds` divide source units |
| String values / approximate distinct | `active_players`, `paying_players`, `match_players` |
| Event filter | Revenue and payer metrics require `commerce.status == "completed"` |
| Array row source and scoped labels | `hero_damage`, `hero_wins`, `match_players` use `results`; hero comes from the item, region/platform from the event |
| Count / sum / avg / max | Sessions, receipts, match duration, queue waits |
| Percentiles and spread | Session p95, queue p50/p99, server frame-time standard deviation |
| Gauge semantics | Charts use `last` concurrency and capacity per region/platform shard |
| Saved equations | `crash_rate_pct`, `revenue_per_payer_usd`, `server_error_rate_pct` |
| Ad-hoc chart formulas | Win rate, conversion, revenue/player, capacity utilization |
| Match and broadcast alignment | Regional revenue/player; regional/platform distinct population divided by a total |
| Range vs time-series evaluation | Whole-range stats versus rollup charts |
| Dashboard variables and repetition | Region → Platform chain, All, Split by, Granularity, repeated regional queues |
| Approximate audience sets | Active non-payers (difference) and active payers (intersection), grouped by region |
| String heavy hitters | Most purchased offers across the range and through double-XP windows |
| SLO analysis | Crash-free-session compliance and burn against a 95% demo objective; both inputs share coverage |
| Correlation and fitted trends | CPU versus queue association by region; observed CPU with a dashed fitted line |
| Descriptor indexing and key binding | `game == "starfall_arena"` plus indexed `eventName`; each metric binds one event name |
| Timestamp inheritance | All seeded metrics inherit the descriptor's epoch-millisecond `timestamp`, with reject-on-failure |
| Catalog discovery / unmatched events | Six indexed event families; unmatched `player_feedback` supports new-descriptor authoring |
| Tenant isolation | `just demo --saas` seeds both customer organizations; Northstar's queue wait is 3× Acme's |

## Live-authoring recipes

For these recipes choose **Starfall Arena events**, bind the indicated
`eventName`, keep the inherited timestamp, and use 30-second granularity.
Unless stated otherwise, use a numeric value and one row per event. Suggested
names below are deliberately absent from the seeded catalog.

| New metric | Event | Value | Filter | Labels (output ← path, scope) |
| --- | --- | --- | --- | --- |
| `client_fps` | `session_ended` | `device.fps` | none | region, platform, tier ← device.tier (event) |
| `packet_loss_pct` | `session_ended` | `network.packet_loss_pct` | none | region, platform (event) |
| `new_player_minutes` | `session_ended` | `session.duration_seconds / 60` | `player.cohort == "new"` | region, platform, acquisition ← player.acquisition (event) |
| `hero_healing` | `match_completed` | `item.healing` | none | region, platform (event); hero ← hero, role ← role (item); array path `results` |
| `match_skill_spread` | `match_completed` | `matchmaking.skill_spread` | none | region, platform, mode ← match.mode (event) |
| `quest_attempts` | `quest_completed` | `quest.attempts` | none | region, platform, quest ← quest.id, difficulty ← quest.difficulty (event) |
| `coin_sources` | `economy_transaction` | `economy.amount` | `economy.direction == "source"` | region, platform (event) |
| `coin_sinks` | `economy_transaction` | `economy.amount` | `economy.direction == "sink"` | region, platform (event) |

After creating sources/sinks, use sum inputs and `A - B` in Grafana, or publish a
saved net-currency equation. For a new descriptor, find the unmatched payload
with `telemetry: "player_feedback"`, index `telemetry`, use the `timestamp` field,
and create `feedback_rating` from `feedback.rating` with region from
`feedback.region`. A small `_bayouDemoReadiness` unmatched probe can also appear;
it is infrastructure readiness, not game traffic.

Additional untouched fields include RTT, device memory, tutorial completion,
battle-pass ownership, purchase discounts, provider, SKU arrays, kills/deaths/
assists, AFK time, quest rewards, balances, and server bandwidth/deployment ring.
Filters evaluate once per event; array values see `{event,item}`. Do not put an
item expression into an event filter. Keep player/match/order IDs as values,
not labels, to avoid manufacturing huge series cardinality.

## Reading the numbers correctly

- **Active players** means distinct IDs on completed-session events within the
  chosen range, not concurrent users (CCU). Over a complete hour within one UTC day, all
  regions contain 1,720 distinct players, versus 690 on PC, 460 on console, and
  830 on mobile, before approximate counting error. Region and platform filters
  select different populations. Grouped distinct totals cannot be summed because
  shared players would be counted more than once.
  Approximate population shares need not sum to 100%.
- Purchasers are drawn from an eligible subset of session players in the same tick
  (20% of each daily regional/platform roster). Multi-day conversion can differ
  because purchasers and non-purchasers have different turnover. Revenue is USD,
  after discount and a 30% fee, and excludes declined purchases. The gross and
  discount fields remain available for new metrics.
- Crashed sessions and hero wins are numeric 0/1 values. Crash rate uses sum/count;
  hero win rate uses average × 100. String metrics support approximate distinct counts, observation counts, and top values.
- Concurrent players and capacity are server gauge samples, one shard per
  region/platform. Concurrency follows regional activity and double XP; the
  eu-west/mobile incident lowers participation while raising errors and latency.
  Gauges and session departures share a demand model, rather than reconstructing
  exact connected-player state. Use last at that grain; never sum samples over time.
- Requests and errors are five-second deltas, so sums and their ratio are valid
  at any compatible rollup. Saved and chart equations aggregate inputs before
  division; range ratios are not averages of bucket ratios.
- The catalog retains bounded examples, not a replayable event log. New metrics
  start collecting after publication. Existing history cannot produce a new
  metric retroactively.

For day-over-day set analysis, compare `active_players` with itself using a
whole-range window and independent offsets (`1d`, `3d`, `7d`). Intersection gives
returning-player counts; Intersection / B gives the share of the earlier active
population present in the later window. Clear cohort grouping for overall
retention: a new player may become returning or veteran between windows. This is
active-player return, not signup-cohort retention. The default seed covers only
24 hours; complete D1 comparisons need two days of collected history, and D7
needs eight. Short windows show sampled activity and may differ from full-day
overlap. Existing history is not rewritten when the simulator changes.

## Restart and recovery

The seed reconciles its named fixtures through the ordinary control APIs,
restoring their definitions and enabled state. Your metrics under other names
are untouched. Keep `.demo/state.json` (and `.demo/saas-state.json` for SaaS)
alongside the database: they hold credentials, fixture IDs, and history progress.
Seed and traffic should each run in only one process per demo state file.

After the complete authored snapshot arrives, up to six Node workers generate
history and send it over gRPC. Each slot handles 40 whole five-second ticks at
a time, splitting requests at 8,000 events or 8 MiB of JSON. As soon as a slot
finishes, it takes the next interval. The checkpoint advances only through
consecutive acknowledged intervals. The console reports committed progress
and events/second every five seconds during scheduling.

Regular and SaaS demos default to at most two slots per available CPU, capped
at 4, 8, 16 or 32 slots for hosts with under 6, 12, 24 or at least 24 GiB
respectively. Set `BAYOU_DEMO_BACKFILL_CONCURRENCY` to an integer from 1 to 64
to override the default. Lower values reduce peak memory and the amount of
history in flight. For example, run
`BAYOU_DEMO_BACKFILL_CONCURRENCY=8 just demo --engine-port 8088`.

A completed window is never replayed on restart. The simulator fills only the unattempted
tail after its saved cursor, capped at the most recent day, so restarting after
a long pause still opens populated dashboards. Live attempts are checkpointed
before sending; failed/uncertain live ticks leave a gap and are not retried.
Recreated or changed individual metrics collect subsequent traffic (including
newly simulated downtime); already-sent history is not replayed to fill them.
Deleting the entire demo database and its state starts a fresh history window.
Simulator changes affect subsequent events; restarting does not rewrite already
recorded populations. After updating an older simulator, use comparison windows
wholly after the restart to inspect the new population model; old fixed IDs and
new lifecycle IDs cannot form a meaningful cross-model retention comparison.

Press Ctrl-C once to stop. The producer lets outstanding writes finish before
exiting. Run the same demo command to resume. If shutdown interrupts a write
or its checkpoint, startup prints the uncertain time range and continues at
its exclusive end. The uncertain range spans at most twice the slot count
× 200 seconds of simulated history. Some or all of it may already be stored. Replaying
the interval could double-count events that already reached ClickHouse.

A delivery failure outside shutdown marks `history.pending.failed` and stops
automatic recovery. Inspect the failed interval before editing the checkpoint
in `.demo/state.json` or the relevant customer in `.demo/saas-state.json`.
After fixing the cause, remove only the `failed` field to skip that interval
on restart. Keep `pending.end` intact. Never replay an uncertain interval by
clearing `pending` alone.

Sources: `scripts/demo-game.mjs` defines payloads and catalog drafts;
`scripts/demo-dashboards.mjs` defines dashboards; `scripts/demo.mjs` coordinates
seeding, verification, provisioning, and live traffic.

## Live ingestion benchmark

Start `just demo --release` and wait for seeding to finish. Set
`BAYOU_INGEST_KEY` to a producer key for the seeded tenant (create one in the
console if needed), then run from the repository root:

```sh
# 200 batches/s × 50 events = 10,000 offered events/s for two minutes.
k6 run -e BAYOU_INGEST_KEY="$BAYOU_INGEST_KEY" \
  -e RATE=200 -e BATCH_SIZE=50 -e DURATION=2m scripts/ingest-load.k6.js

# Unpaced saturation run: each worker sends again after its response arrives.
k6 run -e BAYOU_INGEST_KEY="$BAYOU_INGEST_KEY" \
  -e MODE=max -e VUS=50 -e BATCH_SIZE=250 -e DURATION=2m scripts/ingest-load.k6.js
```

`BASE_URL` defaults to `http://127.0.0.1:8080`. `ACK=committed` is the default;
`ACK=buffered` measures acknowledgement into ClickHouse memory, not persistence.
Rate mode also accepts `PREALLOCATED_VUS` and `MAX_VUS` to supply enough workers
when acknowledgements are slow. For a SaaS Northstar key, use `SCALE=3` to retain
its queue-wait multiplier.

The script imports the same `demo-game.mjs` generator as the live producer,
cycling the current five-second tick across batches. This exercises all 18 base
metrics, nested match arrays, filtered purchases, and catalog-only/unmatched
events, with the demo's regional/platform mix and bounded IDs. One full tick is
written during preflight; the run stops if no metric rows are extracted.
The benchmark adds traffic alongside the demo producer and inflates counts and
sums on its dashboards. It does not increase the distinct-player population or
simulate additional independent players.

Read `ingest_acknowledged_events` and `ingest_acknowledged_rows` for throughput
from fully successful batches, and `ingest_ack_ms` for their acknowledgement
latency. `ingest_accepted_events` only counts events that passed validation;
it does not imply delivery. Partial writes, non-JSON errors, and timeouts count
as failed batches without automatic retries. HTTP/check failures or dropped
rate-mode iterations produce a nonzero exit status. Watch `dropped_iterations`
and client CPU alongside server telemetry: missing the offered rate can also
mean the load generator needs more workers or a separate machine.
