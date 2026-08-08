//! Core domain logic for BayouDB: extraction from raw JSON events, time
//! bucketing, and the label hashing that identifies a series.
//!
//! This crate is the pure logic between "we have a parsed JSON event" and "we
//! have a row ready to write". No IO, no HTTP, no ClickHouse client — those
//! live in `bayou-engine` and `bayou-clickhouse`.
//!
//! Phase 1's scope is one hardcoded JSON path to one numeric value, with a
//! caller-supplied timestamp rounded to a fixed bucket. Phase 2 replaces the
//! path with real metric definitions evaluated by Zen; Phase 3 adds
//! descriptors and labels drawn from paths.
//!
//! Two encodings in this crate are frozen, and both are load-bearing in a way
//! ordinary code is not. Read their documentation before changing anything in
//! the module that owns them:
//!
//! * [`LabelSet::label_hash`] — identifies a series. A change forks every
//!   stored series with no error and no artifact to debug.
//! * [`sample_key`] — identifies an event in the sample catalog. A change
//!   forks the catalog, which self-heals within one TTL.

#![forbid(unsafe_code)]

pub mod bucket;
pub mod definition;
pub mod descriptor;
pub mod extract;
pub mod extraction_config;
pub mod index;
pub mod labels;
pub mod metric_id;
pub mod path;
pub mod row;
pub mod sample_key;

pub use bucket::{Granularity, bucket_start};
pub use definition::{
    CompiledDefinition, DefinitionCompileError, EvaluationFailure, EvaluationFailureCounts,
    EvaluationSummary, FilterOutcome, MAX_ARRAY_ITEMS_PER_DEFINITION_EVENT, RowSource, ValueType,
};
pub use descriptor::{
    CompiledDescriptor, DescriptorCompileError, DescriptorId, DescriptorResolver,
    DescriptorResolverError, DescriptorScalar, DescriptorScratch, DescriptorSelector,
    SelectorMatch,
};
pub use extract::{JsonKind, JsonPath, NumericExtraction, PathParseError, extract_numeric};
pub use extraction_config::{
    CompiledLabel, ExtractionScope, LabelCompileError, TimestampEncoding, TimestampFailurePolicy,
    TimestampSource,
};
pub use index::{
    CandidateDefinitions, CandidateScratch, DefinitionRegistration, DescriptorAssociation,
    KeyBinding, KeyBindingError, MAX_BINDING_COMBINATIONS, RuntimeIndex, RuntimeIndexBuildError,
};
pub use labels::LabelSet;
pub use metric_id::MetricId;
pub use path::{StaticPath, StaticPathParseError};
pub use row::{
    ExtractionFailure, MetricRow, MetricRowParts, MetricValue, MetricValueKind, extract_row,
};
pub use sample_key::{SampleKey, binding_key_hash, descriptor_sample_key, shape_sample_key};

/// Relative accuracy for every `quantilesDD` sketch BayouDB writes.
///
/// # Every writer must use this value. There is no second one.
///
/// The `num_quantiles` column is declared
/// `AggregateFunction(quantilesDD(0.01, 0.5), Float64)`, but ClickHouse does
/// **not** validate the relative accuracy of a state on insert. A state built
/// at a different accuracy is silently accepted, and when it merges with
/// correctly-built states the coarser state's bucket mapping governs the
/// result permanently — measured at roughly 20% error, with no error raised
/// anywhere and no way to tell from the data that it happened.
///
/// So the literal lives here once and is referenced, never retyped. Only the
/// first `quantilesDD` parameter is a property of the stored sketch; the
/// levels are chosen freely at read time by `quantilesDDMerge`.
pub const QUANTILE_RELATIVE_ACCURACY: f64 = 0.01;
