//! Per-test ephemeral ClickHouse databases.

use std::path::{Path, PathBuf};
use std::time::Duration;

use bayou_clickhouse::{ClickHouseConfig, MetricWriter, SampleWriter};

use crate::name::next_database_name;

const ENV_URL: &str = "BAYOU_TEST_CLICKHOUSE_URL";
const ENV_USER: &str = "BAYOU_TEST_CLICKHOUSE_USER";
const ENV_PASSWORD: &str = "BAYOU_TEST_CLICKHOUSE_PASSWORD";

/// `127.0.0.1`, not `localhost` — **do not "tidy" this back.**
///
/// Compose publishes ClickHouse on IPv4 only (`0.0.0.0:8123`); it is not bound
/// on `::`. `localhost` is a dual-stack name, so whether it reaches the
/// container depends on the host resolver's address order and on whether the
/// client falls back from `::1` to `127.0.0.1` — a client that does not fall
/// back stalls until its connect timeout, with no error to read. That presents
/// as a mysteriously slow test suite rather than as a wrong address.
///
/// On macOS with Docker Desktop `localhost` works fine, because that proxy
/// accepts IPv6. Finding that it works on your machine is therefore not
/// evidence that this is wrong; it is exactly the platform-dependence the note
/// is about. The default has to hold on Linux and in CI too.
const DEFAULT_URL: &str = "http://127.0.0.1:8123";

/// Where the harness looks for ClickHouse, and as whom.
///
/// The defaults match `docker/compose.yaml` and `.env.example`, so a developer
/// who has run `just bootstrap` needs to set nothing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClickHouseSettings {
    /// Base URL of the HTTP interface.
    pub url: String,
    pub user: String,
    pub password: String,
    /// Ceiling on any single request the harness makes. Generous, because it
    /// covers `OPTIMIZE TABLE ... FINAL` on a loaded table; it exists so a
    /// wedged server fails the test rather than hanging the suite.
    pub timeout: Duration,
}

impl Default for ClickHouseSettings {
    fn default() -> Self {
        Self {
            url: DEFAULT_URL.to_owned(),
            user: "bayoudb".to_owned(),
            password: "bayoudb_dev_password".to_owned(),
            timeout: Duration::from_secs(30),
        }
    }
}

impl ClickHouseSettings {
    /// Read `BAYOU_TEST_CLICKHOUSE_*`, falling back to the local-dev defaults.
    #[must_use]
    pub fn from_env() -> Self {
        Self::from_vars(|name| std::env::var(name).ok())
    }

    fn from_vars(lookup: impl Fn(&str) -> Option<String>) -> Self {
        let defaults = Self::default();
        let or_default = |name: &str, fallback: String| match lookup(name) {
            Some(value) if !value.is_empty() => value,
            _ => fallback,
        };
        Self {
            url: or_default(ENV_URL, defaults.url),
            user: or_default(ENV_USER, defaults.user),
            password: or_default(ENV_PASSWORD, defaults.password),
            timeout: defaults.timeout,
        }
    }
}

/// A ClickHouse database that exists for the lifetime of this value.
///
/// Created with every shipped migration applied, and dropped by [`Drop`]
/// whether the test passed, failed, or panicked.
pub struct TestDatabase {
    name: String,
    settings: ClickHouseSettings,
    http: reqwest::Client,
}

/// Create a uniquely named database with the shipped migrations applied.
///
/// # Panics
///
/// If ClickHouse is unreachable, or any migration fails. Both name what was
/// attempted; neither degrades into a skip.
pub async fn clickhouse() -> TestDatabase {
    clickhouse_with(ClickHouseSettings::from_env()).await
}

/// [`clickhouse`], against an explicitly chosen endpoint.
///
/// The environment is process-global, so a test that needs to point the harness
/// somewhere else — at a port with nothing on it, say — cannot do it with an
/// environment variable without racing every other test in the process. This is
/// that seam, and it is the one the fail-loudly test uses.
///
/// # Panics
///
/// As [`clickhouse`].
pub async fn clickhouse_with(settings: ClickHouseSettings) -> TestDatabase {
    let http = reqwest::Client::builder()
        .timeout(settings.timeout)
        .build()
        .expect("build the testkit HTTP client");

    let db = TestDatabase {
        name: next_database_name(),
        settings,
        http,
    };

    // Server-scoped: the database does not exist yet, so this one cannot be
    // sent with `?database=`.
    db.send(
        &format!("CREATE DATABASE {}", db.name),
        None,
        "create the test database",
    )
    .await;
    db.apply_migrations().await;
    db
}

