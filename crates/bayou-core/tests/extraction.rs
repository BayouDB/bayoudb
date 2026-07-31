//! Numeric extraction and JSON path parsing.

use bayou_core::{JsonKind, JsonPath, NumericExtraction, PathParseError, extract_numeric};
use serde_json::json;

fn path(s: &str) -> JsonPath {
    JsonPath::parse(s).expect("valid path")
}

// ---------------------------------------------------------------------------
// Path parsing
// ---------------------------------------------------------------------------

#[test]
fn a_path_parses_into_its_segments() {
    assert_eq!(
        path("$.duration_ms").segments().to_vec(),
        vec!["duration_ms"]
    );
    assert_eq!(
        path("$.some.field").segments().to_vec(),
        vec!["some", "field"]
    );
    assert_eq!(
        path("$.a.b.c.d").segments().to_vec(),
        vec!["a", "b", "c", "d"]
    );
}

#[test]
fn a_bare_dollar_is_the_root_document() {
    assert!(path("$").segments().is_empty());
}

#[test]
fn a_path_that_does_not_start_at_the_root_is_rejected() {
    assert_eq!(
        JsonPath::parse("duration_ms"),
        Err(PathParseError::MissingRoot)
    );
    assert_eq!(
        JsonPath::parse(".duration_ms"),
        Err(PathParseError::MissingRoot)
    );
    assert_eq!(JsonPath::parse(""), Err(PathParseError::MissingRoot));
}

#[test]
fn an_empty_segment_is_rejected_rather_than_silently_skipped() {
    assert_eq!(JsonPath::parse("$."), Err(PathParseError::EmptySegment));
    assert_eq!(JsonPath::parse("$.a."), Err(PathParseError::EmptySegment));
    assert_eq!(JsonPath::parse("$..a"), Err(PathParseError::EmptySegment));
}

#[test]
fn array_indexing_is_an_explicit_error_not_a_silent_miss() {
    // Phase 1 does not support arrays. A definition that asks for one must
    // fail loudly at parse time, not quietly extract nothing forever.
    assert_eq!(
        JsonPath::parse("$.items[0]"),
        Err(PathParseError::ArrayIndexUnsupported),
    );
    assert_eq!(
        JsonPath::parse("$.items[0].value"),
        Err(PathParseError::ArrayIndexUnsupported),
    );
    assert_eq!(
        JsonPath::parse("$[0]"),
        Err(PathParseError::ArrayIndexUnsupported)
    );
}

#[test]
fn a_wildcard_is_an_explicit_error() {
    assert_eq!(
        JsonPath::parse("$.a.*"),
        Err(PathParseError::UnsupportedSyntax)
    );
    assert_eq!(JsonPath::parse("$..*"), Err(PathParseError::EmptySegment));
}

// ---------------------------------------------------------------------------
// Extraction outcomes
// ---------------------------------------------------------------------------

#[test]
fn a_numeric_value_is_extracted() {
    let event = json!({"duration_ms": 42.5});
    assert_eq!(
        extract_numeric(&event, &path("$.duration_ms")),
        NumericExtraction::Numeric(42.5),
    );
}

#[test]
fn a_nested_numeric_value_is_extracted() {
    let event = json!({"some": {"field": 7}, "other": 1});
    assert_eq!(
        extract_numeric(&event, &path("$.some.field")),
        NumericExtraction::Numeric(7.0),
    );
}

#[test]
fn integers_negatives_and_zero_all_extract() {
    let event = json!({"i": 9007199254740993i64, "n": -3, "z": 0, "f": -0.125});
    assert_eq!(
        extract_numeric(&event, &path("$.n")),
        NumericExtraction::Numeric(-3.0),
    );
    assert_eq!(
        extract_numeric(&event, &path("$.z")),
        NumericExtraction::Numeric(0.0),
    );
    assert_eq!(
        extract_numeric(&event, &path("$.f")),
        NumericExtraction::Numeric(-0.125),
    );
    // Beyond f64's exact integer range the value is widened, not rejected;
    // the destination column is Float64.
    assert_eq!(
        extract_numeric(&event, &path("$.i")),
        NumericExtraction::Numeric(9007199254740992.0),
    );
}

