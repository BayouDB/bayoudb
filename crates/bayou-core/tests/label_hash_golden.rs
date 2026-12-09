//! Golden vectors for `label_hash`.
//!
//! These are the sharpest tests in the crate, and they are load-bearing in a
//! way ordinary tests are not. `label_hash` is what makes two writes carrying
//! the same label set collapse into one series inside
//! `AggregatingMergeTree`. Two distinct failure modes live here, and neither
//! leaves an artifact to debug:
//!
//! * A **collision** merges two unrelated series into one plausible number.
//! * An **encoding change** forks every existing series in two — old rows keep
//!   the old hash, new rows get a new one, and they stop collapsing.
//!
//! A property test cannot catch the second failure, because a uniform change
//! to the encoding changes both sides of the property. Only hardcoded vectors
//! can, and only if they assert equality against a known constant — an
//! inequality assertion still passes under many wrong encodings.
//!
//! Ground truth. The values below were reproduced by four independent
//! implementations: ClickHouse's `sipHash128Reference`, two from-scratch
//! Python SipHash-2-4-128 implementations, and the `siphasher` crate. They are
//! also pinned in `migrations/clickhouse/README.md`, which is the other half
//! of this contract — ClickHouse must compute the same value from the same
//! label set.
//!
//! If a change to `bayou_core::labels` makes a test in this file fail, the
//! change is wrong unless it ships with a migration that rewrites history.

use bayou_core::LabelSet;

fn set<K: Into<String>, V: Into<String>>(pairs: impl IntoIterator<Item = (K, V)>) -> LabelSet {
    LabelSet::from_pairs(pairs)
}

/// Value bytes `78 0a 62 00 79` — the newline and NUL that the superseded
/// delimiter encoding used as separators, embedded in a single label value.
const NEWLINE_AND_NUL_VALUE: &str = "x\nb\0y";

/// Value bytes `01 00 00 00 62` — byte-for-byte the shape of "u32 LE length 1,
/// then `b`". A reader must never resynchronise on it.
const LENGTH_SHAPED_VALUE: &str = "\u{1}\u{0}\u{0}\u{0}b";

// ---------------------------------------------------------------------------
// Canonical byte string
//
// Asserted directly, and before any hash. If a golden hash below fails, these
// say immediately whether the bug is in the encoder or in the hasher.
// ---------------------------------------------------------------------------

#[test]
fn canonical_bytes_match_the_specified_encoding() {
    // u32 LE count, then per entry: u32 LE key len, key, u32 LE value len,
    // value. Entries sorted by the key's raw UTF-8 bytes.
    assert_eq!(
        set::<String, String>([]).canonical_bytes(),
        vec![0, 0, 0, 0]
    );

    assert_eq!(
        set([("a", "1")]).canonical_bytes(),
        vec![0x01, 0, 0, 0, 0x01, 0, 0, 0, 0x61, 0x01, 0, 0, 0, 0x31],
    );

    // Pinned in migrations/clickhouse/README.md as
    // 020000000100000061010000007801000000620100000079.
    assert_eq!(
        set([("a", "x"), ("b", "y")]).canonical_bytes(),
        vec![
            0x02, 0, 0, 0, //
            0x01, 0, 0, 0, 0x61, 0x01, 0, 0, 0, 0x78, //
            0x01, 0, 0, 0, 0x62, 0x01, 0, 0, 0, 0x79,
        ],
    );

    // Pinned as 01000000010000006105000000780a620079. The value's own bytes
    // are emitted verbatim, never escaped.
    assert_eq!(
        set([("a", NEWLINE_AND_NUL_VALUE)]).canonical_bytes(),
        vec![
            0x01, 0, 0, 0, //
            0x01, 0, 0, 0, 0x61, //
            0x05, 0, 0, 0, 0x78, 0x0a, 0x62, 0x00, 0x79,
        ],
    );
}

#[test]
fn keys_sort_by_raw_utf8_bytes_not_by_char_or_locale() {
    // "région" starts 0x72, "日本" starts 0xe6, so "région" comes first under a
    // byte comparison. Several locale collations would order these the other
    // way; the encoding must not depend on one.
    assert_eq!(
        set([("région", "café"), ("日本", "語")]).canonical_bytes(),
        vec![
            0x02, 0, 0, 0, //
            0x07, 0, 0, 0, 0x72, 0xc3, 0xa9, 0x67, 0x69, 0x6f, 0x6e, //
            0x05, 0, 0, 0, 0x63, 0x61, 0x66, 0xc3, 0xa9, //
            0x06, 0, 0, 0, 0xe6, 0x97, 0xa5, 0xe6, 0x9c, 0xac, //
            0x03, 0, 0, 0, 0xe8, 0xaa, 0x9e,
        ],
    );
}

