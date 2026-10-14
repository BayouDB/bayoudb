//! Raw JSON boundary parsing followed by independent Zen `Variable` conversion.

use bayou_core::JsonKind;
use serde::Serialize;
use serde_json::value::RawValue;
use zen_types::variable::Variable;

pub const MAX_EVENTS_PER_REQUEST: usize = 10_000;
pub const EVENT_MUST_BE_OBJECT: &str = "event_must_be_object";
pub const NUMERIC_OUT_OF_RANGE: &str = "numeric_out_of_range";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RejectedEvent {
    pub index: usize,
    pub code: &'static str,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Event {
    index: usize,
    value: Variable,
    raw: Box<str>,
}

impl Event {
    #[must_use]
    pub const fn index(&self) -> usize {
        self.index
    }

    #[must_use]
    pub const fn value(&self) -> &Variable {
        &self.value
    }

    /// Original per-element JSON text, preserved exactly for sampling.
    #[must_use]
    pub const fn raw(&self) -> &str {
        &self.raw
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Batch {
    events: Vec<Event>,
    rejected: Vec<RejectedEvent>,
}

impl Batch {
    pub fn parse(body: &[u8]) -> Result<Self, BatchError> {
        let first = body
            .iter()
            .copied()
            .find(|byte| !byte.is_ascii_whitespace())
            .ok_or_else(|| BatchError::NotJson {
                message: "EOF while parsing a value".to_owned(),
            })?;

        let elements: Vec<Box<RawValue>> = match first {
            b'{' => vec![serde_json::from_slice(body).map_err(not_json)?],
            b'[' => serde_json::from_slice(body).map_err(not_json)?,
            _ => {
                // Validate the complete document before classifying it. This
                // keeps malformed scalars/trailing bytes as `body_not_json`.
                let raw: Box<RawValue> = serde_json::from_slice(body).map_err(not_json)?;
                return Err(BatchError::NotObjectOrArray {
                    kind: raw_kind(raw.get()),
                });
            }
        };

        if elements.len() > MAX_EVENTS_PER_REQUEST {
            return Err(BatchError::TooManyEvents {
                count: elements.len(),
                limit: MAX_EVENTS_PER_REQUEST,
            });
        }

        let mut events = Vec::with_capacity(elements.len());
        let mut rejected = Vec::new();
        for (index, raw) in elements.into_iter().enumerate() {
            if raw.get().trim_start().as_bytes().first() != Some(&b'{') {
                rejected.push(RejectedEvent {
                    index,
                    code: EVENT_MUST_BE_OBJECT,
                });
                continue;
            }
            match serde_json::from_str::<crate::event_json::ExactVariable>(raw.get()) {
                Ok(crate::event_json::ExactVariable(value)) if value.is_object() => {
                    events.push(Event {
                        index,
                        value,
                        raw: raw.get().into(),
                    })
                }
                _ => rejected.push(RejectedEvent {
                    index,
                    code: NUMERIC_OUT_OF_RANGE,
                }),
            }
        }

        Ok(Self { events, rejected })
    }

    #[must_use]
    pub fn events(&self) -> &[Event] {
        &self.events
    }
    #[must_use]
    pub fn accepted(&self) -> usize {
        self.events.len()
    }
    #[must_use]
    pub fn rejected(&self) -> &[RejectedEvent] {
        &self.rejected
    }
    #[must_use]
    pub fn into_rejected(self) -> Vec<RejectedEvent> {
        self.rejected
    }
}

fn not_json(error: serde_json::Error) -> BatchError {
    BatchError::NotJson {
        message: error.to_string(),
    }
}

fn raw_kind(raw: &str) -> JsonKind {
    match raw.trim_start().as_bytes().first().copied() {
        Some(b'"') => JsonKind::String,
        Some(b't' | b'f') => JsonKind::Bool,
        Some(b'n') => JsonKind::Null,
        Some(b'[') => JsonKind::Array,
        Some(b'{') => JsonKind::Object,
        _ => JsonKind::Number,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum BatchError {
    #[error("request body is not valid JSON: {message}")]
    NotJson { message: String },
    #[error("request body must be a JSON object or an array of them; this one is {kind}")]
    NotObjectOrArray { kind: JsonKind },
    #[error("request carries {count} events; the limit is {limit} per request")]
    TooManyEvents { count: usize, limit: usize },
}

impl BatchError {
    #[must_use]
    pub const fn code(&self) -> &'static str {
        match self {
            Self::NotJson { .. } => "body_not_json",
            Self::NotObjectOrArray { .. } => "body_must_be_object_or_array",
            Self::TooManyEvents { .. } => "batch_too_large",
        }
    }

    #[must_use]
    pub const fn http_status(&self) -> u16 {
        match self {
            Self::NotJson { .. } | Self::NotObjectOrArray { .. } => 400,
            Self::TooManyEvents { .. } => 413,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(body: &str) -> Result<Batch, BatchError> {
        Batch::parse(body.as_bytes())
    }

    #[test]
    fn sampling_boundary_preserves_original_element_text() {
        let batch = parse(r#"[ { "amount": 49.500, "escaped": "a\\nb" } ]"#).unwrap();
        assert_eq!(
            batch.events()[0].raw(),
            r#"{ "amount": 49.500, "escaped": "a\\nb" }"#
        );
    }

    #[test]
    fn bare_object_and_array_convert_to_variables_with_original_indices() {
        let bare = parse(r#"{"value":42.5}"#).unwrap();
        assert_eq!(bare.accepted(), 1);
        assert_eq!(
            bare.events()[0]
                .value()
                .dot("value")
                .unwrap()
                .as_number()
                .unwrap()
                .to_string(),
            "42.5"
        );

        let array = parse(r#"[{"v":1},7,{"v":2}]"#).unwrap();
        assert_eq!(
            array.events().iter().map(Event::index).collect::<Vec<_>>(),
            vec![0, 2]
        );
        assert_eq!(
            array.rejected(),
            &[RejectedEvent {
                index: 1,
                code: EVENT_MUST_BE_OBJECT
            }]
        );
    }

    #[test]
    fn overflow_and_underflow_reject_only_their_elements() {
        let batch = parse(r#"[{"v":1},{"v":1e400},{"v":2},{"v":1e-400},{"v":3}]"#).unwrap();
        assert_eq!(
            batch.events().iter().map(Event::index).collect::<Vec<_>>(),
            vec![0, 2, 4]
        );
        assert_eq!(
            batch.rejected(),
            &[
                RejectedEvent {
                    index: 1,
                    code: NUMERIC_OUT_OF_RANGE
                },
                RejectedEvent {
                    index: 3,
                    code: NUMERIC_OUT_OF_RANGE
                },
            ]
        );
    }

    #[test]
    fn exact_numbers_are_checked_at_every_depth_without_rounding() {
        let batch = parse(
            r#"[
            {"v":{"nested":[1.1e-28]}},
            {"v":0.12345678901234567890123456789},
            {"v":792281625142643375935439503350e-1},
            {"v":1e-28,"text":"1e-400","zero":-0e-400},
            {"v":79228162514264337593543950336},
            {"v":42.5000},
            {"$serde_json::private::Number":"42"}
        ]"#,
        )
        .unwrap();
        assert_eq!(
            batch.events().iter().map(Event::index).collect::<Vec<_>>(),
            vec![2, 3, 5]
        );
        assert_eq!(
            batch.rejected().iter().map(|r| r.index).collect::<Vec<_>>(),
            vec![0, 1, 4, 6]
        );
        assert!(
            batch
                .rejected()
                .iter()
                .all(|r| r.code == NUMERIC_OUT_OF_RANGE)
        );
        assert_eq!(
            batch.events()[0]
                .value()
                .dot("v")
                .unwrap()
                .as_number()
                .unwrap(),
            rust_decimal::Decimal::MAX
        );
        assert_eq!(
            batch.events()[2]
                .value()
                .dot("v")
                .unwrap()
                .as_number()
                .unwrap()
                .normalize()
                .to_string(),
            "42.5"
        );
    }

    #[test]
    fn a_non_object_huge_number_is_still_event_must_be_object() {
        let batch = parse(r#"[{"v":1},1e400,{"v":2}]"#).unwrap();
        assert_eq!(batch.accepted(), 2);
        assert_eq!(
            batch.rejected(),
            &[RejectedEvent {
                index: 1,
                code: EVENT_MUST_BE_OBJECT
            }]
        );
    }

    #[test]
    fn malformed_json_and_trailing_content_reject_the_whole_request() {
        for body in [r#"[{"v":1},{"v":"#, r#"{"v":1}{"v":2}"#] {
            assert_eq!(parse(body).unwrap_err().code(), "body_not_json");
        }
    }

    #[test]
    fn top_level_scalars_are_valid_json_but_not_batches() {
        for body in ["42", r#""x""#, "true", "null"] {
            assert_eq!(
                parse(body).unwrap_err().code(),
                "body_must_be_object_or_array"
            );
        }
    }

    #[test]
    fn the_event_cap_counts_rejected_elements_too() {
        let over = MAX_EVENTS_PER_REQUEST + 1;
        let body = format!("[{}]", vec!["1"; over].join(","));
        assert!(
            matches!(parse(&body), Err(BatchError::TooManyEvents { count, .. }) if count == over)
        );
    }

    #[test]
    fn fractional_decimal_input_is_not_truncated() {
        let batch = parse(r#"{"value":42.5}"#).unwrap();
        assert_eq!(
            batch.events()[0]
                .value()
                .dot("value")
                .unwrap()
                .as_number()
                .unwrap()
                .to_string(),
            "42.5"
        );
    }
}
