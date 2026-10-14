//! Event identity for the sample catalog: `SampleKey` and its frozen encoding.
//!
//! The catalog stores one retained payload per *event identity*, not one per
//! time interval, so something has to say what "the same event again" means.
//! That is this module. Two scopes need it, and they answer it differently:
//!
//! * **Descriptor scope** — the values found at the descriptor's key selector
//!   paths, in declared order ([`descriptor_sample_key`]).
//! * **Unmatched scope** — the event's shape: its top-level field names each
//!   paired with its JSON type name ([`shape_sample_key`]).
//!
//! Both produce a [`SampleKey`]: a `u128` hash that is the catalog's identity
//! column, plus the human-readable `values` map that lets the control plane
//! offer "these are the key fields, these are their observed values" without
//! reading a payload.

use std::collections::BTreeMap;
use std::hash::Hasher as _;

use siphasher::sip128::{Hasher128 as _, SipHasher24};
use zen_types::variable::Variable;

use crate::labels::write_length_prefixed;
use crate::{DescriptorScalar, StaticPath};

/// The 16-byte SipHash key used for every sample key hash, forever.
///
/// All zeroes, for the same reason `LABEL_HASH_KEY` is: the value must be
/// reproducible by any replica at any time, and a per-process seed
/// (`RandomState`) would give every replica its own catalog. There is no
/// hash-flooding defence to buy here — this hash never keys a local hash map
/// that untrusted input can steer into worst-case behaviour.
const SAMPLE_KEY_HASH_KEY: [u8; 16] = [0u8; 16];

/// Type tag for a JSON string value. Frozen.
///
/// The four scalar tags are visible to the crate rather than private because
/// [`DescriptorScalar::key_encoding`] must emit, for a *declared* scalar, the
/// same tag [`scalar_value_text`] emits for the equal *observed* one — that
/// pairing is what lets an index binding be resolved by hash lookup. Two
/// hand-written spellings of `b's'` would be two places to get it wrong, with
/// no symptom but a definition that is never scheduled.
pub(crate) const TAG_STRING: u8 = b's';
/// Type tag for a JSON number value. Frozen.
pub(crate) const TAG_NUMBER: u8 = b'n';
/// Type tag for a JSON boolean value. Frozen.
pub(crate) const TAG_BOOLEAN: u8 = b'b';
/// Type tag for a JSON `null` value. Frozen.
pub(crate) const TAG_NULL: u8 = b'z';
/// Type tag for a shape entry, whose "value" is a JSON type *name* rather than
/// a value. Frozen, and only ever emitted by [`shape_sample_key`].
const TAG_TYPE_NAME: u8 = b't';

/// The identity of one event combination within one sample scope.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SampleKey {
    /// The `key_hash UInt128` column: SipHash-2-4 over [the frozen
    /// encoding](self#the-frozen-encoding).
    pub hash: u128,
    /// The `key_values Map(String, String)` column: dotted path (no `$.`
    /// prefix; a top-level field name for shape keys) to the JSON-encoded
    /// scalar, or to the JSON-encoded type name for shape keys.
    ///
    /// A `BTreeMap` so the map ClickHouse receives is byte-deterministic
    /// regardless of the order the triples were built in. The control plane
    /// reads each value with `JSON.parse` and therefore recovers both the value
    /// and its type from one string.
    ///
    /// Note this is *not* the order the hash is computed in — the hash follows
    /// declared selector order, which a sorted map cannot represent. Only the
    /// encoder sees that order.
    pub values: BTreeMap<String, String>,
}

/// The values at a descriptor's key paths, in **declared order**.
///
/// `None` when any key path is absent or holds a non-scalar. That is
/// defensive rather than expected: a descriptor only resolves when every key
/// selector found a scalar at its path, so a caller passing a resolved
/// descriptor's own key paths and the same event always gets `Some`. Returning
/// `Option` rather than panicking keeps a bug here from taking down ingestion
/// for a payload whose metrics extracted fine.
///
/// A descriptor with no key selectors yields the empty tuple — one hash, one
/// catalog entry — which is the correct reading of "it pinned every field it
/// cares about".
#[must_use]
pub fn descriptor_sample_key(key_paths: &[StaticPath], event: &Variable) -> Option<SampleKey> {
    let mut triples = Vec::with_capacity(key_paths.len());
    for path in key_paths {
        let (tag, text) = scalar_value_text(&path.read(event)?)?;
        triples.push((dotted(path), tag, text));
    }
    Some(finish(triples))
}

