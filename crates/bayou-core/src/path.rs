//! Static paths that traverse Zen `Variable` values directly.

use std::fmt;

use zen_types::variable::Variable;

/// A compiled dotted path such as `$.payload.region`.
///
/// This is intentionally separate from Phase 1's `JsonPath`: it reads typed
/// values directly from Zen's `Variable` and never serializes through serde.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct StaticPath {
    original: String,
    segments: Box<[String]>,
}

impl StaticPath {
    /// Parse a root-qualified static object path.
    pub fn parse(path: &str) -> Result<Self, StaticPathParseError> {
        let rest = path
            .strip_prefix('$')
            .ok_or(StaticPathParseError::MissingRoot)?;
        if rest.contains(['[', ']']) {
            return Err(StaticPathParseError::ArrayIndexUnsupported);
        }
        if rest.is_empty() {
            return Ok(Self {
                original: path.to_owned(),
                segments: Box::new([]),
            });
        }
        let body = rest
            .strip_prefix('.')
            .ok_or(StaticPathParseError::UnsupportedSyntax)?;
        let mut segments = Vec::new();
        for segment in body.split('.') {
            if segment.is_empty() {
                return Err(StaticPathParseError::EmptySegment);
            }
            if segment.contains('*') {
                return Err(StaticPathParseError::UnsupportedSyntax);
            }
            segments.push(segment.to_owned());
        }
        Ok(Self {
            original: path.to_owned(),
            segments: segments.into_boxed_slice(),
        })
    }

    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.original
    }

    #[must_use]
    pub fn segments(&self) -> &[String] {
        &self.segments
    }

    /// Read a value without a serde round trip.
    #[must_use]
    pub fn read(&self, event: &Variable) -> Option<Variable> {
        let mut current = event.clone();
        for segment in &self.segments {
            let Variable::Object(object) = current else {
                return None;
            };
            let next = object.borrow().get_str(segment.as_str())?.clone();
            current = next;
        }
        Some(current)
    }
}

impl fmt::Display for StaticPath {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.original)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum StaticPathParseError {
    #[error("path must start with `$`")]
    MissingRoot,
    #[error("path contains an empty segment")]
    EmptySegment,
    #[error("array indexing is not supported")]
    ArrayIndexUnsupported,
    #[error("unsupported path syntax")]
    UnsupportedSyntax,
}
