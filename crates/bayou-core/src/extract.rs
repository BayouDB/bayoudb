//! JSON path parsing and numeric extraction.

use std::fmt;

use serde_json::Value;

/// A dotted path into an event, e.g. `$.some.field`.
///
/// Phase 1's whole extraction feature is "one JSON path to one numeric value",
/// so this is a parsed list of object keys and nothing more. Phase 2 replaces
/// it with real metric definitions evaluated by Zen.
///
/// # Known limitation: keys containing a dot are unaddressable
///
/// `.` is the only separator and there is no quoting or escaping, so a JSON
/// key that itself contains a dot cannot be named. `$.a.b` always means "key
/// `a`, then key `b`", never the single key `"a.b"`, and an event whose data
/// lives under a dotted key therefore yields
/// [`NumericExtraction::PathAbsent`] rather than an error — the path is
/// well-formed, it just does not resolve.
///
/// This is accepted for Phase 1 rather than fixed: dotted keys are rare, the
/// miss is counted like any other absent path, and Zen replaces this parser
/// wholesale in Phase 2, so a quoting syntax invented here would be thrown
/// away. It is called out because it is the one case where a *correct-looking*
/// definition silently extracts nothing forever.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsonPath {
    original: String,
    segments: Vec<String>,
}

impl JsonPath {
    /// Parse `$.a.b`. A bare `$` is the root document itself.
    ///
    /// # Errors
    ///
    /// Returns [`PathParseError`] for anything this Phase does not support.
    /// Unsupported syntax is an error at parse time rather than a miss at
    /// extraction time: a definition asking for `$.items[0]` would otherwise
    /// extract nothing, forever, and look identical to a field the producer
    /// never sent.
    pub fn parse(path: &str) -> Result<Self, PathParseError> {
        let rest = path.strip_prefix('$').ok_or(PathParseError::MissingRoot)?;

        // Checked before structure, so `$[0]` reports the array index rather
        // than a confusing "unsupported syntax".
        if rest.contains('[') || rest.contains(']') {
            return Err(PathParseError::ArrayIndexUnsupported);
        }

        if rest.is_empty() {
            return Ok(Self {
                original: path.to_owned(),
                segments: Vec::new(),
            });
        }

        let body = rest
            .strip_prefix('.')
            .ok_or(PathParseError::UnsupportedSyntax)?;

        let mut segments = Vec::new();
        for segment in body.split('.') {
            if segment.is_empty() {
                return Err(PathParseError::EmptySegment);
            }
            if segment.contains('*') {
                return Err(PathParseError::UnsupportedSyntax);
            }
            segments.push(segment.to_owned());
        }

        Ok(Self {
            original: path.to_owned(),
            segments,
        })
    }

    /// The object keys to walk, outermost first. Empty for the root path `$`.
    #[must_use]
    pub fn segments(&self) -> &[String] {
        &self.segments
    }

    /// The path as written, for error messages and observability labels.
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.original
    }
}

impl fmt::Display for JsonPath {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.original)
    }
}

/// Why a path string could not be used.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum PathParseError {
    #[error("path must start with `$`")]
    MissingRoot,
    #[error("path contains an empty segment")]
    EmptySegment,
    #[error("array indexing is not supported")]
    ArrayIndexUnsupported,
    #[error("unsupported path syntax")]
    UnsupportedSyntax,
}

/// The JSON type found at a path, for reporting a non-numeric value.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JsonKind {
    Null,
    Bool,
    Number,
    String,
    Array,
    Object,
}

impl JsonKind {
    /// A stable, low-cardinality name, safe as a metric label.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Null => "null",
            Self::Bool => "bool",
            Self::Number => "number",
            Self::String => "string",
            Self::Array => "array",
            Self::Object => "object",
        }
    }

    #[must_use]
    pub const fn of(value: &Value) -> Self {
        match value {
            Value::Null => Self::Null,
            Value::Bool(_) => Self::Bool,
            Value::Number(_) => Self::Number,
            Value::String(_) => Self::String,
            Value::Array(_) => Self::Array,
            Value::Object(_) => Self::Object,
        }
    }
}

impl fmt::Display for JsonKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// The outcome of looking for a number at a path.
///
/// Three outcomes, deliberately not two. Collapsing the misses into `Option`
/// would discard the distinction between "the producer never sent this field"
/// and "the producer sent a string where a number was expected" — the first is
/// usually a wrong definition, the second is usually a producer bug, and they
/// call for different responses. Phase 3 counts extraction failures by kind
/// (docs/architecture/operations.md, Observability), and a shape that threw the kind away now would be
/// retrofitted badly later.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum NumericExtraction {
    /// A number was found.
    Numeric(f64),
    /// Nothing exists at that path.
    PathAbsent,
    /// Something exists, but it is not a number.
    NotNumeric(JsonKind),
}

impl NumericExtraction {
    /// A stable, low-cardinality outcome name for observability counters.
    #[must_use]
    pub const fn outcome_label(&self) -> &'static str {
        match self {
            Self::Numeric(_) => "numeric",
            Self::PathAbsent => "path_absent",
            Self::NotNumeric(_) => "not_numeric",
        }
    }
}

/// Read the number at `path` in `event`.
///
/// A numeric-looking string is *not* coerced to a number. Coercion would make
/// the `not_numeric` counter under-report, hiding exactly the producer
/// inconsistency the counter exists to surface.
#[must_use]
pub fn extract_numeric(event: &Value, path: &JsonPath) -> NumericExtraction {
    let mut current = event;
    for segment in path.segments() {
        // A non-object here (a scalar, or an array, which Phase 1 cannot
        // index) means the path does not resolve. That is absence, not a type
        // error at the destination.
        let Some(object) = current.as_object() else {
            return NumericExtraction::PathAbsent;
        };
        let Some(next) = object.get(segment) else {
            return NumericExtraction::PathAbsent;
        };
        current = next;
    }

    match current {
        Value::Number(number) => match number.as_f64() {
            Some(value) => NumericExtraction::Numeric(value),
            // Unreachable without serde_json's `arbitrary_precision` feature,
            // which this crate does not enable. Reported rather than panicked
            // on, so enabling it downstream degrades instead of crashing.
            None => NumericExtraction::NotNumeric(JsonKind::Number),
        },
        other => NumericExtraction::NotNumeric(JsonKind::of(other)),
    }
}