/// The hash a bound key combination must produce, computed from **declared**
/// scalars rather than from an event.
///
/// This is the index-binding half of [`descriptor_sample_key`]. At snapshot
/// build time an association expands its binding's cross product and stores one
/// of these hashes per accepted combination; at event time the engine computes
/// [`descriptor_sample_key`] over the same paths and looks the hash up. So the
/// two must agree byte for byte whenever the event holds equal values, and they
/// do so by construction rather than by care: the triples go through the same
/// `canonical_bytes` encoder and the same `hash_triples`, and the
/// `(tag, text)` pair comes from [`DescriptorScalar::key_encoding`], which is
/// pinned against `scalar_value_text` by test.
///
/// Only the hash is returned. A binding has no `values` map to report: the
/// catalog's `key_values` column describes a combination the system observed,
/// and a binding is a declaration about events it has not seen yet.
///
/// `paths` must already be in the owning descriptor's declared key-selector
/// order, because that order is part of the encoding — the same two values
/// under swapped paths hash differently, exactly as they do in the catalog.
///
/// # Panics
///
/// If `paths.len() != values.len()`. The two slices are one zipped list of
/// `(path, value)` pairs the caller happens to hold separately; zipping a
/// mismatch would silently drop the tail and mint a hash no event can produce,
/// which is indistinguishable from a binding that simply never matches.
#[must_use]
pub fn binding_key_hash(paths: &[StaticPath], values: &[DescriptorScalar]) -> u128 {
    assert_eq!(
        paths.len(),
        values.len(),
        "binding key paths and values must zip exactly",
    );
    let triples: Vec<(String, u8, String)> = paths
        .iter()
        .zip(values)
        .map(|(path, value)| {
            let (tag, text) = value.key_encoding();
            (dotted(path), tag, text)
        })
        .collect();
    hash_triples(&triples)
}

/// The event's shape: top-level field names paired with their JSON type names,
/// sorted by the name's raw UTF-8 bytes.
///
/// Sorted, because producers vary JSON object order freely and it carries no
/// meaning — the same event serialised two ways is one shape. Byte order, not
/// `char` order and never a locale collation, so the result does not depend on
/// the host.
///
/// Only top-level fields, and only their types: shape is the granularity at
/// which "we are blind to this kind of traffic" is true, and it must stay
/// coarse enough that an unmatched scope cannot mint an entry per distinct
/// value. A non-object event (a bare array, string, or number at the top level)
/// yields a single triple with an empty path and its own type name.
#[must_use]
pub fn shape_sample_key(event: &Variable) -> SampleKey {
    let triples = match event {
        Variable::Object(object) => {
            let object = object.borrow();
            let mut triples: Vec<_> = object
                .iter()
                .map(|(name, value)| {
                    (
                        name.as_str().to_owned(),
                        TAG_TYPE_NAME,
                        type_name_text(value),
                    )
                })
                .collect();
            // `String: Ord` compares raw UTF-8 bytes, which is exactly the
            // required ordering. Field names are unique, so the sort is total
            // and `sort_unstable_by_key` cannot reorder equals.
            triples.sort_unstable_by(|left, right| left.0.cmp(&right.0));
            triples
        }
        other => vec![(String::new(), TAG_TYPE_NAME, type_name_text(other))],
    };
    finish(triples)
}

/// Encode the triples, hash them, and pair the hash with the `values` map.
fn finish(triples: Vec<(String, u8, String)>) -> SampleKey {
    SampleKey {
        hash: hash_triples(&triples),
        values: triples
            .into_iter()
            .map(|(path, _tag, value)| (path, value))
            .collect(),
    }
}

/// SipHash-2-4 over [the frozen encoding](self#the-frozen-encoding), digest
/// read little-endian.
///
/// The one place the hash is computed. A sample key and an index binding build
/// their triples from different sources — an observed event and a declared
/// value — and this is what guarantees they cannot drift apart in the *hasher*
/// even so, leaving only the `(tag, text)` pair to keep aligned.
fn hash_triples(triples: &[(String, u8, String)]) -> u128 {
    let mut hasher = SipHasher24::new_with_key(&SAMPLE_KEY_HASH_KEY);
    hasher.write(&canonical_bytes(triples));
    u128::from_le_bytes(hasher.finish128().as_bytes())
}

