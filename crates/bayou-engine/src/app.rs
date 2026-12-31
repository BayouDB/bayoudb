//! The axum application: two routes, two layers, one handler that matters.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use axum::body::Bytes;
use axum::extract::rejection::{BytesRejection, FailedToBufferBody};
use axum::extract::{DefaultBodyLimit, Extension, RawQuery, Request, State};
use axum::http::StatusCode;
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use bayou_clickhouse::{AsyncInsertMode, MetricWriter, SampleRow, SampleScopeKind};
use bayou_core::{DescriptorId, MetricId, descriptor_sample_key, shape_sample_key};
use serde::Serialize;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tower_http::decompression::RequestDecompressionLayer;

use crate::auth::{
    ValidationIngestToken, require_ingestion_api_key, require_validation_ingest_token,
};
use crate::batch::BatchError;
use crate::report::{
    DiagnosticSampleScopeKind, IngestDiagnostics, IngestReport, PlannedSampleDiagnostic,
    TargetIngestDiagnostic, TargetOutcome, TargetSampleDiagnostic, TargetSampleOutcome,
};
use crate::rule::{BatchEvaluationError, Extracted};
use crate::sample_queue::SampleQueue;
use crate::sampling::{
    MAX_SAMPLE_PAYLOAD_BYTES, QuotaRoot, Reservation, SampleSkip, SamplingLimiter,
};
use crate::snapshot::{RuntimeSnapshot, SnapshotState, SnapshotVersion};
use crate::telemetry;

/// The largest request body accepted: 16 MiB.
///
/// axum defaults to 2 MB. Producers are advised to batch (architecture documentation § *Event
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
/// The largest number of metric rows one parsed request may produce.
///
/// This is enforced after all candidate definitions evaluate and before
/// sampling or ClickHouse writes. An over-limit request is rejected atomically.
pub const MAX_EXTRACTED_ROWS_PER_REQUEST: usize = crate::rule::MAX_EXTRACTED_ROWS_PER_REQUEST;

/// Internal marker used only by the OTel dogfood adapter. Requests carrying it
/// are still authenticated and fully processed, but do not emit telemetry;
/// otherwise exporting the ingest counters back through `/ingest` recurses.
pub const DOGFOOD_HEADER: &str = "x-bayou-otel-dogfood";

/// Everything a request handler needs. Cheap to clone.
#[derive(Clone)]
pub struct EngineState {
    sample_queue: SampleQueue,
    summary_queue: crate::summary::SummaryQueue,
    sample_limiter: SamplingLimiter,
    sampled_catalog_version: Arc<Mutex<Option<SnapshotVersion>>>,
    sampling_enabled: bool,
    snapshot: SnapshotState,
    pub(crate) validation_ingest_token: Option<ValidationIngestToken>,
    /// Permits bounding body-buffering concurrency (`× MAX_BODY_BYTES`).
    /// Released before the ClickHouse write; see [`body_admission`].
    body_admission: Arc<Semaphore>,
}

impl EngineState {
    /// Start without storage; authenticated snapshots supply the destination.
    #[must_use]
    pub fn unconfigured() -> Self {
        Self::with_write_concurrency(
            bayou_clickhouse::ClickHouseConfig::default().write_concurrency,
        )
    }

    #[must_use]
    pub fn with_write_concurrency(limit: usize) -> Self {
        let sample_limiter = SamplingLimiter::default();
        Self {
            sample_queue: SampleQueue::new(sample_limiter.clone()),
            summary_queue: crate::summary::SummaryQueue::new(),
            sample_limiter,
            sampled_catalog_version: Arc::new(Mutex::new(None)),
            sampling_enabled: true,
            snapshot: SnapshotState::with_write_concurrency(limit),
            validation_ingest_token: None,
            body_admission: Arc::new(Semaphore::new(MAX_IN_FLIGHT_REQUESTS)),
        }
    }

    /// Inject a verified writer for in-process tests and benchmarks.
    #[must_use]
    pub fn new(writer: MetricWriter) -> Self {
        let state = Self::unconfigured();
        let mut snapshot = RuntimeSnapshot::empty();
        snapshot.storage = Some(Arc::new(crate::storage::RuntimeStorage::from_writer(
            writer,
        )));
        state.snapshot.initialize(snapshot);
        state
    }

    /// Replace a harness schedule while explicitly retaining its injected storage.
    pub fn install_schedule(&self, mut snapshot: RuntimeSnapshot) {
        snapshot.storage = self.snapshot.load().storage.clone();
        let id = snapshot.tenant_id.clone().expect("harness tenant");
        let mut root = RuntimeSnapshot::empty();
        root.tenant_id = None;
        root.version = snapshot.version;
        root.storage = snapshot.storage.clone();
        root.tenants.insert(id, Arc::new(snapshot));
        self.snapshot.swap(root);
    }

    /// The atomically replaced control-plane snapshot shared by the poller.
    #[must_use]
    pub fn snapshot_state(&self) -> SnapshotState {
        self.snapshot.clone()
    }

    /// Catalog-wide pruning must not evict another tenant's sampling quotas.
    pub(crate) fn prune_sampling(&self, catalog: &RuntimeSnapshot) {
        let mut version = self
            .sampled_catalog_version
            .lock()
            .expect("sampling version mutex");
        if version.is_some_and(|previous| previous >= catalog.version) {
            return;
        }
        let active = catalog
            .tenants
            .values()
            .flat_map(|tenant| tenant.sampling.descriptors.keys().copied())
            .collect();
        self.sample_limiter.prune_descriptors(&active);
        *version = Some(catalog.version);
    }

    /// Install the deployment credential accepted only by `/ingest/validation`.
    #[must_use]
    pub fn with_validation_ingest_token(mut self, token: String) -> Self {
        self.validation_ingest_token = Some(ValidationIngestToken::new(token));
        self
    }

    /// Apply the process-wide startup sampling policy.
    #[must_use]
    pub fn with_sampling_enabled(mut self, enabled: bool) -> Self {
        self.sampling_enabled = enabled;
        self
    }

    #[cfg(test)]
    fn with_sample_queue(
        writer: MetricWriter,
        sample_limiter: SamplingLimiter,
        sample_queue: SampleQueue,
    ) -> Self {
        let mut state = Self::new(writer);
        state.sample_limiter = sample_limiter;
        state.sample_queue = sample_queue;
        state
    }
}

/// A transferable body-admission permit, carried in request extensions.
///
/// `GlobalConcurrencyLimitLayer` holds its permit for the whole request —
/// including `writer.write().await` — which forced the body-memory bound and
/// the acknowledged-write bound to be the *same* number and capped throughput
/// at `MAX_IN_FLIGHT_REQUESTS`. The [`body_admission`] layer instead acquires
/// one permit per request and hands ownership to a `BodyAdmission` guard in
/// request extensions; `ingest` drops the guard after parsing, so a request
/// still waiting on ClickHouse no longer holds a body permit. The guard is
/// also dropped when the request's extensions are torn down on any early
/// return, so a permit is never leaked.
///
/// The bound enforced here is still `MAX_IN_FLIGHT_REQUESTS × MAX_BODY_BYTES`;
/// the acknowledged-write bound moved to `bayou-clickhouse`'s
/// `write_concurrency`.
#[derive(Clone)]
pub(crate) struct BodyAdmission(Arc<Mutex<Option<OwnedSemaphorePermit>>>);

impl BodyAdmission {
    fn new(permit: OwnedSemaphorePermit) -> Self {
        Self(Arc::new(Mutex::new(Some(permit))))
    }

    /// Take and drop the permit, returning it to the admissions semaphore.
    fn release(&self) {
        self.0.lock().expect("body admission lock poisoned").take();
    }
}

/// Acquire one body-admission permit per request and hand it to the handler.
pub(crate) async fn body_admission(
    State(state): State<EngineState>,
    mut request: Request,
    next: Next,
) -> Response {
    let permit = state
        .body_admission
        .clone()
        .acquire_owned()
        .await
        .expect("body admission semaphore closed");
    request.extensions_mut().insert(BodyAdmission::new(permit));
    next.run(request).await
}

/// The router. `/health` is public; `/ingest` and `/ingest/validation`
/// authenticate with disjoint credentials before the shared body extractor
/// runs. The body-memory admission layer and body cap cover both routes.
pub fn router(state: EngineState) -> Router {
    let ingest_route = post(ingest).layer(RequestDecompressionLayer::new().gzip(true));
    let producer_ingest = ingest_route
        .clone()
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            require_ingestion_api_key,
        ));
    let validation_ingest = ingest_route.route_layer(middleware::from_fn_with_state(
        state.clone(),
        require_validation_ingest_token,
    ));
    Router::new()
        .route("/ingest", producer_ingest)
        .route("/ingest/validation", validation_ingest)
        // Not a rejecting layer: it only marks the request with the limit, and
        // the `Bytes` extractor in `ingest` is what enforces it. That is why
        // the oversized-body counter lives in the handler — see
        // [`body_rejection`].
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        // Body-memory admission: a `from_fn` layer, not
        // `GlobalConcurrencyLimitLayer`. The tower layer holds its permit for
        // the whole request — including `writer.write().await` — which made
        // the body-memory bound and the acknowledged-write bound the same
        // number and capped throughput at `MAX_IN_FLIGHT_REQUESTS`. Instead
        // this acquires one permit per request and hands ownership to a
        // [`BodyAdmission`] guard in extensions; `ingest` drops that guard
        // after parsing, so an in-flight write no longer holds a body permit.
        // The acknowledged-write bound lives separately in `bayou-clickhouse`
        // (`ClickHouseConfig::write_concurrency`). The bound here is still
        // `MAX_IN_FLIGHT_REQUESTS × MAX_BODY_BYTES`.
        //
        // Nothing is rejected: the 65th concurrent request waits for a permit
        // and is then served. Shedding instead of queueing would need
        // `tower::load_shed`, which this engine does not use; the day it does
        // is the day a `too_many_in_flight` code has a subject.
        .layer(middleware::from_fn_with_state(
            state.clone(),
            body_admission,
        ))
        // Probes must still answer when all ingestion body permits are busy.
        .route("/health", get(health))
        .route("/ready", get(ready))
        .with_state(state)
}

