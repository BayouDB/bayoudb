//! The telemetry seam: what the engine can honestly report about itself.
//!
//! docs/architecture/operations.md § *Observability* commits to OpenTelemetry for emission. This module
//! is the **seam** for that, not the implementation of it, and the distinction
//! is the whole design.
//!
//! # Why this is `tracing` events and not the `opentelemetry` crate
//!
//! The engine already emits through `tracing`. Adding an OTel SDK, a meter
//! provider and an exporter alongside it would mean two emission paths, two
//! configuration surfaces, and a collector as a hard dependency of running the
//! engine at all — for six numbers.
//!
//! So each counter is a `tracing` event carrying a specially named field.
//! The names are `tracing-opentelemetry`'s `MetricsLayer` convention:
//!
//! | prefix | becomes |
//! | --- | --- |
//! | `monotonic_counter.` | an OTel `Counter` |
//! | `histogram.` | an OTel `Histogram` |
//!
//! Any other field on the event — `code`, here — becomes an attribute on the
//! instrument. So the day a deployment wants real OTel, it adds
//! `tracing-opentelemetry`'s `MetricsLayer` to the subscriber in `main.rs` and
//! every call site below becomes a real instrument **without being touched**.
//! Until then the same events are ordinary structured log records. That is what
//! makes this a seam rather than a second emission path.
//!
//! No registry, no exporter abstraction, no trait: there is one backend and
//! `tracing` already is it.
//!
//! # Off by default, and inert when off
//!
//! Everything here is emitted on the dedicated target [`METRICS_TARGET`], and
//! [`DEFAULT_LOG_FILTER`] — the filter `main.rs` installs when `RUST_LOG` is
//! unset — turns that target **off**. A developer running `just bootstrap` and
//! posting an event needs no collector, no endpoint, and sees no per-request
//! metric noise.
//!
//! "Off" here means genuinely inert, not merely quiet. Every function below
//! opens with [`enabled`], which is a `tracing` callsite check — after the
//! first call, a relaxed atomic load against a cached interest. Nothing is
//! counted, grouped, formatted or allocated when the target is disabled, so the
//! cost of the instrumentation a developer is not using is a branch per
//! request. This is asserted, not assumed: see
//! `nothing_is_recorded_under_the_shipped_default_filter`.
//!
//! Note "per request" — not per event. Every counter here is aggregated over a
//! whole batch and emitted once, so a 10,000-event request costs six field
//! writes rather than 60,000.
//!
//! The engine records candidate-only definition/filter/extraction outcomes
//! and observes index age from the last successful immutable snapshot install.
//! Sampling records write, failure, quota, oversize, and unmatched-event
//! counters without putting payloads into metric fields.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use bayou_clickhouse::{AsyncInsertMode, WriteError, WriteOutcome};
use tracing::Level;

use crate::batch::RejectedEvent;
use crate::rule::DefinitionStats;

/// The target every metric event is emitted on.
///
/// Dedicated so that an operator can switch metrics on without also switching
/// on debug logging, and so [`DEFAULT_LOG_FILTER`] can switch them off without
/// silencing anything else.
pub const METRICS_TARGET: &str = "bayou::metrics";

/// The `EnvFilter` directive `main.rs` uses when `RUST_LOG` is unset.
///
/// `info` for the engine's own logs, [`METRICS_TARGET`] off. Metrics are
/// opt-in because nothing consumes them without a `MetricsLayer` attached —
/// they would only be one more log line per request, which is noise on a
/// developer's terminal and a cost on a hot path nobody is measuring.
///
/// To see them: `RUST_LOG=info,bayou::metrics=info`.
pub const DEFAULT_LOG_FILTER: &str = "info,bayou::metrics=off";

/// The level metric events are emitted at.
const METRICS_LEVEL: Level = Level::INFO;
static OTEL_ACTIVE: AtomicBool = AtomicBool::new(false);

/// Tell the lightweight callsite guards that a real metrics layer is installed.
///
/// `tracing-opentelemetry` uses a per-layer callsite filter. Asking
/// `tracing::enabled!` before emitting through that layer can cache the metric
/// event as disabled, so an installed exporter takes this direct fast path.
pub(crate) fn mark_otel_active() {
    OTEL_ACTIVE.store(true, Ordering::Relaxed);
}

/// Whether any subscriber is currently interested in metric events.
///
/// The guard every function here opens with. When this is `false` — which is
/// the shipped default — no counting, grouping or formatting happens at all.
#[must_use]
pub fn enabled() -> bool {
    OTEL_ACTIVE.load(Ordering::Relaxed) || tracing::enabled!(target: METRICS_TARGET, METRICS_LEVEL)
}

/// Record the validation outcome of one parsed request body.
///
/// `received` is `accepted + rejected.len()`: every element the producer sent,
/// derived rather than passed so the three counters cannot disagree.
///
/// Rejections are counted **by reason code**, which docs/architecture/operations.md § *Partial Failure*
/// asks for specifically. The response body already reports them per index, but
/// docs/architecture/operations.md notes that producers often do not read it, so the operator needs the
/// signal independently of whether anyone is listening on the other end.
pub fn record_batch(accepted: usize, rejected: &[RejectedEvent]) {
    if !enabled() {
        return;
    }

    let accepted_count = accepted as u64;
    let rejected_count = rejected.len() as u64;

    tracing::event!(
        target: "bayou::metrics",
        tracing::Level::INFO,
        monotonic_counter.bayou.ingest.events.received = accepted_count + rejected_count,
        monotonic_counter.bayou.ingest.events.accepted = accepted_count,
        "batch validated",
    );

    // One event per distinct code, because the code is an attribute of the
    // counter and a single event can only carry one value for it. Phase 1 has
    // exactly one element-level code, so this loop runs at most once today —
    // it is written over the set rather than against that constant so a Phase 2
    // code does not need this file reopened.
    for (code, count) in by_code(rejected) {
        tracing::event!(
            target: "bayou::metrics",
            tracing::Level::INFO,
            monotonic_counter.bayou.ingest.events.rejected = count,
            code,
            "events rejected",
        );
    }
}

/// Observe age from the last successfully installed complete snapshot.
pub fn record_samples_written(count: usize) {
    if enabled() {
        tracing::event!(target: "bayou::metrics", tracing::Level::INFO,
            monotonic_counter.bayou.samples.written = count as u64,
            "event samples written");
    }
}

pub fn record_sample_write_failure(count: usize) {
    if enabled() {
        tracing::event!(target: "bayou::metrics", tracing::Level::INFO,
            monotonic_counter.bayou.samples.write_failures = count as u64,
            "event sample write failed");
    }
}

