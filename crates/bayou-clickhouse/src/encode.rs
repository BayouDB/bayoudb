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
//! explicitly in the `INSERT` statement rather than relying on the order they
//! happen to be declared in `0002_create_metrics_ingest.sql`. A later
//! `ALTER TABLE ... ADD COLUMN` then cannot silently shift what these bytes
//! mean.

use bayou_core::{MetricRow, MetricValue};

use crate::group::RowRejection;
use crate::partition::{BucketTimestampOutOfRange, Partition};

/// A row's partition, lane, and RowBinary size for chunking.
///
/// The actual RowBinary encoding is done by `clickhouse-rs`'s serde-derive
/// `Row` at submit time; this measures the same encoding's size so the
/// planner can chunk to the configured byte limit.
pub(crate) struct EncodedRow {
    pub(crate) partition: Partition,
    pub(crate) lane: IngestLane,
    pub(crate) byte_len: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum IngestLane {
    Numeric,
    String,
}

/// Encode one row, or reject it as unrepresentable.
///
/// # Errors
///
/// Rejects a timestamp outside `DateTime('UTC')` rather than clamping it.
/// Numeric rows carry both `bucket_ts` and the unrounded `event_ts`.
pub(crate) fn encode_row(row: &MetricRow) -> Result<EncodedRow, RowRejection> {
    let bucket_ts = row.bucket_ts();
    let partition = Partition::of(bucket_ts)?;

    // `Partition::of` has proven `bucket_ts` is in `0 ..= u32::MAX`, so this
    // conversion cannot fail. It is written as a checked conversion anyway so
    // that a future change to the range check cannot turn this into a silent
    // truncation.
    let seconds = u32::try_from(bucket_ts).map_err(|_| BucketTimestampOutOfRange { bucket_ts })?;

    let mut bytes = Vec::with_capacity(64);
    write_uuid(&mut bytes, row.metric_id());
    bytes.extend_from_slice(&seconds.to_le_bytes());
    if matches!(row.value(), MetricValue::Numeric(_)) {
        let event_ts = row.event_ts();
        let event_seconds = u32::try_from(event_ts)
            .map_err(|_| RowRejection::EventTimestampOutOfRange { event_ts })?;
        bytes.extend_from_slice(&event_seconds.to_le_bytes());
    }
    bytes.extend_from_slice(&row.granularity().seconds().to_le_bytes());
    // Read, never recomputed: `label_hash` is an invariant of the row's
    // construction and `bayou-core` is its sole implementation.
    bytes.extend_from_slice(&row.label_hash().to_le_bytes());
    write_map(&mut bytes, row);
    let lane = match row.value() {
        MetricValue::Numeric(value) => {
            bytes.extend_from_slice(&value.to_le_bytes());
            IngestLane::Numeric
        }
        MetricValue::String(value) => {
            write_string(&mut bytes, value);
            IngestLane::String
        }
    };

    Ok(EncodedRow {
        partition,
        lane,
        byte_len: bytes.len(),
    })
}

/// The actual RowBinary bytes for a row. Test-only: the write path encodes
/// via `clickhouse-rs`'s serde-derive `Row`, and this function exists so the
/// hand encoder's byte output can be compared against that path for
/// equivalence.
#[cfg(test)]
pub(crate) fn encode_row_bytes(row: &MetricRow) -> Vec<u8> {
    let bucket_ts = row.bucket_ts();
    let seconds = u32::try_from(bucket_ts).unwrap_or(0);
    let mut bytes = Vec::with_capacity(64);
    write_uuid(&mut bytes, row.metric_id());
    bytes.extend_from_slice(&seconds.to_le_bytes());
    if matches!(row.value(), MetricValue::Numeric(_)) {
        let event_seconds = u32::try_from(row.event_ts()).unwrap_or(0);
        bytes.extend_from_slice(&event_seconds.to_le_bytes());
    }
    bytes.extend_from_slice(&row.granularity().seconds().to_le_bytes());
    bytes.extend_from_slice(&row.label_hash().to_le_bytes());
    write_map(&mut bytes, row);
    match row.value() {
        MetricValue::Numeric(value) => bytes.extend_from_slice(&value.to_le_bytes()),
        MetricValue::String(value) => write_string(&mut bytes, value),
    }
    bytes
}

/// ClickHouse RowBinary UUID: each internal UInt64 half is little-endian.
fn write_uuid(out: &mut Vec<u8>, value: bayou_core::MetricId) {
    let bytes = value.as_uuid().as_bytes();
    out.extend(bytes[..8].iter().rev());
    out.extend(bytes[8..].iter().rev());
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
    use bayou_core::{Granularity, LabelSet, MetricId};

    const METRIC_ID: MetricId = MetricId::from_u128(0x0011_2233_4455_6677_8899_aabb_ccdd_eeff);

    /// `event_ts` is deliberately offset from `bucket_ts` so a test that
    /// confused the two columns would read the wrong number rather than the
    /// same one twice.
    fn row(bucket_ts: i64) -> MetricRow {
        MetricRow::new(
            METRIC_ID,
            bucket_ts,
            bucket_ts + 7,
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
        let b = encode_row_bytes(&row(1_774_483_200));

        let mut i = 0;
        // metric_id: ClickHouse reverses each UInt64 half of a UUID.
        assert_eq!(
            &b[i..i + 16],
            &[
                0x77, 0x66, 0x55, 0x44, 0x33, 0x22, 0x11, 0x00, 0xff, 0xee, 0xdd, 0xcc, 0xbb, 0xaa,
                0x99, 0x88,
            ],
        );
        i += 16;
        // bucket_ts: DateTime('UTC') is u32 LE seconds
        assert_eq!(&b[i..i + 4], &1_774_483_200_u32.to_le_bytes());
        i += 4;
        // event_ts: the unrounded observation timestamp, same width
        assert_eq!(&b[i..i + 4], &1_774_483_207_u32.to_le_bytes());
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
        let mut labels = LabelSet::new();
        for i in 0..8 {
            labels.insert(format!("k{i}"), format!("v{i}"));
        }
        let r = MetricRow::new(METRIC_ID, 0, 0, Granularity::BAYOU, labels.clone(), 1.0);
        let b = encode_row_bytes(&r);
        let hash_bytes = &b[16 + 4 + 4 + 4..16 + 4 + 4 + 4 + 16];
        let decoded = u128::from_le_bytes(hash_bytes.try_into().unwrap());
        assert_eq!(decoded, labels.label_hash());
    }

    #[test]
    fn an_empty_label_set_encodes_as_a_zero_length_map() {
        let r = MetricRow::new(METRIC_ID, 0, 0, Granularity::BAYOU, LabelSet::new(), 1.0);
        let b = encode_row_bytes(&r);
        // metric_id(16) + bucket_ts(4) + event_ts(4) + granularity(4) + hash(16) = 44
        assert_eq!(b[44], 0, "map entry count");
        assert_eq!(b.len(), 44 + 1 + 8);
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
            let r = MetricRow::new(METRIC_ID, 0, 0, Granularity::BAYOU, LabelSet::new(), value);
            let b = encode_row_bytes(&r);
            let tail = &b[b.len() - 8..];
            let decoded = f64::from_le_bytes(tail.try_into().unwrap());
            assert_eq!(decoded.to_bits(), value.to_bits(), "value {value}");
        }
    }

    #[test]
    fn string_rows_use_the_string_lane_and_rowbinary_string_encoding() {
        let row = MetricRow::new_string(
            METRIC_ID,
            0,
            0,
            Granularity::BAYOU,
            LabelSet::new(),
            "héllo",
        );
        let encoded = encode_row(&row).unwrap();
        assert_eq!(encoded.lane, IngestLane::String);
        let b = encode_row_bytes(&row);
        // No `event_ts` on the string lane: metric_id(16) + bucket_ts(4) +
        // granularity(4) + hash(16) + empty map(1) = 41.
        assert_eq!(&b[41..], &[6, b'h', 0xc3, 0xa9, b'l', b'l', b'o']);
    }

    #[test]
    fn numeric_rows_use_the_numeric_lane() {
        assert_eq!(encode_row(&row(0)).unwrap().lane, IngestLane::Numeric);
    }

    #[test]
    fn encoding_reports_the_partition_the_row_will_land_in() {
        assert_eq!(
            encode_row(&row(1_774_483_200)).unwrap().partition,
            Partition::of(1_774_483_200).unwrap()
        );
    }

    #[test]
    fn encode_row_byte_len_matches_encode_row_bytes_len() {
        for bucket_ts in [0, 1_774_483_200, 1_000_000_000] {
            let r = row(bucket_ts);
            let encoded = encode_row(&r).unwrap();
            let bytes = encode_row_bytes(&r);
            assert_eq!(encoded.byte_len, bytes.len(), "bucket_ts {bucket_ts}");
        }
    }

    #[test]
    fn an_unrepresentable_bucket_timestamp_is_rejected_before_any_bytes_exist() {
        for bucket_ts in [-1_i64, i64::from(u32::MAX) + 1] {
            let r = MetricRow::new(
                METRIC_ID,
                bucket_ts,
                bucket_ts,
                Granularity::BAYOU,
                LabelSet::new(),
                1.0,
            );
            assert_eq!(
                encode_row(&r).err(),
                Some(RowRejection::BucketTimestampOutOfRange(
                    BucketTimestampOutOfRange { bucket_ts }
                ))
            );
        }
    }
}

#[cfg(test)]
#[hegel::test]
fn rowbinary_varints_round_trip_with_the_shortest_unsigned_encoding(tc: hegel::TestCase) {
    use hegel::generators as gs;

    let value = tc.draw(gs::integers::<u64>());
    let step = tc.draw(gs::integers::<u32>().min_value(1).max_value(9));
    let transition = 1u64 << (7 * step);
    for value in [value, transition - 1, transition, transition + 1] {
        let mut bytes = Vec::new();
        write_uvarint(&mut bytes, value);
        let decoded: u128 = bytes
            .iter()
            .enumerate()
            .map(|(i, &b)| u128::from(b % 128) << (7 * i))
            .sum();
        let expected_width = u64::BITS
            .saturating_sub(value.leading_zeros())
            .div_ceil(7)
            .max(1);
        assert_eq!(bytes.len(), expected_width as usize);
        assert!(bytes[..bytes.len() - 1].iter().all(|&b| b >= 128));
        assert!(bytes[bytes.len() - 1] < 128);
        assert_eq!(decoded, u128::from(value));
    }
}