/// The canonical byte string a sample key hashes.
///
/// # THIS ENCODING IS FROZEN.
///
/// # The frozen encoding
///
/// ```text
/// u32 LE  triple count
/// per triple, in order (descriptor: declared selector order;
///                       shape: sorted by field-name bytes):
///     u32 LE  path byte length
///     bytes   path, UTF-8, verbatim (a field name for shape keys)
///     u8      type tag
///     u32 LE  value byte length
///     bytes   value text, UTF-8, verbatim
/// ```
///
/// Type tags: `b's'` string, `b'n'` number, `b'b'` boolean, `b'z'` null,
/// `b't'` type-name. Value text is always the JSON encoding of the scalar
/// ([`scalar_value_text`]).
///
/// ## What breaks if it changes
///
/// Not metrics. This is worth stating plainly, because the encoding looks like
/// `LabelSet::canonical_bytes` and the stakes are not the same. `key_hash` is
/// the `event_key_samples` `ORDER BY` key, so changing these bytes makes new
/// samples stop recognising the rows they should replace: for a while the
/// catalog holds both the old identity and the new one for the same real event
/// combination, and the operator sees duplicate-looking entries. Within one
/// `expires_at` TTL the old rows are deleted and the catalog is consistent
/// again. Nothing is corrupted, no metric moves, and no number a user reads is
/// wrong — the catalog **forks and self-heals**.
///
/// So a change here is not a data migration the way a `label_hash` change is.
/// It is still not free: it silently invalidates every saved catalog selection
/// in the control plane and every recommendation corpus row until the TTL
/// passes, so it should be a deliberate versioned decision rather than a
/// refactor.
///
/// ## Index bindings raised the stakes
///
/// Since [`binding_key_hash`] exists, a change here also stops **scheduling**
/// working, and that failure is not self-healing. An association's binding is
/// expanded to hashes when a snapshot is built, so a moved encoder leaves every
/// snapshot still resident holding hashes from the old encoding while the engine
/// computes the new one for each arriving event. Bound definitions then match
/// nothing at all: no error, no unmatched-event counter, no rejected request —
/// just a metric that silently stops receiving data until every replica has
/// rebuilt its snapshot. Fork the catalog knowingly; do not fork it as a side
/// effect of tidying this encoder.
///
/// ## Why length prefixes rather than delimiters
///
/// For injectivity, exactly as in `LabelSet::canonical_bytes`, and the risk is
/// not theoretical here either: paths are operator-supplied and *values come
/// straight out of untrusted event JSON*. A delimiter encoding such as
/// `path=value` joined by `\n` lets a producer choose a colliding pair — put
/// `\n` and `=` inside a string value and two different key tuples serialise
/// to the same bytes, merging two distinct event identities into one catalog
/// entry that shows the wrong payload for one of them. Because every field
/// states its length before its bytes, there is no delimiter to forge and
/// nothing to escape. Do not "simplify" this to delimiters.
///
/// The type tag sits between path and value rather than inside the value text
/// so that a future reader can classify a triple without parsing JSON, and so
/// that the string `"1"` and the number `1` differ in two independent places
/// (tag `s` vs `n`, text `"1"` vs `1`) rather than one.
///
/// Little-endian lengths are stated explicitly so the bytes do not depend on
/// the host's endianness.
///
/// # Panics
///
/// If a path or value exceeds `u32::MAX` bytes, or there are more than
/// `u32::MAX` triples. Both are far outside what a 1 MiB sample-eligible event
/// can carry, and truncating a length would reintroduce exactly the ambiguity
/// the prefixes exist to prevent.
fn canonical_bytes(triples: &[(String, u8, String)]) -> Vec<u8> {
    let count = u32::try_from(triples.len()).expect("sample key triple count exceeds u32::MAX");

    let body: usize = triples
        .iter()
        .map(|(path, _tag, value)| 9 + path.len() + value.len())
        .sum();
    let mut out = Vec::with_capacity(4 + body);

    out.extend_from_slice(&count.to_le_bytes());
    for (path, tag, value) in triples {
        write_length_prefixed(&mut out, path.as_bytes(), "sample key path");
        out.push(*tag);
        write_length_prefixed(&mut out, value.as_bytes(), "sample key value");
    }
    out
}

