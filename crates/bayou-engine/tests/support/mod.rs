//! An in-process ingest engine on an ephemeral port.
//!
//! The ClickHouse half of the harness — ephemeral databases, migrations, RAII
//! teardown — lives in `bayou-testkit` and is shared. This does not, and
//! deliberately so: `bayou-testkit` is the lowest layer, a database harness,
//! and it must not sit above the top layer of the system. Putting this there
//! would give it a normal dependency on `bayou-engine`, which every crate that
//! ever wants an ephemeral database would then inherit — `bayou-clickhouse`'s
//! write-path tests would build the entire HTTP server to exercise a path that
//! knows nothing about HTTP.
//!
//! So it stays beside its one consumer. If a second consumer appears, that is
//! the moment to reconsider.
//!
//! What it gives the tests: the **real** router with the **real** handler, over
//! real TCP. A test that called the handler function directly would not cover
//! routing, the body-size limit, the concurrency limit, the status code, or the
//! JSON encoding of the response — which is most of what an ingest server is.

// Each integration test binary compiles its own copy of this module and uses a
// subset of it: `end_to_end.rs` never needs `get_text`, `ingest.rs` does. That
// is a property of how Cargo builds `tests/`, not dead code.
#![allow(dead_code)]

use std::net::SocketAddr;
use std::time::Duration;

use bayou_clickhouse::{ClickHouseConfig, MetricWriter};
use bayou_core::{CompiledDefinition, Granularity, ValueType};
use bayou_engine::snapshot::RuntimeSnapshot;
use bayou_engine::{EngineState, IngestionApiKeyHash, METRIC_ID, router};
use bayou_testkit::TestDatabase;
use uuid::Uuid;

pub const TEST_API_KEY: &str = "byu_integration_test_key_000000000000000000";

/// Every numeric aggregate the view builds, read through the `-Merge`
/// functions — the only shape in which an `AggregateFunction` column means
/// anything.
///
/// # Why this is here rather than in each test file
///
/// It was written twice: `ingest.rs` and `end_to_end.rs` each had their own
/// six-`-Merge` constant, differing only in column order and a `WHERE` clause.
/// That is the same pathology as the two `tests/support/mod.rs` copies this
/// task collapsed, one layer up — two statements of the same fact, free to
/// drift, with nothing to notice when they do. A seventh aggregate added to
/// the view must change one place, not two.
///
/// `avgMerge` and `quantilesDDMerge` are load-bearing: neither can be derived
/// from the others, so a state that failed to build shows up here rather than
/// hiding behind a sum that happens to be right.
///
/// `quantilesDDMerge`'s **first** parameter is the relative accuracy, not a
/// level — `quantilesDDMerge(0.5)(...)` is a one-argument call and the server
/// rejects it with `NUMBER_OF_ARGUMENTS_DOESNT_MATCH`. So this asks for the
/// median at the pinned 0.01 accuracy and takes element `[1]`.
///
/// A function rather than a `const` so the metric filter is tied to
/// [`METRIC_ID`] itself, instead of a literal that could drift from it.
fn merged_aggregates_sql() -> String {
    format!(
        "SELECT
             countMerge(num_count),
             sumMerge(num_sum),
             minMerge(num_min),
             maxMerge(num_max),
             avgMerge(num_avg),
             quantilesDDMerge(0.01, 0.5)(num_quantiles)[1]
         FROM metrics
         WHERE metric_id = '{METRIC_ID}'"
    )
}

/// A merged read of every aggregate for this phase's metric.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Aggregates {
    pub count: u64,
    pub sum: f64,
    pub min: f64,
    pub max: f64,
    pub avg: f64,
    pub p50: f64,
}

impl Aggregates {
    /// Read the aggregate states as they are stored right now.
    ///
    /// # Panics
    ///
    /// If the server refuses the query or answers in an unexpected shape.
    pub async fn read(db: &TestDatabase) -> Self {
        let row = db.scalar(&merged_aggregates_sql()).await;
        let fields: Vec<&str> = row.split('\t').collect();
        assert_eq!(fields.len(), 6, "unexpected read shape: {row}");
        let number = |i: usize| -> f64 {
            fields[i]
                .parse()
                .unwrap_or_else(|e| panic!("field {i} of `{row}`: {e}"))
        };
        Self {
            count: fields[0].parse().expect("countMerge"),
            sum: number(1),
            min: number(2),
            max: number(3),
            avg: number(4),
            p50: number(5),
        }
    }

    /// The same, after forcing the background merge.
    ///
    /// This is the difference that earns `end_to_end.rs` its own file:
    /// `-Merge` aggregates across parts at query time, so [`Self::read`] passes
    /// even for states that could never survive a real merge. Collapsing the
    /// parts first makes the assertion about what is *durably stored*.
    pub async fn after_forced_merge(db: &TestDatabase) -> Self {
        db.optimize_metrics().await;
        Self::read(db).await
    }

    /// Assert the four exact aggregates plus the count.
    ///
    /// The sketch is deliberately **not** here — see [`Self::then_p50_between`],
    /// which chains off the value this returns.
    ///
    /// # Panics
    ///
    /// If any aggregate disagrees.
    pub fn assert_is(&self, count: u64, sum: f64, min: f64, max: f64, avg: f64) -> &Self {
        assert_eq!(self.count, count, "countMerge: {self:?}");
        for (label, got, want) in [
            ("sumMerge", self.sum, sum),
            ("minMerge", self.min, min),
            ("maxMerge", self.max, max),
            ("avgMerge", self.avg, avg),
        ] {
            assert!(
                (got - want).abs() < f64::EPSILON,
                "{label} = {got}, expected {want}: {self:?}"
            );
        }
        self
    }

