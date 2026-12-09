//! Process-local sampling quotas, keyed per event identity rather than per
//! scope. Restart permits one early sample per combination by design.
//!
//! The quota unit is a **key combination**, not a descriptor. A descriptor that
//! indexes by `eventName` matches many different events, so one slot per
//! descriptor would let whichever event arrived first suppress every *other*
//! event that descriptor covers for the whole interval — the catalog would fill
//! with hot traffic and never show the rare shape someone needs an example of.
//! Keying on `(root, key_hash)` makes the interval a per-identity budget, which
//! is what docs/architecture/events.md § *Event Sampling* means by "one recent real payload per
//! distinct event identity".
//!
//! That reopens the cardinality question the per-descriptor slot had closed by
//! accident: a descriptor keyed on `userId` has as many combinations as it has
//! users, and an unbounded map of them is an event store with extra steps. So
//! the per-root combination count is capped — see
//! [`MAX_KEY_COMBINATIONS_PER_SCOPE`].

use bayou_core::DescriptorId;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use uuid::Uuid;

pub const MAX_SAMPLE_PAYLOAD_BYTES: usize = 1024 * 1024;
const DESCRIPTOR_INTERVAL_MILLIS: i64 = 5 * 60 * 1000;
const UNMATCHED_INTERVAL_MILLIS: i64 = 60 * 1000;

/// The most distinct key combinations one root tracks at once.
///
/// The cap exists because the operator chooses the key selectors and can choose
/// badly: keying on `userId` turns the catalog into an event store, one 1 MiB
/// payload per user. Enforced here, in the engine, rather than trusted to the
/// author — a limit that only exists in the UI is not a limit.
///
/// It is a **live**-combination cap, not a lifetime one. Entries whose interval
/// has elapsed are pruned before the cap is consulted
/// ([`SamplingLimiter::reserve_at`]), because an expired entry cannot suppress
/// anything and letting it occupy a slot would turn the cap into "512
/// combinations ever seen on this replica" — which would stop sampling a
/// low-cardinality descriptor forever after one transient burst.
///
/// Per replica and per root, so the fleet bound is `512 × roots × replicas`
/// rows of at most [`MAX_SAMPLE_PAYLOAD_BYTES`].
pub const MAX_KEY_COMBINATIONS_PER_SCOPE: usize = 512;

/// What a set of per-combination quotas belongs to.
///
/// Named for the *root* of the quota rather than the scope, because the scope of
/// a reservation is `(root, key_hash)`: this is only half of a key.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum QuotaRoot {
    Descriptor(DescriptorId),
    Unmatched(Uuid),
}

impl QuotaRoot {
    const fn interval_millis(self) -> i64 {
        match self {
            Self::Descriptor(_) => DESCRIPTOR_INTERVAL_MILLIS,
            Self::Unmatched(_) => UNMATCHED_INTERVAL_MILLIS,
        }
    }
}

/// Why a sample was not admitted.
///
/// Two variants rather than one because they have different fixes and the
/// operator cannot guess which applies. [`Self::Quota`] is the system working:
/// this combination was already captured this interval. [`Self::KeyCardinality`]
/// means the descriptor keys on too fine a field and the catalog is refusing to
/// grow — nothing improves until a key selector changes. Folding them into one
/// counter would hide the second behind the first, which is loud and constant by
/// design.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SampleSkip {
    /// This combination was sampled less than the root's interval ago.
    Quota,
    /// The root already tracks [`MAX_KEY_COMBINATIONS_PER_SCOPE`] live
    /// combinations and this is not one of them.
    KeyCardinality,
}

/// A held slot for one combination.
///
/// Carries the full key — root *and* `key_hash` — plus the instant it was taken,
/// so [`SamplingLimiter::release`] can prove it is releasing its own
/// reservation. Deliberately not a bare `key_hash`: a release matching on the
/// hash alone would free a *different* root's identically-hashed combination.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Reservation {
    root: QuotaRoot,
    key_hash: u128,
    reserved_at_millis: i64,
}