/// The type tag and JSON value text for a scalar event value, or `None` for an
/// object or array.
///
/// Every value is rendered as JSON, which is what keeps `"1"` and `1` apart in
/// the `values` map as well as in the hash, and is what lets the control plane
/// recover the type with one `JSON.parse`.
///
/// Numbers are read out of the typed `Variable` and normalised
/// (`Decimal::normalize().to_string()`), never round-tripped through serde:
/// Zen's `Variable` truncates decimals through serde (`42.5` becomes `42`), so
/// a serde round trip here would silently merge two different amounts into one
/// catalog entry. `normalize` also makes `42.50` and `42.5` the same key, which
/// is correct — they are the same number, and JSON producers differ on trailing
/// zeroes.
fn scalar_value_text(value: &Variable) -> Option<(u8, String)> {
    let text = match value {
        Variable::String(text) => (
            TAG_STRING,
            serde_json::to_string(text.as_str()).expect("serialising a &str to JSON cannot fail"),
        ),
        Variable::Number(number) => (TAG_NUMBER, number.normalize().to_string()),
        Variable::Bool(true) => (TAG_BOOLEAN, "true".to_owned()),
        Variable::Bool(false) => (TAG_BOOLEAN, "false".to_owned()),
        Variable::Null => (TAG_NULL, "null".to_owned()),
        Variable::Array(_) | Variable::Object(_) | Variable::Dynamic(_) => return None,
    };
    Some(text)
}

/// The JSON-quoted type name of any value, for shape keys.
///
/// `Variable::Dynamic` cannot arise from a JSON-parsed event — Zen only
/// produces it from expression evaluation, and the unmatched scope keys raw
/// ingested payloads. It is reported as `"object"` rather than panicking,
/// because no shape key is worth failing an ingest over.
fn type_name_text(value: &Variable) -> String {
    match value {
        Variable::String(_) => "\"string\"",
        Variable::Number(_) => "\"number\"",
        Variable::Bool(_) => "\"boolean\"",
        Variable::Null => "\"null\"",
        Variable::Array(_) => "\"array\"",
        Variable::Object(_) | Variable::Dynamic(_) => "\"object\"",
    }
    .to_owned()
}

/// A [`StaticPath`] as the catalog spells it: dotted, with no `$.` prefix, so
/// the string drops straight into the control plane's payload path handling and
/// matches the selector paths stored in Postgres. The root path `$` is the
/// empty string.
fn dotted(path: &StaticPath) -> String {
    let segments = path.segments();
    let len: usize =
        segments.iter().map(String::len).sum::<usize>() + segments.len().saturating_sub(1);
    let mut out = String::with_capacity(len);
    for (index, segment) in segments.iter().enumerate() {
        if index > 0 {
            out.push('.');
        }
        out.push_str(segment);
    }
    out
}

#[cfg(test)]
mod tests {
    use rust_decimal::Decimal;

    use super::*;

    fn event(json: &str) -> Variable {
        serde_json::from_str(json).unwrap()
    }

    fn path(path: &str) -> StaticPath {
        StaticPath::parse(path).unwrap()
    }

    fn key(paths: &[&str], json: &str) -> SampleKey {
        let paths: Vec<StaticPath> = paths.iter().copied().map(path).collect();
        descriptor_sample_key(&paths, &event(json)).expect("key paths hold scalars")
    }

    // -----------------------------------------------------------------------
    // The frozen encoding, asserted before any hash. If a hash assertion
    // fails, this says immediately whether the encoder or the hasher moved.
    // -----------------------------------------------------------------------

