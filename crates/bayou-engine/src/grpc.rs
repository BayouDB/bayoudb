//! gRPC transport for the producer ingestion pipeline.
use crate::{
    EngineState, IngestReport, MAX_BODY_BYTES,
    app::{self, BodyAdmission, IngestOptions, PublishError},
    auth,
    snapshot::RuntimeSnapshot,
    telemetry,
};
use axum::{
    Router,
    extract::{Request, State},
    middleware::{self, Next},
    response::Response,
};
use bayou_clickhouse::AsyncInsertMode;
use std::sync::Arc;
use tonic::{Status, codec::CompressionEncoding};

pub mod v1 {
    tonic::include_proto!("bayou.ingest.v1");
}
use v1::{
    PublishRequest, PublishResponse,
    ingest_service_server::{IngestService, IngestServiceServer},
};

/// Authentication and admission run outside tonic, before message decoding.
async fn authorize(State(state): State<EngineState>, mut request: Request, next: Next) -> Response {
    if state.snapshot_state().load().version.get() == 0 {
        return Status::unavailable("snapshot_unavailable").into_http();
    }
    if !auth::authenticate(&state, &mut request) {
        return Status::unauthenticated(auth::UNAUTHORIZED_CODE).into_http();
    }
    let emit = request
        .extensions()
        .get::<auth::DogfoodPrincipal>()
        .is_none();
    let response = next.run(request).await;
    // Tonic rejects oversize frames before invoking Publish. Normalize its
    // wire-size and inflated-size failures to the producer limit code.
    if let Some(status) = Status::from_header_map(response.headers())
        && (status.code() == tonic::Code::OutOfRange
            || (status.code() == tonic::Code::ResourceExhausted
                && status
                    .message()
                    .starts_with("Error decompressing: size limit")))
    {
        if emit {
            telemetry::record_request_rejected(app::BODY_TOO_LARGE);
        }
        return Status::resource_exhausted(app::BODY_TOO_LARGE).into_http();
    }
    response
}

/// Send HTTP/2 data and trailers promptly even for tiny acknowledgements.
pub fn listener(
    socket: tokio::net::TcpListener,
) -> impl axum::serve::Listener<Io = tokio::net::TcpStream, Addr = std::net::SocketAddr> {
    use axum::serve::ListenerExt;
    socket.tap_io(|stream| {
        if let Err(error) = stream.set_nodelay(true) {
            tracing::warn!(%error,"failed to enable TCP_NODELAY");
        }
    })
}

pub fn router(state: EngineState) -> Router {
    let service = IngestServiceServer::new(Producer(state.clone()))
        .accept_compressed(CompressionEncoding::Gzip)
        .send_compressed(CompressionEncoding::Gzip)
        // Allow for protobuf framing and gzip expansion on incompressible JSON.
        .max_decoding_message_size(MAX_BODY_BYTES + 64 * 1024)
        .max_encoding_message_size(64 * 1024 * 1024);
    tonic::service::Routes::new(service)
        .into_axum_router()
        .layer(middleware::from_fn_with_state(state.clone(), authorize))
        .layer(middleware::from_fn_with_state(state, app::body_admission))
}

struct Producer(EngineState);

#[tonic::async_trait]
impl IngestService for Producer {
    async fn publish(
        &self,
        request: tonic::Request<PublishRequest>,
    ) -> Result<tonic::Response<PublishResponse>, Status> {
        let (_, mut extensions, msg) = request.into_parts();
        let snapshot = extensions
            .remove::<Arc<RuntimeSnapshot>>()
            .ok_or_else(|| Status::internal("missing_snapshot"))?;
        let permit = extensions
            .remove::<BodyAdmission>()
            .ok_or_else(|| Status::internal("missing_admission"))?;
        let emit = extensions.get::<auth::DogfoodPrincipal>().is_none();
        let storage = app::ready_storage(&snapshot).map_err(status)?;
        if msg.json.len() > MAX_BODY_BYTES {
            if emit {
                telemetry::record_request_rejected(app::BODY_TOO_LARGE);
            }
            return Err(Status::resource_exhausted(app::BODY_TOO_LARGE));
        }
        let ack = match v1::AckMode::try_from(msg.ack) {
            Ok(v1::AckMode::Unspecified | v1::AckMode::Committed) => AsyncInsertMode::WaitForFlush,
            Ok(v1::AckMode::Buffered) => AsyncInsertMode::ReturnAfterBuffer,
            Err(_) => return Err(Status::invalid_argument("invalid_ack")),
        };
        let report = app::publish(
            &self.0,
            &snapshot,
            storage,
            Some(permit),
            msg.json,
            IngestOptions::producer(ack),
            emit,
        )
        .await
        .map_err(status)?;
        Ok(tonic::Response::new(report.into()))
    }
}