impl TestDatabase {
    /// The database's name, e.g. `bayou_test_a3f91c02_000004`.
    #[must_use]
    pub fn name(&self) -> &str {
        &self.name
    }

    /// Base URL of the ClickHouse HTTP interface this handle is bound to.
    #[must_use]
    pub fn http_url(&self) -> &str {
        &self.settings.url
    }

    /// The endpoint and credentials this handle is using.
    #[must_use]
    pub fn settings(&self) -> &ClickHouseSettings {
        &self.settings
    }

    /// Production connection settings pointed at this database.
    #[must_use]
    pub fn config(&self) -> ClickHouseConfig {
        ClickHouseConfig {
            url: self.settings.url.clone(),
            user: self.settings.user.clone(),
            password: self.settings.password.clone(),
            ..ClickHouseConfig::default()
        }
        .with_database(self.name.clone())
    }

    /// A production writer already bound to this database.
    ///
    /// # Panics
    ///
    /// If the writer cannot be constructed from [`Self::config`].
    #[must_use]
    pub fn client(&self) -> MetricWriter {
        MetricWriter::new(self.config()).expect("build a writer for the test database")
    }

    /// Production sample writer bound to this isolated database.
    #[must_use]
    pub fn sample_client(&self) -> SampleWriter {
        SampleWriter::new(self.config()).expect("build a sample writer for the test database")
    }

    /// Run one statement against this database and return the response body.
    ///
    /// # Panics
    ///
    /// If the server is unreachable or refuses the statement. A test that means
    /// to assert on a failure should assert on the writer's typed error, not on
    /// this — this is the harness talking to the server, and a harness failure
    /// is never the thing under test.
    pub async fn query(&self, sql: &str) -> String {
        self.send(sql, Some(&self.name), sql)
            .await
            .trim()
            .to_owned()
    }

    /// A query's result as text, tab-separated, with no trailing newline.
    pub async fn scalar(&self, sql: &str) -> String {
        self.query(&format!("{sql} FORMAT TabSeparatedRaw")).await
    }

    /// Force the background merge, so `-Merge` reads see collapsed parts.
    ///
    /// Not needed for correctness — `-Merge` aggregates across parts at query
    /// time regardless — but it turns "the states really do merge" into an
    /// assertion about stored data rather than about query-time grouping.
    pub async fn optimize_metrics(&self) {
        self.query("OPTIMIZE TABLE metrics FINAL").await;
    }

    /// Drop the ingest table, so every subsequent write group fails
    /// permanently with `UNKNOWN_TABLE`.
    ///
    /// The only way to force a *real* server-side write failure without
    /// hand-writing DDL for the production schema.
    pub async fn drop_ingest_table(&self) {
        self.query("DROP TABLE metrics_ingest SYNC").await;
    }

    /// Rule one: every shipped migration, in order, before the handle exists.
    ///
    /// The directory is read rather than a list being hardcoded, so adding
    /// `0004_*.sql` is picked up by every existing test with no edit here.
    async fn apply_migrations(&self) {
        for file in migration_files() {
            let sql = std::fs::read_to_string(&file)
                .unwrap_or_else(|e| panic!("read migration {}: {e}", file.display()));
            // A file whose object a later migration drops and recreates is dead
            // weight here and a hard failure against an already-migrated
            // database, because the server type-checks
            // `CREATE ... TO metrics AS SELECT` even when `IF NOT EXISTS` would
            // skip it. The marker lives in the file so the runner in `justfile`
            // and this one apply one rule rather than two skip lists.
            if sql
                .lines()
                .any(|line| line.starts_with("-- SUPERSEDED-BY:"))
            {
                continue;
            }
            let label = format!("apply migration {}", file.display());
            self.send(&sql, Some(&self.name), &label).await;
        }
    }

    /// The one place this crate talks to ClickHouse.
    ///
    /// `what` is a human label for the failure message; `sql` may be an entire
    /// migration file, which is not something to paste into a panic.
    async fn send(&self, sql: &str, database: Option<&str>, what: &str) -> String {
        let mut request = self
            .http
            .post(&self.settings.url)
            .basic_auth(&self.settings.user, Some(&self.settings.password));
        if let Some(database) = database {
            request = request.query(&[("database", database)]);
        }

        let response = request
            .body(sql.to_owned())
            .send()
            .await
            .unwrap_or_else(|e| panic!("{}", unreachable(&self.settings.url, what, &e)));

        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        assert!(
            status.is_success(),
            "ClickHouse returned {status} while trying to {what} \
             on database {}: {body}",
            self.name
        );
        body
    }
}

