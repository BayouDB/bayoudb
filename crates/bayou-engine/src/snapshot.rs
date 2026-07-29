//! Wire snapshot validation and atomic runtime replacement.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use arc_swap::ArcSwap;
use bayou_core::{
    CompiledDefinition, CompiledDescriptor, CompiledLabel, DefinitionRegistration, DescriptorId,
    DescriptorResolver, DescriptorScalar, DescriptorSelector, Granularity, MetricId, RuntimeIndex,
    StaticPath, TimestampEncoding, TimestampFailurePolicy, TimestampSource, ValueType,
};
use serde::Deserialize;
use uuid::Uuid;

use crate::auth::IngestionApiKeyHash;

pub const SNAPSHOT_SCHEMA_VERSION: u32 = 2;
pub const LEGACY_SNAPSHOT_SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct SnapshotVersion(u64);

impl SnapshotVersion {
    pub const ZERO: Self = Self(0);

    #[must_use]
    pub const fn get(self) -> u64 {
        self.0
    }
}

impl std::fmt::Display for SnapshotVersion {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.fmt(f)
    }
}

#[derive(Debug)]
pub enum RuntimeSchedule {
    /// Temporary engine-first rollout compatibility for snapshot schema v1.
    Flat(Arc<[CompiledDefinition]>),
    Indexed {
        resolver: DescriptorResolver,
        index: RuntimeIndex,
    },
}

impl RuntimeSchedule {
    #[must_use]
    pub fn definition_count(&self) -> usize {
        match self {
            Self::Flat(definitions) => definitions.len(),
            Self::Indexed { index, .. } => index.definition_count(),
        }
    }
}

#[derive(Debug)]
pub struct RuntimeSnapshot {
    pub version: SnapshotVersion,
    pub schedule: Arc<RuntimeSchedule>,
    pub ingestion_api_keys: Arc<[IngestionApiKeyHash]>,
    pub sampling: Arc<SamplingConfiguration>,
    installed_at: Instant,
}

/// One scope's retention settings plus the key paths its samples are keyed on.
///
/// `key_paths` is `Arc<[StaticPath]>` and not a `Vec` because `plan_samples`
/// reads it once per matched sampling-enabled descriptor per event and never
/// mutates it; the snapshot owns the only copy and hands out shares.
///
/// Empty for a descriptor whose selectors are all match selectors, which is the
/// correct single-empty-tuple case rather than a missing key: such a descriptor
/// pinned every field it cares about, so every event matching it looks the same
/// in the dimensions it declared and one catalog entry is the honest answer.
/// Also empty for the unmatched scope, which keys on event *shape* instead and
/// has no declared paths at all.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SamplingScope {
    pub ttl_hours: u16,
    pub key_paths: Arc<[StaticPath]>,
}

#[derive(Debug, Default)]
pub struct SamplingConfiguration {
    pub descriptors: HashMap<DescriptorId, SamplingScope>,
    pub unmatched: Option<(Uuid, SamplingScope)>,
}

impl RuntimeSnapshot {
    #[must_use]
    pub fn empty() -> Self {
        Self {
            version: SnapshotVersion::ZERO,
            schedule: Arc::new(RuntimeSchedule::Flat(Arc::from([]))),
            ingestion_api_keys: Arc::from([]),
            sampling: Arc::new(SamplingConfiguration::default()),
            installed_at: Instant::now(),
        }
    }

    /// Legacy flat fixture constructor retained for schema-v1 rollout tests.
    #[must_use]
    pub fn new(version: u64, definitions: Vec<CompiledDefinition>) -> Self {
        Self::new_with_api_keys(version, definitions, Vec::new())
    }

    /// Legacy flat fixture constructor retained for schema-v1 rollout tests.
    #[must_use]
    pub fn new_with_api_keys(
        version: u64,
        definitions: Vec<CompiledDefinition>,
        ingestion_api_keys: Vec<IngestionApiKeyHash>,
    ) -> Self {
        Self::new_flat_with_sampling(
            version,
            definitions,
            ingestion_api_keys,
            SamplingConfiguration::default(),
        )
    }