/// Reservations for every live combination, per root.
///
/// A nested `HashMap` rather than one map keyed by `(QuotaRoot, u128)`, because
/// both maintenance operations are per-root:
/// [`SamplingLimiter::prune_descriptors`] drops whole roots, and the cardinality
/// cap counts one root's entries. A flat map would make both a scan of every
/// combination in the process.
#[derive(Debug, Clone, Default)]
pub struct SamplingLimiter {
    roots: Arc<Mutex<HashMap<QuotaRoot, HashMap<u128, i64>>>>,
}

impl SamplingLimiter {
    /// Atomically claim the interval for one combination.
    ///
    /// Pruning happens only on the path that would otherwise reject for
    /// cardinality. A reservation for an already-tracked combination, or for a
    /// root below the cap, is two hash lookups and an insert — the common case
    /// pays nothing for a cap it is nowhere near.
    pub fn reserve_at(
        &self,
        root: QuotaRoot,
        key_hash: u128,
        now_millis: i64,
    ) -> Result<Reservation, SampleSkip> {
        let interval = root.interval_millis();
        let mut roots = self.roots.lock().unwrap_or_else(|p| p.into_inner());
        let combinations = roots.entry(root).or_default();

        if let Some(last) = combinations.get(&key_hash) {
            if now_millis.saturating_sub(*last) < interval {
                return Err(SampleSkip::Quota);
            }
        } else if combinations.len() >= MAX_KEY_COMBINATIONS_PER_SCOPE {
            // Only now is it worth walking this root. An entry older than the
            // interval is not suppressing anything, so it is not really
            // occupying a slot; reclaim those before refusing, or a descriptor
            // that once saw a burst of rare combinations stays capped forever.
            combinations.retain(|_, last| now_millis.saturating_sub(*last) < interval);
            if combinations.len() >= MAX_KEY_COMBINATIONS_PER_SCOPE {
                return Err(SampleSkip::KeyCardinality);
            }
        }

        combinations.insert(key_hash, now_millis);
        Ok(Reservation {
            root,
            key_hash,
            reserved_at_millis: now_millis,
        })
    }

    /// Release only this reservation. A stale failed write cannot erase a newer
    /// reservation made after its interval elapsed, nor a sibling combination's.
    pub fn release(&self, reservation: Reservation) {
        let mut roots = self.roots.lock().unwrap_or_else(|p| p.into_inner());
        let Some(combinations) = roots.get_mut(&reservation.root) else {
            return;
        };
        if combinations.get(&reservation.key_hash) == Some(&reservation.reserved_at_millis) {
            combinations.remove(&reservation.key_hash);
        }
        // An emptied root is dropped so a churning descriptor set does not leave
        // an unbounded tail of empty maps behind.
        if combinations.is_empty() {
            roots.remove(&reservation.root);
        }
    }

