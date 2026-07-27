//! Per-test ClickHouse databases and an in-process engine, per `docs/testing.md`.
//!
//! The database half is deliberately the same shape as
//! `crates/bayou-clickhouse/tests/support/mod.rs`, and for the same reason:
//! `docs/testing.md` specifies a workspace crate `bayou-testkit` and assigns
//! building it to Phase 1's *End-to-end integration test* task, which owns the
//! Postgres half too. Creating that crate from inside this task would hand its
//! owner an API shaped by one caller. So this stays a test-private module
//! written to the documented contract — `name()`, `http_url()`, `client()`,
//! migrations on create, `Drop` drops, unreachable panics — so that lifting it
//! is a move rather than a rewrite.
//!
//! **No test in this crate touches the development `bayoudb` database.** Every
//! one creates its own, and `bayoudb.metrics` is left exactly as it was found.

use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use bayou_clickhouse::{ClickHouseConfig, MetricWriter};
use bayou_engine::{EngineState, router};

/// `127.0.0.1`, not `localhost`: the Compose container publishes IPv4 only, so
/// on a dual-stack host `localhost` resolves to `::1` first and the connection
/// hangs rather than refusing.
const DEFAULT_URL: &str = "http://127.0.0.1:8123";

static SEQUENCE: AtomicUsize = AtomicUsize::new(0);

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
/// If ClickHouse is unreachable, or any migration fails. Never degrades into a
/// skip: a green run that tested nothing is worse than a red one.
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
    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn http_url(&self) -> &str {
        &self.url
    }

    pub fn config(&self) -> ClickHouseConfig {
        ClickHouseConfig {
            url: self.url.clone(),
            user: self.user.clone(),
            password: self.password.clone(),
            ..ClickHouseConfig::default()
        }
        .with_database(self.name.clone())
    }

    pub fn client(&self) -> MetricWriter {
        MetricWriter::new(self.config()).expect("build writer")
    }

    /// Run a query against this database and return the body.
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

    /// Drop the ingest table, so every write group fails permanently.
    ///
    /// The only way to force a *real* server-side write failure without
    /// hand-writing DDL for the production schema.
    pub async fn drop_ingest_table(&self) {
        self.query("DROP TABLE metrics_ingest SYNC").await;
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
    fn drop(&mut self) {
        let url = self.url.clone();
        let user = self.user.clone();
        let password = self.password.clone();
        let name = self.name.clone();

        // `Drop` is not async and may run on a Tokio worker, where blocking on
        // a runtime is forbidden — so teardown gets its own thread.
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

        if handle.join().is_err() {
            eprintln!(
                "WARNING: teardown thread panicked; database {} may be leaked",
                self.name
            );
        }
    }
}

/// An engine serving on an ephemeral port, for the lifetime of this value.
///
/// The real router and the real handler — the tests exercise HTTP, not a
/// function that happens to be behind it.
pub struct TestEngine {
    addr: SocketAddr,
    task: tokio::task::JoinHandle<()>,
    http: reqwest::Client,
}

impl TestEngine {
    /// Start an engine writing to the given ClickHouse configuration.
    pub async fn start(config: ClickHouseConfig) -> Self {
        let writer = MetricWriter::new(config).expect("build writer");
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind an ephemeral port");
        let addr = listener.local_addr().expect("local addr");
        let app = router(EngineState::new(writer));
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        Self {
            addr,
            task,
            http: reqwest::Client::builder()
                .timeout(Duration::from_secs(30))
                .build()
                .expect("build client"),
        }
    }

    /// `POST /ingest` with a raw body, returning the status and parsed JSON.
    pub async fn ingest(&self, body: &str) -> (u16, serde_json::Value) {
        self.post("/ingest", body.as_bytes().to_vec()).await
    }

    pub async fn post(&self, path: &str, body: Vec<u8>) -> (u16, serde_json::Value) {
        let response = self
            .http
            .post(format!("http://{}{path}", self.addr))
            .header("content-type", "application/json")
            .body(body)
            .send()
            .await
            .expect("reach the test engine");
        let status = response.status().as_u16();
        let text = response.text().await.unwrap_or_default();
        let json =
            serde_json::from_str(&text).unwrap_or_else(|_| serde_json::Value::String(text.clone()));
        (status, json)
    }

    pub async fn get_text(&self, path: &str) -> (u16, String) {
        let response = self
            .http
            .get(format!("http://{}{path}", self.addr))
            .send()
            .await
            .expect("reach the test engine");
        (
            response.status().as_u16(),
            response.text().await.unwrap_or_default(),
        )
    }
}

impl Drop for TestEngine {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn env_or(name: &str, default: &str) -> String {
    match std::env::var(name) {
        Ok(v) if !v.is_empty() => v,
        _ => default.to_owned(),
    }
}

fn generated_run_id() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    format!("{:x}{:x}", std::process::id(), nanos as u64 & 0xffff_ffff)
}
