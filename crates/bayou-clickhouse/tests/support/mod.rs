//! Per-test ClickHouse databases, per `docs/testing.md`.
//!
//! The strategy that document fixes: integration tests run against the
//! long-lived shared stack and isolate themselves by creating a uniquely named
//! ephemeral database, dropped when the test finishes. The *database* is the
//! unit of isolation; the server is a fixture that already exists.
//!
//! # Why this is here and not in `bayou-testkit`
//!
//! `docs/testing.md` specifies a workspace crate `bayou-testkit` with this
//! shape, and says building it belongs to Phase 1's *End-to-end integration
//! test* task — which owns the Postgres half too, and which several crates
//! will share. Creating that crate here would mean the task that owns it
//! inherits an API shaped by one caller's needs. So this is the ClickHouse
//! half only, as a test-private module, deliberately written to the documented
//! contract (`name()`, `http_url()`, `client()`; migrations on create; `Drop`
//! drops; unreachable panics) so lifting it into the real crate is a move
//! rather than a rewrite.
//!
//! The three rules from that document are held to exactly:
//!
//! 1. **Migrations run on create.** The handle is not returned until every
//!    file in `migrations/clickhouse/**` has been applied. No test writes its
//!    own DDL for the production schema, so the schema under test cannot drift
//!    from the schema that ships.
//! 2. **`Drop` drops the database.** RAII, not a cleanup call a test has to
//!    remember — including on panic.
//! 3. **Unreachable means panic, never skip.** A degraded no-op that lets the
//!    test pass green is worse than no test.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use bayou_clickhouse::{ClickHouseConfig, MetricWriter};

/// Default endpoint.
///
/// `docs/testing.md` writes this default as `http://localhost:8123`. It is
/// `127.0.0.1` here on purpose: the Compose container publishes IPv4 only, so
/// on a dual-stack host `localhost` resolves to `::1` first and the connection
/// hangs rather than refusing — which presents as a mysteriously slow test
/// suite, not as a wrong address. `migrations/clickhouse/README.md` gives the
/// same warning.
const DEFAULT_URL: &str = "http://127.0.0.1:8123";

static SEQUENCE: AtomicUsize = AtomicUsize::new(0);

/// A database that exists for the lifetime of this value.
pub struct TestDatabase {
    name: String,
    url: String,
    user: String,
    password: String,
    http: reqwest::Client,
}

/// Create a uniquely named database with the shipped migrations applied.
///
/// # Panics
///
/// If ClickHouse is unreachable, or any migration fails. Both name what was
/// attempted; neither degrades into a skip.
pub async fn clickhouse() -> TestDatabase {
    let url = env_or("BAYOU_TEST_CLICKHOUSE_URL", DEFAULT_URL);
    let user = env_or("BAYOU_TEST_CLICKHOUSE_USER", "bayoudb");
    let password = env_or("BAYOU_TEST_CLICKHOUSE_PASSWORD", "bayoudb_dev_password");
    let run_id = std::env::var("BAYOU_TEST_RUN_ID").unwrap_or_else(|_| generated_run_id());
    let seq = SEQUENCE.fetch_add(1, Ordering::SeqCst);
    let name = format!("bayou_test_{run_id}_{seq:06}");

    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .expect("build test HTTP client");

    let db = TestDatabase {
        name,
        url,
        user,
        password,
        http,
    };

    db.exec_on_server(&format!("CREATE DATABASE {}", db.name))
        .await;
    db.apply_migrations().await;
    db
}

impl TestDatabase {
    /// The database's name, e.g. `bayou_test_a3f91c02_000004`.
    pub fn name(&self) -> &str {
        &self.name
    }

    /// Base URL for direct HTTP queries.
    pub fn http_url(&self) -> &str {
        &self.url
    }

    /// A writer already bound to this database.
    pub fn client(&self) -> MetricWriter {
        MetricWriter::new(self.config()).expect("build writer")
    }

    /// This database's connection settings.
    pub fn config(&self) -> ClickHouseConfig {
        ClickHouseConfig {
            url: self.url.clone(),
            user: self.user.clone(),
            password: self.password.clone(),
            ..ClickHouseConfig::default()
        }
        .with_database(self.name.clone())
    }

