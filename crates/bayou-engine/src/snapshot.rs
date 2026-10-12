//! Wire snapshot validation and atomic runtime replacement.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use arc_swap::ArcSwap;
use bayou_core::{
    CompiledDefinition, CompiledDescriptor, CompiledLabel, DefinitionRegistration,
    DescriptorAssociation, DescriptorId, DescriptorResolver, DescriptorScalar, DescriptorSelector,
    ExtractionScope, Granularity, KeyBinding, MetricId, RowSource, RuntimeIndex, StaticPath,
    TimestampEncoding, TimestampFailurePolicy, TimestampSource, ValueType,
};
use serde::Deserialize;
use uuid::Uuid;

use crate::auth::IngestionApiKeyHash;

pub const SNAPSHOT_SCHEMA_VERSION: u32 = 5;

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
    Indexed {
        resolver: DescriptorResolver,
        index: RuntimeIndex,
    },
}

impl RuntimeSchedule {
    #[must_use]
    pub fn definition_count(&self) -> usize {
        match self {
            Self::Indexed { index, .. } => index.definition_count(),
        }
    }
    #[must_use]
    pub fn contains_definition_version(
        &self,
        definition_id: uuid::Uuid,
        metric_id: bayou_core::MetricId,
    ) -> bool {
        match self {
            Self::Indexed { index, .. } => {
                index.contains_definition_version(definition_id, metric_id)
            }
        }
    }
}

#[derive(Debug)]
pub struct RuntimeSnapshot {
    pub tenant_id: Option<String>,
    pub tenants: HashMap<String, Arc<RuntimeSnapshot>>,
    pub version: SnapshotVersion,
    pub schedule: Arc<RuntimeSchedule>,
    pub ingestion_api_keys: Arc<[IngestionApiKeyHash]>,
    pub sampling: Arc<SamplingConfiguration>,
    pub archive_retention: HashMap<DescriptorId, u16>,
    pub storage: Option<Arc<crate::storage::RuntimeStorage>>,
    pub(crate) storage_connection: Option<crate::storage::StorageConnection>,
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
            tenant_id: Some("default".to_owned()),
            tenants: HashMap::new(),
            version: SnapshotVersion::ZERO,
            schedule: Arc::new(RuntimeSchedule::Indexed {
                resolver: DescriptorResolver::compile(&[])
                    .expect("an empty descriptor resolver is valid"),
                index: RuntimeIndex::build(Vec::<DescriptorId>::new(), Vec::new())
                    .expect("an empty runtime index is valid"),
            }),
            ingestion_api_keys: Arc::from([]),
            archive_retention: HashMap::new(),
            sampling: Arc::new(SamplingConfiguration::default()),
            storage: None,
            storage_connection: None,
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
            tenant_id: Some("default".to_owned()),
            tenants: HashMap::new(),
            version: SnapshotVersion(version),
            schedule: Arc::new(RuntimeSchedule::Indexed { resolver, index }),
            ingestion_api_keys: ingestion_api_keys.into(),
            archive_retention: HashMap::new(),
            sampling: Arc::new(sampling),
            storage: None,
            storage_connection: None,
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
    write_admission: Arc<tokio::sync::Semaphore>,
}

impl SnapshotState {
    #[must_use]
    pub fn empty() -> Self {
        Self::with_write_concurrency(
            bayou_clickhouse::ClickHouseConfig::default().write_concurrency,
        )
    }

    pub fn with_write_concurrency(limit: usize) -> Self {
        assert!(limit > 0, "write concurrency must be positive");
        Self {
            current: Arc::new(ArcSwap::from_pointee(RuntimeSnapshot::empty())),
            install_lock: Arc::new(std::sync::Mutex::new(())),
            write_admission: Arc::new(tokio::sync::Semaphore::new(limit)),
        }
    }

    #[must_use]
    pub fn load(&self) -> Arc<RuntimeSnapshot> {
        self.current.load_full()
    }

