//! The axum application: two routes, two layers, one handler that matters.

use std::time::{Instant, SystemTime, UNIX_EPOCH};

use axum::body::Bytes;
use axum::extract::rejection::{BytesRejection, FailedToBufferBody};
use axum::extract::{DefaultBodyLimit, Extension, State};
use axum::http::StatusCode;
use axum::middleware;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use bayou_clickhouse::MetricWriter;
use serde::Serialize;
use tower::limit::GlobalConcurrencyLimitLayer;

use crate::auth::require_ingestion_api_key;
use crate::batch::{Batch, BatchError};
use crate::report::IngestReport;
use crate::rule::evaluate_batch;
use crate::snapshot::SnapshotState;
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

/// The reason code for a body that exceeded [`MAX_BODY_BYTES`].
///
/// Deliberately **not** `batch_too_large`, which [`BatchError::TooManyEvents`]
/// already owns and which reports the same `413`. The two are different
/// failures with different fixes — one is "your body has too many bytes", the
/// other "your array has too many elements" — and a producer that folded them
/// into one code could not tell which limit it hit. See [`body_rejection`].
pub const BODY_TOO_LARGE: &str = "body_too_large";

/// The reason code for a body that could not be read to its end at all: a
/// producer that disconnected mid-upload, or a malformed transfer encoding.
///
/// Distinct from [`BODY_TOO_LARGE`] because nothing about it is the producer's
/// batch size, and folding a broken connection into the size counter would make
/// the size counter lie about how often the limit is hit.
pub const BODY_UNREADABLE: &str = "body_unreadable";

/// Everything a request handler needs. Cheap to clone.
#[derive(Clone)]
pub struct EngineState {
    writer: MetricWriter,
    snapshot: SnapshotState,
}

impl EngineState {
    /// Build the state around a configured writer.
    #[must_use]
    pub fn new(writer: MetricWriter) -> Self {
        Self {
            writer,
            snapshot: SnapshotState::empty(),
        }
    }

    /// The atomically replaced control-plane snapshot shared by the poller.
    #[must_use]
    pub fn snapshot_state(&self) -> SnapshotState {
        self.snapshot.clone()
    }
}

