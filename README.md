# BayouDB

BayouDB turns JSON events into metrics you can query in Grafana or over HTTP.
Send an event when a user signs in. If the team later needs p99 login time by
region, define the metric in BayouDB. Within seconds the engines start measuring
new logins without a change to the service that sends them.

```json
{ "eventName": "login", "appName": "web", "duration_ms": 42, "platform": "pc", "region": "us" }
```

[Explore the engine](https://bayoudb.github.io/bayoudb/docs/how-it-works/) or [query existing data](https://bayoudb.github.io/bayoudb/docs/query/).

[Query metrics over gRPC](docs/grpc.md#query-metrics) or send events with the [Python SDK](sdks/python/README.md), [TypeScript SDK for Node.js](sdks/typescript/README.md) or [gRPC API](docs/grpc.md).

## Try it locally

With Docker and Compose v2 running on Linux, macOS or WSL, run this in a new directory.

```sh
curl -fsSL https://bayoudb.github.io/bayoudb/demo.sh | sh
```

The [installer](apps/site/public/demo.sh) pulls prebuilt Linux images for amd64 or arm64. It starts a private stack with an hour of Starfall Arena traffic, prints the console and Grafana URLs and generates a local admin password. Open the [first query](https://bayoudb.github.io/bayoudb/docs/query/) to investigate a recurring queue slowdown.

Run `cd bayoudb-demo`, then `./demo.sh stop` to keep the data or `./demo.sh remove` to delete this trial’s volumes and credentials. Keep `.demo/try.env` to resume. See the [quickstart](https://bayoudb.github.io/bayoudb/docs/quickstart/) for details.

Developing BayouDB? Run `./demo.sh` directly from **this source checkout** to build your changes with Docker.

## Status

BayouDB is in early development. The Rust engine ingests JSON, the console manages definitions and samples, and the Query API serves aggregate data to Grafana, HTTP and MCP clients.

## Architecture

Two planes, split by responsibility, each with its own store:

- **Control plane — Next.js (`apps/web`) → Postgres.** Authoring UI and API.
  Metric definitions, data descriptors, and the query surface. Postgres is the
  system of record for configuration.
- **Data plane — Rust engine (`crates/`) → ClickHouse.** Receives events,
  resolves descriptors, evaluates rules with [Zen](https://github.com/gorules/zen),
  and writes pre-bucketed rows into an `AggregatingMergeTree` table.

**Events are ingested directly by the Rust engine — they do not pass through the
Next.js API.** The engine pulls definitions and descriptors *from* that API on a
poll and caches them in memory, so nothing in the hot path touches Postgres. The
engine is effectively stateless; ClickHouse does the aggregation.

See [the architecture overview](./docs/architecture/overview.md#architecture) for the reasoning.

## Getting started

The [documentation site](https://bayoudb.github.io/bayoudb/docs/) walks through charting a first metric, connecting producers, querying results, and running BayouDB.

For private-cluster deployment, see the [Kubernetes operator guide](docs/kubernetes.md).
It supports a fully bundled evaluation stack, existing Postgres and ClickHouse,
or either database bundled independently, with separate web and engine autoscaling.

### Prerequisites for running from source

Install these yourself — bootstrap does not install toolchains.

| Tool | Version | Notes |
| --- | --- | --- |
| Docker + Compose v2 | any recent | Daemon must be running; `just` uses `sudo docker` on Linux |
| Rust | pinned in [`rust-toolchain.toml`](./rust-toolchain.toml) (1.97.1) | Install via [rustup](https://rustup.rs); it reads the pin automatically |
| Bun | pinned in [`.bun-version`](./.bun-version) (1.3.14) | [bun.sh](https://bun.sh); add `~/.bun/bin` to your `PATH` |
| Go | pinned in [`apps/grafana-datasource/.go-version`](./apps/grafana-datasource/.go-version) (1.27.2) | Required for Grafana plugin builds, including the demo |
| Node | pinned in [`.nvmrc`](./.nvmrc) (22) | `nvm use` / `fnm use` / `asdf install` read the pin. Next.js 16 requires ≥ 20.9 |
| just | any recent | [just.systems](https://just.systems) — `brew install just`, `cargo install just` |

**Both Bun and Node are required, and they are not interchangeable here.** Bun is
the package manager and test runner. The Next.js app builds and serves on the
**Node runtime**. Never run the app with `bun --bun`.

This is worth one extra sentence because getting it wrong is silent. If Node is
not installed, Bun shims `node` to itself when running `package.json` scripts —
so `bun run build` still exits 0, having run `next build` under the Bun runtime,
and nothing anywhere reports the substitution. `just bootstrap` fails on a
missing Node for exactly this reason; do not work around it.

### Full developer demo

```sh
just demo
just demo --release
```

That runs the entire product on machine A and puts data through it: on a fresh
checkout it generates a `.env` with an `admin` / `bayoudb-demo-admin` login,
starts ClickHouse and Postgres, applies migrations, starts the Next.js control
plane and Rust engine, and launches **Starfall Arena**, a fictional multiplayer
game. It creates **18 metrics and 3 saved equations**, backfills a day of game
events, and provisions three linked Grafana dashboards:

- **Player & Match Analytics:** distinct players, session distributions, crashes,
  match results, hero damage, array extraction, and active/payer audience overlap.
- **Economy:** net revenue, paying players, revenue per payer, conversion,
  and popular offers during promotions.
- **Live Ops:** queue latency, server frame time, error rates, CPU pressure,
  concurrency, crash-budget burn, CPU/queue correlation, and fitted trends.

Fresh events arrive every five seconds. A recurring regional incident and a
separate double-XP surge give the charts a story. Region and Platform filters,
dynamic grouping, and 30-second to one-hour rollups make the same data explorable.
Stats merge the entire selected range; dashboard refresh runs every 30 seconds.

The events also carry **unmeasured fields and event families** for live authoring:
client FPS, packet loss, healing, skill spread, quests, and currency sources/sinks.
The [demo guide](./docs/demo.md) has a feature map, exact metric recipes, and a
suggested walkthrough. Creating those metrics needs no producer changes.

The default runs the Rust engine with Cargo's debug profile and the Next.js
control plane in dev mode with hot reload. `just demo --release` uses Cargo's
release profile and builds the UI ahead of time with `next build`, then serves
it with `next start`. Startup includes the production build so first visits
don't wait for development route compilation.

When startup finishes, `just demo` prints one detected host plus the canonical
URLs and credentials. Open those printed URLs from machine A or any machine B
on the same trusted LAN; do not replace the host with `localhost`.

| Service | Default port | Entry point |
| --- | ---: | --- |
| Control plane | 3100 | Printed control-plane URL — `admin` / `bayoudb-demo-admin` on a fresh `.env` |
| Grafana | 3001 | Printed Grafana URL — same login, home dashboard *Starfall Arena · Player & Match Analytics* |
| Ingest engine | 8080 | Printed `/ingest` URL and `BAYOU_INGEST_KEY`; for local SDKs, use the printed gRPC address as `BAYOU_INGEST_ENDPOINT` and disable TLS |
| MCP resource | 3100 | Printed `/api/mcp` URL |

To explore the Query API in Python, leave the demo running and use
`just demo-notebook` in a second terminal on the same machine. Open the local
marimo URL it prints. The [interactive notebook](docs/demo.md#python-query-notebook)
uses the demo's read-only key and the Python gRPC SDK. Only this optional
command requires [uv](https://docs.astral.sh/uv/).

The demo-only MCP surface enables Dynamic Client Registration so a generic MCP
client can register and begin the administrator consent flow without a
preconfigured client ID. All advertised issuer, resource, JWKS, redirect, and
registration URLs use the same detected host.

For MCP clients such as Pi that require HTTPS for non-loopback token endpoints,
run `just demo --https` with mkcert and Caddy installed. This serves the console,
OAuth, and MCP on the printed HTTPS origin (port 3443 by default). See the
[Pi setup and certificate trust instructions](docs/demo.md#connecting-pi-over-https).
For same-machine HTTP use, `just demo --local` advertises `127.0.0.1` throughout.

**Trusted-LAN boundary:** the zero-configuration demo intentionally uses
plaintext HTTP. Passwords, session and OAuth credentials, query keys, and
ingestion keys are observable on ports 3100, 3001, and 8080. Run it only on a
network you trust and allow those inbound ports through machine A's firewall;
Postgres and ClickHouse remain bound to machine A's loopback interface.

Default-route detection is normally sufficient. On a VPN or multi-NIC machine
where it selects the wrong address, use the rare explicit override:

```sh
BAYOU_DEMO_HOST=<reachable-hostname-or-LAN-IPv4> just demo
```

Ctrl-C stops the control plane, engine, and traffic generator; the containers
keep running so a re-run is fast. `just demo-down` stops only the containers
while preserving Postgres and ClickHouse data. `just demo-down --volumes` also
permanently deletes their storage under `docker/data`; `-v` is the short form.
Process logs are in `.demo/logs/`, and the demo's authored IDs and ingestion key
in `.demo/state.json` (both git-ignored). Re-running reconciles the named demo metrics and equations and reuses the key.
Acknowledged history is not replayed. Metrics you create under new names remain
untouched; edits to the seeded fixtures are restored on the next seed.

Everything the demo creates is ordinary configuration: edit the definition in
the UI, and the engine picks the change up on its next poll, within seconds.

If you already have a `.env`, the demo fills in only the values that are missing
or still hold an `.env.example` placeholder, and prints the credentials actually
in force. The `byq_` machine key it provisions into Grafana is generated locally
and recorded as `BAYOU_DEMO_QUERY_KEY`; no credential in this repository is a
committed constant.

### Try the SaaS customer experience

```sh
just demo --saas
# Optional optimized engine and precompiled UI:
just demo --saas --release
```

This adds two isolated customer organizations, **Acme Analytics** and
**Northstar Commerce**, to the regular demo. Startup prints a login link and a
generated password for each customer administrator and a shared read-only
analyst. Use separate browser profiles, or sign out between accounts.

- Customer administrators can manage their own metrics, producer/query keys,
  roles, and membership. They invite teammates and can create additional
  organizations. Global account controls and shared storage remain platform-only.
- The analyst belongs to both organizations. Use the **Organization** selector
  to switch workspaces and browse each customer's descriptors and metrics;
  authoring and administration are unavailable.
- Both customers have the complete game metric/equation catalog, an hour of
  history, and fresh events every five seconds. Northstar's `queue_seconds`
  matchmaking wait is about three times Acme's. Each owner sees only their
  company's catalog and data.

The deployment administrator and Grafana retain the regular demo's operator
view; Grafana is not a customer portal. The demo seeds accounts through the
invitation flow. To try self-service onboarding, open `/signup`: it creates an
organization and signs in its first administrator. Use **Members → Invite member**
to create a seven-day link for a teammate; no invitation email is sent. The
deployment administrator has a separate **Platform admin** directory of accounts
and their organizations. Set `BAYOU_SIGNUP_ENABLED=false` for invitation-only
installs. Billing and email delivery are not implemented.

Passwords and tenant key material persist in git-ignored `.demo/saas-state.json`
with owner-only file permissions. Re-runs reuse accounts, organizations, and
keys; keep that file while keeping the demo databases. Live customer traffic
logs go to `.demo/logs/saas-traffic.log`. Ctrl-C stops all demo traffic; running
plain `just demo` later leaves the saved customer workspaces in place.

### Databases and dependencies only

```sh
just bootstrap
```

That checks your toolchains, starts ClickHouse and Postgres via
`docker/compose.yaml`, waits on their Compose health checks (no sleeps), installs
the web app's dependencies, applies Postgres migrations, initializes ClickHouse
through the storage bootstrap, and idempotently creates the fixed Better Auth deployment-administrator account
before printing the endpoints. Run `just` on its own for the full recipe list.
Deployments that do not use `just` must run `bun run db:migrate` and then
`bun run auth:bootstrap` from `apps/web`; an existing valid fixed account is
success, while partial or unexpected auth state is fatal.

Defaults: ClickHouse on `8123`/`9000`, Postgres on `5432`, user/password/db all
`bayoudb` / `bayoudb_dev_password` / `bayoudb`. To change them, copy
[`.env.example`](./.env.example) to `.env` at the repo root — the `just` recipes
pass it to Compose explicitly, since Compose otherwise looks for `.env` next to
the compose file rather than at the repo root.

Database files live in `docker/data/` (git-ignored). `just down` stops the stack
and keeps them; `just reset` stops it and deletes them. Development databases
created before the Phase 2 UUID/Postgres migration cutover are intentionally not
upgradable in place; run `just reset && just bootstrap` (destructive to local
development data). Fresh databases and deployed production migrations remain
forward-only.

> Extending `docker/compose.yaml` by hand? Postgres 18's image expects the data
> bind mount at `/var/lib/postgresql`, **not** `/var/lib/postgresql/data` as in
> pre-18 images. The compose file is already correct; this is only a warning
> against "fixing" it.

### Runtime ClickHouse setup

BayouDB starts with Postgres and no ClickHouse connection. As an administrator,
open **Settings → ClickHouse storage**, enter the host, HTTP(S) port, TLS choice,
database, username and password, then save. BayouDB verifies existing objects
and creates a missing database and tables. Incompatible schemas are rejected
without rewriting data. Metadata authoring remains available before setup;
ingestion and analytical requests return 503 until storage is ready.

Provision `BAYOU_STORAGE_ENCRYPTION_KEY` as a base64-encoded 32-byte secret before
saving a connection, and retain it with deployment backups. Local `just` recipes
generate a persistent ignored key. Passwords are encrypted in Postgres;
credential updates reach running engines without a restart. The destination is
fixed after setup; moving existing data requires a separate migration.

`just bootstrap` and `just demo` seed the connection from `CLICKHOUSE_*` only
when none exists. These values never override saved runtime configuration.
One deployment connection is active today. Organizations share that store but
remain isolated by tenant; they do not configure separate destinations. See
[storage connections](docs/architecture/storage-connections.md) and
[tenant isolation](docs/architecture/tenancy.md).

### Running each piece

```sh
just demo         # everything, with sample data and Grafana
just demo --release # release engine + precompiled production UI
just dev-web      # Next.js control plane → http://localhost:3100
just dev-engine   # Rust ingest engine → http://127.0.0.1:8080
just migrate      # apply Postgres migrations
just storage-bootstrap # seed an absent ClickHouse connection
just up           # stack only
just status       # what's running, and where
just logs         # tail stack logs
just demo-down    # stop demo containers; add --volumes to delete database storage
```

### Tests

```sh
just test              # unit tests: Rust + web. No stack needed.
just test-integration  # adds tests that need ClickHouse/Postgres. Requires `just up`.
just ci                # every check CI runs, except integration tests

cd apps/grafana-datasource
bun install --frozen-lockfile
bun run check           # typecheck, unit tests, reproducible Grafana plugin build
```

Grafana installation and `byq_` datasource credential setup are documented in [`apps/grafana-datasource/README.md`](./apps/grafana-datasource/README.md). Hosted MCP setup is documented in [`docs/architecture/mcp.md`](./docs/architecture/mcp.md).

Optional OpenTelemetry export, the ClickStack evaluation, the smaller ClickHouse
backend, and authenticated self-ingest dogfooding are documented in
[`docs/observability.md`](./docs/observability.md). They are off by default and
require a dedicated ingestion key; no secret is checked into Compose.

Integration tests run against the shared Compose stack and isolate themselves
with uniquely named ephemeral databases. The Phase 3 live suite exercises
transactional descriptor/definition mutations through the real Next.js snapshot
route, engine polling, indexed ingestion, and ClickHouse read-back without
restarting the engine. The strategy, focused checks, benchmark regression policy, and separate live
POST→ack operational measurement are in [`docs/testing.md`](./docs/testing.md).

### Production ingress TLS

The engine uses separate loopback listeners for HTTP (8080) and [gRPC](docs/grpc.md) (9090). To bind
`BAYOU_ENGINE_ADDR` or `BAYOU_ENGINE_GRPC_ADDR` to a non-loopback address, production deployments must put a
TLS-terminating ingress in front of the engine on a private network and set
`BAYOU_TRUSTED_TLS_PROXY=true`. Directly exposing the plaintext engine listener
is unsupported because ingestion bearer keys would traverse plaintext HTTP.

## Where the plans live

- [`docs/architecture/`](./docs/architecture/) — design and rationale. The *why* — architecture, contracts, and decisions that are still load-bearing.
- [`plans/active/`](./plans/active/) — open initiatives as resumable checkpoints; [`plans/completed/milestones.md`](./plans/completed/milestones.md) records what each shipped phase delivered.
- [`docs/testing.md`](./docs/testing.md) — test strategy.

## Known limitations

These are hazards BayouDB knowingly ships with. They are listed here so they are
not discovered in production.

- **Label cardinality is unenforced.** Nothing stops you binding a label to
  something like `user_id`. Doing so will hurt ClickHouse badly, and because the
  system is deliberately unopinionated about incoming data this is likely rather
  than hypothetical. We write the rows anyway.
- **Delivery is at-least-once.** Duplicates from client retries are accepted and
  not deduplicated. `SUM`, `COUNT`, and `AVG` will overcount — most visibly
  during recovery from an outage, when retries cluster.
- **Late arrival is unbounded.** There is no watermark and no cutoff. An event
  that shows up days late will be written into whatever bucket its timestamp
  says, however old.
- **Backfill requires an archive configured in advance.** Catalog samples cannot
  reconstruct history. A new enabled base metric can request a bounded lookback
  over retained matching events; edits and derived metrics cannot. See
  [archive and replay semantics](docs/architecture/backfill.md).

See [the known-risk record](./docs/architecture/operations.md#knowingly-shipping-without).

## License

BayouDB is licensed under the [Apache License, Version 2.0](./LICENSE).
Third-party components retain their own licenses. Versions already published
under MIT or Apache 2.0 remain available under those terms.

Unless you explicitly state otherwise, any contribution you intentionally
submit for inclusion in this project is licensed under Apache 2.0, without
additional terms or conditions.
