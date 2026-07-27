//! The request body: parsed once for element boundaries, converted per element.
//!
//! This module is the whole of plan.md § *Partial Failure*, and it is
//! deliberately free of axum, of ClickHouse, and of a clock, so the contract it
//! implements is testable without any of them.
//!
//! # The one-parse / per-element split, and why it is a constraint
//!
//! [`Batch::parse`] parses the body **once**, as JSON. That single parse does
//! exactly one job: establish element boundaries. If it fails, or the top level
//! is neither an object nor an array, the whole request is rejected — element
//! boundaries cannot be recovered from a body that did not parse, so there is
//! nothing to report per element.
//!
//! Every element is then examined **individually**, and a per-element failure
//! rejects that element alone.
//!
//! plan.md calls this out as a constraint on the implementation rather than an
//! incidental detail of one: deserializing the array as a single typed
//! `Vec<...>` looks like the obvious optimization and is **incompatible with
//! the contract**, because one unconvertible element anywhere in the array
//! fails the whole body and takes every valid event in it along. In Phase 1 the
//! per-element step is only the object check; in Phase 2 it becomes conversion
//! into Zen's `Variable`, which is where the temptation to batch it actually
//! bites. The shape is written this way now so that later step slots in without
//! renegotiating the contract.
//!
//! # The known limit of a `serde_json::Value` boundary parse
//!
//! `Value`'s number model is `f64`/`i64`/`u64`, so a JSON number beyond `f64` —
//! `1e400` — is a **parse** error, and a parse error is a whole-request `400`
//! by the rule above. One such number therefore does take a whole batch with
//! it. This is a real limit, it is accepted for this phase, and it is not the
//! thing plan.md forbids: the prohibition is on batching the per-element
//! *conversion*, which is not done here.
//!
//! Fixing it means moving the boundary parse to `serde_json::value::RawValue`,
//! which validates structure while deferring number conversion, and converting
//! each element separately. That is exactly the machinery Phase 2 needs anyway
//! for `Variable`, and it is when plan.md's second reason code,
//! `numeric_out_of_range`, is specified to appear. Building half of it now
//! would ship a reason code without the behaviour it names, so the limit stays
//! documented rather than half-patched.
//!
//! Note the asymmetry while it stands: overflow fails the request, whereas
//! underflow (`1e-400`) silently becomes `0.0` and a 30-digit integer silently
//! becomes the nearest `f64`. Phase 2's single code covers both directions.

use bayou_core::JsonKind;
use serde::Serialize;
use serde_json::Value;

/// The most events one request may carry.
///
/// Producers are advised to batch (plan.md § *Event Model*), so the cap exists
/// to bound per-request work rather than to discourage batching. Exceeding it
/// is a rejection with a stable reason code, never a truncation: silently
/// dropping the tail would look like a successful ingest to a producer that
/// does not read the body, and the events would be gone.
pub const MAX_EVENTS_PER_REQUEST: usize = 10_000;

/// Phase 1's only element-level reason code.
///
/// plan.md defines a second, `numeric_out_of_range`, which arrives with
/// `Variable` conversion in Phase 2. It must not appear here: reporting a code
/// for a check this phase does not perform would tell a producer its number was
/// examined when it was not.
pub const EVENT_MUST_BE_OBJECT: &str = "event_must_be_object";

/// One rejected element, reported by its **original** array index.
///
/// The index is the position in the body the producer sent, not a position in
/// any filtered list — it is the only thing that lets a caller find the event
/// it needs to fix.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RejectedEvent {
    pub index: usize,
    pub code: &'static str,
}

/// One accepted element: a JSON object, with the array index it came from.
#[derive(Debug, Clone, PartialEq)]
pub struct Event {
    index: usize,
    value: Value,
}

impl Event {
    /// The element's position in the array the producer sent.
    #[must_use]
    pub const fn index(&self) -> usize {
        self.index
    }