/// Liveness only. It answers if the process is up; it does not consult
/// ClickHouse, because a readiness probe that fails on a transient database
/// blip would take a healthy engine out of rotation while it is still capable
/// of telling producers the truth about the outage.
async fn health() -> &'static str {
    "ok"
}

/// Initial readiness only: storage verification remains sticky through a
/// transient outage so producers still receive explicit write failures.
async fn ready(State(state): State<EngineState>) -> StatusCode {
    let snapshot = state.snapshot.load();
    if snapshot.version.get() > 0
        && snapshot
            .storage
            .as_ref()
            .is_some_and(|storage| storage.is_ready())
    {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    }
}

/// `POST /ingest`.
///
/// The body arrives as [`Bytes`] and is parsed explicitly. **Not `Json<T>`**:
/// per architecture documentation § *Engine / Core*, deserialization is the largest per-event cost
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
    dogfood: Option<Extension<crate::auth::DogfoodPrincipal>>,
    body_admission: Option<Extension<BodyAdmission>>,
    RawQuery(raw_query): RawQuery,
    body: Result<Bytes, BytesRejection>,
) -> Response {
    let storage = match ready_storage(&snapshot) {
        Ok(storage) => storage,
        Err(e) => return e.into_response(),
    };
    let ingest_options = match parse_ingest_options(raw_query.as_deref()) {
        Ok(options) => options,
        Err((code, message)) => return ingest_option_rejection(code, message),
    };
    let emit_telemetry = should_emit_telemetry(dogfood.is_some());
    let body = match body {
        Ok(body) => body,
        Err(rejection) => return body_rejection(&rejection, emit_telemetry),
    };

    match publish(
        &state,
        &snapshot,
        storage,
        body_admission.map(|v| v.0),
        body,
        ingest_options,
        emit_telemetry,
    )
    .await
    {
        Ok(report) => {
            let status = StatusCode::from_u16(report.http_status()).unwrap_or(StatusCode::OK);
            (status, Json(report)).into_response()
        }
        Err(e) => e.into_response(),
    }
}

pub(crate) enum PublishError {
    Invalid(BatchError, bool),
    Rows(BatchEvaluationError, bool),
    Unavailable(&'static str, &'static str),
    ArchiveLimit,
}

impl IntoResponse for PublishError {
    fn into_response(self) -> Response {
        let (status, code, message) = match self {
            Self::Invalid(e, emit) => return request_rejection(&e, emit),
            Self::Rows(e, emit) => return extracted_rows_rejection(e, emit),
            Self::Unavailable(code, msg) => (StatusCode::SERVICE_UNAVAILABLE, code, msg),
            Self::ArchiveLimit => (
                StatusCode::PAYLOAD_TOO_LARGE,
                "archive_limit_exceeded",
                "Split the batch or reduce overlapping archived descriptors",
            ),
        };
        (
            status,
            Json(serde_json::json!({"error":{"code":code,"message":message}})),
        )
            .into_response()
    }
}

pub(crate) fn ready_storage(
    snapshot: &RuntimeSnapshot,
) -> Result<&crate::storage::RuntimeStorage, PublishError> {
    match snapshot.storage.as_deref() {
        None => Err(PublishError::Unavailable(
            "storage_not_configured",
            "ClickHouse storage is not configured",
        )),
        Some(storage) if !storage.is_ready() => Err(PublishError::Unavailable(
            "storage_unavailable",
            "ClickHouse storage is not ready",
        )),
        Some(storage) => Ok(storage),
    }
}

pub(crate) async fn publish(
    state: &EngineState,
    snapshot: &RuntimeSnapshot,
    storage: &crate::storage::RuntimeStorage,
    body_admission: Option<BodyAdmission>,
    body: Bytes,
    ingest_options: IngestOptions,
    emit_telemetry: bool,
) -> Result<IngestReport, PublishError> {
    // `Variable` is Rc-backed and intentionally !Send. Keep it in this scope
    // and drop it before the ClickHouse await so the axum future remains Send.
    let request_millis = now_unix_millis();
    let (accepted, rejected, extracted, samples, archive) = {
        let sampling = state.sampling_enabled
            && (snapshot.sampling.unmatched.is_some() || !snapshot.sampling.descriptors.is_empty());
        let batch = match crate::process::process(
            &snapshot.schedule,
            &body,
            request_millis / 1000,
            sampling.then_some(snapshot.sampling.as_ref()),
        ) {
            Ok(batch) => batch,
            Err(error) => return Err(PublishError::Invalid(error, emit_telemetry)),
        };
        if emit_telemetry {
            telemetry::record_batch(batch.accepted, &batch.rejected);
        }
        let tenant = snapshot.tenant_id.as_deref().expect("authenticated tenant");
        if batch.accepted > 0 || !batch.rejected.is_empty() {
            state.summary_queue.enqueue(
                &storage.summary_writer,
                crate::summary::traffic(
                    tenant,
                    request_millis,
                    batch.accepted,
                    batch.rejected.len(),
                ),
            );
        }
        let accepted = batch.accepted;
        let extracted = match batch.extracted {
            Ok(extracted) => extracted,
            Err(error) => return Err(PublishError::Rows(error, emit_telemetry)),
        };
        for row in crate::summary::extraction(tenant, request_millis, &extracted) {
            state.summary_queue.enqueue(&storage.summary_writer, row);
        }
        let mut archive = Vec::new();
        let mut archive_bytes = 0usize;
        for resolution in &extracted.resolutions {
            let raw = batch.elements[resolution.event_index].get();
            // Allocate an identity only when archived, shared across overlapping descriptors.
            let mut event_id = None;
            for descriptor in &resolution.descriptor_ids {
                if let Some(hours) = snapshot.archive_retention.get(descriptor) {
                    archive_bytes = archive_bytes.saturating_add(raw.len() + 256);
                    if archive_bytes > 32 * 1024 * 1024 || archive.len() >= 100_000 {
                        return Err(PublishError::ArchiveLimit);
                    }
                    archive.push(bayou_clickhouse::ArchiveRow {
                        tenant_id: tenant.to_owned(),
                        descriptor_id: descriptor.as_uuid(),
                        event_id: *event_id.get_or_insert_with(uuid::Uuid::new_v4),
                        received_at_ms: request_millis,
                        expires_at_ms: request_millis + i64::from(*hours) * 3_600_000,
                        payload: raw.to_owned(),
                    });
                }
            }
        }
        let samples = PendingSamples {
            entries: plan_samples_from(
                snapshot,
                &state.sample_limiter,
                sampling,
                emit_telemetry,
                |index, source| {
                    (
                        batch.elements[source].get(),
                        batch
                            .sampling_events
                            .as_ref()
                            .map(|events| events[index].value()),
                    )
                },
                &extracted,
                request_millis,
            ),
            limiter: &state.sample_limiter,
        };
        let rejected = batch.rejected;
        (accepted, rejected, extracted, samples, archive)
    };
    if storage.archive.write(&archive).await.is_err() {
        return Err(PublishError::Unavailable(
            "archive_write_failed",
            "Archive acknowledgement failed; metric writes were not attempted. Retrying may duplicate archived events.",
        ));
    }
    drop(archive);
    // Body buffered and parsed; the `Variable` intermediates are already gone
    // (the block above scoped them out). Release the body-memory admission
    // permit now, before `writer.write().await`, so an in-flight write no
    // longer holds a body permit — the decoupling the profiling asked for.
    // `None` only when `ingest` is reached outside the router's admission layer
    // (unit calls); releasing nothing then is correct.
    if let Some(admission) = &body_admission {
        admission.release();
    }
    drop(body);
    if emit_telemetry {
        telemetry::record_definitions(&extracted.definitions);
        telemetry::record_index_age(snapshot.index_age());
    }

    // The clock brackets the write and nothing else, so the histogram measures
    // ClickHouse rather than this crate's parsing. Two `Instant::now()` reads
    // per request are unconditional — timing cannot be started conditionally
    // and stopped otherwise — and are nothing beside the round trip they wrap.
    let started = Instant::now();
    let outcome = storage
        .writer
        .write(
            snapshot.tenant_id.as_deref().expect("authenticated tenant"),
            &extracted.rows,
            ingest_options.async_insert_mode,
        )
        .await;
    let write_elapsed = started.elapsed();

    // A batch with no rows makes no request. Recording its ~0 ms would pull the
    // latency distribution toward zero in proportion to how many events miss
    // the rule, which says nothing about ClickHouse.
    if emit_telemetry && !extracted.rows.is_empty() {
        telemetry::record_write(&outcome, write_elapsed, ingest_options.async_insert_mode);
    }

    let mut report = IngestReport::build(accepted, rejected, &extracted.row_events, &outcome);
    if let Some(request) = ingest_options.diagnostics {
        report.diagnostics = Some(build_ingest_diagnostics(
            snapshot,
            &extracted,
            &samples.entries,
            &outcome,
            request,
        ));
    }
    // Sample storage is independent of producer acknowledgement. The bounded
    // worker owns both rows and reservations; this call never waits for its
    // ClickHouse request and releases immediately if the queue is saturated.
    state.sample_queue.enqueue(
        storage.sample_writer.clone(),
        samples.into_queue_entries(),
        emit_telemetry,
    );

    // The failure reaches an operator as well as the producer. No disk
    // buffering, no retry loop, no silent drop — reporting it *is* the design
    // (architecture documentation § Delivery Semantics).
    for group in outcome.failed() {
        let error = group
            .outcome
            .as_ref()
            .expect_err("failed groups carry a write error");
        tracing::warn!(
            group = %group.id,
            partition = %group.partition,
            rows = group.row_indices.len(),
            encoded_bytes = group.encoded_bytes,
            error_kind = error.kind(),
            retryable = error.is_retryable(),
            error = %error,
            "write group did not reach its requested acknowledgement point"
        );
    }

    Ok(report)
}
/// A request owns the reservations until it hands them to the sample queue.
/// Early failure or cancellation needs to return only those unsubmitted slots.
struct PendingSamples<'a> {
    entries: Vec<(SampleRow, Reservation, usize)>,
    limiter: &'a SamplingLimiter,
}