// ---------------------------------------------------------------------------
// Digest byte order
// ---------------------------------------------------------------------------

#[test]
fn the_digest_is_read_as_a_little_endian_u128() {
    // The reference SipHash-2-4-128 digest for the {"a":"x","b":"y"} encoding
    // is CE9DC9D903BB5ACA361CD249B3E91CAF. Pinning the round trip catches a
    // byte-order flip, which would otherwise look like a perfectly ordinary
    // 128-bit number.
    let expected_digest: [u8; 16] = [
        0xCE, 0x9D, 0xC9, 0xD9, 0x03, 0xBB, 0x5A, 0xCA, 0x36, 0x1C, 0xD2, 0x49, 0xB3, 0xE9, 0x1C,
        0xAF,
    ];
    assert_eq!(
        set([("a", "x"), ("b", "y")]).label_hash().to_le_bytes(),
        expected_digest,
    );
    assert_eq!(
        u128::from_le_bytes(expected_digest),
        232765023580524407200334433242952867278,
    );
}

// ---------------------------------------------------------------------------
// Golden hashes — SipHash-2-4, reference 128-bit construction, zero key
// ---------------------------------------------------------------------------

#[test]
fn golden_hash_empty_label_set() {
    // digest 5566204992CC0B718EF957AE8955FFDD
    assert_eq!(
        set::<String, String>([]).label_hash(),
        295085157680424110555275159702207489621,
    );
}

#[test]
fn golden_hash_single_label() {
    // digest 3CB0C80652886922BC4C33A233A96150
    assert_eq!(
        set([("a", "1")]).label_hash(),
        106845324276129042650233381450053890108,
    );
}

#[test]
fn golden_hash_two_labels() {
    // digest 1B5329903D4273DF165649C8AE04FD58
    assert_eq!(
        set([("a", "1"), ("b", "2")]).label_hash(),
        118285809711606260388777737952382505755,
    );
}

#[test]
fn golden_hash_unicode_keys_and_values() {
    // digest E5A7E2BB7DC9E85A9E19BE651C69F5DB
    assert_eq!(
        set([("région", "café"), ("日本", "語")]).label_hash(),
        292375175710122345637700658954177259493,
    );
}

#[test]
fn golden_hash_value_containing_a_length_shaped_byte_sequence() {
    // digest 940769E9773F9749526CB2C1CFE90015
    assert_eq!(
        set([("a", LENGTH_SHAPED_VALUE)]).label_hash(),
        27918530173096831847833552932383033236,
    );
}

#[test]
fn golden_hash_single_empty_label() {
    // digest 1695F0DAF918BC7D9512B643FD0ADDA1
    assert_eq!(
        set([("", "")]).label_hash(),
        215153427816884412986421511795481023766
    );
}

#[test]
fn golden_hash_three_labels() {
    // digest E5B7AEC57E4490CCBFCFDE49500B1361
    assert_eq!(
        set([("platform", "ios"), ("region", "us-east"), ("tier", "free")]).label_hash(),
        129033998699069411022976101861162924005,
    );
}

// ---------------------------------------------------------------------------
// The migration README's golden-vector table, row for row
// ---------------------------------------------------------------------------

/// Every row of the table in `migrations/clickhouse/README.md`, which that
/// document calls the acceptance test for this implementation. Kept as one
/// test in table order so the two can be diffed by eye; if a row is added
/// there, add it here.
#[test]
fn every_readme_golden_vector_row_is_asserted() {
    // Row 1: {}
    assert_eq!(set::<String, String>([]).canonical_bytes(), hex("00000000"),);
    assert_eq!(
        set::<String, String>([]).label_hash(),
        295085157680424110555275159702207489621,
    );

    // Row 2: {'a':'x','b':'y'}
    let row2 = set([("a", "x"), ("b", "y")]);
    assert_eq!(
        row2.canonical_bytes(),
        hex("020000000100000061010000007801000000620100000079"),
    );
    assert_eq!(row2.label_hash(), 232765023580524407200334433242952867278);

    // Row 3: {'b':'y','a':'x'} — same encoding and hash as row 2. The README
    // requires rows 2 and 3 to be EQUAL: key order is not significant.
    let row3 = set([("b", "y"), ("a", "x")]);
    assert_eq!(row3.canonical_bytes(), row2.canonical_bytes());
    assert_eq!(row3.label_hash(), 232765023580524407200334433242952867278);

    // Row 4: {'a':'x\nb\0y'} — the collision case. The README requires rows 2
    // and 4 to DIFFER; if they match, the encoding is broken.
    let row4 = set([("a", NEWLINE_AND_NUL_VALUE)]);
    assert_eq!(
        row4.canonical_bytes(),
        hex("01000000010000006105000000780A620079"),
    );
    assert_eq!(row4.label_hash(), 200590222571780734968631311739137893482);
    assert_ne!(row2.label_hash(), row4.label_hash());

    // Row 5: {'platform':'pc','region':'us-east'}
    let row5 = set([("platform", "pc"), ("region", "us-east")]);
    assert_eq!(
        row5.canonical_bytes(),
        hex(
            "0200000008000000706C6174666F726D02000000706306000000726567696F6E0700000075732D65617374"
        ),
    );
    assert_eq!(row5.label_hash(), 304348792106826308943842794479267727378);
    // Digest 12C8450F324813D113A91A4FFA71F7E4, read little-endian.
    assert_eq!(
        row5.label_hash().to_le_bytes(),
        hex("12C8450F324813D113A91A4FFA71F7E4").as_slice(),
    );
}