    #[test]
    fn canonical_bytes_match_the_specified_encoding() {
        // One triple: path `kind` (4 bytes), tag `s` (0x73), value text
        // `"login"` (7 bytes, quotes included).
        let paths = [path("$.kind")];
        let event = event(r#"{"kind":"login"}"#);
        let triples = vec![("kind".to_owned(), TAG_STRING, "\"login\"".to_owned())];

        assert_eq!(
            canonical_bytes(&triples),
            vec![
                0x01, 0, 0, 0, //
                0x04, 0, 0, 0, 0x6b, 0x69, 0x6e, 0x64, //
                0x73, //
                0x07, 0, 0, 0, 0x22, 0x6c, 0x6f, 0x67, 0x69, 0x6e, 0x22,
            ],
        );

        // And the pinned bytes are the ones a real key actually hashes.
        let mut hasher = SipHasher24::new_with_key(&SAMPLE_KEY_HASH_KEY);
        hasher.write(&canonical_bytes(&triples));
        assert_eq!(
            descriptor_sample_key(&paths, &event).unwrap().hash,
            u128::from_le_bytes(hasher.finish128().as_bytes()),
        );
    }

    #[test]
    fn an_empty_key_tuple_is_a_real_key() {
        // A descriptor with no key selectors has exactly one catalog entry, so
        // it must hash to something, and to the same thing for every event.
        let empty = descriptor_sample_key(&[], &event(r#"{"kind":"login"}"#)).unwrap();
        assert_eq!(canonical_bytes(&[]), vec![0, 0, 0, 0]);
        assert!(empty.values.is_empty());
        assert_eq!(
            empty.hash,
            descriptor_sample_key(&[], &event(r#"{"kind":"refund"}"#))
                .unwrap()
                .hash,
        );
    }

    #[test]
    fn the_digest_is_read_as_a_little_endian_u128() {
        let mut hasher = SipHasher24::new_with_key(&SAMPLE_KEY_HASH_KEY);
        hasher.write(&canonical_bytes(&[]));
        let digest = hasher.finish128().as_bytes();

        let hash = descriptor_sample_key(&[], &event("{}")).unwrap().hash;
        assert_eq!(hash, u128::from_le_bytes(digest));
        assert_ne!(hash, u128::from_be_bytes(digest));
    }

    // -----------------------------------------------------------------------
    // Descriptor scope
    // -----------------------------------------------------------------------

    #[test]
    fn a_string_and_a_number_at_the_same_path_are_different_keys() {
        let text = key(&["$.id"], r#"{"id":"1"}"#);
        let number = key(&["$.id"], r#"{"id":1}"#);

        assert_ne!(text.hash, number.hash);
        assert_eq!(text.values["id"], "\"1\"");
        assert_eq!(number.values["id"], "1");
    }

    #[test]
    fn booleans_and_null_are_distinct_from_their_json_text() {
        let boolean = key(&["$.flag"], r#"{"flag":true}"#);
        let text = key(&["$.flag"], r#"{"flag":"true"}"#);
        let null = key(&["$.flag"], r#"{"flag":null}"#);
        let null_text = key(&["$.flag"], r#"{"flag":"null"}"#);

        assert_eq!(boolean.values["flag"], "true");
        assert_eq!(null.values["flag"], "null");
        assert_ne!(boolean.hash, text.hash);
        assert_ne!(null.hash, null_text.hash);
        assert_ne!(null.hash, boolean.hash);
    }

    #[test]
    fn numbers_keep_their_decimals_and_normalise_trailing_zeroes() {
        // The serde round trip this must not do turns 42.5 into 42.
        assert_eq!(
            key(&["$.amount"], r#"{"amount":42.5}"#).values["amount"],
            "42.5"
        );
        assert_ne!(
            key(&["$.amount"], r#"{"amount":42.5}"#).hash,
            key(&["$.amount"], r#"{"amount":42}"#).hash,
        );
        assert_eq!(
            key(&["$.amount"], r#"{"amount":42.50}"#).hash,
            key(&["$.amount"], r#"{"amount":42.5}"#).hash,
        );
    }

    #[test]
    fn key_order_follows_declared_order_and_is_not_sorted() {
        let json = r#"{"appName":"web","eventName":"checkout"}"#;
        let declared = key(&["$.eventName", "$.appName"], json);
        let reversed = key(&["$.appName", "$.eventName"], json);

        // Same map either way — `values` is sorted by path.
        assert_eq!(declared.values, reversed.values);
        // Different identity: declared order is part of the key.
        assert_ne!(declared.hash, reversed.hash);
    }

    #[test]
    fn a_path_and_a_value_cannot_be_confused_for_each_other() {
        // The classic delimiter collision: swapping a path and its value must
        // not produce the same bytes.
        assert_ne!(
            key(&["$.a"], r#"{"a":"b"}"#).hash,
            key(&["$.b"], r#"{"b":"a"}"#).hash
        );
    }

    #[test]
    fn nested_paths_use_the_dotted_form_without_a_root_prefix() {
        let nested = key(&["$.payload.region"], r#"{"payload":{"region":"eu"}}"#);
        assert_eq!(
            nested.values.keys().collect::<Vec<_>>(),
            vec!["payload.region"]
        );
    }

    #[test]
    fn an_absent_or_non_scalar_key_path_has_no_key() {
        let paths = [path("$.kind")];
        assert!(descriptor_sample_key(&paths, &event(r#"{"other":1}"#)).is_none());
        assert!(descriptor_sample_key(&paths, &event(r#"{"kind":{"a":1}}"#)).is_none());
        assert!(descriptor_sample_key(&paths, &event(r#"{"kind":[1]}"#)).is_none());
        // One bad path poisons the whole tuple; a partial key would silently
        // merge combinations that differ in the missing dimension.
        let two = [path("$.kind"), path("$.app")];
        assert!(descriptor_sample_key(&two, &event(r#"{"kind":"a"}"#)).is_none());
    }

    // -----------------------------------------------------------------------
    // Index bindings
    //
    // A declared scalar and an observed one go through different encoders over
    // different types. Nothing but these assertions stops the two drifting, and
    // drift has no symptom other than a bound definition that is never
    // scheduled: no error, no counter, an empty series. Pair-level first, so a
    // failure says whether the encoder or the hasher moved.
    // -----------------------------------------------------------------------

    /// Every scalar shape, as an event JSON body keying `$.v` paired with the
    /// declared scalar a binding would spell for it.
    fn scalar_pairs() -> Vec<(&'static str, DescriptorScalar)> {
        vec![
            (r#"{"v":"login"}"#, DescriptorScalar::String("login".into())),
            // A quote and a backslash: the value text is JSON-*encoded*, so both
            // sides must escape identically or even the lengths diverge.
            (
                r#"{"v":"a\"b\\c"}"#,
                DescriptorScalar::String("a\"b\\c".into()),
            ),
            // Beyond 2^53, which is exactly why the wire format carries numbers
            // as canonical decimal strings and never as a JavaScript `number`.
            (
                r#"{"v":9007199254740993}"#,
                DescriptorScalar::Number(Decimal::from_str_exact("9007199254740993").unwrap()),
            ),
            (
                r#"{"v":42.5}"#,
                DescriptorScalar::Number(Decimal::from_str_exact("42.5").unwrap()),
            ),
            // Both sides normalise, so a trailing zero on either one is not a
            // different number.
            (
                r#"{"v":42.50}"#,
                DescriptorScalar::Number(Decimal::from_str_exact("42.5").unwrap()),
            ),
            (r#"{"v":0}"#, DescriptorScalar::Number(Decimal::ZERO)),
            (
                r#"{"v":-7}"#,
                DescriptorScalar::Number(Decimal::from_str_exact("-7").unwrap()),
            ),
            (r#"{"v":true}"#, DescriptorScalar::Boolean(true)),
            (r#"{"v":false}"#, DescriptorScalar::Boolean(false)),
            (r#"{"v":null}"#, DescriptorScalar::Null),
        ]
    }

    #[test]
    fn key_encoding_agrees_with_scalar_value_text_pair_for_pair() {
        for (json, declared) in scalar_pairs() {
            let observed = path("$.v")
                .read(&event(json))
                .and_then(|value| scalar_value_text(&value))
                .expect("the event holds a scalar at $.v");
            assert_eq!(
                declared.key_encoding(),
                observed,
                "{json} and {declared:?} must encode identically",
            );
        }
    }

    #[test]
    fn a_binding_hash_equals_the_sample_key_of_a_matching_event() {
        let paths = [path("$.v")];
        for (json, declared) in scalar_pairs() {
            assert_eq!(
                binding_key_hash(&paths, std::slice::from_ref(&declared)),
                descriptor_sample_key(&paths, &event(json))
                    .expect("the event holds a scalar at $.v")
                    .hash,
                "an event {json} must be reachable by a binding on {declared:?}",
            );
        }
    }

    #[test]
    fn a_binding_hash_follows_the_path_order_it_is_given() {
        let values = [
            DescriptorScalar::String("checkout".into()),
            DescriptorScalar::String("web".into()),
        ];
        let declared = [path("$.eventName"), path("$.appName")];
        let reversed = [path("$.appName"), path("$.eventName")];

        // The same two (path, value) pairs in a different order are a different
        // identity, which is why the caller must canonicalize into declared
        // selector order before building a binding.
        assert_ne!(
            binding_key_hash(&declared, &values),
            binding_key_hash(&reversed, &values),
        );
        assert_eq!(
            binding_key_hash(&declared, &values),
            descriptor_sample_key(
                &declared,
                &event(r#"{"eventName":"checkout","appName":"web"}"#)
            )
            .unwrap()
            .hash,
        );
    }

    #[test]
    #[should_panic(expected = "must zip exactly")]
    fn a_binding_hash_refuses_a_length_mismatch() {
        let _ = binding_key_hash(
            &[path("$.a"), path("$.b")],
            &[DescriptorScalar::String("only-one".into())],
        );
    }

    // -----------------------------------------------------------------------
    // Unmatched (shape) scope
    // -----------------------------------------------------------------------

    #[test]
    fn shape_is_independent_of_json_field_order() {
        let one = shape_sample_key(&event(r#"{"a":"x","b":1}"#));
        let other = shape_sample_key(&event(r#"{"b":1,"a":"x"}"#));

        assert_eq!(one.hash, other.hash);
        assert_eq!(one.values["a"], "\"string\"");
        assert_eq!(one.values["b"], "\"number\"");
    }

    #[test]
    fn shape_changes_when_a_fields_type_changes_but_not_when_its_value_does() {
        let string = shape_sample_key(&event(r#"{"a":"x","b":1}"#));
        let other_string = shape_sample_key(&event(r#"{"a":"totally different","b":9999}"#));
        let number = shape_sample_key(&event(r#"{"a":1,"b":1}"#));

        assert_eq!(string.hash, other_string.hash);
        assert_ne!(string.hash, number.hash);
    }

    #[test]
    fn shape_distinguishes_containers_and_missing_fields() {
        let flat = shape_sample_key(&event(r#"{"a":1}"#));
        let object = shape_sample_key(&event(r#"{"a":{"deep":1}}"#));
        let array = shape_sample_key(&event(r#"{"a":[1]}"#));
        let extra = shape_sample_key(&event(r#"{"a":1,"b":1}"#));

        assert_eq!(object.values["a"], "\"object\"");
        assert_eq!(array.values["a"], "\"array\"");
        assert_ne!(flat.hash, object.hash);
        assert_ne!(object.hash, array.hash);
        assert_ne!(flat.hash, extra.hash);
        // Nesting is not part of the shape — only the top level is.
        assert_eq!(
            object.hash,
            shape_sample_key(&event(r#"{"a":{"other":"deeper"}}"#)).hash,
        );
    }

    #[test]
    fn shape_sorts_field_names_by_raw_utf8_bytes() {
        // "région" starts 0x72, "日本" starts 0xe6, so "région" sorts first
        // under a byte comparison; several locale collations disagree.
        let key = shape_sample_key(&event(r#"{"日本":1,"région":"x"}"#));
        let mut expected = Vec::new();
        expected.extend_from_slice(&2u32.to_le_bytes());
        for (name, text) in [("région", "\"string\""), ("日本", "\"number\"")] {
            expected.extend_from_slice(&u32::try_from(name.len()).unwrap().to_le_bytes());
            expected.extend_from_slice(name.as_bytes());
            expected.push(TAG_TYPE_NAME);
            expected.extend_from_slice(&u32::try_from(text.len()).unwrap().to_le_bytes());
            expected.extend_from_slice(text.as_bytes());
        }

        let mut hasher = SipHasher24::new_with_key(&SAMPLE_KEY_HASH_KEY);
        hasher.write(&expected);
        assert_eq!(key.hash, u128::from_le_bytes(hasher.finish128().as_bytes()));
    }

    #[test]
    fn a_non_object_event_has_a_single_empty_path_triple() {
        let array = shape_sample_key(&event("[1,2]"));
        assert_eq!(array.values[""], "\"array\"");
        assert_ne!(array.hash, shape_sample_key(&event("\"text\"")).hash);
        // An empty object is a shape too, and not the same one.
        assert_ne!(array.hash, shape_sample_key(&event("{}")).hash);
    }

    #[test]
    fn a_shape_key_and_a_descriptor_key_over_the_same_path_differ() {
        // The type tag is what separates them: `t` versus `s`. Without it the
        // shape of `{"a":"string"}` and the key `a="string"` would collide.
        assert_ne!(
            shape_sample_key(&event(r#"{"a":"x"}"#)).hash,
            key(&["$.a"], r#"{"a":"string"}"#).hash,
        );
    }
}