impl PendingSamples<'_> {
    fn into_queue_entries(mut self) -> Vec<(SampleRow, Reservation)> {
        std::mem::take(&mut self.entries)
            .into_iter()
            .map(|(row, reservation, _event_index)| (row, reservation))
            .collect()
    }
}

impl Drop for PendingSamples<'_> {
    fn drop(&mut self) {
        for (_, reservation, _) in &self.entries {
            self.limiter.release(*reservation);
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct DiagnosticRequest {
    target: Option<(uuid::Uuid, MetricId)>,
    descriptor_id: Option<DescriptorId>,
}

impl IngestOptions {
    pub(crate) fn producer(async_insert_mode: AsyncInsertMode) -> Self {
        Self {
            diagnostics: None,
            async_insert_mode,
        }
    }
}
#[derive(Debug)]
pub(crate) struct IngestOptions {
    diagnostics: Option<DiagnosticRequest>,
    async_insert_mode: AsyncInsertMode,
}

fn parse_ingest_options(
    raw_query: Option<&str>,
) -> Result<IngestOptions, (&'static str, &'static str)> {
    let mut diagnostics = None;
    let mut definition_id = None;
    let mut metric_id = None;
    let mut descriptor_id = None;
    let mut ack = None;
    for pair in raw_query
        .unwrap_or_default()
        .split('&')
        .filter(|pair| !pair.is_empty())
    {
        let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
        match name {
            "diagnostics" if diagnostics.replace(value).is_some() => {
                return Err(("invalid_diagnostics", "diagnostics must occur once"));
            }
            "target_definition_id" if definition_id.replace(value).is_some() => {
                return Err(("invalid_target", "target parameters must occur once"));
            }
            "target_metric_id" if metric_id.replace(value).is_some() => {
                return Err(("invalid_target", "target parameters must occur once"));
            }
            "target_descriptor_id" if descriptor_id.replace(value).is_some() => {
                return Err(("invalid_target", "target parameters must occur once"));
            }
            "ack" if ack.replace(value).is_some() => {
                return Err(("invalid_ack", "ack must occur once"));
            }
            _ => {}
        }
    }
    let async_insert_mode = match ack {
        None | Some("committed") => AsyncInsertMode::WaitForFlush,
        Some("buffered") => AsyncInsertMode::ReturnAfterBuffer,
        Some(_) => return Err(("invalid_ack", "ack must be committed or buffered")),
    };
    let diagnostics = if diagnostics.is_none() {
        if definition_id.is_some() || metric_id.is_some() || descriptor_id.is_some() {
            return Err((
                "diagnostics_required",
                "target parameters require diagnostics=summary",
            ));
        }
        None
    } else {
        if diagnostics != Some("summary") {
            return Err(("invalid_diagnostics", "diagnostics must be summary"));
        }
        if definition_id.is_some() != metric_id.is_some() {
            return Err((
                "invalid_target",
                "target_definition_id and target_metric_id must be provided together",
            ));
        }
        let target = match (definition_id, metric_id) {
            (Some(definition), Some(metric)) => Some((
                definition.parse().map_err(|_| {
                    (
                        "invalid_target_definition_id",
                        "target_definition_id must be a UUID",
                    )
                })?,
                metric.parse().map_err(|_| {
                    (
                        "invalid_target_metric_id",
                        "target_metric_id must be a UUID",
                    )
                })?,
            )),
            _ => None,
        };
        let descriptor_id = descriptor_id
            .map(|value| value.parse::<uuid::Uuid>().map(DescriptorId::from_uuid))
            .transpose()
            .map_err(|_| {
                (
                    "invalid_target_descriptor_id",
                    "target_descriptor_id must be a UUID",
                )
            })?;
        Some(DiagnosticRequest {
            target,
            descriptor_id,
        })
    };
    Ok(IngestOptions {
        diagnostics,
        async_insert_mode,
    })
}

fn ingest_option_rejection(code: &'static str, message: &'static str) -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(RequestRejection {
            accepted: 0,
            error: RequestError {
                code,
                message: message.to_owned(),
            },
        }),
    )
        .into_response()
}
fn build_ingest_diagnostics(
    snapshot: &RuntimeSnapshot,
    extracted: &Extracted,
    samples: &[(SampleRow, Reservation, usize)],
    outcome: &bayou_clickhouse::WriteOutcome,
    request: DiagnosticRequest,
) -> IngestDiagnostics {
    let mut extraction_failures = BTreeMap::new();
    for stats in &extracted.definitions {
        for (&kind, &count) in &stats.extraction_failures {
            *extraction_failures.entry(kind).or_insert(0) += count;
        }
    }
    let planned_sample_count = samples.len();
    let planned_samples = samples
        .iter()
        .take(64)
        .map(|(row, _, event_index)| PlannedSampleDiagnostic {
            event_index: *event_index,
            scope_kind: match row.scope_kind {
                SampleScopeKind::Descriptor => DiagnosticSampleScopeKind::Descriptor,
                SampleScopeKind::Unmatched => DiagnosticSampleScopeKind::Unmatched,
            },
            key_hash: row.key_hash.to_string(),
        })
        .collect();
    let target_sample = request.descriptor_id.map(|descriptor_id| {
        let matched = extracted
            .resolutions
            .iter()
            .any(|resolution| resolution.descriptor_ids.contains(&descriptor_id));
        if !matched {
            return TargetSampleDiagnostic {
                outcome: TargetSampleOutcome::NotMatched,
                key_hash: None,
            };
        }
        if !snapshot.sampling.descriptors.contains_key(&descriptor_id) {
            return TargetSampleDiagnostic {
                outcome: TargetSampleOutcome::RetentionDisabled,
                key_hash: None,
            };
        }
        let planned = samples.iter().find(|(row, _, _)| {
            row.scope_kind == SampleScopeKind::Descriptor && row.scope_id == descriptor_id.as_uuid()
        });
        planned.map_or(
            TargetSampleDiagnostic {
                outcome: TargetSampleOutcome::NotPlanned,
                key_hash: None,
            },
            |(row, _, _)| TargetSampleDiagnostic {
                outcome: TargetSampleOutcome::Planned,
                key_hash: Some(row.key_hash.to_string()),
            },
        )
    });
    let target = request.target.map(|(definition_id, metric_id)| {
        if !snapshot
            .schedule
            .contains_definition_version(definition_id, metric_id)
        {
            return TargetIngestDiagnostic {
                outcome: TargetOutcome::NotLoaded,
                rows_planned: 0,
                rows_committed: 0,
                rows_buffered: 0,
                rows_failed: 0,
                rows_unwritable: 0,
                array_item_candidates: 0,
                array_items_missed: 0,
                array_items_failed: 0,
            };
        }
        let stats = extracted
            .definitions
            .iter()
            .find(|stats| stats.definition_id == definition_id);
        let target_rows: Vec<bool> = extracted
            .rows
            .iter()
            .map(|row| row.metric_id() == metric_id)
            .collect();
        let rows_planned = target_rows.iter().filter(|&&target| target).count();
        let rows_committed = outcome
            .committed()
            .flat_map(|group| group.row_indices.iter())
            .filter(|&&index| target_rows.get(index).copied().unwrap_or(false))
            .count();
        let rows_buffered = outcome
            .buffered()
            .flat_map(|group| group.row_indices.iter())
            .filter(|&&index| target_rows.get(index).copied().unwrap_or(false))
            .count();
        let rows_failed = outcome
            .failed()
            .flat_map(|group| group.row_indices.iter())
            .filter(|&&index| target_rows.get(index).copied().unwrap_or(false))
            .count();
        let rows_unwritable = outcome
            .rejected
            .iter()
            .filter(|row| target_rows.get(row.row_index).copied().unwrap_or(false))
            .count();
        let (array_item_candidates, array_items_missed, array_items_failed) =
            stats.map_or((0, 0, 0), |stats| {
                (
                    stats.array_items,
                    stats.array_items_missed,
                    stats.array_items_failed,
                )
            });
        let has_extraction_failure = stats.is_some_and(|stats| {
            stats
                .extraction_failures
                .keys()
                .any(|reason| *reason != "array_source_missing")
        });
        let target_outcome = match stats {
            None => TargetOutcome::NotCandidate,
            Some(_) if rows_planned > 0 => TargetOutcome::RowPlanned,
            Some(stats) if stats.filter_failed > 0 => TargetOutcome::FilterFailed,
            Some(stats) if stats.filter_skipped > 0 => TargetOutcome::FilterSkipped,
            Some(_) if has_extraction_failure => TargetOutcome::ExtractionFailed,
            Some(stats) if stats.source_missed > 0 || stats.value_misses > 0 => {
                TargetOutcome::ExtractionMissed
            }
            Some(_) => TargetOutcome::ExtractionMissed,
        };
        TargetIngestDiagnostic {
            outcome: target_outcome,
            rows_planned,
            rows_committed,
            rows_buffered,
            rows_failed,
            rows_unwritable,
            array_item_candidates,
            array_items_missed,
            array_items_failed,
        }
    });
    IngestDiagnostics {
        snapshot_version: snapshot.version.to_string(),
        events_with_descriptor_match: extracted
            .resolutions
            .iter()
            .filter(|resolution| !resolution.descriptor_ids.is_empty())
            .count(),
        descriptor_matches: extracted
            .resolutions
            .iter()
            .map(|resolution| resolution.descriptor_ids.len())
            .sum(),
        candidate_evaluations: extracted
            .definitions
            .iter()
            .map(|stats| stats.evaluated)
            .sum(),
        filter_passed: extracted
            .definitions
            .iter()
            .map(|stats| stats.filter_passed)
            .sum(),
        filter_skipped: extracted
            .definitions
            .iter()
            .map(|stats| stats.filter_skipped)
            .sum(),
        filter_failed: extracted
            .definitions
            .iter()
            .map(|stats| stats.filter_failed)
            .sum(),
        source_missed: extracted
            .definitions
            .iter()
            .map(|stats| stats.source_missed)
            .sum(),
        value_misses: extracted
            .definitions
            .iter()
            .map(|stats| stats.value_misses)
            .sum(),
        array_item_candidates: extracted
            .definitions
            .iter()
            .map(|stats| stats.array_items)
            .sum(),
        array_items_missed: extracted
            .definitions
            .iter()
            .map(|stats| stats.array_items_missed)
            .sum(),
        array_items_failed: extracted
            .definitions
            .iter()
            .map(|stats| stats.array_items_failed)
            .sum(),
        rows_emitted: extracted
            .definitions
            .iter()
            .map(|stats| stats.rows_emitted)
            .sum(),
        empty_arrays: extracted
            .definitions
            .iter()
            .map(|stats| stats.empty_arrays)
            .sum(),
        extraction_failures,
        planned_sample_count,
        planned_samples,
        planned_samples_truncated: planned_sample_count > 64,
        target_sample,
        target,
    }
}

