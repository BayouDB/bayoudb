//! Descriptor-to-definition scheduling index.

use std::collections::{HashMap, HashSet};

use zen_types::variable::Variable;
use uuid::Uuid;

use crate::{
    CompiledDefinition, DescriptorId, DescriptorScalar, MetricId, StaticPath, binding_key_hash,
    descriptor_sample_key,
};

/// The most accepted key combinations one association's binding may expand to.
///
/// A binding is a cross product — bind `eventName` to ten values and `appName`
/// to four and the association accepts forty combinations, each of which
/// becomes one entry in the index. The product grows multiplicatively in
/// operator-supplied input, so it needs a ceiling somewhere; here rather than
/// in the control plane alone, because the engine must not be able to load a
/// snapshot that exhausts its own memory no matter what the control plane let
/// through.
///
/// 1,024 is far above any binding written by hand (`eventName in [ten values]`
/// is the shape this exists for) and far below the point where per-snapshot
/// hash storage matters.
pub const MAX_BINDING_COMBINATIONS: usize = 1024;

/// The values one association accepts at a subset of its descriptor's key
/// paths.
///
/// A descriptor with key selectors is an *index declaration*, not a filter:
/// `index by eventName` resolves for every event carrying a scalar
/// `eventName`, whatever its value. So a bare association means "evaluate this
/// definition for every event on that index" — correct for a descriptor that
/// pins its fields with match selectors, and useless for one that keys them.
/// Under the shape this product is designed for, where a deployment has very
/// few descriptors and often exactly one, every definition on the single
/// `eventName` index would be a candidate for every event and
/// `filter_expression` would be doing the discriminating work, per definition,
/// per event. That is the O(N) the descriptor index exists to avoid.
///
/// A binding closes it by naming the exact tagged scalars the definition
/// applies to, resolved by **hash lookup rather than comparison**: at build
/// time the cross product expands to one hash per accepted combination
/// ([`KeyBinding::key_hashes`]); at event time the engine computes one sample
/// key per distinct bound path subset and looks it up.
///
/// Paths the binding does not name stay wildcards — a descriptor keyed by
/// `eventName` and `appName` may carry a definition bound on `eventName`
/// alone. And a binding is not a filter and does not replace one: it selects
/// which events reach the definition at all, before any expression runs, so
/// `filter_expression` remains for conditions over payload content that no
/// index can answer.
#[derive(Debug, Clone)]
pub struct KeyBinding {
    paths: Box<[StaticPath]>,
    /// The accepted scalars at each path, parallel to `paths`. Every list is
    /// non-empty and duplicate-free; [`KeyBinding::new`] is the only
    /// constructor and enforces both.
    values: Box<[Box<[DescriptorScalar]>]>,
}

impl KeyBinding {
    /// `entries` pairs each bound path with the non-empty set of scalars
    /// accepted at it.
    ///
    /// Paths MUST already be in the owning descriptor's declared key-selector
    /// order, and this constructor does **not** reorder them. That looks like a
    /// missing convenience and is not: the declared order is part of [the
    /// frozen key encoding](crate::sample_key#the-frozen-encoding), so only a
    /// caller holding the descriptor can say what canonical order is. The
    /// engine's snapshot build does exactly that before calling here.
    ///
    /// This constructor deliberately does not check
    /// [`MAX_BINDING_COMBINATIONS`] either. The cap is a property of the
    /// expansion, and [`KeyBinding::key_hashes`] is where the expansion — and
    /// therefore the allocation worth refusing — happens.
    pub fn new(entries: Vec<(StaticPath, Vec<DescriptorScalar>)>) -> Result<Self, KeyBindingError> {
        if entries.is_empty() {
            return Err(KeyBindingError::Empty);
        }

        let mut seen_paths = HashSet::with_capacity(entries.len());
        let mut paths = Vec::with_capacity(entries.len());
        let mut values = Vec::with_capacity(entries.len());

        for (path, accepted) in entries {
            if !seen_paths.insert(path.clone()) {
                return Err(KeyBindingError::DuplicatePath(path.as_str().to_owned()));
            }
            if accepted.is_empty() {
                return Err(KeyBindingError::EmptyValues(path.as_str().to_owned()));
            }
            {
                // Scoped so the borrow ends before `accepted` is moved below.
                let mut seen_values = HashSet::with_capacity(accepted.len());
                for value in &accepted {
                    if !seen_values.insert(value) {
                        return Err(KeyBindingError::DuplicateValue(path.as_str().to_owned()));
                    }
                }
            }
            paths.push(path);
            values.push(accepted.into_boxed_slice());
        }

        Ok(Self {
            paths: paths.into_boxed_slice(),
            values: values.into_boxed_slice(),
        })
    }

