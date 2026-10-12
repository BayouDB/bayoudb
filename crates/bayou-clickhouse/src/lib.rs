//! ClickHouse write path for BayouDB.
//!
//! Everything between "we have rows to write" and "ClickHouse has acknowledged
//! them". `bayou-core` produces the rows; the engine calls [`MetricWriter`].
//!
//! # How aggregate states get built
//!
//! `metrics` is a wall of `AggregateFunction(...)` columns, so something has
//! to call `minState`, `quantilesDDState` and the rest. This crate does not:
//! it writes plain observations into a `Null`-engine ingest table, and
//! `mv_metrics_ingest` applies the `-State` combinators on the server. See
//! `migrations/clickhouse/0002_create_metrics_ingest.sql` for the measurement
//! that decided it — briefly, `INSERT ... SELECT` **silently ignores**
//! `async_insert`, which docs/architecture/engine.md § *Delivery Semantics* requires, and
//! client-side serialization of `AggregateFunction` binary states depends on
//! an undocumented, version-coupled server internal.
//!
//! It also puts the DDSketch relative accuracy somewhere no client can reach
//! it. See [`QuantileAccuracy`].
//!
//! # What a caller gets back
//!
//! single-block limits. Each single-partition, single-block chunk is a **write
//! group**, submitted with `async_insert=1` and an explicit [`AsyncInsertMode`].
//! `WaitForFlush` reports only persisted, queryable rows; `ReturnAfterBuffer`
//! reports ClickHouse in-memory buffering and may lose later flush errors. A
//! write group is atomic; a set of them is not. So [`MetricWriter::write`]
//! returns a [`WriteOutcome`] carrying every group's fate separately, which is
//! what lets the engine answer with truthful per-group delivery state.
//!
//! A batch lands in exactly one of **four** [`Disposition`]s. They are mutually
//! exclusive and they cover every outcome, so handle all four by name — none
//! of them is a sensible trailing `else`. In particular
//! [`Disposition::AllRejected`] is invisible to the other three predicates:
//! left to fall through, it would be answered as a `207` claiming part of the
//! batch landed when none of it did.
//!
//! [`WriteOutcome::disposition`] is the one classifier; the four predicates
//! shown below are that value asked a variant at a time, and
//! [`Disposition::classify`] lets a caller that holds the same three counts in
//! its own types — as `bayou-engine`'s `/ingest` report does — reach the same
//! answer without writing a second copy of the boundaries. Matching on
//! [`Disposition`] gets the coverage checked by the compiler; the predicate
//! chain below does not.
//!
//! ```no_run
//! use bayou_clickhouse::{AsyncInsertMode, ClickHouseConfig, MetricWriter};
//! # async fn example(rows: &[bayou_core::MetricRow]) -> Result<(), Box<dyn std::error::Error>> {
//! let writer = MetricWriter::new(ClickHouseConfig::from_env()?)?;
//! let outcome = writer.write("tenant-id", rows, AsyncInsertMode::WaitForFlush).await;
//!
//! if outcome.is_complete_success() {
//!     // 200 — every row reached its requested acknowledgement point.
//! } else if outcome.all_rejected() {
//!     // 4xx — no row was sent and none is retryable.
//! } else if outcome.nothing_submitted() {
//!     // Retryable 5xx — no submitted group was acknowledged.
//! } else if outcome.is_partial() {
//!     // 207 — report outcome.committed(), outcome.buffered(), outcome.failed()
//!     // and outcome.rejected() per group.
//! } else {
//!     unreachable!("the four dispositions are exhaustive");
//! }
//! # Ok(())
//! # }
//! ```
//!
//! # What this crate deliberately does not do
//!
//! No disk buffering, no silent drops, no retry loop. Surfacing failure to the
//! caller *is* the design: under at-least-once, retries are how events survive
//! an outage, and they belong to whoever still holds the source events. This
//! crate never holds them.

mod accuracy;
mod archive;
mod config;
mod encode;
mod error;
mod group;
mod partition;
mod sample;
mod summary;
mod writer;

pub use accuracy::{AccuracyDrift, QuantileAccuracy};
pub use config::{ClickHouseConfig, ConfigError};
pub use error::WriteError;
pub use group::{GroupId, RejectedRow, RowRejection};
pub use partition::{BucketTimestampOutOfRange, Partition};
pub use sample::{SampleRow, SampleScopeKind, SampleWriteError, SampleWriter};
pub use summary::{SummaryRow, SummaryWriter};
pub use writer::{
    AsyncInsertMode, Disposition, GroupResult, MetricWriter, SchemaCheckError, WriteOutcome,
};

pub use archive::{ArchiveError, ArchiveRow, ArchiveStore, ArchivedEvent};
