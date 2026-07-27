//! The axum application: two routes, two layers, one handler that matters.

use std::sync::Arc;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use bayou_clickhouse::MetricWriter;
use serde::Serialize;
use tower::limit::GlobalConcurrencyLimitLayer;

use crate::batch::{Batch, BatchError};
use crate::report::IngestReport;
use crate::rule::ExtractionRule;
use crate::telemetry;

/// The largest request body accepted: 16 MiB.
///
/// axum defaults to 2 MB. Producers are advised to batch (plan.md § *Event
/// Model*), and a 10,000-event batch of nested events clears 2 MB easily, so
/// leaving the default would silently make the advice unfollowable. Raised
/// deliberately rather than removed — an unbounded body is an unbounded
/// allocation.
pub const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;

/// The most requests in flight at once.
///
/// The body limit alone is not a memory bound: **body limit times concurrency
/// is**, and unbounded concurrency multiplies 16 MiB by however many
/// connections arrive. This caps peak buffered body memory at
/// `64 × 16 MiB = 1 GiB`, which is the number to lower first on a small
/// instance. Excess requests wait for a permit rather than being refused, so a
/// burst is slowed rather than dropped.
pub const MAX_IN_FLIGHT_REQUESTS: usize = 64;

/// Everything a request handler needs. Cheap to clone.
#[derive(Clone)]
pub struct EngineState {
    writer: MetricWriter,
    rule: Arc<ExtractionRule>,
}

impl EngineState {
    /// Build the state around a configured writer.
    #[must_use]
    pub fn new(writer: MetricWriter) -> Self {
        Self {
            writer,
            // Parsed once here, walked per event. `Arc` because the state is
            // cloned per request and the rule is immutable.
            rule: Arc::new(ExtractionRule::phase_one()),
        }
    }
}

/// The router.
///
/// Deliberately flat. plan.md's tower stack — API-key auth, timeouts — is
/// Phase 2; adding the layers now would mean designing them against no
/// requirements.
pub fn router(state: EngineState) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/ingest", post(ingest))
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        // `Global`, not `ConcurrencyLimitLayer`: the latter mints a fresh
        // semaphore per `layer()` call, which would give each route its own
        // independent limit and defeat the memory bound this exists for.
        .layer(GlobalConcurrencyLimitLayer::new(MAX_IN_FLIGHT_REQUESTS))
        .with_state(state)
}

/// Liveness only. It answers if the process is up; it does not consult
/// ClickHouse, because a readiness probe that fails on a transient database
/// blip would take a healthy engine out of rotation while it is still capable
/// of telling producers the truth about the outage.
async fn health() -> &'static str {
    "ok"
}

/// `POST /ingest`.
///
/// The body arrives as [`Bytes`] and is parsed explicitly. **Not `Json<T>`**:
/// per plan.md § *Engine / Core*, deserialization is the largest per-event cost
/// by a wide margin, and an extractor makes it neither benchmarkable in
/// isolation nor swappable. That is a stated design decision.
async fn ingest(State(state): State<EngineState>, body: Bytes) -> Response {
    let batch = match Batch::parse(&body) {
        Ok(batch) => batch,
        // The body did not parse, or it is not a shape events can be read out
        // of. Element boundaries do not exist, so there is nothing to report
        // per element and the whole request is refused.
        Err(error) => return request_rejection(&error),
    };

    // Counted once for the whole batch, not once per event, and inert unless
    // something is listening — see `telemetry`.
    telemetry::record_batch(batch.accepted(), batch.rejected());

    let extracted = state.rule.apply_batch(batch.events(), now_unix_seconds());

    // The clock brackets the write and nothing else, so the histogram measures
    // ClickHouse rather than this crate's parsing. Two `Instant::now()` reads
    // per request are unconditional — timing cannot be started conditionally
    // and stopped otherwise — and are nothing beside the round trip they wrap.
    let started = Instant::now();
    let outcome = state.writer.write(&extracted.rows).await;
    let write_elapsed = started.elapsed();

    // A batch with no rows makes no request. Recording its ~0 ms would pull the
    // latency distribution toward zero in proportion to how many events miss
    // the rule, which says nothing about ClickHouse.
    if !extracted.rows.is_empty() {
        telemetry::record_write(&outcome, write_elapsed);
    }

    let report = IngestReport::build(
        batch.accepted(),
        batch.into_rejected(),
        &extracted.row_events,
        &outcome,
    );

    // The failure reaches an operator as well as the producer. No disk
    // buffering, no retry loop, no silent drop — reporting it *is* the design
    // (plan.md § Delivery Semantics).
    for group in outcome.failed() {
        tracing::warn!(
            group = %group.id,
            partition = %group.partition,
            rows = group.row_indices.len(),
            error = %group.outcome.as_ref().err().map_or_else(String::new, ToString::to_string),
            "write group did not commit"
        );
    }

    let status = StatusCode::from_u16(report.http_status()).unwrap_or(StatusCode::OK);
    (status, Json(report)).into_response()
}