    /// The bound paths, in the order the caller supplied and the hashes are
    /// computed in.
    #[must_use]
    pub fn paths(&self) -> &[StaticPath] {
        &self.paths
    }

    /// Every accepted combination's hash, in cross-product order — the last
    /// path varies fastest, like an odometer.
    ///
    /// The order is arbitrary but fixed, because the caller only ever inserts
    /// these into a map. It is stated anyway so a test can pin it instead of a
    /// reader inferring it from the loop.
    ///
    /// # The cap is checked before anything is allocated
    ///
    /// Ten bound paths of ten values each is 10<sup>10</sup> combinations.
    /// Expanding first and rejecting after would let one pathological
    /// association exhaust the memory of every replica that loads the snapshot
    /// — the exact failure the cap exists to prevent, reintroduced by checking
    /// it in the obvious place. `saturating_mul` keeps the reported count from
    /// wrapping into a small, acceptable-looking number.
    pub fn key_hashes(&self) -> Result<Vec<u128>, KeyBindingError> {
        let combinations = self.values.iter().fold(1usize, |product, accepted| {
            product.saturating_mul(accepted.len())
        });
        if combinations > MAX_BINDING_COMBINATIONS {
            return Err(KeyBindingError::TooManyCombinations { combinations });
        }

        let mut hashes = Vec::with_capacity(combinations);
        let mut cursor = vec![0usize; self.values.len()];
        // One reusable tuple buffer. The odometer below rewrites only the
        // positions that actually rolled, so a 1,024-combination binding clones
        // a handful of scalars per step instead of the whole tuple. `new`
        // guarantees at least one path and at least one value per path, so
        // indexing `[0]` here and the `break` below are both sound.
        let mut combination: Vec<DescriptorScalar> = self
            .values
            .iter()
            .map(|accepted| accepted[0].clone())
            .collect();

        loop {
            hashes.push(binding_key_hash(&self.paths, &combination));

            let mut position = self.values.len();
            loop {
                if position == 0 {
                    return Ok(hashes);
                }
                position -= 1;
                cursor[position] += 1;
                if cursor[position] < self.values[position].len() {
                    combination[position] = self.values[position][cursor[position]].clone();
                    break;
                }
                cursor[position] = 0;
                combination[position] = self.values[position][0].clone();
            }
        }
    }
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum KeyBindingError {
    /// An association either carries a binding or does not. An empty binding
    /// would read as "accepts nothing", which no operator means, and which
    /// would silently schedule the definition for no events at all.
    #[error("index binding declares no bound paths")]
    Empty,
    /// Every `String` in this enum names the bound path at fault, because a
    /// path is the unit the control plane reports a binding error against.
    #[error("index binding accepts no values at path {0}")]
    EmptyValues(String),
    #[error("index binding names path {0} more than once")]
    DuplicatePath(String),
    #[error("index binding repeats a value at path {0}")]
    DuplicateValue(String),
    #[error(
        "index binding expands to {combinations} key combinations, more than the {} permitted",
        MAX_BINDING_COMBINATIONS
    )]
    TooManyCombinations { combinations: usize },
}

/// One `(definition, descriptor)` association: the descriptor, and optionally
/// the slice of its index this definition applies to.
#[derive(Debug)]
pub struct DescriptorAssociation {
    pub descriptor_id: DescriptorId,
    pub binding: Option<KeyBinding>,
}

impl DescriptorAssociation {
    /// Unbound: every value on that descriptor's index.
    ///
    /// The right default for an all-match descriptor, which pins every field it
    /// cares about and has no key paths to bind, and the pre-binding behaviour
    /// for a keyed one.
    #[must_use]
    pub const fn every(descriptor_id: DescriptorId) -> Self {
        Self {
            descriptor_id,
            binding: None,
        }
    }
}