/// The router. `/health` is public; `/ingest` authenticates before its body
/// extractor runs, while the global body and concurrency bounds cover both
/// routes.
pub fn router(state: EngineState) -> Router {
    let ingest = post(ingest).route_layer(middleware::from_fn_with_state(
        state.clone(),
        require_ingestion_api_key,
    ));
    Router::new()
        .route("/health", get(health))
        .route("/ingest", ingest)
        // Not a rejecting layer: it only marks the request with the limit, and
        // the `Bytes` extractor in `ingest` is what enforces it. That is why
        // the oversized-body counter lives in the handler — see
        // [`body_rejection`].
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        // `Global`, not `ConcurrencyLimitLayer`: the latter mints a fresh
        // semaphore per `layer()` call, which would give each route its own
        // independent limit and defeat the memory bound this exists for.
        //
        // This one refuses nothing either. `tower`'s `ConcurrencyLimit`
        // acquires its permit in `poll_ready` and only then calls the inner
        // service, so the 65th concurrent request **waits** for a permit and is
        // then served — there is no rejection response on this path and so no
        // rejection to count. Shedding instead of queueing would need
        // `tower::load_shed` on top, which this engine does not use; the day it
        // does is the day a `too_many_in_flight` code has a subject.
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
///
/// # Why the body is a `Result`
///
/// Taking `Bytes` directly means axum answers a body-limit failure itself,
/// before this function is entered — with a plain-text `413` that no reason
/// code and no counter ever sees. Taking `Result<Bytes, _>` hands that failure
/// here instead, which is the whole of the fix: see [`body_rejection`].
async fn ingest(
    State(state): State<EngineState>,
    Extension(snapshot): Extension<std::sync::Arc<crate::snapshot::RuntimeSnapshot>>,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let body = match body {
        Ok(body) => body,
        Err(rejection) => return body_rejection(&rejection),
    };

    // `Variable` is Rc-backed and intentionally !Send. Keep it in this scope
    // and drop it before the ClickHouse await so the axum future remains Send.
    let (accepted, rejected, extracted) = {
        let batch = match Batch::parse(&body) {
            Ok(batch) => batch,
            Err(error) => return request_rejection(&error),
        };
        telemetry::record_batch(batch.accepted(), batch.rejected());
        let accepted = batch.accepted();
        let extracted = evaluate_batch(&snapshot.schedule, batch.events(), now_unix_seconds());
        let rejected = batch.into_rejected();
        (accepted, rejected, extracted)
    };
    telemetry::record_definitions(&extracted.definitions);
    telemetry::record_index_age(snapshot.index_age());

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

    let report = IngestReport::build(accepted, rejected, &extracted.row_events, &outcome);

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

/// A request whose body never became bytes: over [`MAX_BODY_BYTES`], or
/// unreadable.
///
/// # Why here, and not in a layer
///
/// The obvious reading of "the body limit rejects before the handler runs" is
/// that a tower layer produces the `413`, and that counting it therefore needs
/// a layer of our own — one mapping the outgoing response, or one wrapping the
/// limiter. It does not. [`DefaultBodyLimit`] is a marker: its service inserts
/// a limit into the request's extensions and calls the inner service, and the
/// refusal is raised by the [`Bytes`] extractor when it buffers the body
/// against that limit. The rejection is therefore already inside this route,
/// and the narrowest place to observe it is the extractor's own `Result`.
///
/// Both layer-shaped alternatives were rejected for the same reason: at a
/// response-mapping seam the only thing left to key off is the status, and a
/// `413` there is ambiguous — [`BatchError::TooManyEvents`] answers `413` too,
/// from this handler, for an entirely different failure. Distinguishing them
/// would mean smuggling a marker through the response extensions to say "this
/// one was already counted", which is a double-counting guard invented to
/// undo a problem the seam itself introduced. Taking the rejection as a value
/// has no such problem: this arm and [`request_rejection`] are different match
/// arms on the same request, so exactly one of them can run.
///
/// The status is the rejection's own rather than a status this function
/// chooses, so a body that is unreadable for some other reason keeps axum's
/// `400` and does not present as a size problem.
fn body_rejection(rejection: &BytesRejection) -> Response {
    let (code, message) = match rejection {
        BytesRejection::FailedToBufferBody(FailedToBufferBody::LengthLimitError(_)) => (
            BODY_TOO_LARGE,
            // axum's own text for this rejection is "Failed to buffer the
            // request body", which does not name a limit and leaves a producer
            // guessing. The number it has to act on is the byte cap.
            format!("request body is larger than the {MAX_BODY_BYTES} byte limit"),
        ),
        // `BytesRejection` is `#[non_exhaustive]`, so this arm is what keeps a
        // future axum variant reported honestly instead of mislabelled as a
        // size rejection.
        _ => (BODY_UNREADABLE, rejection.body_text()),
    };

    telemetry::record_request_rejected(code);
    tracing::warn!(code, error = %message, "request rejected");

    (
        rejection.status(),
        Json(RequestRejection {
            accepted: 0,
            error: RequestError { code, message },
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
    use axum::body::Body;
    use axum::http::Request;
    use bayou_clickhouse::ClickHouseConfig;
    use tower::Service as _;
    use tracing_subscriber::EnvFilter;

    use super::*;
    use crate::telemetry::capture::{RECEIVED, REQUESTS_REJECTED, Recorder, capture_with};

    // -----------------------------------------------------------------------
    // Requests through the real router, with the real layers on it
    // -----------------------------------------------------------------------

    /// `POST /ingest` against the whole stack — body limit, concurrency limit,
    /// routing, extractor, handler — and everything it emitted.
    ///
    /// The router is driven as a `Service` rather than over TCP because the
    /// metrics subscriber is thread-scoped: a server on its own task would emit
    /// on a thread that never installed one. A current-thread runtime keeps the
    /// request on the thread the subscriber is installed on, which is what lets
    /// these assertions be about the events a collector would actually see.
    ///
    /// The writer points at a closed port, so a request that gets as far as the
    /// write fails there quickly. Nothing here needs a live ClickHouse: the
    /// counters under test are all emitted before or instead of the write.
    fn post_ingest(body: Vec<u8>) -> (Recorder, StatusCode, serde_json::Value) {
        post_ingest_under(EnvFilter::new("bayou::metrics=info"), body)
    }

    /// The same, under an explicit subscriber filter.
    fn post_ingest_under(
        filter: EnvFilter,
        body: Vec<u8>,
    ) -> (Recorder, StatusCode, serde_json::Value) {
        post_ingest_under_with_auth(filter, body, Some("unit-test-api-key"))
    }

    fn post_ingest_under_with_auth(
        filter: EnvFilter,
        body: Vec<u8>,
        api_key: Option<&str>,
    ) -> (Recorder, StatusCode, serde_json::Value) {
        let writer = bayou_clickhouse::MetricWriter::new(ClickHouseConfig {
            // Refused immediately rather than hanging.
            url: "http://127.0.0.1:1".to_owned(),
            request_timeout: std::time::Duration::from_secs(5),
            ..ClickHouseConfig::default()
        })
        .expect("build a writer");
        let state = EngineState::new(writer);
        state
            .snapshot_state()
            .swap(crate::snapshot::RuntimeSnapshot::new_with_api_keys(
                1,
                vec![
                    bayou_core::CompiledDefinition::compile(
                        uuid::Uuid::from_u128(1),
                        crate::rule::METRIC_ID,
                        1,
                        "value",
                        None,
                        bayou_core::ValueType::Numeric,
                        bayou_core::Granularity::BAYOU,
                    )
                    .expect("compile test definition"),
                ],
                vec![crate::auth::IngestionApiKeyHash::hash("unit-test-api-key")],
            ));
        let mut service = router(state).into_service::<Body>();

        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("build a current-thread runtime");

        let (recorded, (status, json)) = capture_with(filter, || {
            runtime.block_on(async {
                let mut request =
                    Request::post("/ingest").header("content-type", "application/json");
                if let Some(api_key) = api_key {
                    request = request.header("authorization", format!("Bearer {api_key}"));
                }
                let request = request.body(Body::from(body)).expect("build the request");
                let response = service
                    .call(request)
                    .await
                    .expect("the router is infallible");
                let status = response.status();
                let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
                    .await
                    .expect("read the response body");
                let json: serde_json::Value =
                    serde_json::from_slice(&bytes).expect("a JSON response body");
                (status, json)
            })
        });

        (recorded, status, json)
    }

    #[test]
    fn authentication_rejects_before_the_body_is_parsed() {
        for api_key in [None, Some("wrong-key")] {
            let (_recorded, status, body) = post_ingest_under_with_auth(
                EnvFilter::new("bayou::metrics=info"),
                br#"not json"#.to_vec(),
                api_key,
            );
            assert_eq!(status, StatusCode::UNAUTHORIZED);
            assert_eq!(body["error"]["code"], crate::auth::UNAUTHORIZED_CODE);
            assert!(body.get("accepted").is_none(), "body was parsed: {body}");
        }
    }

    /// Every `code` attribute recorded against `bayou.ingest.requests.rejected`.
    ///
    /// A `Vec` rather than a set, so a request counted twice is visible as a
    /// duplicate rather than collapsing into the same answer as a request
    /// counted once.
    fn rejected_request_codes(recorded: &Recorder) -> Vec<String> {
        recorded
            .events()
            .into_iter()
            .filter(|fields| fields.contains_key(REQUESTS_REJECTED))
            .filter_map(|fields| {
                fields
                    .get("code")
                    .and_then(|v| v.as_str().map(str::to_owned))
            })
            .collect()
    }

    /// A body one byte over [`MAX_BODY_BYTES`], still valid JSON, so that only
    /// the size can be what refuses it.
    fn oversized_body() -> Vec<u8> {
        let prefix = br#"[{"pad":""#;
        let suffix = br#"","value":1}]"#;
        let mut body = vec![b'x'; MAX_BODY_BYTES + 1];
        body[..prefix.len()].copy_from_slice(prefix);
        let tail = body.len() - suffix.len();
        body[tail..].copy_from_slice(suffix);
        body
    }

    #[test]
    fn an_oversized_body_is_counted_as_a_rejected_request_with_its_own_code() {
        // The finding this test exists for: before the handler took the
        // extractor's `Result`, axum answered this `413` on its own and the
        // counter never moved — a producer with a misconfigured batch size was
        // invisible to the operator, which is exactly the case
        // `telemetry::record_request_rejected` documents itself as existing for.
        let (recorded, status, body) = post_ingest(oversized_body());

        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(body["error"]["code"], BODY_TOO_LARGE);
        assert_eq!(body["accepted"], 0);
        assert_eq!(
            recorded.by_code(REQUESTS_REJECTED, BODY_TOO_LARGE),
            Some(1),
            "recorded {:?}",
            recorded.events()
        );
        // No element boundaries existed, so nothing may claim to have counted
        // the events inside the body.
        assert!(recorded.value(RECEIVED).is_none());
    }

    #[test]
    fn an_over_cap_batch_keeps_its_own_code_even_though_it_answers_the_same_413() {
        // The misattribution guard. `batch_too_large` and `body_too_large` are
        // both `413` and only one of them is a byte-size problem; a counter
        // keyed off the status alone would report this request as a body-limit
        // rejection and send an operator to lower the wrong limit.
        let over = crate::batch::MAX_EVENTS_PER_REQUEST + 1;
        let body = format!("[{}]", vec![r#"{"value":1}"#; over].join(","));
        assert!(body.len() < MAX_BODY_BYTES, "this body must clear the cap");
        let (recorded, status, json) = post_ingest(body.into_bytes());

        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(json["error"]["code"], "batch_too_large");
        assert_eq!(rejected_request_codes(&recorded), vec!["batch_too_large"]);
    }

    #[test]
    fn a_rejection_is_counted_exactly_once_whichever_seam_produced_it() {
        // Two paths into `record_request_rejected` now exist, and each must
        // fire alone. `Recorder::by_code` reads one event; this reads the whole
        // list, so a second count shows up as a second element rather than
        // being masked by an equal value.
        let (from_handler, ..) = post_ingest(br#"[{"value":1},{"value":"#.to_vec());
        assert_eq!(rejected_request_codes(&from_handler), vec!["body_not_json"]);

        let (from_extractor, ..) = post_ingest(oversized_body());
        assert_eq!(
            rejected_request_codes(&from_extractor),
            vec![BODY_TOO_LARGE]
        );
    }

    #[test]
    fn a_request_the_engine_accepts_is_never_counted_as_a_rejected_request() {
        // The other half of "do not double-count": the new arm must not fire on
        // a request that was not refused. The write below fails — there is no
        // ClickHouse on port 1 — and that is still not a rejected *request*.
        let (recorded, status, _) = post_ingest(br#"[{"value":1},{"value":2}]"#.to_vec());

        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(recorded.u64(RECEIVED), Some(2));
        assert!(
            rejected_request_codes(&recorded).is_empty(),
            "recorded {:?}",
            recorded.events()
        );
    }

    #[test]
    fn an_oversized_body_records_nothing_under_the_shipped_default_filter() {
        // Inert by default has to hold for the new call site too, or a
        // developer running the engine with no `RUST_LOG` starts paying for
        // instrumentation nothing is reading. Asserted against the exact filter
        // `main.rs` installs, over a real request rather than a direct call.
        let (recorded, status, body) = post_ingest_under(
            EnvFilter::new(crate::telemetry::DEFAULT_LOG_FILTER),
            oversized_body(),
        );

        // The producer is still told exactly what happened; only the metric is
        // silent.
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(body["error"]["code"], BODY_TOO_LARGE);
        assert!(
            recorded.events().is_empty(),
            "the default filter emitted {:?}",
            recorded.events()
        );
    }

    // -----------------------------------------------------------------------
    // The limits themselves
    // -----------------------------------------------------------------------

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