impl Drop for TestDatabase {
    /// Rule two: the database goes away whether the test passed, failed, or
    /// panicked.
    ///
    /// `Drop` is not async, and this may run on a Tokio worker where blocking
    /// on a runtime is forbidden — so teardown gets its own thread with its own
    /// runtime. A `DROP DATABASE` against a local server is fast enough for
    /// that to be the simplest correct thing.
    ///
    /// It reports rather than panics. This often runs during an unwind, where a
    /// panic would abort the process and destroy the failure the test was about
    /// to print; and a leaked database is recoverable with `just test-clean`,
    /// while a lost failure message is not.
    ///
    /// # Known cost: this blocks the calling thread
    ///
    /// The `join()` below blocks whatever thread is dropping the handle —
    /// usually a Tokio worker — until the `DROP DATABASE` answers or the
    /// request timeout expires. Against a healthy local server that is
    /// sub-millisecond, and against a *refusing* endpoint it is immediate
    /// (`ECONNREFUSED` arrives at once). The bad case is a **black-hole**
    /// endpoint — one that drops packets without sending a reset, such as a
    /// firewalled host or a container that froze mid-run. There each teardown
    /// stalls a worker for the full [`ClickHouseSettings::timeout`], 30s by
    /// default, and a suite with many handles pays that repeatedly.
    ///
    /// It is left this way deliberately. Detaching the thread instead would let
    /// the process exit before the `DROP` was sent, leaking a database on every
    /// normal run to save time in a pathological one. A shorter teardown-only
    /// timeout would just be a second arbitrary number to keep in sync. If this
    /// ever bites, lower `timeout` on the settings for that suite —
    /// [`clickhouse_with`] exists for exactly that kind of override.
    fn drop(&mut self) {
        let url = self.settings.url.clone();
        let user = self.settings.user.clone();
        let password = self.settings.password.clone();
        let name = self.name.clone();
        let timeout = self.settings.timeout;

        let outcome = std::thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("build the teardown runtime");
            runtime.block_on(async {
                let client = reqwest::Client::builder()
                    .timeout(timeout)
                    .build()
                    .map_err(|e| e.to_string())?;
                let response = client
                    .post(&url)
                    .basic_auth(&user, Some(&password))
                    .body(format!("DROP DATABASE IF EXISTS {name} SYNC"))
                    .send()
                    .await
                    .map_err(|e| e.to_string())?;
                let status = response.status();
                if status.is_success() {
                    Ok(())
                } else {
                    Err(format!(
                        "{status}: {}",
                        response.text().await.unwrap_or_default()
                    ))
                }
            })
        })
        .join();

        // Loud on stderr rather than swallowed: a leaked test database is a
        // real problem for the next run, and a silent one is worse. `cargo
        // test` shows this on failure, and `--nocapture` always.
        match outcome {
            Ok(Ok(())) => {}
            Ok(Err(e)) => eprintln!(
                "bayou-testkit: DROP DATABASE {} failed ({e}). \
                 It is leaked; `just test-clean` removes it.",
                self.name
            ),
            Err(_) => eprintln!(
                "bayou-testkit: the teardown thread for {} panicked. \
                 The database may be leaked; `just test-clean` removes it.",
                self.name
            ),
        }
    }
}

/// Every `NNNN_*.sql` under `migrations/clickhouse`, in filename order.
///
/// # Panics
///
/// If the directory cannot be read or holds no migrations — an empty result
/// would otherwise produce an empty database that fails every test with a
/// confusing `UNKNOWN_TABLE` instead of naming the real problem.
fn migration_files() -> Vec<PathBuf> {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../migrations/clickhouse")
        .canonicalize()
        .expect("locate migrations/clickhouse from the testkit crate");

    let mut files: Vec<PathBuf> = std::fs::read_dir(&dir)
        .unwrap_or_else(|e| panic!("read {}: {e}", dir.display()))
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            path.extension().is_some_and(|ext| ext == "sql")
                && path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.starts_with(|c: char| c.is_ascii_digit()))
        })
        .collect();
    // Ordering is the filename, per migrations/clickhouse/README.md. 0003
    // names the table 0002 creates, so this is load-bearing, not cosmetic.
    files.sort();

    assert!(
        !files.is_empty(),
        "no migrations found in {} — the harness would hand back an empty \
         database and every test would fail on a missing table",
        dir.display()
    );
    files
}

