//! Bucket rounding.
//!
//! Rows reach ClickHouse pre-bucketed; the table has no granularity logic, so
//! a rounding bug here is unrecoverable at read time.

use bayou_core::{Granularity, bucket_start};

#[test]
fn presets_carry_the_durations_the_plan_specifies() {
    assert_eq!(Granularity::SPILLWAY.seconds(), 5);
    assert_eq!(Granularity::BAYOU.seconds(), 30);
    assert_eq!(Granularity::BACKWATER.seconds(), 60);
}

#[test]
fn the_default_granularity_is_bayou_at_thirty_seconds() {
    assert_eq!(Granularity::default(), Granularity::BAYOU);
    assert_eq!(Granularity::default().seconds(), 30);
}

#[test]
fn a_zero_second_granularity_is_rejected() {
    // Zero would be a division by zero in `bucket_start`, so it must be
    // unrepresentable rather than checked at every call site.
    assert!(Granularity::from_seconds(0).is_none());
    assert!(Granularity::from_seconds(1).is_some());
    assert_eq!(Granularity::from_seconds(15).unwrap().seconds(), 15);
}

#[test]
fn a_timestamp_on_a_boundary_is_its_own_bucket() {
    let g = Granularity::BAYOU;
    assert_eq!(bucket_start(0, g), 0);
    assert_eq!(bucket_start(30, g), 30);
    assert_eq!(bucket_start(60, g), 60);
    assert_eq!(bucket_start(1_700_000_010, g), 1_700_000_010);
}

#[test]
fn a_timestamp_inside_a_bucket_rounds_down_to_its_start() {
    let g = Granularity::BAYOU;
    assert_eq!(bucket_start(1, g), 0);
    assert_eq!(bucket_start(29, g), 0);
    assert_eq!(bucket_start(31, g), 30);
    assert_eq!(bucket_start(59, g), 30);
    assert_eq!(bucket_start(1_700_000_029, g), 1_700_000_010);
}

#[test]
fn pre_epoch_timestamps_floor_toward_negative_infinity() {
    // The whole point of `div_euclid` over `/`. Truncation toward zero would
    // put -1 in the bucket starting at 0, i.e. in the future relative to the
    // event, and would make bucket [-30, 0) unreachable.
    let g = Granularity::BAYOU;
    assert_eq!(bucket_start(-1, g), -30);
    assert_eq!(bucket_start(-29, g), -30);
    assert_eq!(bucket_start(-30, g), -30);
    assert_eq!(bucket_start(-31, g), -60);
    assert_eq!(bucket_start(-60, g), -60);
    assert_eq!(bucket_start(-61, g), -90);
}

#[test]
fn every_bucket_start_is_at_or_before_its_timestamp() {
    // Restates the floor property directly, across the sign boundary.
    let g = Granularity::BAYOU;
    for ts in -120i64..=120 {
        let start = bucket_start(ts, g);
        assert!(start <= ts, "bucket start {start} is after ts {ts}");
        assert!(
            ts - start < 30,
            "ts {ts} is more than one bucket past {start}"
        );
        assert_eq!(start % 30, 0, "bucket start {start} is not on a boundary");
    }
}

#[test]
fn granularities_that_do_not_divide_a_minute_still_tile_the_line() {
    let g = Granularity::from_seconds(7).unwrap();
    assert_eq!(bucket_start(0, g), 0);
    assert_eq!(bucket_start(6, g), 0);
    assert_eq!(bucket_start(7, g), 7);
    assert_eq!(bucket_start(13, g), 7);
    assert_eq!(bucket_start(14, g), 14);
    assert_eq!(bucket_start(60, g), 56);
    // And downward, where truncation toward zero would give 0 for all of these.
    assert_eq!(bucket_start(-1, g), -7);
    assert_eq!(bucket_start(-7, g), -7);
    assert_eq!(bucket_start(-8, g), -14);
}

#[test]
fn a_one_second_granularity_is_the_identity() {
    let g = Granularity::from_seconds(1).unwrap();
    assert_eq!(bucket_start(1_700_000_029, g), 1_700_000_029);
    assert_eq!(bucket_start(-1, g), -1);
}

#[test]
fn bucketing_is_idempotent() {
    let g = Granularity::from_seconds(7).unwrap();
    for ts in [-101i64, -1, 0, 1, 55, 1_700_000_029] {
        let once = bucket_start(ts, g);
        assert_eq!(bucket_start(once, g), once);
    }
}

#[test]
fn far_future_timestamps_do_not_overflow() {
    let g = Granularity::BAYOU;
    let big = i64::MAX - 1;
    let start = bucket_start(big, g);
    assert!(start <= big);
    assert_eq!(start % 30, 0);
    assert_eq!(bucket_start(i64::MAX, g), i64::MAX - (i64::MAX % 30));
}

#[test]
fn the_lowest_representable_bucket_boundary_is_handled_exactly() {
    // The i64::MIN side, which the far-future test does not reach.
    //
    // i64::MIN is -2^63, and 2^63 % 30 == 8, so i64::MIN is congruent to 22
    // (mod 30). Its bucket would therefore start at i64::MIN - 22, which is
    // not representable. The lowest bucket boundary that IS representable is
    // i64::MIN + 8, and it must be its own bucket start.
    let g = Granularity::BAYOU;
    let lowest_boundary = i64::MIN + 8;
    assert_eq!(lowest_boundary.rem_euclid(30), 0, "not actually a boundary");
    assert_eq!(bucket_start(lowest_boundary, g), lowest_boundary);

    // Everything in the bucket starting there floors back onto it.
    for offset in 0..30 {
        assert_eq!(bucket_start(lowest_boundary + offset, g), lowest_boundary);
    }

    // Below it the subtraction underflows: debug builds panic, release builds
    // wrap silently to a large POSITIVE bucket. That asymmetry is documented
    // on `bucket_start` and is not defended against, because reaching it
    // requires a timestamp ~292 billion years before the epoch. Assert the
    // boundary rather than the overflow, so this test means the same thing in
    // both profiles.
    assert!(bucket_start(lowest_boundary, g) < 0);
}

#[hegel::test]
fn bucket_start_matches_the_widened_floor(tc: hegel::TestCase) {
    use hegel::generators as gs;

    let seconds = tc.draw(gs::integers::<u32>().min_value(1));
    let granularity = Granularity::from_seconds(seconds).unwrap();
    let width = i128::from(seconds);
    let earliest =
        i64::MIN + (-i64::MIN.rem_euclid(i64::from(seconds))).rem_euclid(i64::from(seconds));
    let ts = tc.draw(gs::integers::<i64>().min_value(earliest));
    let offset = i64::from(tc.draw(gs::integers::<u32>().max_value(seconds - 1)));
    // Cover the first and last representable buckets even when the draw is near zero.
    for ts in [ts, earliest + offset, i64::MAX - offset] {
        let expected = i128::from(ts).div_euclid(width) * width;
        let actual = bucket_start(ts, granularity);
        assert_eq!(i128::from(actual), expected);
        assert_eq!(bucket_start(actual, granularity), actual);
    }
}
