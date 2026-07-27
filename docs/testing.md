# Testing strategy

This document settles one thing Phase 0 owes every later phase: **how integration
tests get their ClickHouse and Postgres, and how they stay out of each other's
way.** It is a decision, not a menu. Task 10's end-to-end ingest test and
everything after it should be implementable from this page without reopening the
question.

## The decision

> **Integration tests run against a long-lived shared database stack — the
> Compose stack locally, GitHub Actions service containers in CI — and isolate
> themselves by creating a uniquely named, ephemeral database per test, dropped
> when the test finishes.**

No testcontainers. No per-run container lifecycle managed from inside the test
process. The server is a fixture that already exists; the *database* is the unit
of isolation.

### Why

ClickHouse is not a cheap process to start. A cold container needs several
seconds before it answers on 8123, and that cost is paid *per test run* under a
testcontainers model — on every developer's machine, on every push, forever. It
buys isolation we can get more cheaply: `CREATE DATABASE` in ClickHouse is a
metadata operation measured in milliseconds, and it isolates exactly the thing
tests actually collide over, which is table state. Testcontainers also adds a
runtime dependency on the Docker socket from inside the test process, an image
pull path that must be kept in sync with `docker/compose.yaml`, and a second
place where image tags are pinned — three moving parts to maintain in exchange
for isolation we already have.

The shared stack also has the property that matters most for a small team: the
databases a test ran against are **still there afterwards**. When an integration
test fails, you connect to the same ClickHouse the test used and look. Under
testcontainers the evidence is deleted by the time you read the failure.

The honest cost of this decision is that integration tests have a prerequisite —
the stack must be up. That is a one-line `make up`, it is the same stack the
dev loop already needs, and the tests fail with a clear message rather than a
connection-refused stack trace when it isn't running. We accept that trade.

Revisit this decision if either becomes true: tests need to exercise multiple
ClickHouse *versions*, or they need to exercise cluster/replication topology.
Both are things a shared single-node stack genuinely cannot do, and both would
justify the extra machinery. Neither is on the roadmap.

## The layers

Three layers, three homes, three commands.

| Layer | Lives in | Needs the stack | Run with |
| --- | --- | --- | --- |
| Rust unit tests | `#[cfg(test)]` modules inside `crates/*/src/**` | No | `cargo test --workspace` |
| Rust integration tests | `crates/*/tests/*.rs`, each test marked `#[ignore]` | Yes | `cargo test --workspace -- --include-ignored` |
| Web tests | `apps/web/**/*.test.ts(x)` | No (Phase 0–1) | `cd apps/web && bun run test` |

**Rust unit tests** are pure: no network, no clock dependence, no filesystem
beyond `tempfile`. Bucket-boundary math, `label_hash` computation, descriptor
index lookups, Zen rule compilation — all of it belongs here, and none of it
should reach for a database.

**Rust integration tests** are the ones that touch ClickHouse or Postgres. They
live in `tests/` directories, so they link against the crate's public API only,
and **every one of them carries `#[ignore]`**:

```rust
#[tokio::test]
#[ignore = "requires the local stack: make up"]
async fn ingest_writes_an_aggregate_row() { /* ... */ }
```

`#[ignore]` is the gate. A plain `cargo test --workspace` on a machine with no
stack running skips them and *says so* — `N ignored` in the output — rather than
passing vacuously or failing on a connection error. Adding `--include-ignored`
opts in. This is why the gate is `#[ignore]` and not an environment variable:
an env-var gate that is unset looks identical to a green run, and CI would be
able to silently stop testing anything without turning red.

**Web tests** run under `bun test`. Bun is the package manager and test runner;
the Next.js app itself builds and serves on the Node runtime. Never `bun --bun`.
Note that `apps/web`'s `test` script is `bun test --pass-with-no-tests` — plain
`bun test` exits 1 on an empty suite. When web code grows a database dependency
(Phase 2, Drizzle against Postgres), those tests adopt the same per-test
database rule described below.

## How isolation works

The lever is a **per-test ephemeral database with a unique name**. Nothing else
— no table-name suffixing, no truncation between tests, no serialized test
execution.

### The name

```
bayou_test_<run_id>_<seq>
```

- `run_id` — a short `[a-z0-9_]+` token, computed **once per test process**. Read
  from `BAYOU_TEST_RUN_ID` if set (CI sets it to `ci<run_id>_<attempt>`),
  otherwise generated as 8 lowercase hex characters derived from the process
  start time in nanoseconds mixed with the PID. This is what keeps two
  simultaneous `cargo test` invocations — your terminal and your editor, or two
  CI jobs on one runner — from colliding.
- `seq` — a zero-padded counter from a process-global `AtomicU64`, incremented
  once per database created. This is what keeps *tests within one process* from
  colliding, which matters because `cargo test` runs test functions on parallel
  threads by default. We do not set `--test-threads=1`; the isolation is real,
  so the parallelism is free.

The character set is `[a-z0-9_]`, which is a legal unquoted identifier in both
ClickHouse and Postgres.

### How a test obtains one