/// A whole-request rejection.
///
/// Shaped differently from [`IngestReport`] on purpose: a body carrying
/// `accepted`/`rejected` would invite a producer to read a per-element result
/// out of a response where no element was ever examined. `accepted: 0` is
/// stated rather than implied, because "the request was refused" and "every
/// event was rejected" are different facts and only one of them is true here.
#[derive(Debug, Serialize)]
struct RequestRejection {
    accepted: usize,
    error: RequestError,
}

#[derive(Debug, Serialize)]
struct RequestError {
    code: &'static str,
    message: String,
}

fn request_rejection(error: &BatchError) -> Response {
    let status = StatusCode::from_u16(error.http_status()).unwrap_or(StatusCode::BAD_REQUEST);
    // Counted as a rejected *request*, not as rejected events: a body that did
    // not parse has no knowable element count. See `telemetry`.
    telemetry::record_request_rejected(error.code());
    tracing::warn!(code = error.code(), error = %error, "request rejected");
    (
        status,
        Json(RequestRejection {
            accepted: 0,
            error: RequestError {
                code: error.code(),
                message: error.to_string(),
            },
        }),
    )
        .into_response()
}

/// Wall-clock seconds, read once per request.
///
/// Phase 1's timestamp source. A clock before the epoch is not representable
/// and cannot arise on any real host, so it saturates to `0` rather than
/// wrapping — and `bayou-clickhouse` would reject the resulting row honestly
/// either way.
fn now_unix_seconds() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_secs()).unwrap_or(i64::MAX))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_body_limit_is_the_sixteen_mebibytes_the_plan_calls_for() {
        assert_eq!(MAX_BODY_BYTES, 16 * 1024 * 1024);
        // The default axum would have applied. Leaving it would make the
        // "producers are advised to batch" advice unfollowable. Asserted in a
        // const block so lowering the constant below the default fails the
        // build rather than one test.
        const AXUM_DEFAULT: usize = 2 * 1024 * 1024;
        const { assert!(MAX_BODY_BYTES > AXUM_DEFAULT) }
    }

    #[test]
    fn the_concurrency_limit_bounds_peak_body_memory() {
        // The property that matters is that the product is bounded at all.
        assert_eq!(MAX_BODY_BYTES * MAX_IN_FLIGHT_REQUESTS, 1024 * 1024 * 1024);
        // Zero would deadlock every request rather than limiting anything.
        const { assert!(MAX_IN_FLIGHT_REQUESTS > 0) }
    }

    #[test]
    fn the_clock_reads_a_plausible_present() {
        // 2026-01-01 .. 2106, i.e. inside what DateTime('UTC') can store.
        let now = now_unix_seconds();
        assert!(now > 1_767_225_600, "clock reads {now}");
        assert!(now < i64::from(u32::MAX), "clock reads {now}");
    }

    #[test]
    fn a_request_rejection_serializes_with_a_stable_code_and_no_accepted_events() {
        let json = serde_json::to_value(RequestRejection {
            accepted: 0,
            error: RequestError {
                code: "batch_too_large",
                message: "too many".to_owned(),
            },
        })
        .unwrap();
        assert_eq!(json["error"]["code"], "batch_too_large");
        assert_eq!(json["accepted"], 0);
        // Nothing here may be mistaken for a per-element result.
        assert!(json.get("rejected").is_none());
        assert!(json.get("groups").is_none());
    }

    #[test]
    fn every_request_level_rejection_maps_to_a_four_xx() {
        for error in [
            BatchError::NotJson {
                message: "eof".to_owned(),
            },
            BatchError::NotObjectOrArray {
                kind: bayou_core::JsonKind::Number,
            },
            BatchError::TooManyEvents {
                count: 10_001,
                limit: 10_000,
            },
        ] {
            let status = error.http_status();
            assert!((400..500).contains(&status), "{error} -> {status}");
            assert!(StatusCode::from_u16(status).is_ok());
        }
    }
}