#[test]
fn the_root_document_can_itself_be_the_value() {
    assert_eq!(
        extract_numeric(&json!(12), &path("$")),
        NumericExtraction::Numeric(12.0),
    );
    assert_eq!(
        extract_numeric(&json!({}), &path("$")),
        NumericExtraction::NotNumeric(JsonKind::Object),
    );
}

#[test]
fn an_absent_path_is_distinguishable_from_a_non_numeric_one() {
    // Phase 3 counts extraction failures by kind (docs/architecture/operations.md, Observability).
    // Collapsing these into `Option` would throw that away.
    let event = json!({"some": {"field": "not a number"}});

    assert_eq!(
        extract_numeric(&event, &path("$.missing")),
        NumericExtraction::PathAbsent,
    );
    assert_eq!(
        extract_numeric(&event, &path("$.some.missing")),
        NumericExtraction::PathAbsent,
    );
    assert_eq!(
        extract_numeric(&event, &path("$.some.field")),
        NumericExtraction::NotNumeric(JsonKind::String),
    );
}

#[test]
fn every_non_numeric_json_kind_is_reported_by_name() {
    let event = json!({
        "null": null,
        "bool": true,
        "string": "1",
        "array": [1, 2],
        "object": {"a": 1},
    });

    assert_eq!(
        extract_numeric(&event, &path("$.null")),
        NumericExtraction::NotNumeric(JsonKind::Null),
    );
    assert_eq!(
        extract_numeric(&event, &path("$.bool")),
        NumericExtraction::NotNumeric(JsonKind::Bool),
    );
    // A numeric-looking string is NOT a number. Coercing here would make the
    // "not numeric" counter lie about producer behaviour.
    assert_eq!(
        extract_numeric(&event, &path("$.string")),
        NumericExtraction::NotNumeric(JsonKind::String),
    );
    assert_eq!(
        extract_numeric(&event, &path("$.array")),
        NumericExtraction::NotNumeric(JsonKind::Array),
    );
    assert_eq!(
        extract_numeric(&event, &path("$.object")),
        NumericExtraction::NotNumeric(JsonKind::Object),
    );
}

#[test]
fn a_json_null_is_not_numeric_rather_than_absent() {
    // The producer sent the field. That is a different signal from omitting it.
    assert_eq!(
        extract_numeric(&json!({"v": null}), &path("$.v")),
        NumericExtraction::NotNumeric(JsonKind::Null),
    );
    assert_eq!(
        extract_numeric(&json!({}), &path("$.v")),
        NumericExtraction::PathAbsent,
    );
}

#[test]
fn descending_through_a_non_object_is_absent_not_an_error() {
    let event = json!({"a": 1, "b": "text", "c": [1, 2]});
    assert_eq!(
        extract_numeric(&event, &path("$.a.b")),
        NumericExtraction::PathAbsent,
    );
    assert_eq!(
        extract_numeric(&event, &path("$.b.c")),
        NumericExtraction::PathAbsent,
    );
    assert_eq!(
        extract_numeric(&event, &path("$.c.0")),
        NumericExtraction::PathAbsent,
    );
}

#[test]
fn a_key_containing_a_dot_is_unaddressable_and_reads_as_absent() {
    // Documented Phase 1 limitation: `.` is the only separator and there is no
    // quoting, so `$.a.b` always means "key a, then key b" and can never name
    // the single key "a.b". The miss is PathAbsent, not an error — the path is
    // well-formed, it just does not resolve. Zen replaces this parser in Phase
    // 2, so no quoting syntax is invented here.
    let event = json!({"a.b": 1, "a": {"b": 2}});
    assert_eq!(
        extract_numeric(&event, &path("$.a.b")),
        NumericExtraction::Numeric(2.0),
    );

    let only_dotted = json!({"a.b": 1});
    assert_eq!(
        extract_numeric(&only_dotted, &path("$.a.b")),
        NumericExtraction::PathAbsent,
    );
}

#[test]
fn outcome_labels_are_stable_strings_for_observability_counters() {
    assert_eq!(NumericExtraction::Numeric(1.0).outcome_label(), "numeric");
    assert_eq!(NumericExtraction::PathAbsent.outcome_label(), "path_absent");
    assert_eq!(
        NumericExtraction::NotNumeric(JsonKind::String).outcome_label(),
        "not_numeric",
    );
}