/// One compiled logical definition and its explicit descriptor associations.
#[derive(Debug)]
pub struct DefinitionRegistration {
    pub definition: CompiledDefinition,
    pub associations: Vec<DescriptorAssociation>,
}

/// Everything one descriptor schedules.
#[derive(Debug)]
struct DescriptorEntry {
    /// Slots whose association named no binding: candidates for every event
    /// this descriptor resolves on.
    unbound: Box<[usize]>,
    /// Bound slots, grouped by the exact path list they bound, so one event
    /// pays one sample-key hash per *distinct* bound path subset rather than
    /// one per association. That grouping is what keeps a thousand definitions
    /// bound on `eventName` at one hash per event.
    groups: Box<[BindingGroup]>,
}

/// One bound path subset of one descriptor, and the slots each accepted
/// combination schedules.
#[derive(Debug)]
struct BindingGroup {
    paths: Box<[StaticPath]>,
    by_key: HashMap<u128, Box<[usize]>>,
}

/// A [`BindingGroup`] under construction, with growable slot lists.
#[derive(Debug)]
struct BindingGroupBuilder {
    paths: Box<[StaticPath]>,
    by_key: HashMap<u128, Vec<usize>>,
}

/// A [`DescriptorEntry`] under construction. `groups` keeps first-seen order
/// and `group_index` makes finding a group a hash lookup rather than a scan, so
/// grouping stays O(1) per association and the built index is deterministic.
#[derive(Debug, Default)]
struct DescriptorEntryBuilder {
    unbound: Vec<usize>,
    groups: Vec<BindingGroupBuilder>,
    group_index: HashMap<Box<[StaticPath]>, usize>,
}

impl DescriptorEntryBuilder {
    fn bind(&mut self, paths: Box<[StaticPath]>, hashes: &[u128], slot: usize) {
        let group = match self.group_index.get(&paths) {
            Some(&index) => index,
            None => {
                let index = self.groups.len();
                self.group_index.insert(paths.clone(), index);
                self.groups.push(BindingGroupBuilder {
                    paths,
                    by_key: HashMap::new(),
                });
                index
            }
        };
        for &hash in hashes {
            self.groups[group]
                .by_key
                .entry(hash)
                .or_default()
                .push(slot);
        }
    }

    fn finish(self) -> DescriptorEntry {
        DescriptorEntry {
            unbound: self.unbound.into_boxed_slice(),
            groups: self
                .groups
                .into_iter()
                .map(|group| BindingGroup {
                    paths: group.paths,
                    by_key: group
                        .by_key
                        .into_iter()
                        .map(|(hash, slots)| (hash, slots.into_boxed_slice()))
                        .collect(),
                })
                .collect(),
        }
    }
}

#[derive(Debug)]
pub struct RuntimeIndex {
    definitions: Box<[CompiledDefinition]>,
    by_descriptor: HashMap<DescriptorId, DescriptorEntry>,
}