/// An interval rejection: this combination was already sampled this interval.
///
/// The steady-state signal, and the one that should be large. Kept separate from
/// [`record_sample_key_cardinality_skip`] because "the quota is doing its job"
/// and "this descriptor is keyed too finely to catalog" need different reactions
/// and only the second one is a configuration problem.
pub fn record_sample_quota_skip() {
    if enabled() {
        tracing::event!(target: "bayou::metrics", tracing::Level::INFO,
            monotonic_counter.bayou.samples.quota_skips = 1_u64,
            "event sample skipped by quota");
    }
}

/// A cardinality rejection: the scope already tracks
/// [`crate::sampling::MAX_KEY_COMBINATIONS_PER_SCOPE`] live combinations.
///
/// Unlike a quota skip this never resolves on its own. It means the descriptor
/// keys on a field too fine to catalog — `userId` rather than `eventName` — and
/// the only fix is to change a key selector, which is why the control plane
/// surfaces the cap on the descriptor rather than leaving the samples to simply
/// stop appearing.
pub fn record_sample_key_cardinality_skip() {
    if enabled() {
        tracing::event!(target: "bayou::metrics", tracing::Level::INFO,
            monotonic_counter.bayou.samples.key_cardinality_skips = 1_u64,
            "event sample skipped by key cardinality cap");
    }
}

pub fn record_sample_oversize_skip() {
    if enabled() {
        tracing::event!(target: "bayou::metrics", tracing::Level::INFO,
            monotonic_counter.bayou.samples.oversize_skips = 1_u64,
            "oversize event ineligible for sampling");
    }
}

pub fn record_unmatched_events(count: usize) {
    if enabled() {
        tracing::event!(target: "bayou::metrics", tracing::Level::INFO,
            monotonic_counter.bayou.ingest.events.unmatched = count as u64,
            "accepted events resolved no descriptor");
    }
}

pub fn record_index_age(age: Duration) {
    if !enabled() {
        return;
    }

    tracing::event!(
        target: "bayou::metrics",
        tracing::Level::INFO,
        histogram.bayou.index.age_seconds = age.as_secs_f64(),
        "runtime index age observed",
    );
}

/// Record definition evaluation outcomes for one request.
pub fn record_definitions(definitions: &[DefinitionStats]) {
    if !enabled() {
        return;
    }

    for stats in definitions {
        let definition_id = stats.definition_id.to_string();
        tracing::event!(
            target: "bayou::metrics",
            tracing::Level::INFO,
            monotonic_counter.bayou.definitions.evaluated = stats.evaluated as u64,
            monotonic_counter.bayou.filters.passed = stats.filter_passed as u64,
            monotonic_counter.bayou.filters.skipped = stats.filter_skipped as u64,
            monotonic_counter.bayou.filters.failed = stats.filter_failed as u64,
            monotonic_counter.bayou.extraction.array_items = stats.array_items as u64,
            monotonic_counter.bayou.extraction.rows_emitted = stats.rows_emitted as u64,
            monotonic_counter.bayou.extraction.empty_arrays = stats.empty_arrays as u64,
            definition_id,
            "definitions evaluated",
        );
        if stats.source_missed > 0 {
            tracing::event!(
                target: "bayou::metrics",
                tracing::Level::INFO,
                monotonic_counter.bayou.extraction.failures = stats.source_missed as u64,
                definition_id,
                reason = "array_source_missing",
                "definition extraction missed its array source",
            );
        }
        if stats.value_misses > 0 {
            tracing::event!(
                target: "bayou::metrics",
                tracing::Level::INFO,
                monotonic_counter.bayou.extraction.failures = stats.value_misses as u64,
                definition_id,
                reason = "value_missing",
                "definition extraction missed a value",
            );
        }
        for (reason, count) in &stats.extraction_failures {
            // Source and scalar/item value misses have their own mutually
            // exclusive counters above; never emit duplicate failure events
            // when a caller supplies a pre-aggregated map.
            if *reason == "array_source_missing" || *reason == "value_missing" {
                continue;
            }
            tracing::event!(
                target: "bayou::metrics",
                tracing::Level::INFO,
                monotonic_counter.bayou.extraction.failures = *count as u64,
                definition_id,
                reason = *reason,
                "definition extraction failed",
            );
        }
    }
}

/// Record a whole-request rejection: a body that did not parse, was not an
/// object or array, carried more elements than the cap, or never became bytes
/// at all because it exceeded [`crate::app::MAX_BODY_BYTES`].
///
/// That last one is the reason this counter is called from two places rather
/// than one. A producer with a misconfigured batch size is precisely the
/// "producer flooding the engine" this exists to make visible, and taking the
/// body as `Bytes` let axum answer its `413` before the handler ran — so the
/// counter never moved for the one failure it was written for. See
/// [`crate::app::body_rejection`] for why the fix is at the extractor rather
/// than in a layer.
///
/// Each rejection reaches this function exactly once: the extractor's `Result`
/// and [`crate::batch::BatchError`] are different arms of the same request, so
/// there is no seam at which both could fire.
///
/// **A separate counter from [`record_batch`]'s rejections, on purpose.** The
/// two count different things — events there, requests here — and adding them
/// into one series would produce a number with no unit. It has to exist
/// separately rather than not at all: when the body does not parse there are no
/// element boundaries, so the events in it are unknowable and are deliberately
/// *not* counted as received. Without this counter a producer flooding the
/// engine with malformed bodies would be completely invisible, since it never
/// reaches any of the event counters above.
pub fn record_request_rejected(code: &'static str) {
    if !enabled() {
        return;
    }

    tracing::event!(
        target: "bayou::metrics",
        tracing::Level::INFO,
        monotonic_counter.bayou.ingest.requests.rejected = 1_u64,
        code,
        "request rejected",
    );
}

