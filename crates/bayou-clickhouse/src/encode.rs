//! `RowBinary` encoding of a [`MetricRow`] for the `metrics_ingest` table.
//!
//! # Why `RowBinary`
//!
//! `async_insert` accepts any input format — verified on 26.3.17.56, both
//! `JSONEachRow` and `RowBinary` produce `Ok` entries in
//! `system.asynchronous_insert_log` — so the choice is free and is made on
//! cost and on exactness.
//!
//! `RowBinary` wins on both. A `Float64` goes out as its eight IEEE-754 bytes
//! rather than as decimal text that has to be printed and reparsed, so a
//! measurement cannot lose a low bit on the way to a column that will feed a
//! percentile sketch. A `UInt128` goes out as sixteen bytes rather than as a
//! quoted 39-digit decimal string — JSON has no integer type wide enough to
//! carry `label_hash` unquoted, and `label_hash` is the value whose exactness
//! decides whether two writes of one series recognise each other. And the
//! payload is a fraction of the size, which matters for a path whose stated
//! target is line speed.
//!
//! # The column order is pinned by the query, not by the table
//!
//! `RowBinary` is positional: it carries no names, so the encoder and the
//! server must agree on order exactly. The writer therefore names its columns
//! explicitly in the `INSERT` statement ([`crate::writer::INSERT_COLUMNS`])
//! rather than relying on the order they happen to be declared in
//! `0002_create_metrics_ingest.sql`. A later `ALTER TABLE ... ADD COLUMN`
//! then cannot silently shift what these bytes mean.

use bayou_core::MetricRow;

use crate::partition::{BucketTimestampOutOfRange, Partition};

/// A row encoded and ready to send, with the partition it belongs to.
///
/// The two are produced together because both need the `bucket_ts` range
/// check, and doing it once means a row that reaches the wire has already been
/// proven representable.
pub(crate) struct EncodedRow {
    pub(crate) partition: Partition,
    pub(crate) bytes: Vec<u8>,
}

/// Encode one row, or reject it as unrepresentable.
///
/// # Errors
///
/// Returns [`BucketTimestampOutOfRange`] when `bucket_ts` falls outside what
/// `DateTime('UTC')` can store. See [`Partition::of`] for why that is a
/// rejection and not a clamp.
pub(crate) fn encode_row(row: &MetricRow) -> Result<EncodedRow, BucketTimestampOutOfRange> {
    let bucket_ts = row.bucket_ts();
    let partition = Partition::of(bucket_ts)?;

    // `Partition::of` has proven `bucket_ts` is in `0 ..= u32::MAX`, so this
    // conversion cannot fail. It is written as a checked conversion anyway so
    // that a future change to the range check cannot turn this into a silent
    // truncation.
    let seconds = u32::try_from(bucket_ts).map_err(|_| BucketTimestampOutOfRange { bucket_ts })?;

    let mut bytes = Vec::with_capacity(64 + row.metric_id().len());
    write_string(&mut bytes, row.metric_id());
    bytes.extend_from_slice(&seconds.to_le_bytes());
    bytes.extend_from_slice(&row.granularity().seconds().to_le_bytes());
    // Read, never recomputed: `label_hash` is an invariant of the row's
    // construction and `bayou-core` is its sole implementation.
    bytes.extend_from_slice(&row.label_hash().to_le_bytes());
    write_map(&mut bytes, row);
    bytes.extend_from_slice(&row.value().to_le_bytes());

    Ok(EncodedRow { partition, bytes })
}

/// `RowBinary` `String`: LEB128 unsigned varint byte length, then UTF-8 bytes.
fn write_string(out: &mut Vec<u8>, value: &str) {
    write_uvarint(out, value.len() as u64);
    out.extend_from_slice(value.as_bytes());
}

/// `RowBinary` `Map(String, String)`: varint entry count, then key/value pairs.
///
/// Emitted in `LabelSet`'s iteration order, which is `BTreeMap` order — the
/// same canonical byte ordering `label_hash` is computed over. ClickHouse does
/// not require a `Map` to be sorted, but writing it in the one order the
/// series is already identified by keeps the wire bytes deterministic for a
/// given series, which is what makes a captured payload reproducible.
fn write_map(out: &mut Vec<u8>, row: &MetricRow) {
    let labels = row.labels();
    write_uvarint(out, labels.len() as u64);
    for (key, value) in labels.iter() {
        write_string(out, key);
        write_string(out, value);
    }
}

