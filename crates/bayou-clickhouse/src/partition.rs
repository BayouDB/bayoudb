//! ClickHouse partition identity, and the timestamp range that fits in a row.
//!
//! `metrics` is `PARTITION BY toYYYYMM(bucket_ts)`. docs/architecture/engine.md § *Delivery
//! Semantics* requires rows to be grouped by partition before writing, so this
//! module reproduces `toYYYYMM` in Rust. It derives the value from the
//! timestamp rather than assuming anything about how many partitions a batch
//! spans — a batch may span one month or forty, and late arrival is explicitly
//! unbounded in this design.

/// The `toYYYYMM(bucket_ts)` value a row will land in: `202603` and so on.
///
/// A newtype rather than a bare `u32` so it cannot be confused with the
/// timestamp it was derived from, or with a row count, in the group-result
/// structs the engine reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Partition(u32);

/// The smallest instant `DateTime('UTC')` can hold: the epoch.
const DATETIME_MIN: i64 = 0;

/// The largest instant `DateTime('UTC')` can hold.
///
/// The column is 32-bit seconds since the epoch, so this is `u32::MAX` —
/// `2106-02-07T06:28:15Z`.
const DATETIME_MAX: i64 = u32::MAX as i64;

impl Partition {
    /// The partition a bucket timestamp belongs to.
    ///
    /// # Why this rejects rather than clamps
    ///
    /// `bucket_ts` is `i64` in `bayou_core`, which is right for the bucketing
    /// arithmetic — `bucket_start` is correct and tested across the whole
    /// range. The ClickHouse column is not: `DateTime('UTC')` is **32-bit
    /// seconds**, so it can hold neither a pre-epoch instant nor anything
    /// after 2106, and it **saturates instead of failing**. A bucket outside
    /// the range would be stored as a clamped value, producing a
    /// real-looking row in the wrong month, in the wrong partition, merged
    /// into whatever series already lives there — with no error raised
    /// anywhere and no artifact to debug.
    ///
    /// This is the last place in the system that can still see the true
    /// value, so this is where it is checked. Not a panic (a malformed event
    /// must not take down the engine), not a clamp (that is the silent
    /// corruption itself), but a named, typed rejection the caller can report
    /// per row.
    ///
    /// # Errors
    ///
    /// Returns [`BucketTimestampOutOfRange`] for any `bucket_ts` outside
    /// `0 ..= u32::MAX`.
    pub const fn of(bucket_ts: i64) -> Result<Self, BucketTimestampOutOfRange> {
        if bucket_ts < DATETIME_MIN || bucket_ts > DATETIME_MAX {
            return Err(BucketTimestampOutOfRange { bucket_ts });
        }
        let (year, month) = civil_from_unix_seconds(bucket_ts);
        Ok(Self(year * 100 + month))
    }

    /// The partition value as ClickHouse spells it, e.g. `202603`.
    #[must_use]
    pub const fn as_u32(self) -> u32 {
        self.0
    }
}

impl std::fmt::Display for Partition {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:06}", self.0)
    }
}

/// A `bucket_ts` that `DateTime('UTC')` cannot represent.
///
/// Distinct from every write error: nothing was attempted and nothing can be
/// retried, because the value itself is unwritable. The caller reports this
/// row as rejected rather than as failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error(
    "bucket_ts {bucket_ts} is outside the range DateTime('UTC') can store \
     (0 ..= {max}, i.e. 1970-01-01T00:00:00Z ..= 2106-02-07T06:28:15Z); \
     ClickHouse would saturate it into a real-looking row in the wrong bucket",
    max = DATETIME_MAX
)]
pub struct BucketTimestampOutOfRange {
    /// The value as `bayou_core` computed it.
    pub bucket_ts: i64,
}