/// Record what the ClickHouse write did.
///
/// `rows.written` and `groups_committed` count confirmed flushes only.
/// Buffered acknowledgements are separate counters, so they cannot be mistaken
/// for durable storage.
pub fn record_write(outcome: &WriteOutcome, elapsed: Duration, mode: AsyncInsertMode) {
    if !enabled() {
        return;
    }

    let rows_written: usize = outcome.committed().map(|g| g.row_indices.len()).sum();
    let rows_buffered: usize = outcome.buffered().map(|g| g.row_indices.len()).sum();
    let groups_attempted = outcome.groups.len();
    let groups_committed = outcome.committed().count();
    let groups_buffered = outcome.buffered().count();
    let groups_failed = outcome.failed().count();
    let rows_attempted: usize = outcome
        .groups
        .iter()
        .map(|group| group.row_indices.len())
        .sum();
    let largest_group_rows = outcome
        .groups
        .iter()
        .map(|group| group.row_indices.len())
        .max()
        .unwrap_or(0);
    let encoded_bytes: usize = outcome.groups.iter().map(|group| group.encoded_bytes).sum();
    let largest_group_bytes = outcome
        .groups
        .iter()
        .map(|group| group.encoded_bytes)
        .max()
        .unwrap_or(0);
    let mut partitions: Vec<_> = outcome
        .groups
        .iter()
        .map(|group| &group.partition)
        .collect();
    partitions.sort_unstable();
    partitions.dedup();
    let async_insert_mode = match mode {
        AsyncInsertMode::WaitForFlush => "wait_for_flush",
        AsyncInsertMode::ReturnAfterBuffer => "return_after_buffer",
    };

    tracing::event!(
        target: "bayou::metrics",
        tracing::Level::INFO,
        monotonic_counter.bayou.clickhouse.rows.written = rows_written as u64,
        monotonic_counter.bayou.clickhouse.rows.buffered = rows_buffered as u64,
        monotonic_counter.bayou.clickhouse.write.groups_attempted = groups_attempted as u64,
        monotonic_counter.bayou.clickhouse.write.groups_committed = groups_committed as u64,
        monotonic_counter.bayou.clickhouse.write.groups_buffered = groups_buffered as u64,
        monotonic_counter.bayou.clickhouse.write.groups_failed = groups_failed as u64,
        histogram.bayou.clickhouse.write.rows_per_request = rows_attempted as u64,
        histogram.bayou.clickhouse.write.largest_group_rows = largest_group_rows as u64,
        histogram.bayou.clickhouse.write.encoded_bytes_per_request = encoded_bytes as u64,
        histogram.bayou.clickhouse.write.largest_group_bytes = largest_group_bytes as u64,
        histogram.bayou.clickhouse.write.partition_fanout = partitions.len() as u64,
        histogram.bayou.clickhouse.write.duration_ms = elapsed.as_secs_f64() * 1_000.0,
        async_insert_mode,
        "clickhouse write finished",
    );

    record_group_failures(
        outcome
            .failed()
            .filter_map(|group| group.outcome.as_ref().err()),
    );
}

/// Emit one counter event per stable failure class, never per write group.
fn record_group_failures<'a>(errors: impl Iterator<Item = &'a WriteError>) {
    let mut classes: Vec<((&'static str, &'static str), u64)> = Vec::new();
    for error in errors {
        let key = (
            error.kind(),
            if error.is_retryable() {
                "retryable"
            } else {
                "permanent"
            },
        );
        if let Some((_, count)) = classes.iter_mut().find(|(class, _)| *class == key) {
            *count += 1;
        } else {
            classes.push((key, 1));
        }
    }

    for ((error_kind, retryability), count) in classes {
        tracing::event!(
            target: "bayou::metrics",
            tracing::Level::INFO,
            monotonic_counter.bayou.clickhouse.write.group_failures = count,
            error_kind,
            retryability,
            "clickhouse write groups failed",
        );
    }
}

