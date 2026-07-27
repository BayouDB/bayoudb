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
use bayou_engine::{EngineState, router};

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
        let writer = MetricWriter::new(config).expect("build the engine's writer");
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind an ephemeral port");
        let addr = listener.local_addr().expect("read the bound address");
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
    /// error, so a test asserting on a `413` from the body-limit layer — which
    /// answers in plain text — still gets something to look at.
    ///
    /// # Panics
    ///
    /// If the engine cannot be reached. It is in this process; a failure here
    /// is a broken harness, not a condition worth reporting to a caller.
    pub async fn post(&self, path: &str, body: Vec<u8>) -> (u16, serde_json::Value) {
        let response = self
            .http
            .post(format!("http://{}{path}", self.addr))
            .header("content-type", "application/json")
            .body(body)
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