/// Civil year and month from Unix seconds, UTC.
///
/// Howard Hinnant's `civil_from_days`, which is the standard exact algorithm
/// for this and is branch-free over the proleptic Gregorian calendar — leap
/// years and the 400-year cycle included, which is the part a hand-rolled
/// version gets wrong. Written out rather than pulled in as a date-library
/// dependency because this is the only calendar arithmetic the crate needs,
/// and an integration test cross-checks it against the server's own
/// `toYYYYMM` so the reimplementation cannot drift unnoticed.
///
/// Only reached for `bucket_ts` already proven to be in `0 ..= u32::MAX`.
const fn civil_from_unix_seconds(unix_seconds: i64) -> (u32, u32) {
    let days = unix_seconds.div_euclid(86_400);

    // Shift the era so March is month 1: that puts the leap day at the end of
    // the year, which is what makes the rest of this exact.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11], March = 0
    let m = if mp < 10 { mp + 3 } else { mp - 9 }; // [1, 12]
    let year = if m <= 2 { y + 1 } else { y };

    #[allow(clippy::cast_sign_loss, clippy::cast_possible_truncation)]
    // `unix_seconds` is in `0 ..= u32::MAX`, so `year` is in `1970 ..= 2106`
    // and `m` is in `1 ..= 12`; both fit `u32` without sign or width loss.
    (year as u32, m as u32)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Vectors taken from the live server:
    /// `SELECT toYYYYMM(toDateTime(t, 'UTC'))`.
    #[test]
    fn partitions_match_the_servers_toyyyymm() {
        for (unix, expected) in [
            (0_i64, 197001_u32),
            (1, 197001),
            (951_782_400, 200002), // 2000-02-29, the leap day of a leap century
            (1_767_225_599, 202512), // last second of 2025
            (1_767_225_600, 202601), // first second of 2026
            (1_774_483_200, 202603),
            (2_147_483_647, 203801), // past the 32-bit signed boundary
            (4_102_444_800, 210001),
        ] {
            assert_eq!(
                Partition::of(unix).unwrap().as_u32(),
                expected,
                "toYYYYMM({unix})"
            );
        }
    }

    #[test]
    fn a_partition_renders_the_way_clickhouse_names_it() {
        assert_eq!(Partition::of(1_774_483_200).unwrap().to_string(), "202603");
        assert_eq!(Partition::of(0).unwrap().to_string(), "197001");
    }

    #[test]
    fn every_month_boundary_in_a_leap_year_lands_in_its_own_partition() {
        // 2024 is a leap year; walk a day at a time through it and assert the
        // partition changes exactly twelve times and never skips a month.
        let start = 1_704_067_200_i64; // 2024-01-01T00:00:00Z
        let mut seen = Vec::new();
        let mut t = start;
        while t < start + 366 * 86_400 {
            let p = Partition::of(t).unwrap().as_u32();
            if seen.last() != Some(&p) {
                seen.push(p);
            }
            t += 86_400;
        }
        assert_eq!(
            seen,
            vec![
                202401, 202402, 202403, 202404, 202405, 202406, 202407, 202408, 202409, 202410,
                202411, 202412
            ]
        );
    }

    // ---------------------------------------------------------------------
    // The DateTime('UTC') range. Both edges, per the review.
    // ---------------------------------------------------------------------

    #[test]
    fn the_epoch_is_representable_and_one_second_before_it_is_not() {
        assert!(Partition::of(0).is_ok());
        assert_eq!(
            Partition::of(-1),
            Err(BucketTimestampOutOfRange { bucket_ts: -1 })
        );
    }

    #[test]
    fn the_last_representable_second_is_accepted_and_the_next_is_not() {
        let max = i64::from(u32::MAX); // 2106-02-07T06:28:15Z
        assert_eq!(Partition::of(max).unwrap().as_u32(), 210602);
        assert_eq!(
            Partition::of(max + 1),
            Err(BucketTimestampOutOfRange { bucket_ts: max + 1 })
        );
    }

    #[test]
    fn extreme_timestamps_are_rejected_rather_than_wrapping_or_panicking() {
        for out in [i64::MIN, -86_400, i64::MAX, 253_402_300_800] {
            assert_eq!(
                Partition::of(out),
                Err(BucketTimestampOutOfRange { bucket_ts: out }),
                "bucket_ts {out} must be rejected"
            );
        }
    }

    #[test]
    fn the_rejection_explains_the_saturation_it_prevented() {
        let err = Partition::of(-1).unwrap_err();
        let rendered = err.to_string();
        assert!(rendered.contains("-1"), "{rendered}");
        assert!(rendered.contains("saturate"), "{rendered}");
        assert!(rendered.contains("2106"), "{rendered}");
    }
}

#[cfg(test)]
#[hegel::test]
fn partition_matches_the_utc_calendar_and_datetime_range(tc: hegel::TestCase) {
    use chrono::{DateTime, Datelike, NaiveDate};
    use hegel::generators as gs;

    let second = tc.draw(gs::integers::<u32>());
    let year = tc.draw(gs::integers::<i32>().min_value(1970).max_value(2106));
    let month = tc.draw(gs::integers::<u32>().min_value(1).max_value(12));
    let boundary = NaiveDate::from_ymd_opt(year, month, 1)
        .unwrap()
        .and_hms_opt(0, 0, 0)
        .unwrap()
        .and_utc()
        .timestamp();
    let outside = tc.draw(gs::integers::<i64>().min_value(1));
    for timestamp in [
        i64::from(second),
        boundary - 1,
        boundary,
        boundary + 1,
        -outside,
        i64::from(u32::MAX) + 1,
        i64::MAX - (outside % i64::from(u32::MAX)),
    ] {
        if u32::try_from(timestamp).is_ok() {
            let date = DateTime::from_timestamp(timestamp, 0).unwrap();
            let expected = date.year() as u32 * 100 + date.month();
            let partition = Partition::of(timestamp).unwrap();
            assert_eq!(partition.as_u32(), expected);
            assert_eq!(partition.to_string(), format!("{expected:06}"));
        } else {
            assert_eq!(
                Partition::of(timestamp),
                Err(BucketTimestampOutOfRange {
                    bucket_ts: timestamp
                })
            );
        }
    }
}
