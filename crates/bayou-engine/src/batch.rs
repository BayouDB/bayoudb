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
pub struct Event<'a> {
    index: usize,
    value: Variable,
    raw: &'a str,
}

impl Event<'_> {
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
        self.raw
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Batch<'a> {
    events: Vec<Event<'a>>,
    rejected: Vec<RejectedEvent>,
}

impl<'a> Batch<'a> {
    pub fn parse(body: &'a [u8]) -> Result<Self, BatchError> {
        Ok(Self::convert(&Self::elements(body)?, 0))
    }

    pub(crate) fn elements(body: &[u8]) -> Result<Vec<&RawValue>, BatchError> {
        let first = body
            .iter()
            .copied()
            .find(|byte| !byte.is_ascii_whitespace())
            .ok_or_else(|| BatchError::NotJson {
                message: "EOF while parsing a value".to_owned(),
            })?;

        let elements: Vec<&RawValue> = match first {
            b'{' => vec![serde_json::from_slice(body).map_err(not_json)?],
            b'[' => serde_json::from_slice(body).map_err(not_json)?,
            _ => {
                // Validate the complete document before classifying it. This
                // keeps malformed scalars/trailing bytes as `body_not_json`.
                let raw: &RawValue = serde_json::from_slice(body).map_err(not_json)?;
                return Err(BatchError::NotObjectOrArray {
                    kind: raw_kind(raw.get()),
                });
            }
        };

        Self::check_size(elements.len())?;
        Ok(elements)
    }

    /// Parse an archive page without letting one record span element boundaries.
    pub(crate) fn parse_records(
        records: impl Iterator<Item = &'a str>,
    ) -> Result<Self, BatchError> {
        let elements = records
            .map(|record| serde_json::from_str::<&RawValue>(record).map_err(not_json))
            .collect::<Result<Vec<_>, _>>()?;
        Self::check_size(elements.len())?;
        Ok(Self::convert(&elements, 0))
    }

    fn check_size(count: usize) -> Result<(), BatchError> {
        if count > MAX_EVENTS_PER_REQUEST {
            return Err(BatchError::TooManyEvents {
                count,
                limit: MAX_EVENTS_PER_REQUEST,
            });
        }
        Ok(())
    }

    pub(crate) fn convert(elements: &[&'a RawValue], offset: usize) -> Self {
        let mut events = Vec::with_capacity(elements.len());
        let mut rejected = Vec::new();
        for (local, raw) in elements.iter().enumerate() {
            let index = offset + local;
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
                        raw: raw.get(),
                    })
                }
                _ => rejected.push(RejectedEvent {
                    index,
                    code: NUMERIC_OUT_OF_RANGE,
                }),
            }
        }

        Self { events, rejected }
    }

    #[must_use]
    pub fn events(&self) -> &[Event<'a>] {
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

    pub(crate) fn into_parts(self) -> (Vec<Event<'a>>, Vec<RejectedEvent>) {
        (self.events, self.rejected)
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

    fn parse(body: &str) -> Result<Batch<'_>, BatchError> {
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
        for body in [
            r#"[{"v":1},{"v":"#,
            r#"{"v":1}{"v":2}"#,
            r#"[{"v":1}] "tail""#,
        ] {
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

#[cfg(test)]
mod properties {
    use super::*;
    use bayou_core::StaticPath;
    use hegel::{TestCase, generators as gs};
    use rust_decimal::Decimal;

    #[hegel::test]
    fn exact_decimal_spellings_preserve_values_and_original_event_text(tc: TestCase) {
        let scale = tc.draw(gs::integers::<u32>().max_value(28));
        let coefficient = tc.draw(
            gs::integers::<i128>()
                .min_value(Decimal::MIN.mantissa())
                .max_value(Decimal::MAX.mantissa()),
        );
        let trailing = tc.draw(gs::integers::<u32>().min_value(1).max_value(8));
        let zeros = "0".repeat(trailing as usize);
        let numeric_path = StaticPath::parse("$.fields.x").unwrap();
        for (coefficient, scale) in [(coefficient, scale), (1, 28), (Decimal::MAX.mantissa(), 0)] {
            let a = format!(r#"{{"fields": {{"x": {coefficient}e-{scale}}}}}"#);
            let (whole, fraction) = if coefficient == 0 {
                ("0".to_owned(), zeros.as_str())
            } else {
                (format!("{coefficient}{zeros}"), "00")
            };
            let b = format!(
                r#"{{"fields": {{"x": {whole}.{fraction}E-{}}}}}"#,
                scale + trailing
            );
            let body = format!("[ {a}, null, {b} ]");
            let batch = Batch::parse(body.as_bytes()).unwrap();
            assert_eq!(
                batch.rejected(),
                &[RejectedEvent {
                    index: 1,
                    code: EVENT_MUST_BE_OBJECT
                }]
            );
            assert_eq!(batch.accepted(), 2);
            let expected = Variable::Number(Decimal::from_i128_with_scale(coefficient, scale));
            for (event, (index, raw)) in batch.events().iter().zip([(0, &a), (2, &b)]) {
                assert_eq!(event.index(), index);
                assert_eq!(event.raw(), raw);
                assert_eq!(numeric_path.read(event.value()), Some(expected.clone()));
            }
        }
    }

    #[hegel::test]
    fn batch_parse_accounts_for_each_generated_element_independently(tc: TestCase) {
        let kinds = tc.draw(gs::vecs(gs::integers::<u8>().max_value(4)).max_size(32));
        let text = tc.draw(gs::text().max_size(20));
        let quoted = serde_json::to_string(&text).unwrap();
        let exponent = tc.draw(gs::integers::<u8>().min_value(29).max_value(100));
        let elements: Vec<_> = kinds
            .iter()
            .enumerate()
            .map(|(i, kind)| match kind {
                0 => format!(r#"{{ "i" : {i}, "text" : {quoted} }}"#),
                1 => quoted.clone(),
                2 => format!(r#"{{"inner":[{{"n":1e-{exponent}}}]}}"#),
                3 => "[]".to_owned(),
                _ => format!(r#"{{"n":1e{exponent}}}"#),
            })
            .collect();
        let body = format!("[\n{}\n]", elements.join(",\n"));
        let batch = Batch::parse(body.as_bytes()).unwrap();
        let expected_events: Vec<_> = kinds
            .iter()
            .enumerate()
            .filter(|&(_, &kind)| kind == 0)
            .map(|(i, _)| (i, elements[i].as_str()))
            .collect();
        let expected_rejections: Vec<_> = kinds
            .iter()
            .enumerate()
            .filter(|&(_, &kind)| kind != 0)
            .map(|(index, &kind)| RejectedEvent {
                index,
                code: if kind == 2 || kind == 4 {
                    NUMERIC_OUT_OF_RANGE
                } else {
                    EVENT_MUST_BE_OBJECT
                },
            })
            .collect();
        assert_eq!(
            batch
                .events()
                .iter()
                .map(|event| (event.index(), event.raw()))
                .collect::<Vec<_>>(),
            expected_events
        );
        assert_eq!(batch.into_rejected(), expected_rejections);
    }
}