/// LEB128 unsigned varint, the length prefix `RowBinary` uses throughout.
fn write_uvarint(out: &mut Vec<u8>, mut value: u64) {
    loop {
        let byte = (value & 0x7f) as u8;
        value >>= 7;
        if value == 0 {
            out.push(byte);
            return;
        }
        out.push(byte | 0x80);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bayou_core::{Granularity, LabelSet};

    fn row(bucket_ts: i64) -> MetricRow {
        MetricRow::new(
            "checkout_latency",
            bucket_ts,
            Granularity::BAYOU,
            LabelSet::from_pairs([("region", "us-east")]),
            42.5,
        )
    }

    #[test]
    fn a_varint_matches_the_leb128_encoding_at_each_width_boundary() {
        for (value, expected) in [
            (0_u64, vec![0x00]),
            (1, vec![0x01]),
            (127, vec![0x7f]),
            (128, vec![0x80, 0x01]),
            (300, vec![0xac, 0x02]),
            (16_383, vec![0xff, 0x7f]),
            (16_384, vec![0x80, 0x80, 0x01]),
        ] {
            let mut out = Vec::new();
            write_uvarint(&mut out, value);
            assert_eq!(out, expected, "varint({value})");
        }
    }

    #[test]
    fn a_string_is_length_prefixed_in_bytes_not_characters() {
        let mut out = Vec::new();
        write_string(&mut out, "héllo"); // 6 UTF-8 bytes, 5 chars
        assert_eq!(out[0], 6);
        assert_eq!(&out[1..], "héllo".as_bytes());
    }

    #[test]
    fn a_string_longer_than_a_single_varint_byte_encodes_its_length_correctly() {
        let long = "x".repeat(200);
        let mut out = Vec::new();
        write_string(&mut out, &long);
        assert_eq!(&out[..2], &[0xc8, 0x01]); // 200
        assert_eq!(out.len(), 202);
    }

    #[test]
    fn a_row_encodes_each_column_in_the_declared_order_and_width() {
        let encoded = encode_row(&row(1_774_483_200)).unwrap();
        let b = &encoded.bytes;

        let mut i = 0;
        // metric_id
        assert_eq!(b[i], 16); // "checkout_latency"
        i += 1;
        assert_eq!(&b[i..i + 16], b"checkout_latency");
        i += 16;
        // bucket_ts: DateTime('UTC') is u32 LE seconds
        assert_eq!(&b[i..i + 4], &1_774_483_200_u32.to_le_bytes());
        i += 4;
        // granularity_s: UInt32 LE
        assert_eq!(&b[i..i + 4], &30_u32.to_le_bytes());
        i += 4;
        // label_hash: UInt128, sixteen bytes little-endian
        let expected_hash = LabelSet::from_pairs([("region", "us-east")]).label_hash();
        assert_eq!(&b[i..i + 16], &expected_hash.to_le_bytes());
        i += 16;
        // labels: one entry
        assert_eq!(b[i], 1);
        i += 1;
        assert_eq!(b[i], 6);
        i += 1;
        assert_eq!(&b[i..i + 6], b"region");
        i += 6;
        assert_eq!(b[i], 7);
        i += 1;
        assert_eq!(&b[i..i + 7], b"us-east");
        i += 7;
        // value: Float64 LE
        assert_eq!(&b[i..i + 8], &42.5_f64.to_le_bytes());
        i += 8;

        assert_eq!(i, b.len(), "no trailing bytes");
    }

    #[test]
    fn the_widest_possible_label_hash_survives_encoding_intact() {
        // The whole point of UInt128-as-bytes: no decimal text, no JSON number
        // width limit, no rounding at the top of the range.
        let mut labels = LabelSet::new();
        for i in 0..8 {
            labels.insert(format!("k{i}"), format!("v{i}"));
        }
        let r = MetricRow::new("m", 0, Granularity::BAYOU, labels.clone(), 1.0);
        let encoded = encode_row(&r).unwrap();
        let hash_bytes = &encoded.bytes[1 + 1 + 4 + 4..1 + 1 + 4 + 4 + 16];
        let decoded = u128::from_le_bytes(hash_bytes.try_into().unwrap());
        assert_eq!(decoded, labels.label_hash());
    }

    #[test]
    fn an_empty_label_set_encodes_as_a_zero_length_map() {
        let r = MetricRow::new("m", 0, Granularity::BAYOU, LabelSet::new(), 1.0);
        let encoded = encode_row(&r).unwrap();
        // metric_id(1+1) + bucket_ts(4) + granularity(4) + hash(16) = 26
        assert_eq!(encoded.bytes[26], 0, "map entry count");
        assert_eq!(encoded.bytes.len(), 26 + 1 + 8);
    }

    #[test]
    fn a_value_round_trips_bit_for_bit_including_awkward_floats() {
        for value in [
            0.0_f64,
            -0.0,
            f64::MIN_POSITIVE,
            f64::MAX,
            0.1 + 0.2,
            1e308,
            -1.5e-300,
        ] {
            let r = MetricRow::new("m", 0, Granularity::BAYOU, LabelSet::new(), value);
            let encoded = encode_row(&r).unwrap();
            let tail = &encoded.bytes[encoded.bytes.len() - 8..];
            let decoded = f64::from_le_bytes(tail.try_into().unwrap());
            assert_eq!(decoded.to_bits(), value.to_bits(), "value {value}");
        }
    }

    #[test]
    fn encoding_reports_the_partition_the_row_will_land_in() {
        assert_eq!(
            encode_row(&row(1_774_483_200)).unwrap().partition,
            Partition::of(1_774_483_200).unwrap()
        );
    }

    #[test]
    fn an_unrepresentable_bucket_timestamp_is_rejected_before_any_bytes_exist() {
        for bucket_ts in [-1_i64, i64::from(u32::MAX) + 1] {
            let r = MetricRow::new("m", bucket_ts, Granularity::BAYOU, LabelSet::new(), 1.0);
            assert_eq!(
                encode_row(&r).err(),
                Some(BucketTimestampOutOfRange { bucket_ts })
            );
        }
    }
}
