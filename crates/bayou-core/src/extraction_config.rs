//! Compiled label and timestamp extraction configuration.

use chrono::DateTime;
use rust_decimal::prelude::ToPrimitive as _;
use zen_types::variable::Variable;

use crate::{LabelSet, StaticPath, StaticPathParseError};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ExtractionScope {
    Event,
    Item,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompiledLabel {
    name: String,
    path: StaticPath,
    scope: ExtractionScope,
}

impl CompiledLabel {
    pub fn compile(
        name: &str,
        path: &str,
        scope: ExtractionScope,
    ) -> Result<Self, LabelCompileError> {
        if name.trim().is_empty() {
            return Err(LabelCompileError::EmptyName);
        }
        Ok(Self {
            name: name.to_owned(),
            path: StaticPath::parse(path).map_err(LabelCompileError::Path)?,
            scope,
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

    #[must_use]
    pub const fn scope(&self) -> ExtractionScope {
        self.scope
    }

    #[must_use]
    pub const fn source(&self) -> ExtractionScope {
        self.scope
    }

    pub(crate) fn extract(
        &self,
        event: &Variable,
        item: Option<&Variable>,
    ) -> Option<(String, String)> {
        let source = match self.scope {
            ExtractionScope::Event => event,
            ExtractionScope::Item => item?,
        };
        let value = self.path.read(source)?;
        let rendered = match value {
            Variable::String(value) => value.as_str().to_owned(),
            Variable::Bool(value) => value.to_string(),
            Variable::Number(value) if value.is_zero() => "0".to_owned(),
            Variable::Number(value) => value.normalize().to_string(),
            _ => return None,
        };
        Some((self.name.clone(), rendered))
    }
}

pub(crate) fn extract_labels(
    labels: &[CompiledLabel],
    event: &Variable,
    item: Option<&Variable>,
) -> Option<LabelSet> {
    labels
        .iter()
        .map(|label| label.extract(event, item))
        .collect::<Option<LabelSet>>()
}

pub(crate) fn extract_labels_for_scope(
    labels: &[CompiledLabel],
    scope: ExtractionScope,
    event: &Variable,
    item: Option<&Variable>,
) -> Option<LabelSet> {
    labels
        .iter()
        .filter(|label| label.scope == scope)
        .map(|label| label.extract(event, item))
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
        (TimestampEncoding::EpochMillis, Variable::Number(value)) => {
            // Floor before dividing so Decimal division cannot round a tiny
            // negative instant to zero. All writable times fit in i64 millis.
            u32::try_from(value.floor().to_i64()?.div_euclid(1_000)).ok()
        }
        (TimestampEncoding::Iso8601, Variable::String(value)) => {
            DateTime::parse_from_rfc3339(value)
                .ok()
                .and_then(|timestamp| u32::try_from(timestamp.timestamp()).ok())
        }
        _ => None,
    }
}