Through a helper crate, `bayou-testkit` (`crates/bayou-testkit`), a workspace
member every other crate takes as a `dev-dependency` only. Its shape:

```rust
// Creates bayou_test_<run_id>_<seq>, applies migrations/clickhouse/**, and
// returns a handle whose Drop issues DROP DATABASE.
let db = bayou_testkit::clickhouse().await;

db.name();        // "bayou_test_a3f91c02_000004"
db.http_url();    // base URL for HTTP inserts/queries
db.client();      // a MetricWriter already bound to this database
db.config();      // the ClickHouseConfig behind it, for a hand-built writer
db.query(sql);    // one statement against this database
db.scalar(sql);   // the same, TabSeparatedRaw and trimmed
db.settings();    // the endpoint and credentials this handle is bound to

// Two fixtures for things a test cannot express any other way without
// hand-writing DDL for the production schema:
db.optimize_metrics();   // OPTIMIZE TABLE metrics FINAL — read genuinely
                         // merged states, not query-time grouping over parts
db.drop_ingest_table();  // make every later write fail with UNKNOWN_TABLE,
                         // the only route to a real permanent server error
```

One more entry point exists for a reason the shape above does not show:
`bayou_testkit::clickhouse_with(ClickHouseSettings { .. })` — the same, at an
explicitly chosen endpoint. The environment is process-global, so a test that
needs to point the harness elsewhere cannot use a variable without racing every
other test in the process. This is the seam the fail-loudly test uses.

### What the testkit is not

**It is the lowest layer, and it depends on nothing above `bayou-clickhouse`.**
That is a rule, not an accident. Every crate a later phase adds will want an
ephemeral database, and each one inherits whatever the testkit depends on — so
a dependency added here is a dependency added to every future test suite.

The concrete case already settled: the in-process ingest server used to drive
`POST /ingest` over real TCP lives in `crates/bayou-engine/tests/support/mod.rs`,
beside its one consumer, **not** here. Putting it here would give the testkit a
normal dependency on `bayou-engine`, and `bayou-clickhouse`'s write-path tests
would then build the entire HTTP server in order to exercise a path that knows
nothing about HTTP. If a second consumer ever appears, that is the moment to
reconsider — not before.

Three rules the helper must hold to:

1. **Migrations run on create.** The handle is not returned until the schema
   from `migrations/clickhouse/**` is applied. A test never does its own DDL for
   the production schema — otherwise the schema under test drifts from the
   schema that ships.
2. **`Drop` drops the database.** RAII, not a cleanup call the test has to
   remember. `Drop` is not async, so the teardown uses a blocking HTTP request;
   that is acceptable for a `DROP DATABASE` on a local server.
3. **Unreachable means panic, never skip.** If the stack is not up, the helper
   panics with a message naming the endpoint it tried and telling the reader to
   run `make up`. It must never degrade into a no-op that lets the test pass.

The equivalent entry point for Postgres is `bayou_testkit::postgres()`, same
naming scheme, same three rules, `WITH (FORCE)` on the drop so a leaked
connection cannot block teardown. **It is not built yet, and deliberately so:**
Phase 1 has no Postgres in the product and no Postgres client in the workspace,
so the function could only ship untested — and an untested harness is the one
thing worse than a missing one, because every test that trusts it inherits its
bugs. It arrives with Phase 2's first test that touches Postgres. The naming
scheme it will use is already shared rather than ClickHouse-specific
(`bayou_testkit::next_database_name`), which is why `[a-z0-9_]` is enforced on
`BAYOU_TEST_RUN_ID` today.

### Connection settings

The helper reads these, with defaults that match `docker/compose.yaml` and
`.env.example`, so a developer who has run `make bootstrap` needs to set nothing.

**The `Status` column is not decoration — read it.** A row marked *Phase 2* is a
reservation, not shipped behaviour: nothing in `crates/` reads it today
(`grep -rn POSTGRES crates/` returns nothing), and setting it has no effect.

| Variable | Default | Status |
| --- | --- | --- |
| `BAYOU_TEST_CLICKHOUSE_URL` | `http://127.0.0.1:8123` | **Read today** |
| `BAYOU_TEST_CLICKHOUSE_USER` | `bayoudb` | **Read today** |
| `BAYOU_TEST_CLICKHOUSE_PASSWORD` | `bayoudb_dev_password` | **Read today** |
| `BAYOU_TEST_RUN_ID` | *(generated per process)* | **Read today** |
| `BAYOU_TEST_POSTGRES_URL` | `postgres://bayoudb:bayoudb_dev_password@127.0.0.1:5432/postgres` | ⏳ **Phase 2 — not read by any code** |

`BAYOU_TEST_RUN_ID`, when set, must match `[a-z0-9_]+` and be at most 32
characters. It is validated rather than sanitised: a hyphen or an upper-case
letter panics naming the variable and the value, because mangling it silently
would produce a name that no longer identifies the run, and passing it through
would produce a SQL syntax error a long way from its cause. An empty value is
treated as unset.

