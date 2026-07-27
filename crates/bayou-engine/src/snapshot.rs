//! Wire snapshot validation and atomic runtime replacement.

use std::collections::HashSet;
use std::sync::Arc;

use arc_swap::ArcSwap;
use bayou_core::{CompiledDefinition, Granularity, MetricId, ValueType};
use serde::Deserialize;
use uuid::Uuid;

use crate::auth::IngestionApiKeyHash;

pub const SNAPSHOT_SCHEMA_VERSION: u32 = 1;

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
pub struct RuntimeSnapshot {
    pub version: SnapshotVersion,
    pub definitions: Arc<[CompiledDefinition]>,
    pub ingestion_api_keys: Arc<[IngestionApiKeyHash]>,
}

impl RuntimeSnapshot {
    #[must_use]
    pub fn empty() -> Self {
        Self {
            version: SnapshotVersion::ZERO,
            definitions: Arc::from([]),
            ingestion_api_keys: Arc::from([]),
        }
    }

    #[must_use]
    pub fn new(version: u64, definitions: Vec<CompiledDefinition>) -> Self {
        Self::new_with_api_keys(version, definitions, Vec::new())
    }

    #[must_use]
    pub fn new_with_api_keys(
        version: u64,
        definitions: Vec<CompiledDefinition>,
        ingestion_api_keys: Vec<IngestionApiKeyHash>,
    ) -> Self {
        Self {
            version: SnapshotVersion(version),
            definitions: definitions.into(),
            ingestion_api_keys: ingestion_api_keys.into(),
        }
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

    /// Replace with a newer snapshot. Kept as a convenience for in-process
    /// fixtures; production polling inspects [`Self::install_if_newer`]'s outcome.
    pub fn swap(&self, next: RuntimeSnapshot) {
        let _ = self.install_if_newer(next);
    }

    /// Install only when `next` is newer than the snapshot currently visible.
    /// The narrow lock makes the version check and pointer store one monotonic
    /// operation while leaving request-side loads lock-free.
    pub fn install_if_newer(&self, next: RuntimeSnapshot) -> SnapshotInstallOutcome {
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
    definitions: Vec<WireDefinition>,
    ingestion_api_keys: Vec<WireIngestionApiKey>,
}

#[derive(Debug, Deserialize)]
struct WireIngestionApiKey {
    id: Uuid,
    sha256: String,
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
    #[error("definition {definition_id} expression compilation failed: {message}")]
    Expression {
        definition_id: Uuid,
        message: String,
    },
}

impl TryFrom<WireSnapshot> for RuntimeSnapshot {
    type Error = SnapshotBuildError;

    fn try_from(wire: WireSnapshot) -> Result<Self, Self::Error> {
        if wire.schema_version != SNAPSHOT_SCHEMA_VERSION {
            return Err(SnapshotBuildError::SchemaVersion(wire.schema_version));
        }
        let version = SnapshotVersion(
            wire.snapshot_version
                .parse()
                .map_err(|_| SnapshotBuildError::SnapshotVersion(wire.snapshot_version.clone()))?,
        );
        let mut api_key_ids = HashSet::with_capacity(wire.ingestion_api_keys.len());
        let mut api_key_hashes = HashSet::with_capacity(wire.ingestion_api_keys.len());
        let mut ingestion_api_keys = Vec::with_capacity(wire.ingestion_api_keys.len());
        for api_key in wire.ingestion_api_keys {
            if !api_key_ids.insert(api_key.id) {
                return Err(SnapshotBuildError::DuplicateApiKey(api_key.id));
            }
            let hash = IngestionApiKeyHash::from_hex(&api_key.sha256).map_err(|error| {
                SnapshotBuildError::ApiKeyHash {
                    id: api_key.id,
                    message: error.to_string(),
                }
            })?;
            if !api_key_hashes.insert(hash) {
                return Err(SnapshotBuildError::DuplicateApiKeyHash);
            }
            ingestion_api_keys.push(hash);
        }

        let mut definition_ids = HashSet::with_capacity(wire.definitions.len());
        let mut metric_ids = HashSet::with_capacity(wire.definitions.len());
        let mut definitions = Vec::with_capacity(wire.definitions.len());

        for definition in wire.definitions {
            if !definition_ids.insert(definition.definition_id) {
                return Err(SnapshotBuildError::DuplicateDefinition(
                    definition.definition_id,
                ));
            }
            if !metric_ids.insert(definition.metric_id) {
                return Err(SnapshotBuildError::DuplicateMetric(definition.metric_id));
            }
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
            definitions.push(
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
                })?,
            );
        }

        Ok(Self {
            version,
            definitions: definitions.into(),
            ingestion_api_keys: ingestion_api_keys.into(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