/// Count rejections per reason code.
///
/// A linear scan over a `Vec` rather than a map: the set of codes is fixed by
/// the source and tiny — one in Phase 1, a handful ever — so a hash map would
/// cost more than it saves and allocate for a set that usually has one element.
/// Only reached when telemetry is enabled and something was rejected.
fn by_code(rejected: &[RejectedEvent]) -> Vec<(&'static str, u64)> {
    let mut counts: Vec<(&'static str, u64)> = Vec::new();
    for event in rejected {
        if let Some((_, count)) = counts.iter_mut().find(|(code, _)| *code == event.code) {
            *count += 1;
        } else {
            counts.push((event.code, 1));
        }
    }
    counts
}

/// A subscriber that captures metric events, so assertions are about the
/// values that actually reach a collector rather than about the engine's own
/// bookkeeping.
///
/// # Why this is not inside `mod tests`
///
/// [`crate::app`] has to assert that a request refused before this module's
/// call sites are reached — an oversized body — still lands on
/// [`record_request_rejected`] with the right code, and that a request the
/// handler refuses is not then counted a second time. That assertion needs
/// exactly this recorder and exactly these pinned instrument names. Copying
/// them into `app`'s test module would be two statements of the same fact,
/// free to drift, with a rename passing in one file and failing in the other.
#[cfg(test)]
pub(crate) mod capture {
    use std::collections::BTreeMap;
    use std::sync::{Arc, Mutex};

    use tracing::field::{Field, Visit};
    use tracing_subscriber::EnvFilter;
    use tracing_subscriber::layer::{Context, Layer, SubscriberExt as _};

    use super::METRICS_TARGET;

    // The instrument names, exactly as the macros write them onto the wire.
    // Pinned here in one place: `tracing-opentelemetry`'s MetricsLayer keys off
    // the prefix, so a field that loses it silently stops being a metric and
    // becomes an ordinary log field — present in logs, absent from the
    // collector, and impossible to notice from inside the engine.
    pub(crate) const RECEIVED: &str = "monotonic_counter.bayou.ingest.events.received";
    pub(crate) const ACCEPTED: &str = "monotonic_counter.bayou.ingest.events.accepted";
    pub(crate) const REJECTED: &str = "monotonic_counter.bayou.ingest.events.rejected";
    pub(crate) const REQUESTS_REJECTED: &str = "monotonic_counter.bayou.ingest.requests.rejected";
    pub(crate) const ROWS_WRITTEN: &str = "monotonic_counter.bayou.clickhouse.rows.written";
    pub(crate) const ROWS_BUFFERED: &str = "monotonic_counter.bayou.clickhouse.rows.buffered";
    pub(crate) const WRITE_DURATION: &str = "histogram.bayou.clickhouse.write.duration_ms";
    pub(crate) const WRITE_GROUPS_ATTEMPTED: &str =
        "monotonic_counter.bayou.clickhouse.write.groups_attempted";
    pub(crate) const WRITE_GROUPS_COMMITTED: &str =
        "monotonic_counter.bayou.clickhouse.write.groups_committed";
    pub(crate) const WRITE_GROUPS_BUFFERED: &str =
        "monotonic_counter.bayou.clickhouse.write.groups_buffered";
    pub(crate) const WRITE_GROUPS_FAILED: &str =
        "monotonic_counter.bayou.clickhouse.write.groups_failed";
    pub(crate) const WRITE_ROWS_PER_REQUEST: &str =
        "histogram.bayou.clickhouse.write.rows_per_request";
    pub(crate) const WRITE_LARGEST_GROUP_ROWS: &str =
        "histogram.bayou.clickhouse.write.largest_group_rows";
    pub(crate) const WRITE_ENCODED_BYTES_PER_REQUEST: &str =
        "histogram.bayou.clickhouse.write.encoded_bytes_per_request";
    pub(crate) const WRITE_LARGEST_GROUP_BYTES: &str =
        "histogram.bayou.clickhouse.write.largest_group_bytes";
    pub(crate) const WRITE_GROUP_FAILURES: &str =
        "monotonic_counter.bayou.clickhouse.write.group_failures";
    pub(crate) const WRITE_PARTITION_FANOUT: &str =
        "histogram.bayou.clickhouse.write.partition_fanout";
    pub(crate) const DEFINITIONS_EVALUATED: &str = "monotonic_counter.bayou.definitions.evaluated";
    pub(crate) const FILTERS_PASSED: &str = "monotonic_counter.bayou.filters.passed";
    pub(crate) const FILTERS_SKIPPED: &str = "monotonic_counter.bayou.filters.skipped";
    pub(crate) const FILTERS_FAILED: &str = "monotonic_counter.bayou.filters.failed";
    pub(crate) const ARRAY_ITEMS: &str = "monotonic_counter.bayou.extraction.array_items";
    pub(crate) const ROWS_EMITTED: &str = "monotonic_counter.bayou.extraction.rows_emitted";
    pub(crate) const EMPTY_ARRAYS: &str = "monotonic_counter.bayou.extraction.empty_arrays";
    pub(crate) const EXTRACTION_FAILURES: &str = "monotonic_counter.bayou.extraction.failures";
    pub(crate) const INDEX_AGE: &str = "histogram.bayou.index.age_seconds";
    pub(crate) const SAMPLES_WRITTEN: &str = "monotonic_counter.bayou.samples.written";
    pub(crate) const SAMPLE_WRITE_FAILURES: &str = "monotonic_counter.bayou.samples.write_failures";
    pub(crate) const SAMPLE_QUOTA_SKIPS: &str = "monotonic_counter.bayou.samples.quota_skips";
    pub(crate) const SAMPLE_KEY_CARDINALITY_SKIPS: &str =
        "monotonic_counter.bayou.samples.key_cardinality_skips";
    pub(crate) const SAMPLE_OVERSIZE_SKIPS: &str = "monotonic_counter.bayou.samples.oversize_skips";
    pub(crate) const UNMATCHED_EVENTS: &str = "monotonic_counter.bayou.ingest.events.unmatched";

    pub(crate) const ALL_INSTRUMENTS: [&str; 32] = [
        RECEIVED,
        ACCEPTED,
        REJECTED,
        REQUESTS_REJECTED,
        ROWS_WRITTEN,
        ROWS_BUFFERED,
        WRITE_DURATION,
        WRITE_GROUPS_ATTEMPTED,
        WRITE_GROUPS_COMMITTED,
        WRITE_GROUPS_BUFFERED,
        WRITE_GROUPS_FAILED,
        WRITE_ROWS_PER_REQUEST,
        WRITE_LARGEST_GROUP_ROWS,
        WRITE_ENCODED_BYTES_PER_REQUEST,
        WRITE_LARGEST_GROUP_BYTES,
        WRITE_GROUP_FAILURES,
        WRITE_PARTITION_FANOUT,
        DEFINITIONS_EVALUATED,
        FILTERS_PASSED,
        FILTERS_SKIPPED,
        FILTERS_FAILED,
        ARRAY_ITEMS,
        ROWS_EMITTED,
        EMPTY_ARRAYS,
        EXTRACTION_FAILURES,
        INDEX_AGE,
        SAMPLES_WRITTEN,
        SAMPLE_WRITE_FAILURES,
        SAMPLE_QUOTA_SKIPS,
        SAMPLE_KEY_CARDINALITY_SKIPS,
        SAMPLE_OVERSIZE_SKIPS,
        UNMATCHED_EVENTS,
    ];

    #[derive(Debug, Clone, PartialEq)]
    pub(crate) enum FieldValue {
        U64(u64),
        F64(f64),
        Str(String),
    }

    impl FieldValue {
        pub(crate) fn as_u64(&self) -> Option<u64> {
            match self {
                Self::U64(v) => Some(*v),
                _ => None,
            }
        }

        pub(crate) fn as_f64(&self) -> Option<f64> {
            match self {
                Self::F64(v) => Some(*v),
                _ => None,
            }
        }

        pub(crate) fn as_str(&self) -> Option<&str> {
            match self {
                Self::Str(v) => Some(v),
                _ => None,
            }
        }
    }

    #[derive(Debug, Default)]
    struct Captured {
        fields: BTreeMap<String, FieldValue>,
    }

    impl Visit for Captured {
        fn record_u64(&mut self, field: &Field, value: u64) {
            self.fields
                .insert(field.name().to_owned(), FieldValue::U64(value));
        }

        fn record_i64(&mut self, field: &Field, value: i64) {
            self.fields.insert(
                field.name().to_owned(),
                FieldValue::U64(u64::try_from(value).unwrap_or_default()),
            );
        }

        fn record_f64(&mut self, field: &Field, value: f64) {
            self.fields
                .insert(field.name().to_owned(), FieldValue::F64(value));
        }

        fn record_str(&mut self, field: &Field, value: &str) {
            self.fields
                .insert(field.name().to_owned(), FieldValue::Str(value.to_owned()));
        }

        fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
            self.fields.insert(
                field.name().to_owned(),
                FieldValue::Str(format!("{value:?}")),
            );
        }
    }

    /// One captured event: the target it was emitted on, and every field on it.
    type CapturedEvent = (String, BTreeMap<String, FieldValue>);

    #[derive(Debug, Default, Clone)]
    pub(crate) struct Recorder(pub(crate) Arc<Mutex<Vec<CapturedEvent>>>);

    impl Recorder {
        /// Every field of every captured event on the metrics target.
        pub(crate) fn events(&self) -> Vec<BTreeMap<String, FieldValue>> {
            self.0
                .lock()
                .unwrap()
                .iter()
                .filter(|(target, _)| target == METRICS_TARGET)
                .map(|(_, fields)| fields.clone())
                .collect()
        }

        /// The single value recorded for `name` across every captured event.
        ///
        /// Panics if the field appears more than once, which would mean a
        /// counter was double-counted across two events.
        pub(crate) fn value(&self, name: &str) -> Option<FieldValue> {
            let mut found: Vec<FieldValue> = self
                .events()
                .into_iter()
                .filter_map(|fields| fields.get(name).cloned())
                .collect();
            assert!(
                found.len() <= 1,
                "{name} was recorded {} times",
                found.len()
            );
            found.pop()
        }

        pub(crate) fn u64(&self, name: &str) -> Option<u64> {
            self.value(name).and_then(|v| v.as_u64())
        }

        /// The value of a counter carrying a `code` attribute, for that code.
        pub(crate) fn by_code(&self, name: &str, code: &str) -> Option<u64> {
            self.by_attribute(name, "code", code)
        }

        /// The value of a counter carrying a `reason` attribute, for that reason.
        pub(crate) fn by_reason(&self, name: &str, reason: &str) -> Option<u64> {
            self.by_attribute(name, "reason", reason)
        }

        fn by_attribute(&self, name: &str, attribute: &str, expected: &str) -> Option<u64> {
            self.events()
                .into_iter()
                .find(|fields| {
                    fields.contains_key(name)
                        && fields.get(attribute).and_then(FieldValue::as_str) == Some(expected)
                })
                .and_then(|fields| fields.get(name).and_then(FieldValue::as_u64))
        }
    }

    impl<S: tracing::Subscriber> Layer<S> for Recorder {
        fn on_event(&self, event: &tracing::Event<'_>, _ctx: Context<'_, S>) {
            let mut captured = Captured::default();
            event.record(&mut captured);
            self.0
                .lock()
                .unwrap()
                .push((event.metadata().target().to_owned(), captured.fields));
        }
    }

    /// Run `body` with metrics enabled, and return everything it emitted.
    pub(crate) fn capture<T>(body: impl FnOnce() -> T) -> (Recorder, T) {
        capture_with(EnvFilter::new("bayou::metrics=info"), body)
    }

    /// Run `body` under an explicit filter, and return everything it emitted.
    ///
    /// The closure's own value comes back beside the recorder because
    /// [`crate::app`]'s tests need both the response a request produced and the
    /// metrics it emitted, and the subscriber is only installed for the
    /// duration of the closure.
    pub(crate) fn capture_with<T>(filter: EnvFilter, body: impl FnOnce() -> T) -> (Recorder, T) {
        let recorder = Recorder::default();
        let subscriber = tracing_subscriber::registry()
            .with(recorder.clone())
            .with(filter);
        // Thread-scoped rather than global, so every test installs its own.
        let value = tracing::subscriber::with_default(subscriber, body);
        (recorder, value)
    }
}