/// Decode a hex literal copied verbatim from the README table.
fn hex(s: &str) -> Vec<u8> {
    assert!(s.len().is_multiple_of(2), "odd-length hex literal");
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).expect("valid hex"))
        .collect()
}

// ---------------------------------------------------------------------------
// Non-collision properties
// ---------------------------------------------------------------------------

#[test]
fn delimiter_injection_does_not_collide() {
    // REGRESSION, and the single most important test in this crate.
    //
    // The originally documented encoding was `key \0 value` per entry, sorted,
    // joined with `\n`, with neither delimiter escaped nor length-prefixed.
    // That encoding is not injective. These two label sets both serialise to
    // the identical byte string
    //
    //     61 00 78 0a 62 00 79      ("a\0x" "\n" "b\0y")
    //
    // and therefore hashed identically on a live ClickHouse server, merging
    // two unrelated series into one plausible-looking number. Label values
    // come from raw user-supplied JSON, so this is reachable input, not a
    // birthday-bound argument — widening 64 -> 128 bits bought nothing
    // against an encoding that collides deterministically. Note also that the
    // key-order-independence test below passed the whole time this bug was
    // present, which is exactly why it went unnoticed.
    //
    // Length-prefixing is what fixes it: every field states its length before
    // its bytes, so no delimiter exists to forge and there is nothing to
    // escape. Do not "simplify" the encoding back to delimiters.
    let two_labels = set([("a", "x"), ("b", "y")]);
    let one_label_with_injected_delimiters = set([("a", NEWLINE_AND_NUL_VALUE)]);

    assert_ne!(
        two_labels.canonical_bytes(),
        one_label_with_injected_delimiters.canonical_bytes(),
    );

    // Equality against the pinned constants, not merely inequality between
    // the two: an inequality assertion would still pass under many wrong
    // encodings.
    // digest CE9DC9D903BB5ACA361CD249B3E91CAF
    assert_eq!(
        two_labels.label_hash(),
        232765023580524407200334433242952867278,
    );
    // digest 6A24B956E3C5F6E425BF41E78845E896
    assert_eq!(
        one_label_with_injected_delimiters.label_hash(),
        200590222571780734968631311739137893482,
    );
    assert_ne!(
        two_labels.label_hash(),
        one_label_with_injected_delimiters.label_hash(),
    );
}

#[test]
fn naive_concatenation_ambiguity_does_not_collide() {
    // {"ab":"c"} and {"a":"bc"} both concatenate to "abc".
    let ab_c = set([("ab", "c")]);
    let a_bc = set([("a", "bc")]);

    // digest D88A7E4ED66330EF0C957C22F489CC07
    assert_eq!(ab_c.label_hash(), 10366622562095970712653532633268914904);
    // digest 33DED801783AF47C60CAD49865EBEE4B
    assert_eq!(a_bc.label_hash(), 100932640751800220991147120617147915827);
    assert_ne!(ab_c.label_hash(), a_bc.label_hash());
}

#[test]
fn empty_label_set_differs_from_a_single_empty_label() {
    // {} and {"":""} are different series. Under a delimiter scheme whose
    // separators vanish for empty strings they can serialise identically.
    assert_ne!(
        set::<String, String>([]).label_hash(),
        set([("", "")]).label_hash(),
    );
}

#[test]
fn a_length_shaped_value_differs_from_its_neighbours() {
    let length_shaped = set([("a", LENGTH_SHAPED_VALUE)]);
    assert_ne!(length_shaped.label_hash(), set([("a", "b")]).label_hash());
    assert_ne!(
        length_shaped.label_hash(),
        set([("a", "\u{1}")]).label_hash(),
    );
    // Splitting the same bytes across a key boundary is a different set too.
    // digest 39595A698F6A5E55E3028B141AD1355E
    let split = set([("a", "\u{1}"), ("\u{0}\u{0}b", "")]);
    assert_eq!(split.label_hash(), 125226864427181581010910038985816037689);
    assert_ne!(length_shaped.label_hash(), split.label_hash());
}