impl RuntimeIndex {
    /// Freeze a snapshot's definitions into the scheduling index.
    ///
    /// Bound associations are grouped by their path list **compared as a
    /// sequence**, not as a set. That is not laziness: path order is part of
    /// [the frozen key encoding](crate::sample_key#the-frozen-encoding), so two
    /// bindings over the same paths in different orders genuinely hash
    /// differently and cannot share a group. The engine's snapshot build
    /// canonicalizes each binding's paths into the descriptor's declared
    /// key-selector order precisely so that they *do* share one; a caller that
    /// hands over a reordered list forks a group that should have been shared,
    /// which stays correct but costs an extra hash per event forever.
    pub fn build(
        descriptor_ids: impl IntoIterator<Item = DescriptorId>,
        registrations: Vec<DefinitionRegistration>,
    ) -> Result<Self, RuntimeIndexBuildError> {
        let mut known_descriptors = HashSet::new();
        for descriptor_id in descriptor_ids {
            if !known_descriptors.insert(descriptor_id) {
                return Err(RuntimeIndexBuildError::DuplicateDescriptor(descriptor_id));
            }
        }

        let mut definition_ids = HashSet::with_capacity(registrations.len());
        let mut metric_ids = HashSet::with_capacity(registrations.len());
        let mut definitions = Vec::with_capacity(registrations.len());
        let mut by_descriptor: HashMap<DescriptorId, DescriptorEntryBuilder> = HashMap::new();

        for registration in registrations {
            let definition_id = registration.definition.definition_id();
            let metric_id = registration.definition.metric_id();
            if !definition_ids.insert(definition_id) {
                return Err(RuntimeIndexBuildError::DuplicateDefinition(definition_id));
            }
            if !metric_ids.insert(metric_id) {
                return Err(RuntimeIndexBuildError::DuplicateMetric(metric_id));
            }
            let slot = definitions.len();
            // Only *unbound* duplicates are collapsed. Two bound associations
            // on one descriptor read as a union of accepted combinations, which
            // is coherent even though the control plane rejects the duplicate
            // `descriptorId` upstream; and a slot listed twice under one hash
            // is invisible anyway, because `candidates` deduplicates by slot.
            let mut unbound_descriptors = HashSet::with_capacity(registration.associations.len());
            for association in registration.associations {
                let descriptor_id = association.descriptor_id;
                if !known_descriptors.contains(&descriptor_id) {
                    return Err(RuntimeIndexBuildError::UnknownDescriptor {
                        definition_id,
                        descriptor_id,
                    });
                }
                let entry = by_descriptor.entry(descriptor_id).or_default();
                match association.binding {
                    None => {
                        if unbound_descriptors.insert(descriptor_id) {
                            entry.unbound.push(slot);
                        }
                    }
                    Some(binding) => {
                        let hashes = binding.key_hashes().map_err(|source| {
                            RuntimeIndexBuildError::Binding {
                                definition_id,
                                descriptor_id: descriptor_id.as_uuid(),
                                source,
                            }
                        })?;
                        entry.bind(binding.paths, &hashes, slot);
                    }
                }
            }
            definitions.push(registration.definition);
        }

        Ok(Self {
            definitions: definitions.into_boxed_slice(),
            by_descriptor: by_descriptor
                .into_iter()
                .map(|(id, entry)| (id, entry.finish()))
                .collect(),
        })
    }

    #[must_use]
    pub fn definition_count(&self) -> usize {
        self.definitions.len()
    }
    /// Whether the schedule contains this exact logical/current-version pair.
    ///
    /// Diagnostics call this once per opted-in request. It scans the frozen
    /// definition slice without allocating or exposing an iterator.
    #[must_use]
    pub fn contains_definition_version(
        &self,
        definition_id: Uuid,
        metric_id: MetricId,
    ) -> bool {
        self.definitions.iter().any(|definition| {
            definition.definition_id() == definition_id && definition.metric_id() == metric_id
        })
    }


    /// How many definitions one descriptor schedules unconditionally, and how
    /// many bound path subsets it must hash per event.
    ///
    /// This replaces a former `definition_slots(descriptor_id) -> &[usize]`.
    /// With bindings there is no single slot list for a descriptor any more, so
    /// that accessor would now silently mean "the unbound ones" — a wrong
    /// answer dressed as the old right one. These two numbers are the honest
    /// shape: the unconditional fan-out floor, and the per-event hash cost.
    #[must_use]
    pub fn descriptor_fan_out(&self, descriptor_id: DescriptorId) -> (usize, usize) {
        self.by_descriptor
            .get(&descriptor_id)
            .map_or((0, 0), |entry| (entry.unbound.len(), entry.groups.len()))
    }