> **`127.0.0.1`, not `localhost` — do not "tidy" this back.** Compose publishes
> both services on IPv4 only (`0.0.0.0:8123`, `0.0.0.0:5432`); neither is bound
> on `::`. `localhost` is a dual-stack name, so whether it reaches the container
> depends on the host resolver's address order and on whether the client falls
> back from `::1` to `127.0.0.1` — a client that does not fall back stalls until
> its connect timeout, with no error to read. `127.0.0.1` removes the variable
> entirely and costs nothing. This is the same reason the healthcheck in
> `docker/compose.yaml` uses `http://127.0.0.1:8123/ping` rather than
> `localhost` (see the task-3 report), and the same value
> `crates/bayou-clickhouse` uses for its own default.
>
> Worth knowing before you test this: on **macOS with Docker Desktop**,
> `localhost` works fine for both services over both `::1` and `127.0.0.1` —
> Docker Desktop's proxy accepts IPv6. Finding that `localhost` works on your
> machine is therefore not evidence that this note is wrong; it is exactly the
> platform-dependence the note is about. The default has to hold on Linux and
> in CI too.

**Phase 2, when `bayou_testkit::postgres()` is built:**
`BAYOU_TEST_POSTGRES_URL` will point at the `postgres` maintenance database —
the helper will connect there in order to `CREATE DATABASE`, then reconnect to
the one it made. None of that happens today; see the Postgres note above for why
the function is deferred rather than shipped untested.

The application databases created by `docker/compose.yaml` (`bayoudb` on both
servers) are the **development** databases. Integration tests never write to
them.

## Running integration tests locally

From the repo root, verbatim:

```sh
# Once, or whenever the stack is down. Waits for both health checks.
make up

# Everything: unit tests plus integration tests.
cargo test --workspace --locked -- --include-ignored

# Or, equivalently:
make test-integration
```

Narrower runs while working on something specific:

```sh
# One crate's integration tests.
cargo test -p bayou-clickhouse --test write_path -- --include-ignored

# One test by name.
cargo test --workspace -- --include-ignored ingest_writes_an_aggregate_row

# Unit tests only — no stack required. Integration tests report as "ignored".
cargo test --workspace
```

Inspecting what a test left behind, when one fails:

```sh
docker compose -f docker/compose.yaml exec clickhouse \
  clickhouse-client --user bayoudb --password bayoudb_dev_password \
  --query "SELECT name FROM system.databases WHERE startsWith(name, 'bayou_test_')"
```

## Cleaning up

`Drop` handles teardown in the normal case. It does not run when a test process
is killed with `SIGKILL` or aborts, so leaked `bayou_test_*` databases are
possible. They are harmless — each is a few hundred bytes of metadata plus
whatever rows the test wrote — but they accumulate.

```sh
make test-clean   # drops every bayou_test_* database on both servers
```

`make reset` (stop the stack and delete `docker/data/`) is the bigger hammer and
also clears them.

## CI

`.github/workflows/ci.yml` mirrors the above exactly:

- The **`rust`** job runs `cargo fmt --check`, `cargo clippy --workspace
  --all-targets -- -D warnings`, and `cargo test --workspace` with no databases
  attached. It must stay that way: if a unit test starts needing a database, it
  was misfiled.
- The **`web`** job runs `bun run typecheck`, `bun run lint`, and `bun run test`
  with no databases attached.
- The **`integration`** job attaches ClickHouse and Postgres as GitHub Actions
  **service containers**, pinned to the same tags as `docker/compose.yaml`
  (`clickhouse/clickhouse-server:26.3.17.56-alpine`, `postgres:18.4-alpine`),
  published on the same ports, with the same credentials. It then runs
  `cargo test --workspace -- --include-ignored`. Because the ports and
  credentials match the local defaults, the test code needs no CI-specific
  branch.

Service containers are the CI expression of "a shared stack that already
exists": GitHub starts them before the job and waits on their health checks,
which is precisely the role `make up` plays locally. `BAYOU_TEST_RUN_ID` is set
from the workflow run id and attempt number so concurrent jobs on a
self-hosted runner cannot collide.

If the image tags in `docker/compose.yaml` change, **the workflow must change
with them.** They are pinned in two places and there is no mechanism enforcing
that they agree — check both.

## Rules for test authors

- A test that touches a database creates its own via `bayou-testkit`. It never
  connects to `bayoudb`, and it never assumes an empty table it did not create.
  `bayoudb.metrics` holds rows from earlier manual work; if a test's result
  depends on that, the test is wrong.
- A test that does not touch a database does not get `#[ignore]`, and lives in
  `src/` under `#[cfg(test)]`, not in `tests/`.
- Assert against ClickHouse by reading back through the same query shape the
  product uses (`-Merge` over the aggregate states), not by peeking at raw
  parts. Aggregate-state columns are not meaningfully comparable pre-merge.
- ClickHouse inserts use `async_insert` with `wait_for_async_insert=1`, so a
  successful insert is already durable and queryable — do not add sleeps or
  retry loops to "wait for" a row. If a test seems to need one, the write path
  has a bug and the test is hiding it.
- Never `--test-threads=1` to fix a flake. A flake under parallelism means two
  tests are sharing state they should not be; find the shared thing.