#[cfg(test)]
mod tests {
    use tracing_subscriber::EnvFilter;

    use super::capture::{
        ACCEPTED, ALL_INSTRUMENTS, ARRAY_ITEMS, DEFINITIONS_EVALUATED, EMPTY_ARRAYS,
        EXTRACTION_FAILURES, FILTERS_FAILED, FILTERS_PASSED, FILTERS_SKIPPED, FieldValue,
        INDEX_AGE, RECEIVED, REJECTED, REQUESTS_REJECTED, ROWS_BUFFERED, ROWS_EMITTED,
        ROWS_WRITTEN, Recorder, SAMPLE_KEY_CARDINALITY_SKIPS, SAMPLE_OVERSIZE_SKIPS,
        SAMPLE_QUOTA_SKIPS, SAMPLE_WRITE_FAILURES, SAMPLES_WRITTEN, UNMATCHED_EVENTS,
        WRITE_DURATION, WRITE_ENCODED_BYTES_PER_REQUEST, WRITE_GROUP_FAILURES,
        WRITE_GROUPS_ATTEMPTED, WRITE_GROUPS_BUFFERED, WRITE_GROUPS_COMMITTED, WRITE_GROUPS_FAILED,
        WRITE_LARGEST_GROUP_BYTES, WRITE_LARGEST_GROUP_ROWS, WRITE_PARTITION_FANOUT,
        WRITE_ROWS_PER_REQUEST,
    };
    use super::*;
    use crate::batch::{Batch, EVENT_MUST_BE_OBJECT};
    use bayou_clickhouse::{GroupId, GroupResult, Partition};

    /// The metrics a closure emitted, discarding whatever it returned.
    fn capture(body: impl FnOnce()) -> Recorder {
        super::capture::capture(body).0
    }

    /// The same, under an explicit filter.
    fn capture_with(filter: EnvFilter, body: impl FnOnce()) -> Recorder {
        super::capture::capture_with(filter, body).0
    }

