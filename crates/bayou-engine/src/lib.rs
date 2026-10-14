//! The BayouDB ingest server.
//!
//! Raw JSON events in over HTTP, pre-bucketed rows out to ClickHouse, and an
//! honest answer to the producer about what landed. This crate is the axum
//! half; `bayou-core` turns a parsed event into a row and `bayou-clickhouse`
//! writes it.
//!
//! # The shape of a request
//!
//! ```text
//!   POST /ingest, body as Bytes
//!         |
//!   batch::Batch::parse    one parse for element boundaries; per-element
//!         |                conversion after it. A whole-request failure here
//!         |                is a 4xx and reports no elements.
//!   rule::ExtractionRule   one hardcoded path to one number, wall clock,
//!         |                30s buckets. A miss is not a rejection.
//!   MetricWriter::write    rows grouped by partition, each group acknowledged
//!         |                on its own.
//!   report::IngestReport   accepted/rejected elements, plus every write
//!                          group's fate and the status that follows from it.
//! ```
//!
//! # What this crate is not
//!
//! Definition snapshots, compiled extraction rules, and hashed ingestion API
//! keys are replaced atomically. `/ingest` authenticates producer keys locally
//! against one pinned snapshot; `/ingest/validation` uses its separate
//! deployment credential and converges on the same handler and pinned-snapshot
//! contract. `/health` stays public.
//!
//! It also has no disk buffer and no retry loop. When ClickHouse is
//! unavailable the failure is reported to the producer, because under
//! at-least-once retries are how events survive an outage and the producer is
//! the only party still holding them.
//!
//! # Telemetry
//!
//! [`telemetry`] is the OTel seam docs/architecture/operations.md § *Observability* asks for, including
//! candidate-only definition outcomes and index age, emitted as `tracing`
//! events on a target that is **off in the shipped default filter**. Running the
//! engine and posting an event requires no collector and no endpoint.

#![forbid(unsafe_code)]

pub mod app;
pub mod auth;
pub mod backfill;
pub mod batch;
pub mod config;
pub mod otel;
pub mod poller;
pub mod report;
pub mod rule;
mod sample_queue;
pub mod sampling;
pub mod snapshot;
pub mod storage;
mod summary;
pub mod telemetry;

pub use app::{
    BODY_TOO_LARGE, BODY_UNREADABLE, DOGFOOD_HEADER, EngineState, MAX_BODY_BYTES,
    MAX_EXTRACTED_ROWS_PER_REQUEST, MAX_IN_FLIGHT_REQUESTS, router,
};
pub use auth::{
    ApiKeyHashError, INVALID_VALIDATION_CREDENTIAL_CODE, IngestionApiKeyHash, UNAUTHORIZED_CODE,
};
pub use batch::{
    Batch, BatchError, EVENT_MUST_BE_OBJECT, Event, MAX_EVENTS_PER_REQUEST, RejectedEvent,
};
pub use config::{
    IngressConfigError, SamplingConfigError, SyncConfig, SyncConfigError,
    ValidationIngestConfigError, sampling_enabled_from_env, validate_ingress_bind,
    validation_ingest_token_from_env,
};
pub use poller::{PollOutcome, SnapshotClient, SnapshotPollError};
pub use report::{Delivery, GroupReport, IngestReport, RETRY_NOTE, RetryAdvice, UnwritableRow};
pub use rule::{
    BatchEvaluationError, DefinitionStats, EXTRACTED_ROWS_LIMIT_CODE, Extracted, METRIC_ID,
    evaluate_batch,
};
pub use snapshot::RuntimeSchedule;
pub use telemetry::{DEFAULT_LOG_FILTER, METRICS_TARGET};

mod event_json;