fn status(error: PublishError) -> Status {
    match error {
        PublishError::Invalid(e, emit) => {
            if emit {
                telemetry::record_request_rejected(e.code());
            }
            if e.http_status() == 413 {
                Status::resource_exhausted(e.code())
            } else {
                Status::invalid_argument(e.code())
            }
        }
        PublishError::Rows(e, emit) => {
            if emit {
                telemetry::record_request_rejected(e.code());
            }
            Status::resource_exhausted(e.code())
        }
        PublishError::Unavailable(code, _) => Status::unavailable(code),
        PublishError::ArchiveLimit => Status::resource_exhausted("archive_limit_exceeded"),
    }
}

// Event and row counts are bounded by the engine's 10k and 100k limits.
fn indices(values: Vec<usize>) -> Vec<u32> {
    values.into_iter().map(|i| i as u32).collect()
}

impl From<IngestReport> for PublishResponse {
    fn from(report: IngestReport) -> Self {
        use crate::Delivery;
        let delivery = match report.delivery() {
            Delivery::NothingToWrite => v1::Delivery::NothingToWrite,
            Delivery::Committed => v1::Delivery::Committed,
            Delivery::Buffered => v1::Delivery::Buffered,
            Delivery::Partial => v1::Delivery::Partial,
            Delivery::NothingSubmitted => v1::Delivery::NothingSubmitted,
            Delivery::AllRowsUnwritable => v1::Delivery::AllRowsUnwritable,
        };
        Self {
            accepted: report.accepted as u32,
            rejected: report
                .rejected
                .into_iter()
                .map(|e| v1::RejectedEvent {
                    index: e.index as u32,
                    code: e.code.into(),
                })
                .collect(),
            rows: report.rows as u32,
            delivery: delivery.into(),
            groups: report
                .groups
                .into_iter()
                .map(|g| v1::GroupReport {
                    group: g.group,
                    partition: g.partition,
                    event_indices: indices(g.event_indices),
                    committed: g.committed,
                    buffered: g.buffered,
                    retryable: g.retryable,
                    error_kind: g.error_kind.map(String::from),
                })
                .collect(),
            unwritable_rows: report
                .unwritable_rows
                .into_iter()
                .map(|r| v1::UnwritableRow {
                    event_index: r.event_index as u32,
                    code: r.code.into(),
                    message: r.message,
                })
                .collect(),
            retry: report.retry.map(|r| v1::RetryAdvice {
                event_indices: indices(r.event_indices),
                note: r.note.into(),
            }),
        }
    }
}

#[test]
fn internal_rejections_do_not_feed_telemetry_back_into_ingestion() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tracing_subscriber::{Layer, prelude::*};
    struct Counter(Arc<AtomicUsize>);
    impl<S: tracing::Subscriber> Layer<S> for Counter {
        fn on_event(
            &self,
            event: &tracing::Event<'_>,
            _: tracing_subscriber::layer::Context<'_, S>,
        ) {
            if event.metadata().target() == telemetry::METRICS_TARGET {
                self.0.fetch_add(1, Ordering::Relaxed);
            }
        }
    }
    let count = Arc::new(AtomicUsize::new(0));
    let subscriber = tracing_subscriber::registry().with(Counter(count.clone()));
    tracing::subscriber::with_default(subscriber, || {
        for emit in [false, true] {
            let error = crate::Batch::parse(b"{").unwrap_err();
            assert_eq!(
                status(PublishError::Invalid(error, emit)).message(),
                "body_not_json"
            );
            assert_eq!(count.load(Ordering::Relaxed), usize::from(emit));
        }
    });
}

#[test]
fn archive_capacity_is_a_definitive_rejection() {
    let error = status(PublishError::ArchiveLimit);
    assert_eq!(error.code(), tonic::Code::ResourceExhausted);
    assert_eq!(error.message(), "archive_limit_exceeded");
}