    fn batch(body: &str) -> Batch<'_> {
        Batch::parse(body.as_bytes()).unwrap()
    }

    fn definition_stats() -> DefinitionStats {
        DefinitionStats {
            metric_id: crate::rule::METRIC_ID,
            definition_id: uuid::Uuid::from_u128(1),
            evaluated: 7,
            filter_passed: 3,
            filter_skipped: 2,
            filter_failed: 1,
            source_missed: 1,
            value_misses: 1,
            array_items: 4,
            array_items_missed: 1,
            array_items_failed: 1,
            rows_emitted: 2,
            empty_arrays: 1,
            extraction_failures: std::collections::BTreeMap::from([("value_not_numeric", 1)]),
        }
    }

    #[test]
    fn definition_filter_and_extraction_metrics_keep_definition_and_reason_dimensions() {
        let recorded = capture(|| record_definitions(&[definition_stats()]));
        assert_eq!(recorded.u64(DEFINITIONS_EVALUATED), Some(7));
        assert_eq!(recorded.u64(FILTERS_PASSED), Some(3));
        assert_eq!(recorded.u64(FILTERS_SKIPPED), Some(2));
        assert_eq!(recorded.u64(FILTERS_FAILED), Some(1));
        assert_eq!(recorded.u64(ARRAY_ITEMS), Some(4));
        assert_eq!(recorded.u64(ROWS_EMITTED), Some(2));
        assert_eq!(recorded.u64(EMPTY_ARRAYS), Some(1));
        assert_eq!(
            recorded.by_reason(EXTRACTION_FAILURES, "value_missing"),
            Some(1)
        );
        let failures: u64 = recorded
            .events()
            .iter()
            .filter_map(|fields| fields.get(EXTRACTION_FAILURES).and_then(FieldValue::as_u64))
            .sum();
        assert_eq!(failures, 3);
        assert!(
            recorded
                .events()
                .iter()
                .filter(|fields| fields.contains_key(EXTRACTION_FAILURES))
                .all(
                    |fields| fields.get("definition_id").and_then(FieldValue::as_str)
                        == Some("00000000-0000-0000-0000-000000000001")
                )
        );
    }

    // -----------------------------------------------------------------------
    // The counters move correctly for a known input
    // -----------------------------------------------------------------------

    #[test]
    fn a_batch_with_one_invalid_element_counts_received_accepted_and_rejected() {
        // The brief's worked example: N events in, one of them invalid.
        let parsed = batch(r#"[{"value":1},{"value":2},7,{"value":4},{"value":5}]"#);
        let recorded = capture(|| record_batch(parsed.accepted(), parsed.rejected()));

        assert_eq!(recorded.u64(RECEIVED), Some(5));
        assert_eq!(recorded.u64(ACCEPTED), Some(4));
        assert_eq!(recorded.by_code(REJECTED, EVENT_MUST_BE_OBJECT), Some(1));
    }

    #[test]
    fn received_always_equals_accepted_plus_rejected() {
        // The property that makes the three counters usable together: derived
        // from one source, so no input can make them disagree.
        for body in [
            "[]",
            r#"{"value":1}"#,
            "[1,2,3]",
            r#"[{"a":1},"x",{"b":2},null,[],{"c":3}]"#,
        ] {
            let parsed = batch(body);
            let recorded = capture(|| record_batch(parsed.accepted(), parsed.rejected()));

            let received = recorded.u64(RECEIVED).unwrap();
            let accepted = recorded.u64(ACCEPTED).unwrap();
            let rejected: u64 = recorded
                .events()
                .iter()
                .filter_map(|f| f.get(REJECTED).and_then(FieldValue::as_u64))
                .sum();

            assert_eq!(received, accepted + rejected, "body {body}");
            assert_eq!(accepted, parsed.accepted() as u64, "body {body}");
            assert_eq!(rejected, parsed.rejected().len() as u64, "body {body}");
        }
    }

    #[test]
    fn a_clean_batch_emits_no_rejection_counter_at_all() {
        // Not a zero. An absent series and a series pinned at zero read
        // differently on a dashboard, and only one of them is true here.
        let parsed = batch(r#"[{"value":1},{"value":2}]"#);
        let recorded = capture(|| record_batch(parsed.accepted(), parsed.rejected()));

        assert_eq!(recorded.u64(RECEIVED), Some(2));
        assert!(recorded.value(REJECTED).is_none());
    }

    #[test]
    fn rejections_are_grouped_per_code_rather_than_summed_into_one_number() {
        // Phase 1 has one element-level code, so this asserts the grouping over
        // a synthetic second code — the behaviour Phase 2 depends on, verified
        // before Phase 2 relies on it.
        let rejected = [
            RejectedEvent {
                index: 0,
                code: EVENT_MUST_BE_OBJECT,
            },
            RejectedEvent {
                index: 1,
                code: "numeric_out_of_range",
            },
            RejectedEvent {
                index: 2,
                code: EVENT_MUST_BE_OBJECT,
            },
        ];
        let recorded = capture(|| record_batch(7, &rejected));

        assert_eq!(recorded.by_code(REJECTED, EVENT_MUST_BE_OBJECT), Some(2));
        assert_eq!(recorded.by_code(REJECTED, "numeric_out_of_range"), Some(1));
        assert_eq!(recorded.u64(RECEIVED), Some(10));
    }

    #[test]
    fn every_rejection_is_counted_exactly_once_across_codes() {
        let rejected: Vec<RejectedEvent> = (0..50)
            .map(|index| RejectedEvent {
                index,
                code: if index % 3 == 0 {
                    "code_a"
                } else {
                    EVENT_MUST_BE_OBJECT
                },
            })
            .collect();
        let recorded = capture(|| record_batch(0, &rejected));

        let total: u64 = recorded
            .events()
            .iter()
            .filter_map(|f| f.get(REJECTED).and_then(FieldValue::as_u64))
            .sum();
        assert_eq!(total, 50);
        assert_eq!(recorded.by_code(REJECTED, "code_a"), Some(17));
    }

    // -----------------------------------------------------------------------
    // Whole-request rejection
    // -----------------------------------------------------------------------

    #[test]
    fn a_whole_request_rejection_counts_a_request_and_no_events() {
        // A body that did not parse has no knowable event count. Inventing one
        // would put a fabricated number into `events.received`.
        let recorded = capture(|| record_request_rejected("body_not_json"));

        assert_eq!(
            recorded.by_code(REQUESTS_REJECTED, "body_not_json"),
            Some(1)
        );
        assert!(recorded.value(RECEIVED).is_none());
        assert!(recorded.value(REJECTED).is_none());
    }

    #[test]
    fn request_rejections_and_event_rejections_are_separate_series() {
        // Different units — requests against events. One counter for both would
        // produce a number that means nothing.
        let rejected = [RejectedEvent {
            index: 0,
            code: EVENT_MUST_BE_OBJECT,
        }];
        let recorded = capture(|| {
            record_batch(1, &rejected);
            record_request_rejected("batch_too_large");
        });

        assert_eq!(
            recorded.by_code(REQUESTS_REJECTED, "batch_too_large"),
            Some(1)
        );
        assert_eq!(recorded.by_code(REJECTED, EVENT_MUST_BE_OBJECT), Some(1));
    }

    // -----------------------------------------------------------------------
    // The write
    // -----------------------------------------------------------------------

    fn group(
        index: usize,
        bucket_ts: i64,
        rows: &[usize],
        bytes: usize,
        outcome: Result<(), WriteError>,
    ) -> GroupResult {
        GroupResult {
            id: GroupId::from_index(index),
            partition: Partition::of(bucket_ts).unwrap(),
            row_indices: rows.to_vec(),
            encoded_bytes: bytes,
            mode: AsyncInsertMode::WaitForFlush,
            outcome,
        }
    }

    fn assert_write_values(recorded: &Recorder, expected: [u64; 9]) {
        for (instrument, value) in [
            (ROWS_WRITTEN, expected[0]),
            (WRITE_GROUPS_ATTEMPTED, expected[1]),
            (WRITE_GROUPS_COMMITTED, expected[2]),
            (WRITE_GROUPS_FAILED, expected[3]),
            (WRITE_ROWS_PER_REQUEST, expected[4]),
            (WRITE_LARGEST_GROUP_ROWS, expected[5]),
            (WRITE_ENCODED_BYTES_PER_REQUEST, expected[6]),
            (WRITE_LARGEST_GROUP_BYTES, expected[7]),
            (WRITE_PARTITION_FANOUT, expected[8]),
        ] {
            assert_eq!(recorded.u64(instrument), Some(value), "{instrument}");
        }
    }

    #[test]
    fn write_values_cover_success_partial_and_total_failure() {
        let failure = || WriteError::Timeout { timeout_ms: 100 };
        let success = WriteOutcome {
            groups: vec![
                group(0, 1_767_225_600, &[0, 1], 30, Ok(())),
                group(1, 1_769_904_000, &[2], 40, Ok(())),
            ],
            rejected: Vec::new(),
        };
        assert_write_values(
            &capture(|| {
                record_write(
                    &success,
                    Duration::from_millis(12),
                    AsyncInsertMode::WaitForFlush,
                )
            }),
            [3, 2, 2, 0, 3, 2, 70, 40, 2],
        );

        let partial = WriteOutcome {
            groups: vec![
                group(0, 1_767_225_600, &[0, 1], 30, Ok(())),
                group(1, 1_769_904_000, &[2], 40, Err(failure())),
            ],
            rejected: Vec::new(),
        };
        let recorded = capture(|| {
            record_write(
                &partial,
                Duration::from_millis(12),
                AsyncInsertMode::WaitForFlush,
            )
        });
        assert_write_values(&recorded, [2, 2, 1, 1, 3, 2, 70, 40, 2]);
        assert_eq!(recorded.u64(WRITE_GROUP_FAILURES), Some(1));

        let failed = WriteOutcome {
            groups: vec![group(0, 1_767_225_600, &[0, 1], 55, Err(failure()))],
            rejected: Vec::new(),
        };
        let recorded = capture(|| {
            record_write(
                &failed,
                Duration::from_millis(12),
                AsyncInsertMode::WaitForFlush,
            )
        });
        assert_write_values(&recorded, [0, 1, 0, 1, 2, 2, 55, 55, 1]);
        assert_eq!(recorded.u64(WRITE_GROUP_FAILURES), Some(1));
    }

    #[test]
    fn buffered_acknowledgements_have_distinct_counters_and_mode() {
        let mut buffered = group(0, 1_767_225_600, &[0, 1], 30, Ok(()));
        buffered.mode = AsyncInsertMode::ReturnAfterBuffer;
        let outcome = WriteOutcome {
            groups: vec![buffered],
            rejected: Vec::new(),
        };
        let recorded = capture(|| {
            record_write(
                &outcome,
                Duration::from_millis(12),
                AsyncInsertMode::ReturnAfterBuffer,
            )
        });
        assert_eq!(recorded.u64(ROWS_WRITTEN), Some(0));
        assert_eq!(recorded.u64(ROWS_BUFFERED), Some(2));
        assert_eq!(recorded.u64(WRITE_GROUPS_COMMITTED), Some(0));
        assert_eq!(recorded.u64(WRITE_GROUPS_BUFFERED), Some(1));
        assert_eq!(recorded.u64(WRITE_GROUPS_FAILED), Some(0));
        let event = recorded
            .events()
            .into_iter()
            .find(|fields| fields.contains_key(ROWS_BUFFERED))
            .unwrap();
        assert_eq!(
            event["async_insert_mode"].as_str(),
            Some("return_after_buffer")
        );
    }

    #[test]
    fn a_write_with_no_groups_reports_no_rows_written() {
        let outcome = WriteOutcome {
            groups: Vec::new(),
            rejected: Vec::new(),
        };
        let recorded = capture(|| {
            record_write(
                &outcome,
                Duration::from_millis(12),
                AsyncInsertMode::WaitForFlush,
            )
        });
        assert_eq!(recorded.u64(ROWS_WRITTEN), Some(0));
    }

    #[test]
    fn write_latency_is_recorded_in_milliseconds() {
        let outcome = WriteOutcome {
            groups: Vec::new(),
            rejected: Vec::new(),
        };
        let recorded = capture(|| {
            record_write(
                &outcome,
                Duration::from_micros(1_500),
                AsyncInsertMode::WaitForFlush,
            )
        });

        let ms = recorded
            .value(WRITE_DURATION)
            .and_then(|v| v.as_f64())
            .expect("the histogram field is recorded");
        assert!((ms - 1.5).abs() < 1e-9, "recorded {ms} ms for 1500 µs");
    }

    #[test]
    fn write_failures_are_grouped_by_kind_and_retryability() {
        let errors = [
            WriteError::Transport {
                url: "http://clickhouse".to_owned(),
                message: "reset".to_owned(),
            },
            WriteError::Transport {
                url: "http://clickhouse".to_owned(),
                message: "refused".to_owned(),
            },
            WriteError::Timeout { timeout_ms: 100 },
            WriteError::Server {
                status: 400,
                code: Some(60),
                message: "unknown table".to_owned(),
            },
        ];
        let recorded = capture(|| record_group_failures(errors.iter()));
        let classes: std::collections::BTreeMap<_, _> = recorded
            .events()
            .into_iter()
            .filter(|fields| fields.contains_key(WRITE_GROUP_FAILURES))
            .map(|fields| {
                let kind = fields["error_kind"].as_str().unwrap().to_owned();
                let retryability = fields["retryability"].as_str().unwrap().to_owned();
                let count = fields[WRITE_GROUP_FAILURES].as_u64().unwrap();
                ((kind, retryability), count)
            })
            .collect();
        assert_eq!(classes.len(), 3, "one event per bounded failure class");
        assert_eq!(
            classes.get(&("transport".into(), "retryable".into())),
            Some(&2)
        );
        assert_eq!(
            classes.get(&("timeout".into(), "retryable".into())),
            Some(&1)
        );
        assert_eq!(
            classes.get(&("server".into(), "permanent".into())),
            Some(&1)
        );
    }

    // -----------------------------------------------------------------------
    // Off by default, and inert when off
    // -----------------------------------------------------------------------

    #[test]
    fn nothing_is_recorded_under_the_shipped_default_filter() {
        // The claim that matters: a developer who runs the engine with no
        // RUST_LOG set gets no metric events and pays for no metric work. This
        // asserts it against the exact filter `main.rs` installs, so changing
        // that constant to something that leaks metrics fails here.
        let rejected = [RejectedEvent {
            index: 0,
            code: EVENT_MUST_BE_OBJECT,
        }];
        let outcome = WriteOutcome {
            groups: Vec::new(),
            rejected: Vec::new(),
        };
        let recorded = capture_with(EnvFilter::new(DEFAULT_LOG_FILTER), || {
            assert!(
                !enabled(),
                "the guard must report disabled under the default filter"
            );
            record_batch(1, &rejected);
            record_request_rejected("body_not_json");
            record_write(
                &outcome,
                Duration::from_millis(5),
                AsyncInsertMode::WaitForFlush,
            );
            record_definitions(&[definition_stats()]);
            record_index_age(Duration::from_secs(5));
            record_samples_written(2);
            record_sample_write_failure(3);
            record_sample_quota_skip();
            record_sample_key_cardinality_skip();
            record_sample_oversize_skip();
            record_unmatched_events(4);
        });

        assert!(
            recorded.events().is_empty(),
            "the default filter emitted {:?}",
            recorded.events()
        );
    }

    #[test]
    fn the_default_filter_still_passes_the_engines_own_info_logs() {
        // Silencing metrics must not silence the warnings a failed write
        // depends on. `bayou::metrics=off` is a target directive, not a global
        // level, and this is what proves it.
        let recorded = capture_with(EnvFilter::new(DEFAULT_LOG_FILTER), || {
            tracing::info!(target: "bayou_engine::app", "write group did not commit");
        });

        assert_eq!(
            recorded.0.lock().unwrap().len(),
            1,
            "the engine's own logs must survive the metrics-off default"
        );
    }

    #[test]
    fn the_guard_reports_enabled_only_when_a_subscriber_wants_the_target() {
        assert!(
            capture_with(EnvFilter::new("bayou::metrics=info"), || {
                assert!(enabled());
            })
            .events()
            .is_empty()
        );

        capture_with(EnvFilter::new("info"), || {
            // `info` alone does not name the metrics target, and EnvFilter's
            // bare-level directive applies to everything — so this one is on.
            assert!(enabled());
        });

        capture_with(EnvFilter::new("off"), || {
            assert!(!enabled());
        });
    }

    // -----------------------------------------------------------------------
    // Names are an interface
    // -----------------------------------------------------------------------

    #[test]
    fn every_instrument_carries_the_prefix_that_makes_it_an_otel_instrument() {
        // `tracing-opentelemetry`'s MetricsLayer keys off these prefixes. A
        // field that loses its prefix silently stops being a metric and becomes
        // an ordinary log field — visible in logs, absent from the collector.
        let rejected = [RejectedEvent {
            index: 0,
            code: EVENT_MUST_BE_OBJECT,
        }];
        let outcome = WriteOutcome {
            groups: Vec::new(),
            rejected: Vec::new(),
        };
        let recorded = capture(|| {
            record_batch(1, &rejected);
            record_request_rejected("body_not_json");
            record_write(
                &outcome,
                Duration::from_millis(1),
                AsyncInsertMode::WaitForFlush,
            );
            record_definitions(&[definition_stats()]);
            record_index_age(Duration::from_secs(5));
            record_samples_written(2);
            record_sample_write_failure(3);
            record_sample_quota_skip();
            record_sample_key_cardinality_skip();
            record_sample_oversize_skip();
            record_unmatched_events(4);
            record_group_failures([WriteError::Timeout { timeout_ms: 1 }].iter());
        });

        // `tracing` delivers field names whole, so these are the exact strings
        // a MetricsLayer would see.
        let names: Vec<String> = recorded
            .0
            .lock()
            .unwrap()
            .iter()
            .flat_map(|(_, fields)| fields.keys().cloned())
            .collect();

        for expected in ALL_INSTRUMENTS {
            assert!(
                names.iter().any(|n| n == expected),
                "{expected} is not emitted; recorded {names:?}"
            );
        }
    }

    #[test]
    fn phase_five_emits_exactly_the_instruments_it_can_honestly_report() {
        // The Phase 5 scope fence: index age, candidate definition outcomes,
        // extraction outcomes, and sampling outcomes are all real subjects.
        let rejected = [RejectedEvent {
            index: 0,
            code: EVENT_MUST_BE_OBJECT,
        }];
        let outcome = WriteOutcome {
            groups: Vec::new(),
            rejected: Vec::new(),
        };
        let recorded = capture(|| {
            record_batch(1, &rejected);
            record_request_rejected("body_not_json");
            record_write(
                &outcome,
                Duration::from_millis(1),
                AsyncInsertMode::WaitForFlush,
            );
            record_definitions(&[definition_stats()]);
            record_index_age(Duration::from_secs(5));
            record_samples_written(2);
            record_sample_write_failure(3);
            record_sample_quota_skip();
            record_sample_key_cardinality_skip();
            record_sample_oversize_skip();
            record_unmatched_events(4);
            record_group_failures([WriteError::Timeout { timeout_ms: 1 }].iter());
        });

        let instruments: std::collections::BTreeSet<String> = recorded
            .0
            .lock()
            .unwrap()
            .iter()
            .flat_map(|(_, fields)| fields.keys().cloned())
            .filter(|name| {
                name.starts_with("monotonic_counter.")
                    || name.starts_with("counter.")
                    || name.starts_with("histogram.")
            })
            .collect();

        let expected: std::collections::BTreeSet<String> =
            ALL_INSTRUMENTS.iter().map(|s| (*s).to_owned()).collect();
        assert_eq!(instruments, expected);
        assert!(instruments.contains(INDEX_AGE));
        assert!(instruments.iter().any(|name| name.contains("definitions")));
        assert!(instruments.iter().any(|name| name.contains("filter")));
        assert!(instruments.iter().any(|name| name.contains("extraction")));
        assert!(instruments.iter().any(|name| name.contains("samples")));
        assert!(instruments.contains(UNMATCHED_EVENTS));
        assert_eq!(recorded.u64(SAMPLES_WRITTEN), Some(2));
        assert_eq!(recorded.u64(SAMPLE_WRITE_FAILURES), Some(3));
        assert_eq!(recorded.u64(SAMPLE_QUOTA_SKIPS), Some(1));
        assert_eq!(recorded.u64(SAMPLE_KEY_CARDINALITY_SKIPS), Some(1));
        assert_eq!(recorded.u64(SAMPLE_OVERSIZE_SKIPS), Some(1));
        assert_eq!(recorded.u64(UNMATCHED_EVENTS), Some(4));
    }

    #[test]
    fn the_metrics_target_is_the_one_the_default_filter_silences() {
        // The two constants are only useful together; a rename of one without
        // the other silently turns metrics on for every deployment.
        assert!(
            DEFAULT_LOG_FILTER.contains(METRICS_TARGET),
            "{DEFAULT_LOG_FILTER} does not mention {METRICS_TARGET}"
        );
        assert!(DEFAULT_LOG_FILTER.contains("off"));
    }

    // -----------------------------------------------------------------------
    // Grouping
    // -----------------------------------------------------------------------

    #[test]
    fn by_code_counts_each_code_once_and_preserves_first_appearance_order() {
        let rejected = [
            RejectedEvent {
                index: 0,
                code: "b",
            },
            RejectedEvent {
                index: 1,
                code: "a",
            },
            RejectedEvent {
                index: 2,
                code: "b",
            },
            RejectedEvent {
                index: 3,
                code: "a",
            },
            RejectedEvent {
                index: 4,
                code: "b",
            },
        ];
        assert_eq!(by_code(&rejected), vec![("b", 3), ("a", 2)]);
        assert_eq!(by_code(&[]), vec![]);
    }
}