    /// Assert the median lands within the pinned 1% DDSketch accuracy of the
    /// closed interval `[low, high]`.
    ///
    /// # Why an interval rather than a single true value
    ///
    /// DDSketch's guarantee is that the value it returns is within the relative
    /// accuracy of **an actual observation at that rank** — not of the
    /// interpolated median a textbook would compute. With an even number of
    /// observations there are two central order statistics and either is a
    /// legitimate answer, so the honest expectation is the band between them.
    ///
    /// This is not hypothetical, and it is why this assertion is separate:
    /// asserting the interpolated 50.5 for the values `1..=100` fails against a
    /// real server. The sketch returns ≈49.90 — 0.2% from the lower central
    /// observation 50, comfortably inside the guarantee, but 1.18% from 50.5
    /// and so outside a naive check. Widening the tolerance to make that pass
    /// would have blunted the guard that catches a view rebuilt at the wrong
    /// accuracy, which is the one thing this assertion exists for.
    ///
    /// For an odd count, or a single distinct value, pass the same number twice.
    ///
    /// # Panics
    ///
    /// If the median falls outside the band.
    pub fn then_p50_between(&self, low: f64, high: f64) {
        let floor = low * 0.99;
        let ceiling = high * 1.01;
        assert!(
            self.p50 >= floor && self.p50 <= ceiling,
            "p50 = {}, outside [{floor}, {ceiling}] — the pinned 1% DDSketch \
             accuracy around the central observations [{low}, {high}]: {self:?}",
            self.p50
        );
    }
}

/// An engine serving on an ephemeral port, for the lifetime of this value.
pub struct TestEngine {
    addr: SocketAddr,
    task: tokio::task::JoinHandle<()>,
    http: reqwest::Client,
}

impl TestEngine {
    /// Start an engine writing to the given ClickHouse configuration.
    ///
    /// Port 0, so parallel tests cannot collide on a fixed port.
    ///
    /// # Panics
    ///
    /// If the writer cannot be built or the port cannot be bound.
    pub async fn start(config: ClickHouseConfig) -> Self {
        let definition = CompiledDefinition::compile(
            Uuid::from_u128(1),
            METRIC_ID,
            1,
            "value",
            None,
            ValueType::Numeric,
            Granularity::BAYOU,
        )
        .expect("compile fixture definition");
        Self::start_with_definitions(config, vec![definition]).await
    }

    pub async fn start_with_definitions(
        config: ClickHouseConfig,
        definitions: Vec<CompiledDefinition>,
    ) -> Self {
        Self::start_with_runtime_snapshot(
            config,
            RuntimeSnapshot::new_with_api_keys(
                1,
                definitions,
                vec![IngestionApiKeyHash::hash(TEST_API_KEY)],
            ),
        )
        .await
    }

    pub async fn start_with_runtime_snapshot(
        config: ClickHouseConfig,
        snapshot: RuntimeSnapshot,
    ) -> Self {
        let writer = MetricWriter::new(config).expect("build the engine's writer");
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind an ephemeral port");
        let addr = listener.local_addr().expect("read the bound address");
        let state = EngineState::new(writer);
        state.snapshot_state().swap(snapshot);
        let app = router(state);
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        Self {
            addr,
            task,
            http: reqwest::Client::builder()
                .timeout(Duration::from_secs(30))
                .build()
                .expect("build the test client"),
        }
    }

    /// `POST /ingest` with a raw body, returning the status and parsed JSON.
    pub async fn ingest(&self, body: &str) -> (u16, serde_json::Value) {
        self.post("/ingest", body.as_bytes().to_vec()).await
    }

    /// `POST` an arbitrary path and body.
    ///
    /// A non-JSON response body comes back as a JSON string rather than an
    /// error, so a test that provokes a response from outside the handler —
    /// which need not be JSON — still gets something to look at.
    ///
    /// # Panics
    ///
    /// If the engine cannot be reached. It is in this process; a failure here
    /// is a broken harness, not a condition worth reporting to a caller.
    pub async fn post(&self, path: &str, body: Vec<u8>) -> (u16, serde_json::Value) {
        self.post_with_authorization(path, body, Some(TEST_API_KEY))
            .await
    }

    pub async fn post_with_authorization(
        &self,
        path: &str,
        body: Vec<u8>,
        api_key: Option<&str>,
    ) -> (u16, serde_json::Value) {
        let mut request = self
            .http
            .post(format!("http://{}{path}", self.addr))
            .header("content-type", "application/json")
            .body(body);
        if let Some(api_key) = api_key {
            request = request.bearer_auth(api_key);
        }
        let response = request
            .send()
            .await
            .expect("reach the in-process test engine");
        let status = response.status().as_u16();
        let text = response.text().await.unwrap_or_default();
        let json =
            serde_json::from_str(&text).unwrap_or_else(|_| serde_json::Value::String(text.clone()));
        (status, json)
    }

    /// `GET` a path, returning the status and the body as text.
    ///
    /// # Panics
    ///
    /// If the engine cannot be reached.
    pub async fn get_text(&self, path: &str) -> (u16, String) {
        let response = self
            .http
            .get(format!("http://{}{path}", self.addr))
            .send()
            .await
            .expect("reach the in-process test engine");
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