    #[must_use]
    pub fn new_flat_with_sampling(
        version: u64,
        definitions: Vec<CompiledDefinition>,
        ingestion_api_keys: Vec<IngestionApiKeyHash>,
        sampling: SamplingConfiguration,
    ) -> Self {
        Self {
            version: SnapshotVersion(version),
            schedule: Arc::new(RuntimeSchedule::Flat(definitions.into())),
            ingestion_api_keys: ingestion_api_keys.into(),
            sampling: Arc::new(sampling),
            installed_at: Instant::now(),
        }
    }

    #[must_use]
    pub fn new_indexed(
        version: u64,
        resolver: DescriptorResolver,
        index: RuntimeIndex,
        ingestion_api_keys: Vec<IngestionApiKeyHash>,
    ) -> Self {
        Self::new_indexed_with_sampling(
            version,
            resolver,
            index,
            ingestion_api_keys,
            SamplingConfiguration::default(),
        )
    }

    #[must_use]
    pub fn new_indexed_with_sampling(
        version: u64,
        resolver: DescriptorResolver,
        index: RuntimeIndex,
        ingestion_api_keys: Vec<IngestionApiKeyHash>,
        sampling: SamplingConfiguration,
    ) -> Self {
        Self {
            version: SnapshotVersion(version),
            schedule: Arc::new(RuntimeSchedule::Indexed { resolver, index }),
            ingestion_api_keys: ingestion_api_keys.into(),
            sampling: Arc::new(sampling),
            installed_at: Instant::now(),
        }
    }

    #[must_use]
    pub fn index_age(&self) -> Duration {
        self.installed_at.elapsed()
    }
}

#[derive(Clone)]
pub struct SnapshotState {
    current: Arc<ArcSwap<RuntimeSnapshot>>,
    install_lock: Arc<std::sync::Mutex<()>>,
}

impl SnapshotState {
    #[must_use]
    pub fn empty() -> Self {
        Self {
            current: Arc::new(ArcSwap::from_pointee(RuntimeSnapshot::empty())),
            install_lock: Arc::new(std::sync::Mutex::new(())),
        }
    }

    #[must_use]
    pub fn load(&self) -> Arc<RuntimeSnapshot> {
        self.current.load_full()
    }

    pub fn swap(&self, next: RuntimeSnapshot) {
        let _ = self.install_if_newer(next);
    }