/// Rule three, in one message: name the endpoint, name the fix.
fn unreachable(url: &str, what: &str, error: &reqwest::Error) -> String {
    format!(
        "bayou-testkit could not reach ClickHouse at {url} to {what}: {error}\n\
         The integration stack is not up. Run `just up`.\n\
         This is a failure, not a skip: see docs/testing.md."
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Nothing listens on port 1 and nothing may: it is reserved, and binding
    /// it needs root. So this refuses immediately rather than hanging.
    const DEAD: &str = "http://127.0.0.1:1";

    fn env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let owned: Vec<(String, String)> = pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        move |name| {
            owned
                .iter()
                .find(|(k, _)| k == name)
                .map(|(_, v)| v.clone())
        }
    }

    #[test]
    fn the_defaults_are_the_ones_docs_testing_md_publishes() {
        let settings = ClickHouseSettings::from_vars(env(&[]));
        assert_eq!(settings.url, "http://127.0.0.1:8123");
        assert_eq!(settings.user, "bayoudb");
        assert_eq!(settings.password, "bayoudb_dev_password");
    }

    #[test]
    fn the_default_host_is_ipv4_because_localhost_can_hang_on_this_stack() {
        assert!(
            ClickHouseSettings::default().url.contains("127.0.0.1"),
            "the container binds IPv4 only; `localhost` can resolve to ::1 and \
             stall until the connect timeout with no error to read"
        );
        assert!(!ClickHouseSettings::default().url.contains("localhost"));
    }

    #[test]
    fn the_environment_overrides_every_endpoint_field() {
        let settings = ClickHouseSettings::from_vars(env(&[
            (ENV_URL, "http://10.0.0.4:9123"),
            (ENV_USER, "someone"),
            (ENV_PASSWORD, "else"),
        ]));
        assert_eq!(settings.url, "http://10.0.0.4:9123");
        assert_eq!(settings.user, "someone");
        assert_eq!(settings.password, "else");
    }

    #[test]
    fn an_empty_variable_is_treated_as_unset_rather_than_as_an_empty_url() {
        // `BAYOU_TEST_CLICKHOUSE_URL=` in a sourced `.env` is a common way to
        // "unset" a variable, and honouring it literally would point the
        // harness at nowhere with no clue why.
        let settings = ClickHouseSettings::from_vars(env(&[(ENV_URL, "")]));
        assert_eq!(settings.url, DEFAULT_URL);
    }

    #[test]
    fn every_shipped_migration_is_collected_in_filename_order() {
        let files: Vec<String> = migration_files()
            .iter()
            .map(|p| p.file_name().unwrap().to_string_lossy().into_owned())
            .collect();

        // Not an equality assertion against a hardcoded list: the whole point
        // is that a new migration is picked up without editing the harness.
        assert!(files.len() >= 3, "{files:?}");
        assert_eq!(files[0], "0001_create_metrics.sql");
        assert!(
            files.windows(2).all(|w| w[0] < w[1]),
            "migrations must be sorted: {files:?}"
        );
        assert!(
            !files.iter().any(|f| f.ends_with(".md")),
            "README.md is not a migration: {files:?}"
        );
    }

    /// Rule three, demonstrated rather than asserted — and without a stack, so
    /// CI's database-free `cargo test` job proves it on every push.
    ///
    /// A skipped integration test that reads as green is the failure mode
    /// `docs/testing.md` chose `#[ignore]` gating to avoid. The harness would
    /// reintroduce it wholesale if it ever answered "no server" with anything
    /// other than a panic, so that it does not is a test, not a comment.
    ///
    /// The panic is caught by running the call in a spawned task: a `JoinError`
    /// carries the payload, and unlike `catch_unwind` it needs nothing to be
    /// `UnwindSafe` across an await. Tokio prints the panic to stderr as it
    /// happens; that output is expected here, not a failure.
    #[tokio::test]
    async fn an_unreachable_endpoint_panics_rather_than_skipping() {
        let settings = ClickHouseSettings {
            url: DEAD.to_owned(),
            timeout: Duration::from_secs(5),
            ..ClickHouseSettings::default()
        };

        let joined = tokio::spawn(clickhouse_with(settings)).await;

        let error = joined.err().expect(
            "an unreachable ClickHouse must fail the test, not hand back a \
             handle that silently does nothing",
        );
        assert!(error.is_panic(), "{error}");

        let payload = error.into_panic();
        let message = payload
            .downcast_ref::<String>()
            .map(String::as_str)
            .or_else(|| payload.downcast_ref::<&str>().copied())
            .expect("a string panic payload");

        // The two things the reader needs: where it tried, and what to do.
        assert!(message.contains(DEAD), "{message}");
        assert!(message.contains("just up"), "{message}");
        assert!(
            message.contains("not a skip"),
            "the message must say the run failed rather than skipped: {message}"
        );
    }
}