fn should_emit_telemetry(authenticated_dogfood: bool) -> bool {
    !authenticated_dogfood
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

fn request_rejection(error: &BatchError, emit: bool) -> Response {
    let status = StatusCode::from_u16(error.http_status()).unwrap_or(StatusCode::BAD_REQUEST);
    // Counted as a rejected *request*, not as rejected events: a body that did
    // not parse has no knowable element count. See `telemetry`.
    if emit {
        telemetry::record_request_rejected(error.code());
    }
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
#[derive(Debug, Serialize)]
struct ExtractedRowsRejection {
    error: RequestError,
}

fn extracted_rows_rejection(error: BatchEvaluationError, emit_telemetry: bool) -> Response {
    if emit_telemetry {
        telemetry::record_request_rejected(error.code());
    }
    tracing::warn!(code = error.code(), error = %error, "request rejected");
    (
        StatusCode::PAYLOAD_TOO_LARGE,
        Json(ExtractedRowsRejection {
            error: RequestError {
                code: error.code(),
                message: error.message().to_owned(),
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
fn body_rejection(rejection: &BytesRejection, emit: bool) -> Response {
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

    if emit {
        telemetry::record_request_rejected(code);
    }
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
fn now_unix_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| {
            i64::try_from(duration.as_millis()).unwrap_or(i64::MAX)
        })
}

#[cfg(test)]
fn now_unix_seconds() -> i64 {
    now_unix_millis() / 1000
}

#[cfg(test)]
fn plan_samples(
    snapshot: &RuntimeSnapshot,
    limiter: &SamplingLimiter,
    sampling_enabled: bool,
    events: &[crate::batch::Event],
    extracted: &Extracted,
    now_millis: i64,
) -> Vec<(SampleRow, Reservation, usize)> {
    plan_samples_from(
        snapshot,
        limiter,
        sampling_enabled,
        true,
        |i, _| (events[i].raw(), Some(events[i].value())),
        extracted,
        now_millis,
    )
}

/// Reserve quota in request order, using the existing descriptor resolution.
/// Only exact-match descriptors can omit the worker-local Zen value.
fn plan_samples_from<'a>(
    snapshot: &RuntimeSnapshot,
    limiter: &SamplingLimiter,
    sampling_enabled: bool,
    emit: bool,
    event_at: impl Fn(usize, usize) -> (&'a str, Option<&'a zen_types::variable::Variable>),
    extracted: &Extracted,
    now_millis: i64,
) -> Vec<(SampleRow, Reservation, usize)> {
    // Scope UUIDs are globally unique; pruning is performed against the full
    // catalog during authentication, never against another tenant's schedule.
    // An exact-match scope has one key and one request timestamp. Make one
    // quota decision for its first eligible payload, not one lock per event.
    let mut exact_scopes = std::collections::HashSet::new();
    let mut rows = Vec::new();
    for (index, resolution) in extracted.resolutions.iter().enumerate() {
        if emit && resolution.descriptor_ids.is_empty() {
            telemetry::record_unmatched_events(1);
        }
        if !sampling_enabled {
            continue;
        }
        let (raw, value) = event_at(index, resolution.event_index);
        let scopes: smallvec::SmallVec<[_; 1]> = if resolution.descriptor_ids.is_empty() {
            snapshot
                .sampling
                .unmatched
                .iter()
                .map(|(id, scope)| {
                    (
                        QuotaRoot::Unmatched(*id),
                        SampleScopeKind::Unmatched,
                        *id,
                        scope,
                    )
                })
                .collect()
        } else {
            resolution
                .descriptor_ids
                .iter()
                .filter_map(|id| {
                    snapshot.sampling.descriptors.get(id).map(|scope| {
                        (
                            QuotaRoot::Descriptor(*id),
                            SampleScopeKind::Descriptor,
                            id.as_uuid(),
                            scope,
                        )
                    })
                })
                .collect()
        };
        if scopes.is_empty() {
            continue;
        }
        if raw.len() > MAX_SAMPLE_PAYLOAD_BYTES {
            if emit {
                telemetry::record_sample_oversize_skip();
            }
            continue;
        }
        for (root, kind, scope_id, scope) in scopes {
            // Which key function applies is decided by the scope kind, and this
            // is not a stylistic match. The unmatched scope's `key_paths` is
            // empty, so running `descriptor_sample_key` over it would return the
            // *empty tuple* — a single hash that every shape collapses into,
            // leaving the unmatched catalog with exactly one entry no matter how
            // many kinds of unclaimed traffic arrive.
            let key = match kind {
                SampleScopeKind::Descriptor => {
                    if scope.key_paths.is_empty() && !exact_scopes.insert(scope_id) {
                        if emit {
                            telemetry::record_sample_quota_skip();
                        }
                        continue;
                    }
                    debug_assert!(value.is_some() || scope.key_paths.is_empty());
                    descriptor_sample_key(
                        &scope.key_paths,
                        value.unwrap_or(&zen_types::variable::Variable::Null),
                    )
                }
                SampleScopeKind::Unmatched => Some(shape_sample_key(
                    value.expect("shape sampling retains event values"),
                )),
            };
            let Some(key) = key else {
                // Unreachable by construction: this descriptor resolved, and it
                // only resolves when every key selector found a scalar at its
                // path. Logged rather than counted because a metric for an
                // unreachable path reads as "always zero, probably broken", and
                // if it ever does fire the descriptor id is the whole diagnosis.
                // No payload, per architecture documentation § Retention & Opt-In.
                tracing::warn!(
                    scope_id = %scope_id,
                    key_paths = scope.key_paths.len(),
                    "resolved descriptor produced no sample key; skipping sample"
                );
                continue;
            };
            let reservation = match limiter.reserve_at(root, key.hash, now_millis) {
                Ok(reservation) => reservation,
                Err(SampleSkip::Quota) => {
                    if emit {
                        telemetry::record_sample_quota_skip();
                    }
                    continue;
                }
                Err(SampleSkip::KeyCardinality) => {
                    exact_scopes.remove(&scope_id);
                    if emit {
                        telemetry::record_sample_key_cardinality_skip();
                    }
                    continue;
                }
            };
            let expires_at_millis =
                now_millis.saturating_add(i64::from(scope.ttl_hours) * 3_600_000);
            rows.push((
                SampleRow {
                    tenant_id: snapshot.tenant_id.clone().expect("authenticated tenant"),
                    scope_kind: kind,
                    scope_id,
                    key_hash: key.hash,
                    key_values: key.values,
                    sampled_at_millis: now_millis,
                    sample_id: uuid::Uuid::new_v4(),
                    payload: raw.to_owned(),
                    expires_at_millis,
                },
                reservation,
                resolution.event_index,
            ));
        }
    }
    rows
}

#[cfg(test)]
mod tests {
    use crate::{Batch, evaluate_batch};
    use axum::body::Body;
    use axum::http::Request;
    use bayou_clickhouse::ClickHouseConfig;
    use flate2::Compression;
    use flate2::write::GzEncoder;
    use std::io::Write as _;
    use tower::Service as _;
    use tracing_subscriber::EnvFilter;

    use super::*;
    use crate::telemetry::capture::{
        RECEIVED, REQUESTS_REJECTED, ROWS_WRITTEN, Recorder, SAMPLE_OVERSIZE_SKIPS, WRITE_DURATION,
        WRITE_ENCODED_BYTES_PER_REQUEST, WRITE_GROUP_FAILURES, WRITE_LARGEST_GROUP_BYTES,
        capture_with,
    };

    #[tokio::test]
    async fn readiness_waits_for_snapshot_and_verified_storage_while_liveness_stays_up() {
        let state = EngineState::unconfigured();
        let mut service = router(state.clone()).into_service();
        for (path, expected) in [
            ("/health", StatusCode::OK),
            ("/ready", StatusCode::SERVICE_UNAVAILABLE),
        ] {
            let response = service
                .call(Request::get(path).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status(), expected);
        }
        let writer = MetricWriter::new(ClickHouseConfig::default()).unwrap();
        let mut snapshot = empty_indexed_snapshot(1, Vec::new());
        snapshot.storage = Some(Arc::new(crate::storage::RuntimeStorage::from_writer(
            writer,
        )));
        state.snapshot_state().initialize(snapshot);
        let response = service
            .call(Request::get("/ready").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn probes_do_not_wait_for_ingestion_body_admission() {
        let state = EngineState::unconfigured();
        let _occupied = state
            .body_admission
            .clone()
            .acquire_many_owned(u32::try_from(MAX_IN_FLIGHT_REQUESTS).unwrap())
            .await
            .unwrap();
        let mut service = router(state).into_service();
        for path in ["/health", "/ready"] {
            tokio::time::timeout(
                std::time::Duration::from_secs(1),
                service.call(Request::get(path).body(Body::empty()).unwrap()),
            )
            .await
            .expect("probes bypass ingestion admission")
            .unwrap();
        }
    }
    fn indexed_snapshot_with_sampling(
        version: u64,
        definitions: Vec<bayou_core::CompiledDefinition>,
        ingestion_api_keys: Vec<crate::auth::IngestionApiKeyHash>,
        sampling: crate::snapshot::SamplingConfiguration,
    ) -> crate::snapshot::RuntimeSnapshot {
        let descriptor = bayou_core::CompiledDescriptor::compile(
            bayou_core::DescriptorId::from_u128(999),
            vec![bayou_core::DescriptorSelector::key("$.value").unwrap()],
        )
        .unwrap();
        let resolver =
            bayou_core::DescriptorResolver::compile(std::slice::from_ref(&descriptor)).unwrap();
        let registrations = definitions
            .into_iter()
            .map(|definition| bayou_core::DefinitionRegistration {
                definition,
                associations: vec![bayou_core::DescriptorAssociation::every(descriptor.id())],
            })
            .collect();
        let index = bayou_core::RuntimeIndex::build([descriptor.id()], registrations).unwrap();
        crate::snapshot::RuntimeSnapshot::new_indexed_with_sampling(
            version,
            resolver,
            index,
            ingestion_api_keys,
            sampling,
        )
    }

    fn empty_indexed_snapshot(
        version: u64,
        ingestion_api_keys: Vec<crate::auth::IngestionApiKeyHash>,
    ) -> crate::snapshot::RuntimeSnapshot {
        indexed_snapshot_with_sampling(
            version,
            Vec::new(),
            ingestion_api_keys,
            crate::snapshot::SamplingConfiguration::default(),
        )
    }
    fn array_snapshot() -> crate::snapshot::RuntimeSnapshot {
        let descriptor = bayou_core::CompiledDescriptor::compile(
            bayou_core::DescriptorId::from_u128(700),
            vec![bayou_core::DescriptorSelector::key("$.kind").unwrap()],
        )
        .unwrap();
        let definition = bayou_core::CompiledDefinition::compile_with_extraction(
            uuid::Uuid::from_u128(700),
            crate::rule::METRIC_ID,
            1,
            "item.value",
            None,
            bayou_core::ValueType::Numeric,
            bayou_core::Granularity::BAYOU,
            Vec::new(),
            bayou_core::TimestampSource::WallClock,
            bayou_core::RowSource::Array("data".into()),
        )
        .unwrap();
        let resolver =
            bayou_core::DescriptorResolver::compile(std::slice::from_ref(&descriptor)).unwrap();
        let index = bayou_core::RuntimeIndex::build(
            [descriptor.id()],
            vec![bayou_core::DefinitionRegistration {
                definition,
                associations: vec![bayou_core::DescriptorAssociation::every(descriptor.id())],
            }],
        )
        .unwrap();
        crate::snapshot::RuntimeSnapshot::new_indexed(
            1,
            resolver,
            index,
            vec![crate::auth::IngestionApiKeyHash::hash("unit-test-api-key")],
        )
    }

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
    fn post_ingest_under_with_auth(
        filter: EnvFilter,
        body: Vec<u8>,
        api_key: Option<&str>,
    ) -> (Recorder, StatusCode, serde_json::Value) {
        post_route_under_with_auth(filter, "/ingest", body, api_key)
    }

    fn post_ingest(body: Vec<u8>) -> (Recorder, StatusCode, serde_json::Value) {
        post_ingest_under_with_auth(
            EnvFilter::new("bayou::metrics=info"),
            body,
            Some("unit-test-api-key"),
        )
    }

    fn post_ingest_under(
        filter: EnvFilter,
        body: Vec<u8>,
    ) -> (Recorder, StatusCode, serde_json::Value) {
        post_ingest_under_with_auth(filter, body, Some("unit-test-api-key"))
    }

    fn post_route_under_with_auth(
        filter: EnvFilter,
        uri: &str,
        body: Vec<u8>,
        credential: Option<&str>,
    ) -> (Recorder, StatusCode, serde_json::Value) {
        post_route_under_with_auth_and_encoding(filter, uri, body, credential, None)
    }

    fn post_route_under_with_auth_and_encoding(
        filter: EnvFilter,
        uri: &str,
        body: Vec<u8>,
        credential: Option<&str>,
        content_encoding: Option<&str>,
    ) -> (Recorder, StatusCode, serde_json::Value) {
        let writer = bayou_clickhouse::MetricWriter::new(ClickHouseConfig {
            // Refused immediately rather than hanging.
            url: "http://127.0.0.1:1".to_owned(),
            request_timeout: std::time::Duration::from_secs(5),
            ..ClickHouseConfig::default()
        })
        .expect("build a writer");
        let state = EngineState::new(writer)
            .with_validation_ingest_token("unit-test-validation-token".into());
        let definition = bayou_core::CompiledDefinition::compile(
            uuid::Uuid::from_u128(1),
            crate::rule::METRIC_ID,
            1,
            "value",
            None,
            bayou_core::ValueType::Numeric,
            bayou_core::Granularity::BAYOU,
            bayou_core::RowSource::Event,
        )
        .expect("compile test definition");
        state.install_schedule(indexed_snapshot_with_sampling(
            1,
            vec![definition],
            vec![crate::auth::IngestionApiKeyHash::hash("unit-test-api-key")],
            crate::snapshot::SamplingConfiguration::default(),
        ));
        let mut service = router(state).into_service::<Body>();

        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("build a current-thread runtime");

        let (recorded, (status, json)) = capture_with(filter, || {
            runtime.block_on(async {
                let mut request = Request::post(uri)
                    .header("x-bayou-tenant-id", "default")
                    .header("content-type", "application/json");
                if let Some(credential) = credential {
                    request = request.header("authorization", format!("Bearer {credential}"));
                }
                if let Some(content_encoding) = content_encoding {
                    request = request.header("content-encoding", content_encoding);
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
    fn producer_and_validation_credentials_are_route_scoped() {
        let filter = || EnvFilter::new("bayou::metrics=off");

        let (_, producer_status, producer) = post_route_under_with_auth(
            filter(),
            "/ingest?diagnostics=summary",
            b"{}".to_vec(),
            Some("unit-test-api-key"),
        );
        assert_eq!(producer_status, StatusCode::OK);
        assert_eq!(producer["accepted"], 1);
        assert_eq!(producer["diagnostics"]["snapshot_version"], "1");

        let (_, validation_on_public_status, validation_on_public) = post_route_under_with_auth(
            filter(),
            "/ingest",
            b"{}".to_vec(),
            Some("unit-test-validation-token"),
        );
        assert_eq!(validation_on_public_status, StatusCode::UNAUTHORIZED);
        assert_eq!(
            validation_on_public["error"]["code"],
            crate::auth::UNAUTHORIZED_CODE
        );

        let (_, validation_status, validation) = post_route_under_with_auth(
            filter(),
            "/ingest/validation?diagnostics=summary",
            b"{}".to_vec(),
            Some("unit-test-validation-token"),
        );
        assert_eq!(validation_status, StatusCode::OK);
        assert_eq!(validation["accepted"], 1);
        assert_eq!(validation["diagnostics"]["snapshot_version"], "1");

        for credential in [Some("unit-test-api-key"), Some("wrong"), None] {
            let (_, status, response) = post_route_under_with_auth(
                filter(),
                "/ingest/validation",
                b"{}".to_vec(),
                credential,
            );
            assert_eq!(status, StatusCode::UNAUTHORIZED);
            assert_eq!(
                response["error"]["code"],
                crate::auth::INVALID_VALIDATION_CREDENTIAL_CODE
            );
        }
        assert!(
            !validation_on_public
                .to_string()
                .contains("unit-test-validation-token")
        );
    }

    #[test]
    fn both_ingest_routes_authenticate_before_parsing_a_malformed_body() {
        let filter = || EnvFilter::new("bayou::metrics=off");
        let (_, public_status, public) =
            post_route_under_with_auth(filter(), "/ingest", b"{".to_vec(), None);
        assert_eq!(public_status, StatusCode::UNAUTHORIZED);
        assert_eq!(public["error"]["code"], crate::auth::UNAUTHORIZED_CODE);

        let (_, validation_status, validation) =
            post_route_under_with_auth(filter(), "/ingest/validation", b"{".to_vec(), None);
        assert_eq!(validation_status, StatusCode::UNAUTHORIZED);
        assert_eq!(
            validation["error"]["code"],
            crate::auth::INVALID_VALIDATION_CREDENTIAL_CODE
        );
        assert!(
            !validation
                .to_string()
                .contains("unit-test-validation-token")
        );
    }

    #[test]
    fn unconfigured_validation_route_returns_the_exact_bearer_challenge() {
        let writer = MetricWriter::new(ClickHouseConfig {
            url: "http://127.0.0.1:1".to_owned(),
            ..ClickHouseConfig::default()
        })
        .expect("build a writer");
        let state = EngineState::new(writer);
        let mut service = router(state).into_service::<Body>();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("build runtime");
        let response = runtime.block_on(async {
            service
                .call(
                    Request::post("/ingest/validation")
                        .header("authorization", "Bearer any-presented-secret")
                        .body(Body::from("{"))
                        .expect("build request"),
                )
                .await
                .expect("router is infallible")
        });
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(
            response.headers().get(axum::http::header::WWW_AUTHENTICATE),
            Some(&axum::http::HeaderValue::from_static("Bearer"))
        );
        let json = runtime.block_on(async {
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .expect("read response");
            serde_json::from_slice::<serde_json::Value>(&bytes).expect("JSON response")
        });
        assert_eq!(
            json,
            serde_json::json!({
                "error": {
                    "code": "invalid_validation_credential",
                    "message": "a valid validation ingestion credential is required"
                }
            })
        );
        assert!(!json.to_string().contains("any-presented-secret"));
    }

    async fn refresh_snapshot_after_authentication(
        State(state): State<EngineState>,
        request: axum::extract::Request,
        next: Next,
    ) -> Response {
        let pinned = request
            .extensions()
            .get::<std::sync::Arc<crate::snapshot::RuntimeSnapshot>>()
            .expect("authentication pins a snapshot before the refresh");
        let pinned_version = pinned
            .version
            .to_string()
            .parse::<u64>()
            .expect("snapshot version is canonical decimal");
        state.install_schedule(empty_indexed_snapshot(
            pinned_version + 1,
            vec![crate::auth::IngestionApiKeyHash::hash("unit-test-api-key")],
        ));
        next.run(request).await
    }

    #[test]
    fn both_routes_pass_the_snapshot_pinned_by_authentication_to_ingest() {
        let writer = MetricWriter::new(ClickHouseConfig {
            url: "http://127.0.0.1:1".to_owned(),
            request_timeout: std::time::Duration::from_secs(5),
            ..ClickHouseConfig::default()
        })
        .expect("build a writer");
        let state = EngineState::new(writer)
            .with_validation_ingest_token("unit-test-validation-token".into());
        let snapshot_state = state.snapshot_state();
        state.install_schedule(empty_indexed_snapshot(
            1,
            vec![crate::auth::IngestionApiKeyHash::hash("unit-test-api-key")],
        ));

        let producer = post(ingest)
            .route_layer(middleware::from_fn_with_state(
                state.clone(),
                refresh_snapshot_after_authentication,
            ))
            .route_layer(middleware::from_fn_with_state(
                state.clone(),
                require_ingestion_api_key,
            ));
        let validation = post(ingest)
            .route_layer(middleware::from_fn_with_state(
                state.clone(),
                refresh_snapshot_after_authentication,
            ))
            .route_layer(middleware::from_fn_with_state(
                state.clone(),
                require_validation_ingest_token,
            ));
        let mut service = Router::new()
            .route("/ingest", producer)
            .route("/ingest/validation", validation)
            .with_state(state.clone());
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("build runtime");

        for (expected_version, path, credential) in [
            ("1", "/ingest?diagnostics=summary", "unit-test-api-key"),
            (
                "2",
                "/ingest/validation?diagnostics=summary",
                "unit-test-validation-token",
            ),
        ] {
            let response = runtime.block_on(async {
                service
                    .call(
                        Request::post(path)
                            .header("x-bayou-tenant-id", "default")
                            .header("authorization", format!("Bearer {credential}"))
                            .header("content-type", "application/json")
                            .body(Body::from("{}"))
                            .expect("build request"),
                    )
                    .await
                    .expect("router is infallible")
            });
            assert_eq!(response.status(), StatusCode::OK);
            let response = runtime.block_on(async {
                let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
                    .await
                    .expect("read response");
                serde_json::from_slice::<serde_json::Value>(&bytes).expect("JSON response")
            });
            assert_eq!(
                response["diagnostics"]["snapshot_version"],
                expected_version
            );
            assert_eq!(
                snapshot_state.load().version.to_string(),
                (expected_version.parse::<u64>().expect("known version") + 1).to_string()
            );
        }
    }

    #[test]
    fn sampling_planning_covers_rejections_oversize_multi_scope_and_metric_invariance() {
        use bayou_core::{
            CompiledDescriptor, DescriptorId, DescriptorResolver, DescriptorSelector, RuntimeIndex,
        };

        let descriptor_ids = [DescriptorId::from_u128(11), DescriptorId::from_u128(12)];
        let descriptors: Vec<_> = descriptor_ids
            .iter()
            .map(|id| {
                CompiledDescriptor::compile(*id, vec![DescriptorSelector::key("$.kind").unwrap()])
                    .unwrap()
            })
            .collect();
        let snapshot = RuntimeSnapshot::new_indexed_with_sampling(
            1,
            DescriptorResolver::compile(&descriptors).unwrap(),
            RuntimeIndex::build(descriptor_ids, Vec::new()).unwrap(),
            Vec::new(),
            crate::snapshot::SamplingConfiguration {
                descriptors: descriptor_ids
                    .into_iter()
                    .map(|id| {
                        (
                            id,
                            crate::snapshot::SamplingScope {
                                ttl_hours: 24,
                                key_paths: std::sync::Arc::from([bayou_core::StaticPath::parse(
                                    "$.kind",
                                )
                                .unwrap()]),
                            },
                        )
                    })
                    .collect(),
                unmatched: None,
            },
        );
        let batch = Batch::parse(br#"[null,{"kind":"shared"}]"#).unwrap();
        assert_eq!(batch.rejected().len(), 1);
        let extracted = evaluate_batch(&snapshot.schedule, batch.events(), 1).unwrap();
        let planned = plan_samples(
            &snapshot,
            &SamplingLimiter::default(),
            true,
            batch.events(),
            &extracted,
            1_000,
        );
        assert_eq!(
            planned.len(),
            2,
            "each matching descriptor samples independently"
        );
        assert!(
            planned
                .iter()
                .all(|(row, _, _)| row.payload == r#"{"kind":"shared"}"#)
        );
        assert!(
            planned.iter().all(|(row, _, _)| {
                row.key_values.get("kind").map(String::as_str) == Some("\"shared\"")
            }),
            "descriptor samples carry their declared key values"
        );
        assert!(
            plan_samples(
                &snapshot,
                &SamplingLimiter::default(),
                false,
                batch.events(),
                &extracted,
                1_000,
            )
            .is_empty(),
            "the engine startup policy disables all sample planning",
        );

        let definition = bayou_core::CompiledDefinition::compile(
            uuid::Uuid::from_u128(21),
            crate::rule::METRIC_ID,
            1,
            "value",
            None,
            bayou_core::ValueType::Numeric,
            bayou_core::Granularity::BAYOU,
            bayou_core::RowSource::Event,
        )
        .unwrap();
        let unmatched_snapshot = indexed_snapshot_with_sampling(
            2,
            vec![definition],
            Vec::new(),
            crate::snapshot::SamplingConfiguration {
                descriptors: std::collections::HashMap::from([(
                    DescriptorId::from_u128(999),
                    crate::snapshot::SamplingScope {
                        ttl_hours: 24,
                        key_paths: std::sync::Arc::from([
                            bayou_core::StaticPath::parse("$.value").unwrap()
                        ]),
                    },
                )]),
                unmatched: None,
            },
        );
        let oversized_body = format!(
            r#"{{"value":49.5,"pad":"{}"}}"#,
            "x".repeat(MAX_SAMPLE_PAYLOAD_BYTES)
        );
        let oversized = Batch::parse(oversized_body.as_bytes()).unwrap();
        let before_sampling =
            evaluate_batch(&unmatched_snapshot.schedule, oversized.events(), 1).unwrap();
        assert_eq!(
            before_sampling.rows.len(),
            1,
            "oversize payload still extracts metrics"
        );
        assert!(
            plan_samples(
                &unmatched_snapshot,
                &SamplingLimiter::default(),
                true,
                oversized.events(),
                &before_sampling,
                2_000,
            )
            .is_empty()
        );
        let after_sampling =
            evaluate_batch(&unmatched_snapshot.schedule, oversized.events(), 1).unwrap();
        assert_eq!(
            before_sampling.rows, after_sampling.rows,
            "sampling cannot alter metric rows or label_hash"
        );

        let disabled_snapshot = empty_indexed_snapshot(3, Vec::new());
        let disabled_extracted =
            evaluate_batch(&disabled_snapshot.schedule, oversized.events(), 1).unwrap();
        let (recorded, disabled_samples) =
            capture_with(EnvFilter::new("bayou::metrics=info"), || {
                plan_samples(
                    &disabled_snapshot,
                    &SamplingLimiter::default(),
                    true,
                    oversized.events(),
                    &disabled_extracted,
                    2_000,
                )
            });
        assert!(disabled_samples.is_empty());
        assert!(
            recorded.value(SAMPLE_OVERSIZE_SKIPS).is_none(),
            "disabled sampling emitted oversize telemetry"
        );

        let stale = DescriptorId::from_u128(99);
        let limiter = SamplingLimiter::default();
        assert!(
            limiter
                .reserve_at(QuotaRoot::Descriptor(stale), 0, 0)
                .is_ok()
        );
        let _ = plan_samples(&snapshot, &limiter, true, batch.events(), &extracted, 2_000);
        assert!(
            limiter
                .reserve_at(QuotaRoot::Descriptor(stale), 0, 2_001)
                .is_err(),
            "tenant planning does not prune other tenants' descriptor scopes"
        );
    }

    #[test]
    fn parallel_exact_samples_keep_first_payload_and_shape_samples_keep_values() {
        let id = DescriptorId::from_u128(999);
        let scope = crate::snapshot::SamplingScope {
            ttl_hours: 24,
            key_paths: std::sync::Arc::from([]),
        };
        let snapshot = indexed_snapshot_with_sampling(
            1,
            Vec::new(),
            Vec::new(),
            crate::snapshot::SamplingConfiguration {
                descriptors: std::collections::HashMap::from([(id, scope.clone())]),
                unmatched: Some((uuid::Uuid::from_u128(123), scope)),
            },
        );
        let pool = rayon::ThreadPoolBuilder::new()
            .num_threads(2)
            .build()
            .unwrap();
        pool.install(|| {
            let body = format!(
                r#"[null,{{ "value": 1.20 }}{}]"#,
                r#",{"value":2}"#.repeat(512)
            );
            let process = |body| {
                crate::process::process_with_load(
                    &snapshot.schedule,
                    body,
                    1,
                    Some(&snapshot.sampling),
                    0,
                )
                .unwrap()
            };
            let result = process(body.as_bytes());
            assert!(result.sampling_events.is_none());
            let planned = plan_samples_from(
                &snapshot,
                &SamplingLimiter::default(),
                true,
                true,
                |_, i| (result.elements[i].get(), None),
                &result.extracted.unwrap(),
                1000,
            );
            assert_eq!(planned.len(), 1);
            assert_eq!(planned[0].0.payload, r#"{ "value": 1.20 }"#);
            assert_eq!(planned[0].2, 1);
            let unmatched = body.replace("null", "{}");
            let fallback = process(unmatched.as_bytes());
            assert_eq!(fallback.sampling_events.unwrap().len(), 514);
        });
    }

    #[test]
    fn diagnostics_preserve_the_source_event_index_for_each_planned_sample() {
        let descriptor_id = DescriptorId::from_u128(999);
        let snapshot = indexed_snapshot_with_sampling(
            1,
            Vec::new(),
            Vec::new(),
            crate::snapshot::SamplingConfiguration {
                descriptors: std::collections::HashMap::from([(
                    descriptor_id,
                    crate::snapshot::SamplingScope {
                        ttl_hours: 24,
                        key_paths: std::sync::Arc::from([
                            bayou_core::StaticPath::parse("$.value").unwrap()
                        ]),
                    },
                )]),
                unmatched: None,
            },
        );
        let batch = Batch::parse(br#"[{"value":1},{"value":2}]"#).unwrap();
        let extracted = evaluate_batch(&snapshot.schedule, batch.events(), 1).unwrap();
        let planned = plan_samples(
            &snapshot,
            &SamplingLimiter::default(),
            true,
            batch.events(),
            &extracted,
            1_000,
        );
        let outcome = bayou_clickhouse::WriteOutcome {
            groups: Vec::new(),
            rejected: Vec::new(),
        };
        let diagnostics = build_ingest_diagnostics(
            &snapshot,
            &extracted,
            &planned,
            &outcome,
            DiagnosticRequest {
                target: None,
                descriptor_id: None,
            },
        );
        assert_eq!(
            diagnostics
                .planned_samples
                .iter()
                .map(|sample| sample.event_index)
                .collect::<Vec<_>>(),
            vec![0, 1]
        );
    }

    #[tokio::test]
    async fn failed_archive_acknowledgement_does_not_spend_sample_quota() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let fail_first_archive = Arc::new(AtomicBool::new(true));
        let fail_archive = fail_first_archive.clone();
        let submissions = Arc::new(AtomicUsize::new(0));
        let requests = submissions.clone();
        let clickhouse = axum::Router::new().route(
            "/",
            post(move |RawQuery(query): RawQuery| {
                if !query
                    .as_deref()
                    .is_some_and(|q| q.contains("ingest_summary"))
                {
                    requests.fetch_add(1, Ordering::Relaxed);
                }
                let fail = query.is_some_and(|query| query.contains("event_archive"))
                    && fail_first_archive.swap(false, Ordering::Relaxed);
                async move {
                    if fail {
                        StatusCode::BAD_REQUEST
                    } else {
                        StatusCode::OK
                    }
                }
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, clickhouse).await.unwrap() });
        let writer = MetricWriter::new(ClickHouseConfig {
            url: format!("http://{address}"),
            request_timeout: std::time::Duration::from_secs(2),
            ..ClickHouseConfig::default()
        })
        .unwrap();
        let state = EngineState::new(writer);
        let id = DescriptorId::from_u128(999);
        let mut snapshot = indexed_snapshot_with_sampling(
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
                    bayou_core::RowSource::Event,
                )
                .unwrap(),
            ],
            vec![crate::auth::IngestionApiKeyHash::hash("unit-test-api-key")],
            crate::snapshot::SamplingConfiguration {
                descriptors: std::collections::HashMap::from([(
                    id,
                    crate::snapshot::SamplingScope {
                        ttl_hours: 24,
                        key_paths: std::sync::Arc::from([
                            bayou_core::StaticPath::parse("$.value").unwrap()
                        ]),
                    },
                )]),
                unmatched: None,
            },
        );
        snapshot.archive_retention.insert(id, 1);
        state.install_schedule(snapshot);
        let grpc_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", grpc_listener.local_addr().unwrap());
        let grpc = crate::grpc::router(state.clone());
        let grpc_server =
            tokio::spawn(async move { axum::serve(grpc_listener, grpc).await.unwrap() });
        let mut client =
            crate::grpc::v1::ingest_service_client::IngestServiceClient::connect(endpoint)
                .await
                .unwrap();
        let mut input = tonic::Request::new(crate::grpc::v1::PublishRequest {
            json: r#"{"value":49.5}"#.into(),
            ack: 0,
        });
        input
            .metadata_mut()
            .insert("authorization", "Bearer unit-test-api-key".parse().unwrap());
        let error = client.publish(input).await.unwrap_err();
        assert_eq!(error.code(), tonic::Code::Unavailable);
        assert_eq!(error.message(), "archive_write_failed");
        assert_eq!(
            submissions.load(Ordering::Relaxed),
            1,
            "only the archive and ingestion summary should be submitted"
        );
        grpc_server.abort();

        fail_archive.store(true, Ordering::Relaxed);
        let mut service = router(state).into_service::<Body>();
        for status in [StatusCode::SERVICE_UNAVAILABLE, StatusCode::OK] {
            let response = service
                .call(
                    Request::post("/ingest?diagnostics=summary")
                        .header("authorization", "Bearer unit-test-api-key")
                        .body(Body::from(r#"{"value":49.5}"#))
                        .unwrap(),
                )
                .await
                .unwrap();
            let actual_status = response.status();
            let bytes = axum::body::to_bytes(response.into_body(), 8192)
                .await
                .unwrap();
            let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(actual_status, status, "{body}");
            if status == StatusCode::OK {
                assert_eq!(body["rows"], 1);
                assert_eq!(body["diagnostics"]["planned_sample_count"], 1, "{body}");
            } else {
                assert_eq!(body["error"]["code"], "archive_write_failed");
            }
        }
        server.abort();
    }

    #[tokio::test]
    async fn blocking_sample_storage_does_not_delay_a_committed_metric_response() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let clickhouse = axum::Router::new().route("/", post(|| async { StatusCode::OK }));
        let server = tokio::spawn(async move { axum::serve(listener, clickhouse).await.unwrap() });

        let writer = MetricWriter::new(ClickHouseConfig {
            url: format!("http://{address}"),
            request_timeout: std::time::Duration::from_secs(2),
            ..ClickHouseConfig::default()
        })
        .unwrap();
        let limiter = SamplingLimiter::default();
        let (started_tx, started_rx) = std::sync::mpsc::sync_channel(1);
        let (release_tx, release_rx) = std::sync::mpsc::sync_channel(1);
        let queue = SampleQueue::blocking_for_test(limiter.clone(), started_tx, release_rx);
        let state = EngineState::with_sample_queue(writer, limiter, queue);
        let definition = bayou_core::CompiledDefinition::compile(
            uuid::Uuid::from_u128(1),
            crate::rule::METRIC_ID,
            1,
            "value",
            None,
            bayou_core::ValueType::Numeric,
            bayou_core::Granularity::BAYOU,
            bayou_core::RowSource::Event,
        )
        .unwrap();
        state.install_schedule(indexed_snapshot_with_sampling(
            1,
            vec![definition],
            vec![crate::auth::IngestionApiKeyHash::hash("unit-test-api-key")],
            crate::snapshot::SamplingConfiguration {
                descriptors: std::collections::HashMap::from([(
                    DescriptorId::from_u128(999),
                    crate::snapshot::SamplingScope {
                        ttl_hours: 24,
                        key_paths: std::sync::Arc::from([
                            bayou_core::StaticPath::parse("$.value").unwrap()
                        ]),
                    },
                )]),
                unmatched: None,
            },
        ));
        let mut service = router(state).into_service::<Body>();
        let request = Request::post("/ingest")
            .header("authorization", "Bearer unit-test-api-key")
            .body(Body::from(r#"{"value":49.5}"#))
            .unwrap();

        let response =
            tokio::time::timeout(std::time::Duration::from_millis(500), service.call(request))
                .await
                .expect("ingest waited for blocked sample storage")
                .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        started_rx
            .recv_timeout(std::time::Duration::from_secs(1))
            .expect("sample worker did not receive the planned row");
        release_tx.send(()).unwrap();
        server.abort();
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
    fn gzip(body: &[u8]) -> Vec<u8> {
        let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
        encoder.write_all(body).expect("write gzip body");
        encoder.finish().expect("finish gzip body")
    }

    #[test]
    fn gzip_request_bodies_are_authenticated_decoded_and_bounded() {
        let filter = || EnvFilter::new("bayou::metrics=off");
        let routes = [
            (
                "/ingest",
                "unit-test-api-key",
                crate::auth::UNAUTHORIZED_CODE,
            ),
            (
                "/ingest/validation",
                "unit-test-validation-token",
                crate::auth::INVALID_VALIDATION_CREDENTIAL_CODE,
            ),
        ];

        for (uri, credential, _) in routes {
            let (_, status, response) = post_route_under_with_auth_and_encoding(
                filter(),
                uri,
                gzip(b"{}"),
                Some(credential),
                Some("gzip"),
            );
            assert_eq!(status, StatusCode::OK);
            assert_eq!(response["accepted"], 1);
        }

        for (uri, _, auth_code) in routes {
            let (_, status, response) = post_route_under_with_auth_and_encoding(
                filter(),
                uri,
                b"not gzip".to_vec(),
                None,
                Some("gzip"),
            );
            assert_eq!(status, StatusCode::UNAUTHORIZED);
            assert_eq!(response["error"]["code"], auth_code);
        }

        for (uri, credential, _) in routes {
            let (_, status, response) = post_route_under_with_auth_and_encoding(
                filter(),
                uri,
                b"not gzip".to_vec(),
                Some(credential),
                Some("gzip"),
            );
            assert_eq!(status, StatusCode::BAD_REQUEST);
            assert_eq!(response["error"]["code"], BODY_UNREADABLE);
        }

        for (uri, credential, _) in routes {
            let (_, status, response) = post_route_under_with_auth_and_encoding(
                filter(),
                uri,
                gzip(&oversized_body()),
                Some(credential),
                Some("gzip"),
            );
            assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
            assert_eq!(response["error"]["code"], BODY_TOO_LARGE);
            assert_eq!(response["accepted"], 0);
        }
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
    fn extracted_row_overflow_returns_413_before_any_write_or_sampling() {
        let writer = bayou_clickhouse::MetricWriter::new(ClickHouseConfig {
            url: "http://127.0.0.1:1".to_owned(),
            request_timeout: std::time::Duration::from_secs(5),
            ..ClickHouseConfig::default()
        })
        .expect("build a writer");
        let state = EngineState::new(writer);
        state.install_schedule(array_snapshot());
        let mut service = router(state).into_service::<Body>();
        let body_for_rows = |rows: usize| {
            let mut events = Vec::new();
            let full_events = rows / bayou_core::MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT;
            let remainder = rows % bayou_core::MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT;
            for count in std::iter::repeat_n(
                bayou_core::MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT,
                full_events,
            )
            .chain((remainder > 0).then_some(remainder))
            {
                let items = (0..count)
                    .map(|value| format!(r#"{{"value":{value}}}"#))
                    .collect::<Vec<_>>()
                    .join(",");
                events.push(format!(r#"{{"kind":"measure","data":[{items}]}}"#));
            }
            format!("[{}]", events.join(","))
        };
        let body = body_for_rows(MAX_EXTRACTED_ROWS_PER_REQUEST + 1);
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("build runtime");
        let (recorded, (status, json)) =
            capture_with(EnvFilter::new("bayou::metrics=info"), || {
                runtime.block_on(async {
                    let response = service
                        .call(
                            Request::post("/ingest")
                                .header("authorization", "Bearer unit-test-api-key")
                                .header("content-type", "application/json")
                                .body(Body::from(body))
                                .expect("build request"),
                        )
                        .await
                        .expect("router is infallible");
                    let status = response.status();
                    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
                        .await
                        .expect("read response");
                    let json: serde_json::Value =
                        serde_json::from_slice(&bytes).expect("JSON response");
                    (status, json)
                })
            });
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(
            json["error"]["code"],
            crate::rule::EXTRACTED_ROWS_LIMIT_CODE
        );
        assert!(
            json.get("accepted").is_none(),
            "parsed requests omit accepted"
        );
        assert_eq!(
            recorded.by_code(REQUESTS_REJECTED, crate::rule::EXTRACTED_ROWS_LIMIT_CODE),
            Some(1)
        );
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
    fn a_real_failed_write_reports_encoded_bytes_and_retryability() {
        let (recorded, status, _) = post_ingest(br#"[{"value":1},{"value":2}]"#.to_vec());
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);

        let total = recorded.u64(WRITE_ENCODED_BYTES_PER_REQUEST).unwrap();
        let largest = recorded.u64(WRITE_LARGEST_GROUP_BYTES).unwrap();
        assert!(total > 0);
        assert_eq!(largest, total, "both rows share one partition and group");

        let failure = recorded
            .events()
            .into_iter()
            .find(|fields| fields.contains_key(WRITE_GROUP_FAILURES))
            .expect("a classified group failure");
        assert_eq!(failure[WRITE_GROUP_FAILURES].as_u64(), Some(1));
        assert_eq!(failure["error_kind"].as_str(), Some("transport"));
        assert_eq!(failure["retryability"].as_str(), Some("retryable"));
    }

    #[test]
    fn a_zero_row_request_emits_no_write_observation() {
        let (recorded, status, _) = post_ingest(br#"{"other":1}"#.to_vec());
        assert_eq!(status, StatusCode::OK);
        for instrument in [
            ROWS_WRITTEN,
            WRITE_DURATION,
            WRITE_ENCODED_BYTES_PER_REQUEST,
            WRITE_LARGEST_GROUP_BYTES,
        ] {
            assert!(
                recorded.value(instrument).is_none(),
                "zero-row request emitted {instrument}"
            );
        }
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
    fn the_body_admission_bound_counts_peak_body_memory() {
        // Body admission caps the *body-buffering* phase only (`ingest`
        // releases its permit before the ClickHouse write), so this product is
        // still the peak buffered-body memory. Acknowledged-write concurrency
        // is notched separately in `bayou-clickhouse`
        // (`ClickHouseConfig::write_concurrency`) and is not part of this
        // product.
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
    fn ingest_options_parse_ack_modes_and_diagnostics_together() {
        let absent = parse_ingest_options(None).unwrap();
        assert_eq!(absent.async_insert_mode, AsyncInsertMode::WaitForFlush);
        assert!(absent.diagnostics.is_none());

        let committed = parse_ingest_options(Some("ack=committed")).unwrap();
        assert_eq!(committed.async_insert_mode, AsyncInsertMode::WaitForFlush);

        let buffered = parse_ingest_options(Some("ack=buffered&diagnostics=summary")).unwrap();
        assert_eq!(
            buffered.async_insert_mode,
            AsyncInsertMode::ReturnAfterBuffer
        );
        assert!(buffered.diagnostics.is_some());
    }

    #[test]
    fn ingest_options_reject_invalid_ack_values() {
        assert_eq!(
            parse_ingest_options(Some("ack=buffered&ack=committed")).unwrap_err(),
            ("invalid_ack", "ack must occur once")
        );
        for query in ["ack=", "ack=other"] {
            assert_eq!(
                parse_ingest_options(Some(query)).unwrap_err(),
                ("invalid_ack", "ack must be committed or buffered")
            );
        }
    }

    #[test]
    fn dogfood_marker_suppresses_only_generated_request_telemetry() {
        assert!(should_emit_telemetry(false));
        assert!(!should_emit_telemetry(true));
        // Authentication still runs in the route layer; this predicate grants
        // no access and controls only the handler's metric callsites.
        assert_eq!(DOGFOOD_HEADER, "x-bayou-otel-dogfood");
    }

    #[test]
    fn internal_requests_suppress_rejection_and_sampling_metrics() {
        let snapshot = indexed_snapshot_with_sampling(
            1,
            vec![],
            vec![],
            crate::snapshot::SamplingConfiguration {
                unmatched: Some((
                    uuid::Uuid::from_u128(123),
                    crate::snapshot::SamplingScope {
                        ttl_hours: 24,
                        key_paths: Arc::from([]),
                    },
                )),
                ..Default::default()
            },
        );
        let oversized = " ".repeat(MAX_SAMPLE_PAYLOAD_BYTES + 1);
        let batch = crate::Batch::parse(b"{}").unwrap();
        let extracted = evaluate_batch(&snapshot.schedule, batch.events(), 1).unwrap();
        for emit in [false, true] {
            let (recorded, status) = capture_with(EnvFilter::new("bayou::metrics=info"), || {
                plan_samples_from(
                    &snapshot,
                    &SamplingLimiter::default(),
                    true,
                    emit,
                    |_, _| (&oversized, None),
                    &extracted,
                    1000,
                );
                request_rejection(&crate::Batch::parse(b"{").unwrap_err(), emit).status()
            });
            assert_eq!(status, StatusCode::BAD_REQUEST);
            assert_eq!(
                recorded
                    .by_code(REQUESTS_REJECTED, "body_not_json")
                    .is_some(),
                emit
            );
            assert_eq!(
                recorded.u64(crate::telemetry::capture::SAMPLE_OVERSIZE_SKIPS),
                emit.then_some(1)
            );
            assert_eq!(recorded.events().len(), if emit { 3 } else { 0 });
        }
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

#[tokio::test]
async fn admission_is_shared_by_transports_and_does_not_block_probes() {
    use axum::body::Body;
    use tower::ServiceExt;

    let state = EngineState::unconfigured();
    let permits = state
        .body_admission
        .clone()
        .acquire_many_owned(MAX_IN_FLIGHT_REQUESTS as u32)
        .await
        .unwrap();
    let http = router(state.clone());
    let grpc = crate::grpc::router(state.clone());
    let post = |path| Request::post(path).body(Body::empty()).unwrap();
    let mut producer = Box::pin(http.clone().oneshot(post("/ingest")));
    let mut publish = Box::pin(grpc.oneshot(post("/bayou.ingest.v1.IngestService/Publish")));
    tokio::select! {
        biased;
        _ = &mut producer => panic!("HTTP bypassed body admission"),
        _ = &mut publish => panic!("gRPC bypassed body admission"),
        _ = tokio::task::yield_now() => {}
    }
    assert_eq!(
        http.oneshot(Request::get("/health").body(Body::empty()).unwrap())
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    drop(permits);
    let (http, grpc) = tokio::join!(producer, publish);
    assert_eq!(http.unwrap().status(), StatusCode::UNAUTHORIZED);
    assert_eq!(grpc.unwrap().headers()["grpc-status"], "14");
    assert_eq!(
        state.body_admission.available_permits(),
        MAX_IN_FLIGHT_REQUESTS
    );
}
