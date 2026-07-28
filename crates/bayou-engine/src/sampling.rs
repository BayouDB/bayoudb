//! Process-local sampling quotas. Restart permits one early sample by design.

use bayou_core::DescriptorId;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use uuid::Uuid;

pub const MAX_SAMPLE_PAYLOAD_BYTES: usize = 1024 * 1024;
const DESCRIPTOR_INTERVAL_MILLIS: i64 = 5 * 60 * 1000;
const UNMATCHED_INTERVAL_MILLIS: i64 = 60 * 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum QuotaScope {
    Descriptor(DescriptorId),
    Unmatched(Uuid),
}

impl QuotaScope {
    const fn interval_millis(self) -> i64 {
        match self {
            Self::Descriptor(_) => DESCRIPTOR_INTERVAL_MILLIS,
            Self::Unmatched(_) => UNMATCHED_INTERVAL_MILLIS,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Reservation {
    scope: QuotaScope,
    reserved_at_millis: i64,
}

#[derive(Debug, Clone, Default)]
pub struct SamplingLimiter {
    slots: Arc<Mutex<HashMap<QuotaScope, i64>>>,
}

impl SamplingLimiter {
    #[must_use]
    pub fn reserve_at(&self, scope: QuotaScope, now_millis: i64) -> Option<Reservation> {
        let mut slots = self.slots.lock().unwrap_or_else(|p| p.into_inner());
        if slots
            .get(&scope)
            .is_some_and(|last| now_millis.saturating_sub(*last) < scope.interval_millis())
        {
            return None;
        }
        slots.insert(scope, now_millis);
        Some(Reservation {
            scope,
            reserved_at_millis: now_millis,
        })
    }

    /// Release only this reservation. A stale failed write cannot erase a newer
    /// reservation made after its interval elapsed.
    pub fn release(&self, reservation: Reservation) {
        let mut slots = self.slots.lock().unwrap_or_else(|p| p.into_inner());
        if slots.get(&reservation.scope) == Some(&reservation.reserved_at_millis) {
            slots.remove(&reservation.scope);
        }
    }

    pub fn prune_descriptors(&self, active: &HashSet<DescriptorId>) {
        self.slots.lock().unwrap_or_else(|p| p.into_inner()).retain(
            |scope, _| !matches!(scope, QuotaScope::Descriptor(id) if !active.contains(id)),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn concurrent_reservations_admit_only_one_per_interval() {
        let limiter = SamplingLimiter::default();
        let scope = QuotaScope::Descriptor(DescriptorId::from_u128(1));
        let admitted = std::thread::scope(|tasks| {
            let handles: Vec<_> = (0..32)
                .map(|_| {
                    let limiter = limiter.clone();
                    tasks.spawn(move || limiter.reserve_at(scope, 1_000).is_some())
                })
                .collect();
            handles
                .into_iter()
                .map(|h| h.join().unwrap())
                .filter(|admitted| *admitted)
                .count()
        });
        assert_eq!(admitted, 1);
        assert!(limiter.reserve_at(scope, 300_999).is_none());
        assert!(limiter.reserve_at(scope, 301_000).is_some());
    }

    #[test]
    fn failed_reservation_can_retry_but_cannot_release_a_newer_slot() {
        let limiter = SamplingLimiter::default();
        let scope = QuotaScope::Unmatched(Uuid::from_u128(2));
        let old = limiter.reserve_at(scope, 0).unwrap();
        let new = limiter.reserve_at(scope, 60_000).unwrap();
        limiter.release(old);
        assert!(limiter.reserve_at(scope, 60_001).is_none());
        limiter.release(new);
        assert!(limiter.reserve_at(scope, 60_001).is_some());
    }

    #[test]
    fn process_restart_permits_one_documented_early_sample() {
        let scope = QuotaScope::Descriptor(DescriptorId::from_u128(3));
        let before_restart = SamplingLimiter::default();
        assert!(before_restart.reserve_at(scope, 5_000).is_some());
        assert!(before_restart.reserve_at(scope, 5_001).is_none());

        let after_restart = SamplingLimiter::default();
        assert!(after_restart.reserve_at(scope, 5_001).is_some());
        assert!(after_restart.reserve_at(scope, 5_002).is_none());
    }
}