#[test]
fn hash_is_independent_of_insertion_order() {
    // JSON object order is not meaningful and producers will vary.
    let forward = set([("platform", "ios"), ("region", "us-east"), ("tier", "free")]);
    let reverse = set([("tier", "free"), ("region", "us-east"), ("platform", "ios")]);
    let shuffled = set([("region", "us-east"), ("platform", "ios"), ("tier", "free")]);

    assert_eq!(forward.canonical_bytes(), reverse.canonical_bytes());
    assert_eq!(forward.label_hash(), reverse.label_hash());
    assert_eq!(forward.label_hash(), shuffled.label_hash());
}

#[test]
fn hash_is_independent_of_insertion_order_for_unicode_keys() {
    let forward = set([("日本", "語"), ("région", "café")]);
    let reverse = set([("région", "café"), ("日本", "語")]);
    assert_eq!(forward.label_hash(), reverse.label_hash());
}

#[test]
fn a_later_insert_of_the_same_key_wins_and_changes_the_hash() {
    let mut labels = LabelSet::new();
    labels.insert("region", "us-east");
    // digest 9ADB8092B7BD1948D61112E1B693FA17
    assert_eq!(labels.label_hash(), 31873314121080058483166485327007243162);

    labels.insert("region", "eu-west");
    assert_eq!(labels.len(), 1);
    assert_eq!(labels.get("region"), Some("eu-west"));
    // digest F7398A1A3077375971CCB8B4AA708E65
    assert_eq!(labels.label_hash(), 134991618882782394670885244478671174135);
}

#[test]
fn swapping_a_key_and_its_value_changes_the_hash() {
    // digest E04296DAF3D443B4D8E7BF1060887182
    assert_eq!(
        set([("a", "b")]).label_hash(),
        173389135015846956848904567703389749984,
    );
    // digest 6AA0D998BEBA1B178B14929C048FEBAB
    assert_eq!(
        set([("b", "a")]).label_hash(),
        228521077790918532720069428810534723690,
    );
}

fn take_label_field<'a>(bytes: &mut &'a [u8]) -> &'a [u8] {
    let (len, rest) = bytes.split_at(4);
    let (field, rest) = rest.split_at(u32::from_le_bytes(len.try_into().unwrap()) as usize);
    *bytes = rest;
    field
}

#[hegel::test]
fn canonical_label_bytes_decode_to_the_sorted_last_write_per_key(tc: hegel::TestCase) {
    use hegel::generators as gs;
    use std::collections::BTreeMap;

    let keys = tc.draw(gs::vecs(gs::text().alphabet("ab\n\0é界🦆").max_size(4)).max_size(30));
    let mut labels = LabelSet::new();
    let mut expected = BTreeMap::new();
    for key in keys {
        let value = tc.draw(gs::text().max_size(64));
        assert_eq!(
            labels.insert(key.clone(), value.clone()),
            expected.insert(key, value)
        );
    }
    let bytes = labels.canonical_bytes();
    let (count, mut fields) = bytes.split_at(4);
    assert_eq!(
        u32::from_le_bytes(count.try_into().unwrap()) as usize,
        expected.len()
    );
    for (key, value) in &expected {
        assert_eq!(take_label_field(&mut fields), key.as_bytes());
        assert_eq!(take_label_field(&mut fields), value.as_bytes());
        assert_eq!(labels.get(key), Some(value.as_str()));
    }
    assert!(fields.is_empty());
    assert_eq!(
        labels.rendered_bytes(),
        bytes.len() - 4 - 8 * expected.len()
    );
}

#[hegel::test]
fn label_hash_uses_the_reference_digest_of_the_frozen_record(tc: hegel::TestCase) {
    use hegel::generators as gs;
    use siphasher::sip128::SipHasher24;

    let values = tc.draw(gs::vecs(gs::text().max_size(40)).max_size(20));
    let mut pairs: Vec<_> = values
        .into_iter()
        .enumerate()
        .map(|(i, value)| (format!("é{}/\0", 20 - i), value))
        .collect();
    pairs.sort_unstable();
    let record: Vec<_> = (pairs.len() as u32)
        .to_le_bytes()
        .into_iter()
        .chain(
            pairs
                .iter()
                .flat_map(|(key, value)| [key, value])
                .flat_map(|field| {
                    (field.len() as u32)
                        .to_le_bytes()
                        .into_iter()
                        .chain(field.bytes())
                }),
        )
        .collect();
    let expected =
        u128::from_le_bytes(SipHasher24::new_with_key(&[0; 16]).hash(&record).as_bytes());
    for labels in [
        LabelSet::from_pairs(pairs.iter().cloned()),
        pairs.into_iter().rev().collect(),
    ] {
        assert_eq!(labels.label_hash(), expected);
    }
}
