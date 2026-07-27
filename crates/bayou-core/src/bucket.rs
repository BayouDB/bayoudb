//! Bucket granularity and timestamp rounding.

use std::num::NonZeroU32;

/// A bucket width in whole seconds.
///
/// Non-zero by construction, so [`bucket_start`] cannot divide by zero and no
/// call site has to check. Phase 1 uses [`Granularity::BAYOU`] for everything;
/// the parameter exists because per-definition granularity is already a
/// designed feature, not because Phase 1 varies it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Granularity(NonZeroU32);

impl Granularity {
    /// 5s — live dashboards, incident response.
    pub const SPILLWAY: Self = Self(NonZeroU32::new(5).unwrap());
    /// 30s — default operational monitoring, and the Phase 1 constant.
    pub const BAYOU: Self = Self(NonZeroU32::new(30).unwrap());
    /// 60s — trends, capacity, cost-sensitive volume.
    pub const BACKWATER: Self = Self(NonZeroU32::new(60).unwrap());

    /// A custom width. `None` for zero, which is not a bucket.
    #[must_use]
    pub const fn from_seconds(seconds: u32) -> Option<Self> {
        match NonZeroU32::new(seconds) {
            Some(n) => Some(Self(n)),
            None => None,
        }
    }

    /// The width in seconds, as stored in the row's `granularity_s` column.
    #[must_use]
    pub const fn seconds(self) -> u32 {
        self.0.get()
    }
}

impl Default for Granularity {
    /// The "Bayou" preset, 30 seconds.
    fn default() -> Self {
        Self::BAYOU
    }
}

/// Round a Unix timestamp down to the start of its bucket.
///
/// Rounding happens here because rows reach ClickHouse pre-bucketed — the
/// `metrics` table has no granularity logic and cannot correct a bad bucket
/// after the fact.
///
/// The rounding is a **floor toward negative infinity**, not a truncation
/// toward zero. For pre-epoch timestamps the two disagree: truncating `-1` at
/// 30s granularity yields `0`, a bucket that starts *after* the event and
/// leaves the bucket `[-30, 0)` unreachable. `div_euclid`'s remainder is
/// always non-negative, which gives the floor on both sides of the epoch.
///
/// Note that the `bucket_ts` column is `DateTime('UTC')`, which cannot store a
/// pre-epoch instant; rejecting those is an ingest-validation concern, not a
/// rounding one, and this function stays correct over the whole range so the
/// arithmetic is never the thing in question.
///
/// # Overflow
///
/// The lowest representable bucket boundary is the first multiple of
/// `granularity` at or above `i64::MIN`. Below that the subtraction
/// underflows, and the two build profiles disagree about what happens:
/// **debug builds panic, release builds wrap silently** to a large positive
/// bucket. Release wrapping is the dangerous half, since a wrapped bucket is
/// indistinguishable from a real one downstream.
///
/// This is not defended against, because the affected inputs are timestamps
/// within one bucket width of `i64::MIN` — roughly 292 billion years before
/// the epoch. No clock and no representable event time reaches them, and
/// `bucket_ts` is a 32-bit `DateTime('UTC')` in ClickHouse anyway, which
/// bounds real inputs far more tightly (see the crate docs on where that
/// validation belongs). Adding a branch on the hot path to handle an
/// unreachable input would cost more than it buys.
#[must_use]
pub fn bucket_start(unix_seconds: i64, granularity: Granularity) -> i64 {
    let width = i64::from(granularity.seconds());
    unix_seconds - unix_seconds.rem_euclid(width)
}