    pub(crate) fn initialize(&self, snapshot: RuntimeSnapshot) {
        self.current.store(Arc::new(snapshot));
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
        if let Some(connection) = next.storage_connection.take() {
            next.storage = match current.storage.as_ref() {
                Some(storage)
                    if storage.connection.connection_id == connection.connection_id
                        && storage.connection.revision == connection.revision =>
                {
                    Some(storage.clone())
                }
                _ => match crate::storage::RuntimeStorage::build(
                    connection,
                    self.write_admission.clone(),
                ) {
                    Ok(storage) => Some(Arc::new(storage)),
                    Err(_) => return SnapshotInstallOutcome::InvalidStorage,
                },
            };
        }
        for tenant in next.tenants.values_mut() {
            let tenant =
                Arc::get_mut(tenant).expect("new snapshots have exclusive tenant ownership");
            tenant.storage = next.storage.clone();
            tenant.installed_at = Instant::now();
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
    InvalidStorage,
    Installed(SnapshotVersion),
    Retained { current: SnapshotVersion },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WireSnapshot {
    schema_version: u32,
    snapshot_version: String,
    #[serde(deserialize_with = "deserialize_storage")]
    storage: Option<crate::storage::StorageConnection>,
    tenants: Vec<WireTenant>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireTenant {
    tenant_id: String,
    descriptors: Vec<WireDescriptor>,
    definitions: Vec<WireDefinition>,
    ingestion_api_keys: Vec<WireIngestionApiKey>,
    #[serde(default)]
    unmatched_sampling: Option<WireUnmatchedSampling>,
}

fn deserialize_storage<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<crate::storage::StorageConnection>, D::Error> {
    Option::deserialize(deserializer)
}

#[derive(Debug, Deserialize)]
struct WireIngestionApiKey {
    id: Uuid,
    sha256: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireDescriptor {
    archive_retention_hours: Option<u16>,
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

impl WireTaggedScalar {
    /// Shared by descriptor match selectors and association index bindings.
    ///
    /// One implementation, deliberately: a binding value is chosen from the
    /// menu of values a *selector* observed, and the engine resolves it by
    /// hashing the canonical value text rather than by comparing. A second
    /// decoder that accepted `1.0` where the selector path insists on `1`, or
    /// that coerced `"1"` to `1`, would produce a binding hash no event can
    /// ever produce — a definition that silently never fires.
    fn into_scalar(self) -> Result<DescriptorScalar, String> {
        Ok(match self {
            Self::String { value } => DescriptorScalar::String(value),
            Self::Number { value } => DescriptorScalar::Number(parse_canonical_decimal(&value)?),
            Self::Boolean { value } => DescriptorScalar::Boolean(value),
            Self::Null => DescriptorScalar::Null,
        })
    }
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
    row_source: WireRowSource,
    descriptors: Vec<WireDefinitionDescriptor>,
    labels: Vec<WireLabel>,
    timestamp_source: WireTimestampSource,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum WireRowSource {
    Event(WireEventRowSource),
    Array(WireArrayRowSource),
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct WireEventRowSource {
    kind: WireRowSourceKind,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct WireArrayRowSource {
    kind: WireRowSourceKind,
    path: String,
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum WireRowSourceKind {
    Event,
    Array,
}

/// One `(definition, descriptor)` association as the control plane stores it.
///
/// `keyBinding` **absent or null** means every value on that descriptor's
/// index. That is the pre-binding behaviour and the only sensible reading for
/// an all-match descriptor, which has no key paths to bind. A present binding
/// narrows a subset of the descriptor's key paths to exact tagged scalars;
/// unbound key paths of the same descriptor stay wildcards.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireDefinitionDescriptor {
    descriptor_id: Uuid,
    #[serde(default)]
    key_binding: Option<Vec<WireKeyBindingEntry>>,
}

#[derive(Debug, Deserialize)]
struct WireKeyBindingEntry {
    path: String,
    values: Vec<WireTaggedScalar>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireLabel {
    name: String,
    path: String,
    source: WireLabelSource,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
enum WireLabelSource {
    Event,
    Item,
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
    #[error("invalid storage configuration")]
    Storage,
    #[error("unsupported snapshot schema version {0}")]
    SchemaVersion(u32),
    #[error("snapshot version is not an unsigned integer: {0}")]
    SnapshotVersion(String),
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
    #[error(
        "definition {definition_id} index binding on descriptor {descriptor_id} is invalid: {message}"
    )]
    Binding {
        definition_id: Uuid,
        descriptor_id: Uuid,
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
        if wire.schema_version != SNAPSHOT_SCHEMA_VERSION {
            return Err(SnapshotBuildError::SchemaVersion(wire.schema_version));
        }
        let version = wire
            .snapshot_version
            .parse()
            .map_err(|_| SnapshotBuildError::SnapshotVersion(wire.snapshot_version.clone()))?;
        let mut root = Self::empty();
        root.tenant_id = None;
        root.version = SnapshotVersion(version);
        root.storage_connection = wire.storage;
        let mut digests = HashSet::new();
        for tenant in wire.tenants {
            if tenant.tenant_id.is_empty()
                || tenant.tenant_id.len() > 128
                || root.tenants.contains_key(&tenant.tenant_id)
            {
                return Err(SnapshotBuildError::Index(
                    "invalid or duplicate tenant ID".to_owned(),
                ));
            }
            let id = tenant.tenant_id.clone();
            let runtime = build_tenant(tenant, version)?;
            for key in runtime.ingestion_api_keys.iter() {
                if !digests.insert(*key) {
                    return Err(SnapshotBuildError::Index(
                        "producer key belongs to multiple tenants".to_owned(),
                    ));
                }
            }
            root.tenants.insert(id, Arc::new(runtime));
        }
        Ok(root)
    }
}

fn build_tenant(wire: WireTenant, version: u64) -> Result<RuntimeSnapshot, SnapshotBuildError> {
    let ingestion_api_keys = build_api_keys(wire.ingestion_api_keys)?;
    let wire_descriptors = wire.descriptors;
    let mut sampling = SamplingConfiguration::default();
    let mut archive_retention = HashMap::new();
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
        if let Some(hours) = descriptor.archive_retention_hours {
            if !matches!(hours, 1 | 24 | 168) {
                return Err(SnapshotBuildError::Descriptor {
                    descriptor_id: descriptor.descriptor_id,
                    message: "invalid archive retention".to_owned(),
                });
            }
            archive_retention.insert(id, hours);
        }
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
                let expected =
                    expected
                        .into_scalar()
                        .map_err(|message| SnapshotBuildError::Descriptor {
                            descriptor_id: descriptor.descriptor_id,
                            message,
                        })?;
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
    // Built once for the whole definition list, never per definition: every
    // index binding is checked against its descriptor's declared key
    // selectors, and this product is designed for far more definitions than
    // descriptors — often exactly one descriptor.
    let descriptors_by_id: HashMap<_, _> = descriptors
        .iter()
        .map(|descriptor| (descriptor.id(), descriptor))
        .collect();
    let registrations = wire
        .definitions
        .into_iter()
        .map(|definition| compile_indexed_definition(definition, &descriptors_by_id))
        .collect::<Result<Vec<_>, _>>()?;
    let index = RuntimeIndex::build(descriptor_ids, registrations)
        .map_err(|error| SnapshotBuildError::Index(error.to_string()))?;

    let mut snapshot = RuntimeSnapshot::new_indexed_with_sampling(
        version,
        resolver,
        index,
        ingestion_api_keys,
        sampling,
    );
    snapshot.tenant_id = Some(wire.tenant_id);
    snapshot.archive_retention = archive_retention;
    Ok(snapshot)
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

fn compile_indexed_definition(
    definition: WireDefinition,
    descriptors_by_id: &HashMap<DescriptorId, &CompiledDescriptor>,
) -> Result<DefinitionRegistration, SnapshotBuildError> {
    let definition_id = definition.definition_id;
    let (granularity, value_type) = definition_basics(&definition)?;
    let row_source = match definition.row_source {
        WireRowSource::Event(WireEventRowSource {
            kind: WireRowSourceKind::Event,
        }) => RowSource::Event,
        WireRowSource::Array(WireArrayRowSource {
            kind: WireRowSourceKind::Array,
            path,
        }) => {
            let path = wire_static_path(&path);
            let parsed =
                StaticPath::parse(&path).map_err(|error| SnapshotBuildError::Extraction {
                    definition_id,
                    message: error.to_string(),
                })?;
            if parsed.segments().is_empty() {
                return Err(SnapshotBuildError::Extraction {
                    definition_id,
                    message: "array row source must contain at least one path segment".to_owned(),
                });
            }
            RowSource::Array(parsed)
        }
        _ => {
            return Err(SnapshotBuildError::Extraction {
                definition_id,
                message: "row source kind does not match its wire shape".to_owned(),
            });
        }
    };
    let associations =
        definition_associations(definition_id, definition.descriptors, descriptors_by_id)?;
    let labels = definition
        .labels
        .into_iter()
        .map(|label| {
            let scope = match label.source {
                WireLabelSource::Event => ExtractionScope::Event,
                WireLabelSource::Item => ExtractionScope::Item,
            };
            CompiledLabel::compile(&label.name, &wire_static_path(&label.path), scope).map_err(
                |error| SnapshotBuildError::Extraction {
                    definition_id,
                    message: error.to_string(),
                },
            )
        })
        .collect::<Result<Vec<_>, _>>()?;
    let timestamp_source = match definition.timestamp_source {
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
            definition_id,
            message: error.to_string(),
        })?,
    };
    let compiled = CompiledDefinition::compile_with_extraction(
        definition_id,
        definition.metric_id,
        definition.version,
        &definition.value_expression,
        definition.filter_expression.as_deref(),
        value_type,
        granularity,
        labels,
        timestamp_source,
        row_source,
    )
    .map_err(|error| SnapshotBuildError::Expression {
        definition_id,
        message: error.to_string(),
    })?;
    Ok(DefinitionRegistration {
        definition: compiled,
        associations,
    })
}

/// Turn one definition's wire associations into [`DescriptorAssociation`]s,
/// validating and canonicalizing each index binding.
///
/// Two rules live here and nowhere else:
///
/// * **A bound path must be a key selector of that descriptor.** A match
///   selector already pins its value, so binding it could only agree
///   redundantly or contradict and schedule nothing at all. A rejected
///   snapshot is far kinder than a definition that never fires.
/// * **Entries are reordered into the descriptor's declared key-selector
///   order before [`KeyBinding::new`].** This is the non-obvious invariant:
///   [`RuntimeIndex::build`] groups associations by their bound path
///   *sequence* and computes one hash per group per matching event, and it
///   never sees the descriptors, so it cannot canonicalize for itself.
///   `KeyBinding::new` takes the order it is given because the sample-key
///   encoding is order-sensitive by design. Without this sort, two
///   definitions binding `[appName, eventName]` and `[eventName, appName]`
///   land in two groups that each cost an event-time hash, so wire ordering
///   — an artifact of whichever field the operator clicked first — would
///   silently multiply the per-event work this whole mechanism exists to
///   remove.
fn definition_associations(
    definition_id: Uuid,
    wire_descriptors: Vec<WireDefinitionDescriptor>,
    descriptors_by_id: &HashMap<DescriptorId, &CompiledDescriptor>,
) -> Result<Vec<DescriptorAssociation>, SnapshotBuildError> {
    let mut associations = Vec::with_capacity(wire_descriptors.len());
    for wire in wire_descriptors {
        let descriptor_id = wire.descriptor_id;
        let id = DescriptorId::from_uuid(descriptor_id);
        let Some(wire_entries) = wire.key_binding else {
            associations.push(DescriptorAssociation::every(id));
            continue;
        };
        let binding_error = |message: String| SnapshotBuildError::Binding {
            definition_id,
            descriptor_id,
            message,
        };
        // An association naming a descriptor this snapshot does not carry is
        // already rejected by `RuntimeIndex::build`. Its binding is carried
        // through in wire order rather than reported as an unknown-path error
        // that would name the path instead of the real cause.
        let declared = descriptors_by_id.get(&id);
        let key_paths: Vec<&StaticPath> = declared
            .map(|descriptor| descriptor.key_paths().collect())
            .unwrap_or_default();
        let mut entries = Vec::with_capacity(wire_entries.len());
        for (wire_position, entry) in wire_entries.into_iter().enumerate() {
            let path = wire_static_path(&entry.path);
            let rank = match declared {
                Some(descriptor) => key_paths
                    .iter()
                    .position(|key| key.as_str() == path)
                    .ok_or_else(|| {
                        binding_error(
                            if descriptor
                                .selectors()
                                .iter()
                                .any(|selector| selector.path.as_str() == path)
                            {
                                format!("path {path} is a match selector, not a key selector")
                            } else {
                                format!("path {path} is not a selector of this descriptor")
                            },
                        )
                    })?,
                None => wire_position,
            };
            let values = entry
                .values
                .into_iter()
                .map(|value| value.into_scalar().map_err(binding_error))
                .collect::<Result<Vec<_>, _>>()?;
            let path =
                StaticPath::parse(&path).map_err(|error| binding_error(error.to_string()))?;
            entries.push((rank, path, values));
        }
        // Stable, so two entries on the same path keep wire order and surface
        // from `KeyBinding::new` as a duplicate rather than as a silent merge.
        entries.sort_by_key(|(rank, ..)| *rank);
        let binding = KeyBinding::new(
            entries
                .into_iter()
                .map(|(_, path, values)| (path, values))
                .collect(),
        )
        .map_err(|error| binding_error(error.to_string()))?;
        associations.push(DescriptorAssociation {
            descriptor_id: id,
            binding: Some(binding),
        });
    }
    Ok(associations)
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

#[cfg(test)]
mod tests {
    use super::*;

    fn numeric_descriptor_snapshot(value_json: &str) -> String {
        format!(
            r#"{{"schemaVersion":5, "storage": null,"snapshotVersion":"1","tenants":[{{"tenantId":"default","descriptors":[{{"descriptorId":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","selectors":[{{"path":"amount","expected":{{"type":"number","value":{value_json}}}}}]}}],"definitions":[],"ingestionApiKeys":[]}}]}}"#
        )
    }

    /// One descriptor keyed by `eventName` then `appName`, with a `tenant`
    /// match selector alongside them. The declared key order is deliberately
    /// not the order every binding fixture below uses on the wire.
    fn keyed_descriptor_snapshot(definitions_json: &str) -> String {
        format!(
            r#"{{"schemaVersion":5, "storage": null,"snapshotVersion":"1","tenants":[{{"tenantId":"default","descriptors":[{{"descriptorId":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","selectors":[{{"path":"eventName"}},{{"path":"appName"}},{{"path":"tenant","expected":{{"type":"string","value":"acme"}}}}]}}],"definitions":[{definitions_json}],"ingestionApiKeys":[]}}]}}"#
        )
    }

    /// `association_suffix` is spliced inside the association object, so `""`
    /// is the unbound association and `,"keyBinding":[…]` is a bound one.
    fn keyed_definition(id: u128, association_suffix: &str) -> String {
        format!(
            r#"{{"definitionId":"{definition}","metricId":"{metric}","version":1,"valueExpression":"value","filterExpression":null,"valueType":"numeric","granularitySeconds":30,"rowSource":{{"kind":"event"}},"descriptors":[{{"descriptorId":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"{association_suffix}}}],"labels":[],"timestampSource":{{"kind":"wallClock"}}}}"#,
            definition = Uuid::from_u128(id),
            metric = Uuid::from_u128(id + 10_000),
        )
    }

    fn scheduled_definitions(snapshot: &RuntimeSnapshot, event: &[u8]) -> Vec<Uuid> {
        let batch = crate::batch::Batch::parse(event).unwrap();
        crate::rule::evaluate_batch(
            snapshot.tenants["default"].schedule.as_ref(),
            batch.events(),
            100,
        )
        .unwrap()
        .definitions
        .iter()
        .map(|stats| stats.definition_id)
        .collect()
    }

    #[test]
    fn wire_key_bindings_narrow_by_value_whatever_order_the_entries_arrive_in() {
        let event_first = keyed_definition(
            1,
            r#","keyBinding":[{"path":"eventName","values":[{"type":"string","value":"login"}]},{"path":"appName","values":[{"type":"string","value":"web"}]}]"#,
        );
        let app_first = keyed_definition(
            2,
            r#","keyBinding":[{"path":"appName","values":[{"type":"string","value":"web"}]},{"path":"eventName","values":[{"type":"string","value":"login"}]}]"#,
        );
        let unbound = keyed_definition(3, "");
        let wire: WireSnapshot = serde_json::from_str(&keyed_descriptor_snapshot(&format!(
            "{event_first},{app_first},{unbound}"
        )))
        .unwrap();
        let snapshot = RuntimeSnapshot::try_from(wire).unwrap();

        assert_eq!(
            scheduled_definitions(
                &snapshot,
                br#"{"eventName":"login","appName":"web","tenant":"acme","value":7}"#
            ),
            vec![Uuid::from_u128(1), Uuid::from_u128(2), Uuid::from_u128(3)],
            "wire entry order must not change which events reach a definition"
        );
        assert_eq!(
            scheduled_definitions(
                &snapshot,
                br#"{"eventName":"login","appName":"mobile","tenant":"acme","value":7}"#
            ),
            vec![Uuid::from_u128(3)],
            "an unbound association alone means every value on the index"
        );
    }

    #[test]
    fn a_binding_must_name_a_key_selector_of_its_own_descriptor() {
        for (case, suffix) in [
            (
                "match selector, whose value is already pinned",
                r#","keyBinding":[{"path":"tenant","values":[{"type":"string","value":"acme"}]}]"#,
            ),
            (
                "path the descriptor does not declare at all",
                r#","keyBinding":[{"path":"region","values":[{"type":"string","value":"us"}]}]"#,
            ),
        ] {
            let wire: WireSnapshot =
                serde_json::from_str(&keyed_descriptor_snapshot(&keyed_definition(1, suffix)))
                    .unwrap();
            assert!(
                matches!(
                    RuntimeSnapshot::try_from(wire),
                    Err(SnapshotBuildError::Binding { .. })
                ),
                "accepted a binding on a {case}"
            );
        }
    }

    #[test]
    fn a_malformed_binding_rejects_the_whole_refresh() {
        let values = |count: usize, prefix: &str| {
            (0..count)
                .map(|value| format!(r#"{{"type":"string","value":"{prefix}-{value}"}}"#))
                .collect::<Vec<_>>()
                .join(",")
        };
        // 33 x 32 = 1,056 accepted combinations, just past the 1,024 cap.
        let over_cap = format!(
            r#","keyBinding":[{{"path":"eventName","values":[{}]}},{{"path":"appName","values":[{}]}}]"#,
            values(33, "event"),
            values(32, "app"),
        );
        for suffix in [
            r#","keyBinding":[]"#,
            r#","keyBinding":[{"path":"eventName","values":[]}]"#,
            r#","keyBinding":[{"path":"eventName","values":[{"type":"string","value":"login"}]},{"path":"eventName","values":[{"type":"string","value":"logout"}]}]"#,
            r#","keyBinding":[{"path":"eventName","values":[{"type":"string","value":"login"},{"type":"string","value":"login"}]}]"#,
            r#","keyBinding":[{"path":"eventName","values":[{"type":"number","value":"1.0"}]}]"#,
            &over_cap,
        ] {
            let wire: WireSnapshot =
                serde_json::from_str(&keyed_descriptor_snapshot(&keyed_definition(1, suffix)))
                    .unwrap();
            assert!(
                RuntimeSnapshot::try_from(wire).is_err(),
                "accepted binding {suffix}"
            );
        }

        assert!(
            serde_json::from_str::<WireSnapshot>(&keyed_descriptor_snapshot(&keyed_definition(
                1,
                r#","keyBinding":[{"path":"eventName","values":[{"type":"number","value":9007199254740993}]}]"#,
            )))
            .is_err(),
            "binding values must use the decimal string wire representation"
        );
    }

    #[test]
    fn required_v4_extraction_fields_are_rejected_when_missing() {
        let wire = serde_json::from_str::<WireSnapshot>(&keyed_descriptor_snapshot(
            r#"{"definitionId":"11111111-1111-1111-1111-111111111111","metricId":"22222222-2222-2222-2222-222222222222","version":1,"valueExpression":"value","filterExpression":null,"valueType":"numeric","granularitySeconds":30,"descriptors":[]}"#,
        ));
        assert!(
            wire.is_err(),
            "missing rowSource/labels/timestampSource parsed"
        );
    }

    #[test]
    fn only_schema_v5_is_accepted() {
        let valid = keyed_descriptor_snapshot(&keyed_definition(1, ""));
        for version in [0, 1, 2, 3, 4, 6] {
            let json = valid.replace(
                r#""schemaVersion":5"#,
                &format!(r#""schemaVersion":{version}"#),
            );
            let wire: WireSnapshot = serde_json::from_str(&json).unwrap();
            assert!(matches!(
                RuntimeSnapshot::try_from(wire),
                Err(SnapshotBuildError::SchemaVersion(actual)) if actual == version
            ));
        }
    }

    #[test]
    fn invalid_row_source_and_label_scope_are_rejected() {
        let invalid_row_source = keyed_descriptor_snapshot(&keyed_definition(1, "").replace(
            r#""rowSource":{"kind":"event"}"#,
            r#""rowSource":{"kind":"array","path":""}"#,
        ));
        let wire: WireSnapshot = serde_json::from_str(&invalid_row_source).unwrap();
        assert!(RuntimeSnapshot::try_from(wire).is_err());
        let invalid_root_row_source = keyed_descriptor_snapshot(&keyed_definition(1, "").replace(
            r#""rowSource":{"kind":"event"}"#,
            r#""rowSource":{"kind":"array","path":"$"}"#,
        ));
        let wire: WireSnapshot = serde_json::from_str(&invalid_root_row_source).unwrap();
        assert!(RuntimeSnapshot::try_from(wire).is_err());

        let invalid_label_scope = keyed_descriptor_snapshot(&keyed_definition(1, "").replace(
            r#""labels":[],"#,
            r#""labels":[{"name":"region","path":"region"}],"#,
        ));
        assert!(serde_json::from_str::<WireSnapshot>(&invalid_label_scope).is_err());
    }

    #[test]
    fn row_source_wire_shapes_reject_unknown_fields_and_kind_mismatches() {
        for replacement in [
            r#""rowSource":{"kind":"event","extra":true}"#,
            r#""rowSource":{"kind":"array","path":"data","extra":true}"#,
        ] {
            let json = keyed_descriptor_snapshot(
                &keyed_definition(1, "").replace(r#""rowSource":{"kind":"event"}"#, replacement),
            );
            assert!(
                serde_json::from_str::<WireSnapshot>(&json).is_err(),
                "accepted invalid row source {replacement}"
            );
        }

        let mismatched_kind = keyed_descriptor_snapshot(&keyed_definition(1, "").replace(
            r#""rowSource":{"kind":"event"}"#,
            r#""rowSource":{"kind":"event","path":"data"}"#,
        ));
        let wire: WireSnapshot = serde_json::from_str(&mismatched_kind).unwrap();
        assert!(RuntimeSnapshot::try_from(wire).is_err());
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
            r#"{"schemaVersion":5, "storage": null,"snapshotVersion":"1","tenants":[{"tenantId":"default","descriptors":[],"definitions":[],"ingestionApiKeys":[]}]}"#,
        )
        .unwrap();
        let absent = RuntimeSnapshot::try_from(absent).unwrap();
        assert!(absent.tenants["default"].sampling.descriptors.is_empty());
        assert!(absent.tenants["default"].sampling.unmatched.is_none());

        let wire: WireSnapshot = serde_json::from_str(
            r#"{"schemaVersion":5, "storage": null,"snapshotVersion":"2","tenants":[{"tenantId":"default","descriptors":[{"descriptorId":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","selectors":[{"path":"kind"},{"path":"tenant","expected":{"type":"null"}}],"sampling":{"enabled":true,"ttlHours":168}}],"definitions":[],"ingestionApiKeys":[],"unmatchedSampling":{"enabled":true,"ttlHours":24,"sampleScopeId":"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"}}]}"#,
        )
        .unwrap();
        let installed = RuntimeSnapshot::try_from(wire).unwrap();
        let descriptor_id = DescriptorId::from_uuid(
            Uuid::parse_str("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa").unwrap(),
        );
        let scope = installed.tenants["default"]
            .sampling
            .descriptors
            .get(&descriptor_id)
            .unwrap();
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
        let unmatched = installed.tenants["default"]
            .sampling
            .unmatched
            .as_ref()
            .unwrap();
        assert_eq!(unmatched.1.ttl_hours, 24);
        assert!(unmatched.1.key_paths.is_empty());
    }

    #[test]
    fn malformed_sampling_ttl_rejects_the_whole_refresh() {
        for json in [
            r#"{"schemaVersion":5, "storage": null,"snapshotVersion":"2","tenants":[{"tenantId":"default","descriptors":[{"descriptorId":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","selectors":[{"path":"kind","expected":{"type":"string","value":"x"}}],"sampling":{"enabled":true,"ttlHours":0}}],"definitions":[],"ingestionApiKeys":[]}]}"#,
            r#"{"schemaVersion":5, "storage": null,"snapshotVersion":"2","tenants":[{"tenantId":"default","descriptors":[{"descriptorId":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","selectors":[{"path":"kind","expected":{"type":"string","value":"x"}}],"sampling":{"enabled":false,"ttlHours":0}}],"definitions":[],"ingestionApiKeys":[]}]}"#,
            r#"{"schemaVersion":5, "storage": null,"snapshotVersion":"2","tenants":[{"tenantId":"default","descriptors":[],"definitions":[],"ingestionApiKeys":[],"unmatchedSampling":{"enabled":false,"ttlHours":0,"sampleScopeId":"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"}}]}"#,
        ] {
            let wire: WireSnapshot = serde_json::from_str(json).unwrap();
            assert!(matches!(
                RuntimeSnapshot::try_from(wire),
                Err(SnapshotBuildError::SamplingTtl(_))
            ));
        }
    }

    fn indexed_snapshot(version: u64) -> RuntimeSnapshot {
        RuntimeSnapshot::new_indexed(
            version,
            DescriptorResolver::compile(&[]).unwrap(),
            RuntimeIndex::build(Vec::<DescriptorId>::new(), Vec::new()).unwrap(),
            Vec::new(),
        )
    }

    #[test]
    fn index_age_resets_only_after_a_successful_install() {
        let state = SnapshotState::empty();
        state.swap(indexed_snapshot(1));
        std::thread::sleep(Duration::from_millis(5));
        let before_retained_poll = state.load().index_age();

        state.swap(indexed_snapshot(1));
        let after_retained_poll = state.load().index_age();
        assert!(after_retained_poll >= before_retained_poll);

        state.swap(indexed_snapshot(2));
        assert!(state.load().index_age() < after_retained_poll);
    }

    #[test]
    fn installs_are_monotonic_even_when_an_older_refresh_finishes_last() {
        let state = SnapshotState::empty();
        assert_eq!(
            state.install_if_newer(indexed_snapshot(3)),
            SnapshotInstallOutcome::Installed(SnapshotVersion(3))
        );
        assert_eq!(
            state.install_if_newer(indexed_snapshot(2)),
            SnapshotInstallOutcome::Retained {
                current: SnapshotVersion(3)
            }
        );
        assert_eq!(state.load().version, SnapshotVersion(3));
    }
}
