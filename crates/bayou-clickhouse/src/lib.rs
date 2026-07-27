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
//! `async_insert`, which plan.md § *Delivery Semantics* requires, and
//! client-side serialization of `AggregateFunction` binary states depends on
//! an undocumented, version-coupled server internal.
//!
//! It also puts the DDSketch relative accuracy somewhere no client can reach
//! it. See [`QuantileAccuracy`].
//!
//! # What a caller gets back
//!
//! Rows are grouped by ClickHouse partition and chunked below the configured
//! single-block limits. Each single-partition, single-block chunk is a **write
//! group**, submitted with `async_insert=1` and `wait_for_async_insert=1` and
//! acknowledged on its own. A write group is atomic; a set of them is not. So
//! [`MetricWriter::write`] returns a [`WriteOutcome`] carrying every group's
//! fate separately, which is what lets the engine answer with the `207
//! Multi-Status` the plan specifies rather than implying that nothing was
//! stored.
//!
//! ```no_run
//! use bayou_clickhouse::{ClickHouseConfig, MetricWriter};
//! # async fn example(rows: &[bayou_core::MetricRow]) -> Result<(), Box<dyn std::error::Error>> {
//! let writer = MetricWriter::new(ClickHouseConfig::from_env()?)?;
//! let outcome = writer.write(rows).await;
//!
//! if outcome.is_complete_success() {
//!     // 200
//! } else if outcome.nothing_committed() {
//!     // retryable 5xx — none of it landed
//! } else {
//!     // 207: report outcome.committed() and outcome.failed() by group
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
mod config;
mod encode;
mod error;
mod group;
mod partition;
mod writer;

pub use accuracy::{AccuracyDrift, QuantileAccuracy};
pub use config::{ClickHouseConfig, ConfigError};
pub use error::WriteError;
pub use group::{GroupId, RejectedRow, RowRejection};
pub use partition::{BucketTimestampOutOfRange, Partition};
pub use writer::{GroupResult, MetricWriter, SchemaCheckError, WriteOutcome};