    pub fn install_if_newer(&self, mut next: RuntimeSnapshot) -> SnapshotInstallOutcome {
        let _guard = self
            .install_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let current = self.current.load_full();
        if next.version <= current.version {
            return SnapshotInstallOutcome::Retained {
                current: current.version,
            };
        }
        let installed = next.version;
        // Age is measured from successful installation, not build or poll time.
        next.installed_at = Instant::now();
        self.current.store(Arc::new(next));
        SnapshotInstallOutcome::Installed(installed)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SnapshotInstallOutcome {
    Installed(SnapshotVersion),
    Retained { current: SnapshotVersion },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WireSnapshot {
    schema_version: u32,
    snapshot_version: String,
    #[serde(default)]
    descriptors: Option<Vec<WireDescriptor>>,
    definitions: Vec<WireDefinition>,
    ingestion_api_keys: Vec<WireIngestionApiKey>,
    #[serde(default)]
    unmatched_sampling: Option<WireUnmatchedSampling>,
}

#[derive(Debug, Deserialize)]
struct WireIngestionApiKey {
    id: Uuid,
    sha256: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireDescriptor {
    descriptor_id: Uuid,
    selectors: Vec<WireDescriptorSelector>,
    #[serde(default)]
    sampling: Option<WireSampling>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireSampling {
    enabled: bool,
    ttl_hours: u16,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireUnmatchedSampling {
    enabled: bool,
    ttl_hours: u16,
    sample_scope_id: Uuid,
}

/// A selector as the control plane stores it.
///
/// `expected` **absent** is a key selector: the path must hold some scalar,
/// whatever it is, and that value joins the sample key tuple. `expected` present
/// is a match selector. The distinction is carried by presence and nothing else,
/// so `{"type":"null"}` remains a match on literal JSON `null` and is a
/// different requirement from "any scalar" — which is why this is an `Option`
/// with `#[serde(default)]` rather than, say, a `WireTaggedScalar::Any` variant
/// that would collide with `Null` in every reader's head.
#[derive(Debug, Deserialize)]
struct WireDescriptorSelector {
    path: String,
    #[serde(default)]
    expected: Option<WireTaggedScalar>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum WireTaggedScalar {
    String { value: String },
    Number { value: String },
    Boolean { value: bool },
    Null,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireDefinition {
    definition_id: Uuid,
    metric_id: MetricId,
    version: u32,
    value_expression: String,
    filter_expression: Option<String>,
    value_type: WireValueType,
    granularity_seconds: u32,
    #[serde(default)]
    descriptor_ids: Option<Vec<Uuid>>,
    #[serde(default)]
    labels: Option<Vec<WireLabel>>,
    #[serde(default)]
    timestamp_source: Option<WireTimestampSource>,
}

#[derive(Debug, Deserialize)]
struct WireLabel {
    name: String,
    path: String,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum WireTimestampSource {
    WallClock,
    Field {
        path: String,
        encoding: WireTimestampEncoding,
        #[serde(rename = "onFailure")]
        on_failure: WireTimestampFailurePolicy,
    },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
enum WireTimestampEncoding {
    EpochSeconds,
    EpochMillis,
    Iso8601,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
enum WireTimestampFailurePolicy {
    WallClockFallback,
    RejectOutput,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
enum WireValueType {
    Numeric,
    String,
}

#[derive(Debug, thiserror::Error)]
pub enum SnapshotBuildError {
    #[error("unsupported snapshot schema version {0}")]
    SchemaVersion(u32),
    #[error("snapshot version is not an unsigned integer: {0}")]
    SnapshotVersion(String),
    #[error("snapshot schema v2 is missing descriptors")]
    MissingDescriptors,
    #[error("definition {0} is missing schema-v2 extraction configuration")]
    MissingExtractionConfiguration(Uuid),
    #[error("definition {0} has version zero")]
    DefinitionVersion(Uuid),
    #[error("definition {0} has an empty value expression")]
    EmptyValueExpression(Uuid),
    #[error("definition {0} has zero-second granularity")]
    ZeroGranularity(Uuid),
    #[error("duplicate logical definition {0}")]
    DuplicateDefinition(Uuid),
    #[error("duplicate metric identity {0}")]
    DuplicateMetric(MetricId),
    #[error("duplicate ingestion API key identity {0}")]
    DuplicateApiKey(Uuid),
    #[error("ingestion API key {id} has invalid SHA-256 validation material: {message}")]
    ApiKeyHash { id: Uuid, message: String },
    #[error("duplicate ingestion API key SHA-256 digest")]
    DuplicateApiKeyHash,
    #[error("descriptor {descriptor_id} is invalid: {message}")]
    Descriptor {
        descriptor_id: Uuid,
        message: String,
    },
    #[error("definition {definition_id} extraction configuration is invalid: {message}")]
    Extraction {
        definition_id: Uuid,
        message: String,
    },
    #[error("definition {definition_id} expression compilation failed: {message}")]
    Expression {
        definition_id: Uuid,
        message: String,
    },
    #[error("runtime index is invalid: {0}")]
    Index(String),
    #[error("sampling scope {0} has TTL outside 1..=720 hours")]
    SamplingTtl(Uuid),
}

impl TryFrom<WireSnapshot> for RuntimeSnapshot {
    type Error = SnapshotBuildError;

    fn try_from(wire: WireSnapshot) -> Result<Self, Self::Error> {
        if !matches!(
            wire.schema_version,
            LEGACY_SNAPSHOT_SCHEMA_VERSION | SNAPSHOT_SCHEMA_VERSION
        ) {
            return Err(SnapshotBuildError::SchemaVersion(wire.schema_version));
        }
        let version = wire
            .snapshot_version
            .parse()
            .map_err(|_| SnapshotBuildError::SnapshotVersion(wire.snapshot_version.clone()))?;
        let ingestion_api_keys = build_api_keys(wire.ingestion_api_keys)?;

        if wire.schema_version == LEGACY_SNAPSHOT_SCHEMA_VERSION {
            let definitions = wire
                .definitions
                .into_iter()
                .map(compile_legacy_definition)
                .collect::<Result<Vec<_>, _>>()?;
            validate_definition_identities(&definitions)?;
            return Ok(Self::new_with_api_keys(
                version,
                definitions,
                ingestion_api_keys,
            ));
        }

        let wire_descriptors = wire
            .descriptors
            .ok_or(SnapshotBuildError::MissingDescriptors)?;
        let mut sampling = SamplingConfiguration::default();
        if let Some(unmatched) = wire.unmatched_sampling {
            validate_sampling_ttl(unmatched.sample_scope_id, unmatched.ttl_hours)?;
            if unmatched.enabled {
                sampling.unmatched = Some((
                    unmatched.sample_scope_id,
                    SamplingScope {
                        ttl_hours: unmatched.ttl_hours,
                        // The unmatched scope keys on event shape, which is read
                        // off the event itself rather than from declared paths.
                        key_paths: Arc::from([]),
                    },
                ));
            }
        }
        let mut descriptors = Vec::with_capacity(wire_descriptors.len());
        for descriptor in wire_descriptors {
            let id = DescriptorId::from_uuid(descriptor.descriptor_id);
            // Validated before the selectors are touched, so an out-of-range TTL
            // still reports as a sampling error rather than being masked by a
            // selector error on the same descriptor. The scope itself cannot be
            // built until the selectors are compiled, because its key paths come
            // from them.
            let sampling_ttl_hours = match descriptor.sampling {
                Some(scope) => {
                    validate_sampling_ttl(descriptor.descriptor_id, scope.ttl_hours)?;
                    scope.enabled.then_some(scope.ttl_hours)
                }
                None => None,
            };
            let selectors = descriptor
                .selectors
                .into_iter()
                .map(|selector| {
                    let selector_path = wire_static_path(&selector.path);
                    // No `expected` on the wire is a key selector. Present is a
                    // match selector, `{"type":"null"}` included.
                    let Some(expected) = selector.expected else {
                        return DescriptorSelector::key(&selector_path).map_err(|error| {
                            SnapshotBuildError::Descriptor {
                                descriptor_id: descriptor.descriptor_id,
                                message: error.to_string(),
                            }
                        });
                    };
                    let expected = match expected {
                        WireTaggedScalar::String { value } => DescriptorScalar::String(value),
                        WireTaggedScalar::Number { value } => {
                            DescriptorScalar::Number(parse_canonical_decimal(&value).map_err(
                                |message| SnapshotBuildError::Descriptor {
                                    descriptor_id: descriptor.descriptor_id,
                                    message,
                                },
                            )?)
                        }
                        WireTaggedScalar::Boolean { value } => DescriptorScalar::Boolean(value),
                        WireTaggedScalar::Null => DescriptorScalar::Null,
                    };
                    DescriptorSelector::exact(&selector_path, expected).map_err(|error| {
                        SnapshotBuildError::Descriptor {
                            descriptor_id: descriptor.descriptor_id,
                            message: error.to_string(),
                        }
                    })
                })
                .collect::<Result<Vec<_>, _>>()?;
            let compiled = CompiledDescriptor::compile(id, selectors).map_err(|error| {
                SnapshotBuildError::Descriptor {
                    descriptor_id: descriptor.descriptor_id,
                    message: error.to_string(),
                }
            })?;
            if let Some(ttl_hours) = sampling_ttl_hours {
                // Taken from the compiled descriptor rather than re-derived from
                // the wire, so the paths sampling keys on are literally the ones
                // the resolver matched on — same parse, same declared order.
                sampling.descriptors.insert(
                    id,
                    SamplingScope {
                        ttl_hours,
                        key_paths: compiled.key_paths().cloned().collect(),
                    },
                );
            }
            descriptors.push(compiled);
        }

        let resolver = DescriptorResolver::compile(&descriptors)
            .map_err(|error| SnapshotBuildError::Index(error.to_string()))?;
        let descriptor_ids: Vec<_> = descriptors.iter().map(CompiledDescriptor::id).collect();
        let registrations = wire
            .definitions
            .into_iter()
            .map(compile_indexed_definition)
            .collect::<Result<Vec<_>, _>>()?;
        let index = RuntimeIndex::build(descriptor_ids, registrations)
            .map_err(|error| SnapshotBuildError::Index(error.to_string()))?;

        Ok(Self::new_indexed_with_sampling(
            version,
            resolver,
            index,
            ingestion_api_keys,
            sampling,
        ))
    }
}

fn validate_sampling_ttl(scope_id: Uuid, ttl_hours: u16) -> Result<(), SnapshotBuildError> {
    if (1..=720).contains(&ttl_hours) {
        Ok(())
    } else {
        Err(SnapshotBuildError::SamplingTtl(scope_id))
    }
}

fn build_api_keys(
    wire_keys: Vec<WireIngestionApiKey>,
) -> Result<Vec<IngestionApiKeyHash>, SnapshotBuildError> {
    let mut ids = HashSet::with_capacity(wire_keys.len());
    let mut hashes = HashSet::with_capacity(wire_keys.len());
    let mut result = Vec::with_capacity(wire_keys.len());
    for key in wire_keys {
        if !ids.insert(key.id) {
            return Err(SnapshotBuildError::DuplicateApiKey(key.id));
        }
        let hash = IngestionApiKeyHash::from_hex(&key.sha256).map_err(|error| {
            SnapshotBuildError::ApiKeyHash {
                id: key.id,
                message: error.to_string(),
            }
        })?;
        if !hashes.insert(hash) {
            return Err(SnapshotBuildError::DuplicateApiKeyHash);
        }
        result.push(hash);
    }
    Ok(result)
}

fn definition_basics(
    definition: &WireDefinition,
) -> Result<(Granularity, ValueType), SnapshotBuildError> {
    if definition.version == 0 {
        return Err(SnapshotBuildError::DefinitionVersion(
            definition.definition_id,
        ));
    }
    if definition.value_expression.trim().is_empty() {
        return Err(SnapshotBuildError::EmptyValueExpression(
            definition.definition_id,
        ));
    }
    let granularity = Granularity::from_seconds(definition.granularity_seconds).ok_or(
        SnapshotBuildError::ZeroGranularity(definition.definition_id),
    )?;
    let value_type = match definition.value_type {
        WireValueType::Numeric => ValueType::Numeric,
        WireValueType::String => ValueType::String,
    };
    Ok((granularity, value_type))
}

fn compile_legacy_definition(
    definition: WireDefinition,
) -> Result<CompiledDefinition, SnapshotBuildError> {
    let (granularity, value_type) = definition_basics(&definition)?;
    CompiledDefinition::compile(
        definition.definition_id,
        definition.metric_id,
        definition.version,
        &definition.value_expression,
        definition.filter_expression.as_deref(),
        value_type,
        granularity,
    )
    .map_err(|error| SnapshotBuildError::Expression {
        definition_id: definition.definition_id,
        message: error.to_string(),
    })
}

fn compile_indexed_definition(
    definition: WireDefinition,
) -> Result<DefinitionRegistration, SnapshotBuildError> {
    let (granularity, value_type) = definition_basics(&definition)?;
    let descriptor_ids = definition
        .descriptor_ids
        .ok_or(SnapshotBuildError::MissingExtractionConfiguration(
            definition.definition_id,
        ))?
        .into_iter()
        .map(DescriptorId::from_uuid)
        .collect();
    let labels = definition
        .labels
        .ok_or(SnapshotBuildError::MissingExtractionConfiguration(
            definition.definition_id,
        ))?
        .into_iter()
        .map(|label| {
            CompiledLabel::compile(&label.name, &wire_static_path(&label.path)).map_err(|error| {
                SnapshotBuildError::Extraction {
                    definition_id: definition.definition_id,
                    message: error.to_string(),
                }
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    let timestamp_source = match definition.timestamp_source.ok_or(
        SnapshotBuildError::MissingExtractionConfiguration(definition.definition_id),
    )? {
        WireTimestampSource::WallClock => TimestampSource::WallClock,
        WireTimestampSource::Field {
            path,
            encoding,
            on_failure,
        } => TimestampSource::field(
            &wire_static_path(&path),
            match encoding {
                WireTimestampEncoding::EpochSeconds => TimestampEncoding::EpochSeconds,
                WireTimestampEncoding::EpochMillis => TimestampEncoding::EpochMillis,
                WireTimestampEncoding::Iso8601 => TimestampEncoding::Iso8601,
            },
            match on_failure {
                WireTimestampFailurePolicy::WallClockFallback => {
                    TimestampFailurePolicy::WallClockFallback
                }
                WireTimestampFailurePolicy::RejectOutput => TimestampFailurePolicy::RejectOutput,
            },
        )
        .map_err(|error| SnapshotBuildError::Extraction {
            definition_id: definition.definition_id,
            message: error.to_string(),
        })?,
    };
    let compiled = CompiledDefinition::compile_with_extraction(
        definition.definition_id,
        definition.metric_id,
        definition.version,
        &definition.value_expression,
        definition.filter_expression.as_deref(),
        value_type,
        granularity,
        labels,
        timestamp_source,
    )
    .map_err(|error| SnapshotBuildError::Expression {
        definition_id: definition.definition_id,
        message: error.to_string(),
    })?;
    Ok(DefinitionRegistration {
        definition: compiled,
        descriptor_ids,
    })
}

/// The control plane stores static paths in the same unrooted dotted notation
/// used by Zen expressions. Core paths are explicitly root-qualified so they
/// cannot be confused with expression source; qualify only at this wire seam.
fn wire_static_path(path: &str) -> String {
    if path.starts_with('$') {
        path.to_owned()
    } else {
        format!("$.{path}")
    }
}

fn parse_canonical_decimal(value: &str) -> Result<rust_decimal::Decimal, String> {
    let unsigned = value.strip_prefix('-').unwrap_or(value);
    if unsigned.is_empty() || value.starts_with('+') {
        return Err("invalid canonical decimal selector".to_owned());
    }
    let mut parts = unsigned.split('.');
    let integer = parts.next().unwrap_or_default();
    let fraction = parts.next();
    if parts.next().is_some()
        || integer.is_empty()
        || !integer.bytes().all(|byte| byte.is_ascii_digit())
        || (integer.len() > 1 && integer.starts_with('0'))
        || fraction.is_some_and(|digits| {
            digits.is_empty()
                || digits.len() > 28
                || !digits.bytes().all(|byte| byte.is_ascii_digit())
                || digits.ends_with('0')
        })
    {
        return Err("invalid canonical decimal selector".to_owned());
    }

    let decimal = rust_decimal::Decimal::from_str_exact(value)
        .map_err(|error| format!("invalid decimal selector: {error}"))?;
    if value.starts_with('-') && decimal.is_zero() {
        return Err("invalid canonical decimal selector".to_owned());
    }
    Ok(decimal)
}

fn validate_definition_identities(
    definitions: &[CompiledDefinition],
) -> Result<(), SnapshotBuildError> {
    let mut definition_ids = HashSet::with_capacity(definitions.len());
    let mut metric_ids = HashSet::with_capacity(definitions.len());
    for definition in definitions {
        if !definition_ids.insert(definition.definition_id()) {
            return Err(SnapshotBuildError::DuplicateDefinition(
                definition.definition_id(),
            ));
        }
        if !metric_ids.insert(definition.metric_id()) {
            return Err(SnapshotBuildError::DuplicateMetric(definition.metric_id()));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn numeric_descriptor_snapshot(value_json: &str) -> String {
        format!(
            r#"{{"schemaVersion":2,"snapshotVersion":"1","descriptors":[{{"descriptorId":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","selectors":[{{"path":"amount","expected":{{"type":"number","value":{value_json}}}}}]}}],"definitions":[],"ingestionApiKeys":[]}}"#
        )
    }

    #[test]
    fn canonical_decimal_selector_boundaries_install_losslessly() {
        for value in [
            "79228162514264337593543950335",
            "-79228162514264337593543950335",
            "0.0000000000000000000000000001",
            "9007199254740993",
        ] {
            let wire: WireSnapshot =
                serde_json::from_str(&numeric_descriptor_snapshot(&format!("\"{value}\"")))
                    .unwrap();
            RuntimeSnapshot::try_from(wire).unwrap();
        }
    }

    #[test]
    fn noncanonical_or_unrepresentable_decimal_selectors_are_rejected() {
        for value_json in [
            "\"79228162514264337593543950336\"",
            "\"0.00000000000000000000000000001\"",
            "\"1e3\"",
            "\"1.0\"",
            "\"-0\"",
        ] {
            let wire: WireSnapshot =
                serde_json::from_str(&numeric_descriptor_snapshot(value_json)).unwrap();
            assert!(
                RuntimeSnapshot::try_from(wire).is_err(),
                "accepted {value_json}"
            );
        }

        assert!(
            serde_json::from_str::<WireSnapshot>(&numeric_descriptor_snapshot("9007199254740993"))
                .is_err(),
            "numeric selectors must use the decimal string wire representation"
        );
    }

    #[test]
    fn additive_sampling_fields_install_and_missing_fields_remain_disabled() {
        let absent: WireSnapshot = serde_json::from_str(
            r#"{"schemaVersion":2,"snapshotVersion":"1","descriptors":[],"definitions":[],"ingestionApiKeys":[]}"#,
        ).unwrap();
        let absent = RuntimeSnapshot::try_from(absent).unwrap();
        assert!(absent.sampling.descriptors.is_empty());
        assert!(absent.sampling.unmatched.is_none());

        let wire: WireSnapshot = serde_json::from_str(
            r#"{"schemaVersion":2,"snapshotVersion":"2","descriptors":[{"descriptorId":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","selectors":[{"path":"kind"},{"path":"tenant","expected":{"type":"null"}}],"sampling":{"enabled":true,"ttlHours":168}}],"definitions":[],"ingestionApiKeys":[],"unmatchedSampling":{"enabled":true,"ttlHours":24,"sampleScopeId":"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"}}"#,
        ).unwrap();
        let installed = RuntimeSnapshot::try_from(wire).unwrap();
        let descriptor_id = DescriptorId::from_uuid(
            Uuid::parse_str("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa").unwrap(),
        );
        let scope = installed.sampling.descriptors.get(&descriptor_id).unwrap();
        assert_eq!(scope.ttl_hours, 168);
        assert_eq!(
            scope
                .key_paths
                .iter()
                .map(StaticPath::as_str)
                .collect::<Vec<_>>(),
            vec!["$.kind"],
            "only absent expected fields become key selectors"
        );
        let unmatched = installed.sampling.unmatched.as_ref().unwrap();
        assert_eq!(unmatched.1.ttl_hours, 24);
        assert!(unmatched.1.key_paths.is_empty());
    }

    #[test]
    fn malformed_sampling_ttl_rejects_the_whole_refresh() {
        for json in [
            r#"{"schemaVersion":2,"snapshotVersion":"2","descriptors":[{"descriptorId":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","selectors":[{"path":"kind","expected":{"type":"string","value":"x"}}],"sampling":{"enabled":true,"ttlHours":0}}],"definitions":[],"ingestionApiKeys":[]}"#,
            r#"{"schemaVersion":2,"snapshotVersion":"2","descriptors":[{"descriptorId":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","selectors":[{"path":"kind","expected":{"type":"string","value":"x"}}],"sampling":{"enabled":false,"ttlHours":0}}],"definitions":[],"ingestionApiKeys":[]}"#,
            r#"{"schemaVersion":2,"snapshotVersion":"2","descriptors":[],"definitions":[],"ingestionApiKeys":[],"unmatchedSampling":{"enabled":false,"ttlHours":0,"sampleScopeId":"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"}}"#,
        ] {
            let wire: WireSnapshot = serde_json::from_str(json).unwrap();
            assert!(matches!(
                RuntimeSnapshot::try_from(wire),
                Err(SnapshotBuildError::SamplingTtl(_))
            ));
        }
    }

    #[test]
    fn index_age_resets_only_after_a_successful_install() {
        let state = SnapshotState::empty();
        state.swap(RuntimeSnapshot::new(1, Vec::new()));
        std::thread::sleep(Duration::from_millis(5));
        let before_retained_poll = state.load().index_age();

        state.swap(RuntimeSnapshot::new(1, Vec::new()));
        let after_retained_poll = state.load().index_age();
        assert!(after_retained_poll >= before_retained_poll);

        state.swap(RuntimeSnapshot::new(2, Vec::new()));
        assert!(state.load().index_age() < after_retained_poll);
    }

    #[test]
    fn installs_are_monotonic_even_when_an_older_refresh_finishes_last() {
        let state = SnapshotState::empty();
        assert_eq!(
            state.install_if_newer(RuntimeSnapshot::new(3, Vec::new())),
            SnapshotInstallOutcome::Installed(SnapshotVersion(3))
        );
        assert_eq!(
            state.install_if_newer(RuntimeSnapshot::new(2, Vec::new())),
            SnapshotInstallOutcome::Retained {
                current: SnapshotVersion(3)
            }
        );
        assert_eq!(state.load().version, SnapshotVersion(3));
    }
}