    /// Collect the union for matched descriptors, deduplicated by stable
    /// logical definition slot. Scratch resets only slots touched by the prior
    /// event. A fixed-pass radix ordering keeps output in snapshot definition
    /// order without an O(N) scan or O(k log k) comparison sort.
    ///
    /// `event` is what makes bindings selective. Per matched descriptor the
    /// unbound slots are unconditional candidates; then, for each distinct
    /// bound path subset, one [`descriptor_sample_key`] over the event yields
    /// one hash and one map lookup. So the cost is
    /// `matched descriptors × (unbound fan-out + bound path subsets)`, never a
    /// comparison against each association's declared values — that full scan
    /// is what this index exists to avoid.
    pub fn candidates<'index, 'scratch>(
        &'index self,
        descriptor_ids: &[DescriptorId],
        event: &Variable,
        scratch: &'scratch mut CandidateScratch,
    ) -> CandidateDefinitions<'index, 'scratch> {
        scratch.begin(self.definitions.len());
        for descriptor_id in descriptor_ids {
            let Some(entry) = self.by_descriptor.get(descriptor_id) else {
                continue;
            };
            scratch.push_unique(&entry.unbound);
            for group in entry.groups.iter() {
                // `None` means a bound path holds no scalar in this event.
                // Unreachable for a descriptor that resolved on those key
                // selectors — resolution is precisely the proof that every key
                // path held a scalar — and handled rather than asserted for the
                // same reason `descriptor_sample_key` returns `Option`: a bug
                // here must not take down ingestion for a payload whose metrics
                // extracted fine. Scheduling nothing is the conservative
                // reading of "we cannot tell which combination this is".
                let Some(key) = descriptor_sample_key(&group.paths, event) else {
                    continue;
                };
                if let Some(slots) = group.by_key.get(&key.hash) {
                    scratch.push_unique(slots);
                }
            }
        }
        scratch.sort_candidates();
        CandidateDefinitions {
            definitions: &self.definitions,
            slots: scratch.candidates.iter(),
        }
    }
}

pub struct CandidateDefinitions<'index, 'scratch> {
    definitions: &'index [CompiledDefinition],
    slots: std::slice::Iter<'scratch, usize>,
}

impl<'index> Iterator for CandidateDefinitions<'index, '_> {
    type Item = &'index CompiledDefinition;

    fn next(&mut self) -> Option<Self::Item> {
        self.slots.next().map(|slot| &self.definitions[*slot])
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        self.slots.size_hint()
    }
}

impl ExactSizeIterator for CandidateDefinitions<'_, '_> {}

#[derive(Debug, Default)]
pub struct CandidateScratch {
    seen: Vec<bool>,
    touched: Vec<usize>,
    candidates: Vec<usize>,
    radix: Vec<usize>,
}

impl CandidateScratch {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    fn begin(&mut self, slots: usize) {
        if self.seen.len() < slots {
            self.seen.resize(slots, false);
        }
        for slot in self.touched.drain(..) {
            self.seen[slot] = false;
        }
        self.candidates.clear();
    }

    /// Admit each slot at most once for this event. The single place a candidate
    /// is recorded, so every source — unbound associations and each binding
    /// group — is deduplicated against all the others, and a definition reached
    /// through two descriptors or two accepted combinations still evaluates
    /// once.
    fn push_unique(&mut self, slots: &[usize]) {
        for &slot in slots {
            if !self.seen[slot] {
                self.seen[slot] = true;
                self.touched.push(slot);
                self.candidates.push(slot);
            }
        }
    }

    fn sort_candidates(&mut self) {
        let len = self.candidates.len();
        if len < 2 {
            return;
        }
        self.radix.resize(len, 0);
        for shift in (0..usize::BITS).step_by(8) {
            let mut counts = [0usize; 256];
            for &slot in &self.candidates {
                counts[(slot >> shift) as u8 as usize] += 1;
            }
            let mut next = 0;
            for count in &mut counts {
                let current = *count;
                *count = next;
                next += current;
            }
            for &slot in &self.candidates {
                let bucket = (slot >> shift) as u8 as usize;
                self.radix[counts[bucket]] = slot;
                counts[bucket] += 1;
            }
            self.candidates.copy_from_slice(&self.radix);
        }
    }
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum RuntimeIndexBuildError {
    #[error("duplicate descriptor identity {0:?}")]
    DuplicateDescriptor(DescriptorId),
    #[error("duplicate logical definition {0}")]
    DuplicateDefinition(uuid::Uuid),
    #[error("duplicate metric identity {0}")]
    DuplicateMetric(MetricId),
    #[error("definition {definition_id} references unknown descriptor {descriptor_id:?}")]
    UnknownDescriptor {
        definition_id: uuid::Uuid,
        descriptor_id: DescriptorId,
    },
    #[error("definition {definition_id} has an invalid binding on descriptor {descriptor_id}")]
    Binding {
        definition_id: uuid::Uuid,
        descriptor_id: uuid::Uuid,
        #[source]
        source: KeyBindingError,
    },
}
