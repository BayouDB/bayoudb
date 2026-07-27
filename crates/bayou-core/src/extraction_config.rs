//! Compiled label and timestamp extraction configuration.

use chrono::DateTime;
use rust_decimal::prelude::ToPrimitive as _;
use zen_types::variable::Variable;

use crate::{LabelSet, StaticPath, StaticPathParseError};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompiledLabel {
    name: String,
    path: StaticPath,
}

impl CompiledLabel {
    pub fn compile(name: &str, path: &str) -> Result<Self, LabelCompileError> {
        if name.trim().is_empty() {
            return Err(LabelCompileError::EmptyName);
        }
        Ok(Self {
            name: name.to_owned(),
            path: StaticPath::parse(path).map_err(LabelCompileError::Path)?,
        })
    }

    #[must_use]
    pub fn name(&self) -> &str {
        &self.name
    }

    #[must_use]
    pub fn path(&self) -> &StaticPath {
        &self.path
    }

    pub(crate) fn extract(&self, event: &Variable) -> Option<(String, String)> {
        let value = self.path.read(event)?;
        let rendered = match value {
            Variable::String(value) => value.as_ref().to_owned(),
            Variable::Bool(value) => value.to_string(),
            Variable::Number(value) if value.is_zero() => "0".to_owned(),
            Variable::Number(value) => value.normalize().to_string(),
            _ => return None,
        };
        Some((self.name.clone(), rendered))
    }
}

pub(crate) fn extract_labels(labels: &[CompiledLabel], event: &Variable) -> Option<LabelSet> {
    labels
        .iter()
        .map(|label| label.extract(event))
        .collect::<Option<LabelSet>>()
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum LabelCompileError {
    #[error("label name must not be empty")]
    EmptyName,
    #[error("label path is invalid: {0}")]
    Path(StaticPathParseError),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TimestampEncoding {
    EpochSeconds,
    EpochMillis,
    Iso8601,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TimestampFailurePolicy {
    WallClockFallback,
    RejectOutput,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TimestampSource {
    WallClock,
    Field {
        path: StaticPath,
        encoding: TimestampEncoding,
        on_failure: TimestampFailurePolicy,
    },
}

impl TimestampSource {
    pub fn field(
        path: &str,
        encoding: TimestampEncoding,
        on_failure: TimestampFailurePolicy,
    ) -> Result<Self, StaticPathParseError> {
        Ok(Self::Field {
            path: StaticPath::parse(path)?,
            encoding,
            on_failure,
        })
    }

    pub(crate) fn resolve(&self, event: &Variable, wall_clock: i64) -> Option<u32> {
        match self {
            Self::WallClock => u32::try_from(wall_clock).ok(),
            Self::Field {
                path,
                encoding,
                on_failure,
            } => parse_timestamp(path.read(event).as_ref(), *encoding).or_else(|| {
                (*on_failure == TimestampFailurePolicy::WallClockFallback)
                    .then(|| u32::try_from(wall_clock).ok())
                    .flatten()
            }),
        }
    }
}

fn parse_timestamp(value: Option<&Variable>, encoding: TimestampEncoding) -> Option<u32> {
    match (encoding, value?) {
        (TimestampEncoding::EpochSeconds, Variable::Number(value)) => value.floor().to_u32(),
        (TimestampEncoding::EpochMillis, Variable::Number(value)) => (value
            / rust_decimal::Decimal::from(1_000_u32))
        .floor()
        .to_u32(),
        (TimestampEncoding::Iso8601, Variable::String(value)) => {
            DateTime::parse_from_rfc3339(value)
                .ok()
                .and_then(|timestamp| u32::try_from(timestamp.timestamp()).ok())
        }
        _ => None,
    }
}