    /// The event body. Always [`Value::Object`].
    #[must_use]
    pub const fn value(&self) -> &Value {
        &self.value
    }
}

/// A parsed request body.
#[derive(Debug, Clone, PartialEq)]
pub struct Batch {
    events: Vec<Event>,
    rejected: Vec<RejectedEvent>,
}

impl Batch {
    /// Parse a request body into elements.
    ///
    /// # Errors
    ///
    /// Returns [`BatchError`] when the whole request must be rejected: the body
    /// is not JSON, its top level is neither an object nor an array, or it
    /// carries more than [`MAX_EVENTS_PER_REQUEST`] elements. Element-level
    /// failures are not errors — they come back in [`Batch::rejected`].
    pub fn parse(body: &[u8]) -> Result<Self, BatchError> {
        // The single parse. Everything after this point works on elements that
        // already exist, so a failure below can be attributed to one of them.
        let document: Value = serde_json::from_slice(body).map_err(|e| BatchError::NotJson {
            message: e.to_string(),
        })?;

        let elements: Vec<Value> = match document {
            // A bare object is a single-event batch, so trivial producers stay
            // trivial (plan.md § Event Model).
            Value::Object(_) => vec![document],
            Value::Array(elements) => elements,
            other => {
                return Err(BatchError::NotObjectOrArray {
                    kind: JsonKind::of(&other),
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

        // Individually. Never as one typed deserialization of the whole array.
        for (index, element) in elements.into_iter().enumerate() {
            match element {
                Value::Object(_) => events.push(Event {
                    index,
                    value: element,
                }),
                _ => rejected.push(RejectedEvent {
                    index,
                    code: EVENT_MUST_BE_OBJECT,
                }),
            }
        }

        Ok(Self { events, rejected })
    }

    /// The elements that converted.
    #[must_use]
    pub fn events(&self) -> &[Event] {
        &self.events
    }

    /// How many elements converted. The `accepted` count in the response.
    #[must_use]
    pub fn accepted(&self) -> usize {
        self.events.len()
    }

    /// The elements that did not, by original index and reason code.
    #[must_use]
    pub fn rejected(&self) -> &[RejectedEvent] {
        &self.rejected
    }

    /// Take the rejections, for building the response without cloning.
    #[must_use]
    pub fn into_rejected(self) -> Vec<RejectedEvent> {
        self.rejected
    }
}

/// Why a whole request was rejected.
///
/// Distinct from a [`RejectedEvent`] by construction: everything here is a
/// property of the request, not of an element, so nothing in it can be reported
/// per index.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum BatchError {
    /// The body is not JSON. Element boundaries do not exist to report against.
    #[error("request body is not valid JSON: {message}")]
    NotJson { message: String },

    /// The body parsed, but its top level is a scalar.
    #[error("request body must be a JSON object or an array of them; this one is {kind}")]
    NotObjectOrArray { kind: JsonKind },

    /// More elements than [`MAX_EVENTS_PER_REQUEST`].
    #[error("request carries {count} events; the limit is {limit} per request")]
    TooManyEvents { count: usize, limit: usize },
}

impl BatchError {
    /// A stable reason code for the response body.
    #[must_use]
    pub const fn code(&self) -> &'static str {
        match self {
            Self::NotJson { .. } => "body_not_json",
            Self::NotObjectOrArray { .. } => "body_must_be_object_or_array",
            Self::TooManyEvents { .. } => "batch_too_large",
        }
    }

    /// The HTTP status this rejection is reported with.
    ///
    /// `413` for the cap because it describes a request that is too big rather
    /// than one that is malformed — a producer's fix is to split the batch, not
    /// to correct its JSON, and the two should not present identically.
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

    // -----------------------------------------------------------------------
    // Body shape
    // -----------------------------------------------------------------------

    #[test]
    fn a_bare_object_is_accepted_as_a_single_event_batch() {
        let batch = parse(r#"{"eventName":"foo","duration_ms":42}"#).unwrap();
        assert_eq!(batch.accepted(), 1);
        assert!(batch.rejected().is_empty());
        assert_eq!(batch.events()[0].index(), 0);
        assert_eq!(batch.events()[0].value()["duration_ms"], 42);
    }

    #[test]
    fn an_array_of_objects_is_accepted_in_order() {
        let batch = parse(r#"[{"a":1},{"a":2},{"a":3}]"#).unwrap();
        assert_eq!(batch.accepted(), 3);
        assert!(batch.rejected().is_empty());
        let seen: Vec<i64> = batch
            .events()
            .iter()
            .map(|e| e.value()["a"].as_i64().unwrap())
            .collect();
        assert_eq!(seen, vec![1, 2, 3]);
        assert_eq!(
            batch.events().iter().map(Event::index).collect::<Vec<_>>(),
            vec![0, 1, 2]
        );
    }

    #[test]
    fn an_empty_array_is_a_valid_batch_of_nothing() {
        // Not an error: a producer with nothing to send has sent nothing wrong.
        let batch = parse("[]").unwrap();
        assert_eq!(batch.accepted(), 0);
        assert!(batch.rejected().is_empty());
    }

    #[test]
    fn an_event_may_carry_any_keys_at_all() {
        // plan.md § Event Model: no envelope, no required fields. An event with
        // no keys is still an event.
        let batch = parse(r#"[{},{"nested":{"deep":[1,2,{"x":null}]}}]"#).unwrap();
        assert_eq!(batch.accepted(), 2);
        assert!(batch.rejected().is_empty());
    }

    // -----------------------------------------------------------------------
    // Whole-request rejection: boundaries cannot be recovered
    // -----------------------------------------------------------------------

    #[test]
    fn an_unparseable_body_rejects_the_whole_request() {
        let err = parse(r#"[{"a":1},{"a":"#).unwrap_err();
        assert_eq!(err.code(), "body_not_json");
        assert_eq!(err.http_status(), 400);
        assert!(matches!(err, BatchError::NotJson { .. }));
    }

    #[test]
    fn an_empty_body_rejects_the_whole_request() {
        let err = Batch::parse(b"").unwrap_err();
        assert_eq!(err.code(), "body_not_json");
        assert_eq!(err.http_status(), 400);
    }

    #[test]
    fn trailing_content_after_a_valid_document_rejects_the_whole_request() {
        // `{"a":1}{"a":2}` is two documents, not a batch. Accepting the first
        // and discarding the rest would silently lose events.
        let err = parse(r#"{"a":1}{"a":2}"#).unwrap_err();
        assert_eq!(err.code(), "body_not_json");
    }

    #[test]
    fn a_top_level_scalar_rejects_the_whole_request_and_names_its_type() {
        for (body, kind) in [
            ("42", JsonKind::Number),
            (r#""a string""#, JsonKind::String),
            ("true", JsonKind::Bool),
            ("null", JsonKind::Null),
        ] {
            let err = parse(body).unwrap_err();
            assert_eq!(err.code(), "body_must_be_object_or_array", "body {body}");
            assert_eq!(err.http_status(), 400);
            assert_eq!(err, BatchError::NotObjectOrArray { kind });
            assert!(err.to_string().contains(kind.as_str()), "{err}");
        }
    }

    // -----------------------------------------------------------------------
    // Element-level rejection: filtered, not fatal
    // -----------------------------------------------------------------------

    #[test]
    fn a_non_object_element_is_rejected_alone_by_its_original_index() {
        let batch = parse(r#"[{"a":1},7,{"a":2},"x",{"a":3}]"#).unwrap();
        assert_eq!(batch.accepted(), 3);
        assert_eq!(
            batch.rejected(),
            &[
                RejectedEvent {
                    index: 1,
                    code: EVENT_MUST_BE_OBJECT
                },
                RejectedEvent {
                    index: 3,
                    code: EVENT_MUST_BE_OBJECT
                },
            ]
        );
        // The surviving events keep the indices they arrived with, so a caller
        // can line the response up against the body it sent.
        assert_eq!(
            batch.events().iter().map(Event::index).collect::<Vec<_>>(),
            vec![0, 2, 4]
        );
    }

    #[test]
    fn every_non_object_json_type_is_an_invalid_element() {
        let batch = parse(r#"[null,true,1,1.5,"s",[],[1,2],{"ok":true}]"#).unwrap();
        assert_eq!(batch.accepted(), 1);
        assert_eq!(
            batch.rejected().iter().map(|r| r.index).collect::<Vec<_>>(),
            vec![0, 1, 2, 3, 4, 5, 6]
        );
        assert!(
            batch
                .rejected()
                .iter()
                .all(|r| r.code == "event_must_be_object")
        );
    }

    #[test]
    fn a_nested_array_is_not_a_batch_of_events() {
        // `[[{"a":1}]]` is one element and that element is an array. Flattening
        // it would invent an event boundary the producer did not write.
        let batch = parse(r#"[[{"a":1}]]"#).unwrap();
        assert_eq!(batch.accepted(), 0);
        assert_eq!(batch.rejected().len(), 1);
        assert_eq!(batch.rejected()[0].index, 0);
    }

    #[test]
    fn a_batch_of_only_invalid_elements_is_still_a_parsed_batch() {
        // Nothing to write, but the request itself was well formed and the
        // producer gets per-index feedback rather than an opaque 400.
        let batch = parse("[1,2,3]").unwrap();
        assert_eq!(batch.accepted(), 0);
        assert_eq!(batch.rejected().len(), 3);
    }

    #[test]
    fn one_bad_element_never_costs_a_large_batch_its_valid_events() {
        // The reason the contract exists: one invalid element in a batch of
        // 1,000 must not force a retry of the 999 valid ones.
        let mut elements: Vec<String> = (0..1000).map(|i| format!(r#"{{"v":{i}}}"#)).collect();
        elements[41] = "\"not an object\"".to_owned();
        let batch = parse(&format!("[{}]", elements.join(","))).unwrap();

        assert_eq!(batch.accepted(), 999);
        assert_eq!(
            batch.rejected(),
            &[RejectedEvent {
                index: 41,
                code: EVENT_MUST_BE_OBJECT
            }]
        );
    }

    #[test]
    fn phase_one_never_emits_an_element_level_code_other_than_event_must_be_object() {
        // `numeric_out_of_range` belongs to Phase 2's Variable conversion.
        // Emitting it here would claim a check this phase never performs.
        let batch = parse(r#"[1,{"a":1},"x",[],null,{"b":2}]"#).unwrap();
        assert!(!batch.rejected().is_empty());
        assert!(
            batch
                .rejected()
                .iter()
                .all(|r| r.code == EVENT_MUST_BE_OBJECT),
            "phase 1 has exactly one element-level reason code"
        );
    }

    /// A number beyond `f64` fails the **boundary parse**, so it is a
    /// whole-request `400`, not an element rejection.
    ///
    /// This is the documented Phase 1 limit, and it is deliberate rather than
    /// overlooked. `serde_json`'s number model is `f64`/`i64`/`u64`, so
    /// `1e400` is a parse error and plan.md's rule for a parse error is
    /// unambiguous: reject the whole request, because element boundaries
    /// cannot be recovered. Reporting it per element would require Phase 2's
    /// `numeric_out_of_range`, and that code is specified to arrive together
    /// with the mechanism that makes per-element reporting possible — a
    /// boundary parse that defers number conversion (`RawValue`) and converts
    /// each element into Zen's `Variable` on its own. Inventing half of that
    /// now would ship the code without the behaviour it names.
    #[test]
    fn a_number_beyond_f64_fails_the_whole_request_which_is_this_phases_known_limit() {
        let err = parse(r#"[{"a":1},{"a":1e400},{"a":2}]"#).unwrap_err();
        assert_eq!(err.code(), "body_not_json");
        assert_eq!(err.http_status(), 400);
        assert!(err.to_string().contains("out of range"), "{err}");
    }

    #[test]
    fn a_number_that_merely_underflows_or_loses_precision_is_accepted() {
        // Only overflow to infinity fails the parse. Underflow becomes zero and
        // a wide integer becomes the nearest f64 — both silently, which is the
        // other half of what Phase 2's `numeric_out_of_range` is for.
        let batch = parse(r#"[{"v":1e-400},{"v":123456789012345678901234567890}]"#).unwrap();
        assert_eq!(batch.accepted(), 2);
        assert_eq!(batch.events()[0].value()["v"], 0.0);
    }

    // -----------------------------------------------------------------------
    // The cap
    // -----------------------------------------------------------------------

    #[test]
    fn a_batch_at_the_cap_is_accepted() {
        let body = format!("[{}]", vec![r#"{"v":1}"#; MAX_EVENTS_PER_REQUEST].join(","));
        let batch = parse(&body).unwrap();
        assert_eq!(batch.accepted(), MAX_EVENTS_PER_REQUEST);
    }

    #[test]
    fn a_batch_over_the_cap_is_rejected_rather_than_truncated() {
        let over = MAX_EVENTS_PER_REQUEST + 1;
        let body = format!("[{}]", vec![r#"{"v":1}"#; over].join(","));
        let err = parse(&body).unwrap_err();

        assert_eq!(
            err,
            BatchError::TooManyEvents {
                count: over,
                limit: MAX_EVENTS_PER_REQUEST,
            }
        );
        assert_eq!(err.code(), "batch_too_large");
        assert_eq!(err.http_status(), 413);
        let rendered = err.to_string();
        assert!(rendered.contains(&over.to_string()), "{rendered}");
        assert!(
            rendered.contains(&MAX_EVENTS_PER_REQUEST.to_string()),
            "{rendered}"
        );
    }

    #[test]
    fn the_cap_counts_elements_including_invalid_ones() {
        // Counting only the valid ones would let a producer smuggle an
        // unbounded array past the cap by filling it with scalars.
        let over = MAX_EVENTS_PER_REQUEST + 1;
        let body = format!("[{}]", vec!["1"; over].join(","));
        assert!(matches!(
            parse(&body).unwrap_err(),
            BatchError::TooManyEvents { .. }
        ));
    }

    #[test]
    fn the_cap_is_the_number_plan_md_and_the_brief_fixed() {
        assert_eq!(MAX_EVENTS_PER_REQUEST, 10_000);
    }

    // -----------------------------------------------------------------------
    // Reason codes are an interface
    // -----------------------------------------------------------------------

    #[test]
    fn every_request_level_reason_code_is_distinct_and_stable() {
        let codes = [
            BatchError::NotJson {
                message: String::new(),
            }
            .code(),
            BatchError::NotObjectOrArray {
                kind: JsonKind::Number,
            }
            .code(),
            BatchError::TooManyEvents { count: 1, limit: 0 }.code(),
        ];
        assert_eq!(
            codes,
            [
                "body_not_json",
                "body_must_be_object_or_array",
                "batch_too_large"
            ]
        );
        let distinct: std::collections::BTreeSet<_> = codes.iter().collect();
        assert_eq!(distinct.len(), codes.len());
    }

    #[test]
    fn a_rejected_element_serializes_to_the_shape_plan_md_specifies() {
        let json = serde_json::to_value(RejectedEvent {
            index: 41,
            code: EVENT_MUST_BE_OBJECT,
        })
        .unwrap();
        assert_eq!(
            json,
            serde_json::json!({"index": 41, "code": "event_must_be_object"})
        );
    }
}
