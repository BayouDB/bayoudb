//! Metric-series identity shared by Postgres, snapshots, and ClickHouse.

use std::fmt;
use std::str::FromStr;

/// UUID of one data-compatible metric-definition version.
///
/// This is distinct from the stable logical definition UUID. A breaking edit
/// mints a new `MetricId`; non-breaking edits retain it.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, serde::Serialize, serde::Deserialize,
)]
#[serde(transparent)]
pub struct MetricId(uuid::Uuid);

impl MetricId {
    #[must_use]
    pub const fn from_u128(value: u128) -> Self {
        Self(uuid::Uuid::from_u128(value))
    }

    #[must_use]
    pub const fn as_uuid(&self) -> &uuid::Uuid {
        &self.0
    }
}

impl fmt::Display for MetricId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

impl FromStr for MetricId {
    type Err = uuid::Error;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        value.parse().map(Self)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_uuid_text_round_trips() {
        let text = "00112233-4455-6677-8899-aabbccddeeff";
        let id: MetricId = text.parse().unwrap();
        assert_eq!(id.to_string(), text);
        assert_eq!(serde_json::to_string(&id).unwrap(), format!("\"{text}\""));
        assert_eq!(
            serde_json::from_str::<MetricId>(&format!("\"{text}\"")).unwrap(),
            id
        );
    }
}