    /// Run a query against this database and return the body.
    ///
    /// # Panics
    ///
    /// If the server refuses it. A test that meant to assert on a failure
    /// should assert on the writer's typed error, not on this.
    pub async fn query(&self, sql: &str) -> String {
        let response = self
            .http
            .post(&self.url)
            .query(&[("database", self.name.as_str())])
            .basic_auth(&self.user, Some(&self.password))
            .body(sql.to_owned())
            .send()
            .await
            .unwrap_or_else(|e| panic!("query `{sql}` could not reach {}: {e}", self.url));

        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        assert!(status.is_success(), "query `{sql}` failed: {body}");
        body.trim().to_owned()
    }

    /// A single scalar, as text.
    pub async fn scalar(&self, sql: &str) -> String {
        self.query(&format!("{sql} FORMAT TabSeparatedRaw")).await
    }

    /// Force the background merge, so `-Merge` reads see collapsed parts.
    ///
    /// Not needed for correctness — `-Merge` at query time aggregates across
    /// parts regardless — but it makes "the states really do merge" an
    /// assertion about stored data rather than about query-time grouping.
    pub async fn optimize_metrics(&self) {
        self.query("OPTIMIZE TABLE metrics FINAL").await;
    }

    async fn apply_migrations(&self) {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../migrations/clickhouse")
            .canonicalize()
            .expect("locate migrations/clickhouse");

        let mut files: Vec<_> = std::fs::read_dir(&dir)
            .expect("read migrations/clickhouse")
            .filter_map(Result::ok)
            .map(|e| e.path())
            .filter(|p| {
                p.extension().is_some_and(|e| e == "sql")
                    && p.file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.starts_with(|c: char| c.is_ascii_digit()))
            })
            .collect();
        // Ordering is the filename, per migrations/clickhouse/README.md.
        files.sort();

        assert!(
            !files.is_empty(),
            "no migrations found in {}",
            dir.display()
        );

        for file in files {
            let sql = std::fs::read_to_string(&file).expect("read migration");
            let response = self
                .http
                .post(&self.url)
                .query(&[("database", self.name.as_str())])
                .basic_auth(&self.user, Some(&self.password))
                .body(sql)
                .send()
                .await
                .unwrap_or_else(|e| {
                    panic!(
                        "could not reach ClickHouse at {} to apply {}: {e}\n\
                         The integration stack is not up. Run `make up`.",
                        self.url,
                        file.display()
                    )
                });
            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            assert!(
                status.is_success(),
                "migration {} failed: {body}",
                file.display()
            );
        }
    }

    async fn exec_on_server(&self, sql: &str) {
        let response = self
            .http
            .post(&self.url)
            .basic_auth(&self.user, Some(&self.password))
            .body(sql.to_owned())
            .send()
            .await
            .unwrap_or_else(|e| {
                panic!(
                    "could not reach ClickHouse at {} to run `{sql}`: {e}\n\
                     The integration stack is not up. Run `make up`.",
                    self.url
                )
            });
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        assert!(status.is_success(), "`{sql}` failed: {body}");
    }
}

impl Drop for TestDatabase {
    /// Rule two: the database goes away whether the test passed, failed, or
    /// panicked.
    ///
    /// `Drop` is not async, and this may run inside a Tokio worker where
    /// blocking on a runtime is forbidden — so the teardown gets its own
    /// thread with its own runtime. A `DROP DATABASE` against a local server
    /// is fast enough for that to be the simplest correct thing.
    fn drop(&mut self) {
        let url = self.url.clone();
        let user = self.user.clone();
        let password = self.password.clone();
        let name = self.name.clone();

        let handle = std::thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("teardown runtime");
            runtime.block_on(async {
                let client = reqwest::Client::new();
                let _ = client
                    .post(&url)
                    .basic_auth(&user, Some(&password))
                    .body(format!("DROP DATABASE IF EXISTS {name} SYNC"))
                    .send()
                    .await;
            });
        });

        // Report rather than swallow: a leaked test database is a real problem
        // for the next run, and a silent one is worse.
        if handle.join().is_err() {
            eprintln!(
                "WARNING: teardown thread panicked; database {} may be leaked",
                self.name
            );
        }
    }
}

fn env_or(name: &str, default: &str) -> String {
    match std::env::var(name) {
        Ok(v) if !v.is_empty() => v,
        _ => default.to_owned(),
    }
}

/// Per-process run id, so two concurrent `cargo test` runs cannot collide.
fn generated_run_id() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    format!("{:x}{:x}", std::process::id(), nanos as u64 & 0xffff_ffff)
}