    /// Forget every descriptor root no longer in the snapshot.
    ///
    /// Deleting a descriptor must free its combinations; nothing else ever will,
    /// since the cap is per root and a dead root is never consulted again.
    pub fn prune_descriptors(&self, active: &HashSet<DescriptorId>) {
        self.roots
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .retain(|root, _| !matches!(root, QuotaRoot::Descriptor(id) if !active.contains(id)));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: u128 = 0xa1;
    const OTHER_KEY: u128 = 0xb2;

    #[hegel::test]
    fn only_the_current_owner_can_release_a_sample_slot(tc: hegel::TestCase) {
        use hegel::generators as gs;

        let root_id = tc.draw(gs::integers::<u128>());
        let key = tc.draw(gs::integers::<u128>());
        let start = tc.draw(gs::integers::<i64>().max_value(i64::MAX - 600_000));
        let (root, interval) = if tc.draw(gs::booleans()) {
            (
                QuotaRoot::Descriptor(DescriptorId::from_u128(root_id)),
                300_000,
            )
        } else {
            (QuotaRoot::Unmatched(Uuid::from_u128(root_id)), 60_000)
        };
        let limiter = SamplingLimiter::default();
        let first = limiter.reserve_at(root, key, start).unwrap();
        let before_deadline =
            start + tc.draw(gs::integers::<i64>().min_value(0).max_value(interval - 1));
        assert_eq!(
            limiter.reserve_at(root, key, before_deadline),
            Err(SampleSkip::Quota)
        );
        let deadline = start + interval;
        let second = limiter.reserve_at(root, key, deadline).unwrap();
        limiter.release(first);
        assert_eq!(
            limiter.reserve_at(root, key, deadline),
            Err(SampleSkip::Quota)
        );
        limiter.release(second);
        assert!(limiter.reserve_at(root, key, deadline).is_ok());
    }

    #[test]
    fn concurrent_reservations_admit_only_one_per_combination_per_interval() {
        let limiter = SamplingLimiter::default();
        let root = QuotaRoot::Descriptor(DescriptorId::from_u128(1));
        let admitted = std::thread::scope(|tasks| {
            let handles: Vec<_> = (0..32)
                .map(|_| {
                    let limiter = limiter.clone();
                    tasks.spawn(move || limiter.reserve_at(root, KEY, 1_000).is_ok())
                })
                .collect();
            handles
                .into_iter()
                .map(|h| h.join().unwrap())
                .filter(|admitted| *admitted)
                .count()
        });
        assert_eq!(admitted, 1);
        assert_eq!(
            limiter.reserve_at(root, KEY, 300_999),
            Err(SampleSkip::Quota)
        );
        assert!(limiter.reserve_at(root, KEY, 301_000).is_ok());
    }

    /// The whole point of keying by identity: one combination's slot says
    /// nothing about another's.
    #[test]
    fn a_second_combination_is_admitted_inside_the_first_ones_interval() {
        let limiter = SamplingLimiter::default();
        let root = QuotaRoot::Descriptor(DescriptorId::from_u128(1));
        assert!(limiter.reserve_at(root, KEY, 1_000).is_ok());
        assert!(limiter.reserve_at(root, OTHER_KEY, 1_000).is_ok());
        assert_eq!(limiter.reserve_at(root, KEY, 1_001), Err(SampleSkip::Quota));
        assert_eq!(
            limiter.reserve_at(root, OTHER_KEY, 1_001),
            Err(SampleSkip::Quota)
        );
    }

    /// The same hash under two roots is two independent budgets — a shared inner
    /// map would make one descriptor suppress another's samples.
    #[test]
    fn roots_do_not_share_combination_slots() {
        let limiter = SamplingLimiter::default();
        let descriptor = QuotaRoot::Descriptor(DescriptorId::from_u128(1));
        let unmatched = QuotaRoot::Unmatched(Uuid::from_u128(1));
        assert!(limiter.reserve_at(descriptor, KEY, 1_000).is_ok());
        assert!(limiter.reserve_at(unmatched, KEY, 1_000).is_ok());
    }

    #[test]
    fn the_cap_rejects_a_new_combination_but_not_a_tracked_one() {
        let limiter = SamplingLimiter::default();
        let root = QuotaRoot::Descriptor(DescriptorId::from_u128(1));
        for hash in 0..MAX_KEY_COMBINATIONS_PER_SCOPE as u128 {
            assert!(
                limiter.reserve_at(root, hash, 1_000).is_ok(),
                "combination {hash} is within the cap"
            );
        }
        assert_eq!(
            limiter.reserve_at(root, MAX_KEY_COMBINATIONS_PER_SCOPE as u128, 1_000),
            Err(SampleSkip::KeyCardinality),
        );
        // A combination already tracked is not a new combination, so the cap has
        // nothing to say about it: it is refused for interval, which is the
        // signal meaning "working as intended" rather than "reconfigure me".
        assert_eq!(limiter.reserve_at(root, 0, 1_001), Err(SampleSkip::Quota));
    }

    /// The cap counts *live* combinations. Once the interval has passed the old
    /// entries cannot suppress anything, so they must not hold slots either —
    /// otherwise a descriptor is capped for the lifetime of the process.
    #[test]
    fn elapsed_entries_are_reclaimed_before_the_cap_rejects() {
        let limiter = SamplingLimiter::default();
        let root = QuotaRoot::Descriptor(DescriptorId::from_u128(1));
        for hash in 0..MAX_KEY_COMBINATIONS_PER_SCOPE as u128 {
            assert!(limiter.reserve_at(root, hash, 1_000).is_ok());
        }
        let fresh = MAX_KEY_COMBINATIONS_PER_SCOPE as u128;
        assert_eq!(
            limiter.reserve_at(root, fresh, 1_000),
            Err(SampleSkip::KeyCardinality)
        );
        // One full interval later every entry above is dead weight.
        assert!(
            limiter
                .reserve_at(root, fresh, 1_000 + DESCRIPTOR_INTERVAL_MILLIS)
                .is_ok()
        );
    }

    #[test]
    fn failed_reservation_can_retry_but_cannot_release_a_newer_slot() {
        let limiter = SamplingLimiter::default();
        let root = QuotaRoot::Unmatched(Uuid::from_u128(2));
        let old = limiter.reserve_at(root, KEY, 0).unwrap();
        let new = limiter.reserve_at(root, KEY, 60_000).unwrap();
        limiter.release(old);
        assert_eq!(
            limiter.reserve_at(root, KEY, 60_001),
            Err(SampleSkip::Quota)
        );
        limiter.release(new);
        assert!(limiter.reserve_at(root, KEY, 60_001).is_ok());
    }

    /// A release must not free a sibling combination under the same root.
    #[test]
    fn release_frees_only_its_own_combination() {
        let limiter = SamplingLimiter::default();
        let root = QuotaRoot::Descriptor(DescriptorId::from_u128(7));
        let mine = limiter.reserve_at(root, KEY, 1_000).unwrap();
        limiter.reserve_at(root, OTHER_KEY, 1_000).unwrap();
        limiter.release(mine);
        assert!(limiter.reserve_at(root, KEY, 1_001).is_ok());
        assert_eq!(
            limiter.reserve_at(root, OTHER_KEY, 1_001),
            Err(SampleSkip::Quota)
        );
    }

    #[test]
    fn pruning_a_descriptor_frees_its_combinations() {
        let limiter = SamplingLimiter::default();
        let kept = DescriptorId::from_u128(1);
        let removed = DescriptorId::from_u128(2);
        limiter
            .reserve_at(QuotaRoot::Descriptor(kept), KEY, 1_000)
            .unwrap();
        limiter
            .reserve_at(QuotaRoot::Descriptor(removed), KEY, 1_000)
            .unwrap();

        limiter.prune_descriptors(&HashSet::from([kept]));

        assert_eq!(
            limiter.reserve_at(QuotaRoot::Descriptor(kept), KEY, 1_001),
            Err(SampleSkip::Quota)
        );
        assert!(
            limiter
                .reserve_at(QuotaRoot::Descriptor(removed), KEY, 1_001)
                .is_ok()
        );
    }

    #[test]
    fn process_restart_permits_one_documented_early_sample() {
        let root = QuotaRoot::Descriptor(DescriptorId::from_u128(3));
        let before_restart = SamplingLimiter::default();
        assert!(before_restart.reserve_at(root, KEY, 5_000).is_ok());
        assert_eq!(
            before_restart.reserve_at(root, KEY, 5_001),
            Err(SampleSkip::Quota)
        );

        let after_restart = SamplingLimiter::default();
        assert!(after_restart.reserve_at(root, KEY, 5_001).is_ok());
        assert_eq!(
            after_restart.reserve_at(root, KEY, 5_002),
            Err(SampleSkip::Quota)
        );
    }
}
