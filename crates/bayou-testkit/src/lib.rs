//! `bayou-testkit` — the standing integration-test harness.
//!
//! `docs/testing.md` is the specification this crate implements, and the place
//! to read for *why*. The decision it fixes, in one line: integration tests run
//! against the long-lived shared stack and isolate themselves by creating a
//! uniquely named ephemeral database, dropped when the test finishes. The
//! *database* is the unit of isolation; the server is a fixture that already
//! exists.
//!
//! ```no_run
//! # async fn example() {
//! let db = bayou_testkit::clickhouse().await;
//! db.name();      // "bayou_test_a3f91c02_000004"
//! db.http_url();  // base URL for HTTP inserts/queries
//! db.client();    // a writer already bound to this database
//! # }
//! ```
//!
//! # Why this crate exists rather than a `tests/support/mod.rs` per crate
//!
//! It existed twice before this: `bayou-clickhouse` and `bayou-engine` each
//! carried a near-identical copy, and the third copy was one integration test
//! away. A harness that is copied is a harness that drifts — one copy learns
//! that `localhost` hangs, the other does not; one applies every migration, the
//! other a hardcoded list. There is now one.
//!
//! # What does *not* belong here
//!
//! This crate is the **lowest layer**: a database harness that depends on
//! nothing in the workspace above `bayou-clickhouse`. Every crate a later phase
//! adds will want an ephemeral database, and each one inherits whatever this
//! crate depends on — so a dependency added here is a dependency added to every
//! future test suite.
//!
//! In particular, the in-process ingest server that drives `POST /ingest` over
//! real TCP lives in `crates/bayou-engine/tests/support/mod.rs`, beside its one
//! consumer. Hosting it here would put a normal dependency on `bayou-engine`
//! underneath everything, and `bayou-clickhouse`'s write-path tests would build
//! the whole HTTP server to exercise a path that knows nothing about HTTP.
//!
//! # The three rules, held to exactly
//!
//! 1. **Migrations run on create.** [`clickhouse`] does not return until every
//!    file in `migrations/clickhouse/` has been applied, in filename order.
//!    Not a hardcoded subset — a new migration is picked up by existing tests
//!    the moment it is added, so the schema under test cannot drift from the
//!    schema that ships.
//! 2. **`Drop` drops the database.** RAII, not a cleanup call a test has to
//!    remember, and it runs whether the test passed, failed, or panicked.
//! 3. **Unreachable means panic, never skip.** If the stack is not up, every
//!    entry point panics with a message naming the endpoint it tried and
//!    telling the reader to run `make up`. It never degrades into a no-op that
//!    lets a test pass green. A skipped integration test that reads as green is
//!    precisely the failure mode `#[ignore]` gating was chosen to avoid, and
//!    this crate would reintroduce it if it were tolerant of a missing server.
//!
//!    That behaviour is not merely asserted in prose: it is tested, without a
//!    stack, by [`clickhouse::tests::an_unreachable_endpoint_panics_rather_than_skipping`].
//!
//! # Postgres
//!
//! `docs/testing.md` also specifies `bayou_testkit::postgres()`. It is not here
//! yet, and deliberately so: Phase 1 has no Postgres in the product and no
//! Postgres client in the workspace, so the function could only ship untested.
//! It arrives with Phase 2's first test that touches Postgres, using the naming
//! scheme in [`name`] — which is why that module is written for both servers
//! rather than for ClickHouse alone.

#![forbid(unsafe_code)]

mod clickhouse;
mod name;

pub use clickhouse::{ClickHouseSettings, TestDatabase, clickhouse, clickhouse_with};
pub use name::next_database_name;
