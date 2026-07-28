//! Descriptor-to-definition scheduling index.

use std::collections::{HashMap, HashSet};

use crate::{CompiledDefinition, DescriptorId, MetricId};

/// One compiled logical definition and its explicit descriptor associations.
#[derive(Debug)]
pub struct DefinitionRegistration {
    pub definition: CompiledDefinition,
    pub descriptor_ids: Vec<DescriptorId>,
}

#[derive(Debug)]
pub struct RuntimeIndex {
    definitions: Box<[CompiledDefinition]>,
    by_descriptor: HashMap<DescriptorId, Box<[usize]>>,
}

impl RuntimeIndex {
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
        let mut by_descriptor: HashMap<DescriptorId, Vec<usize>> = HashMap::new();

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
            let mut associations = HashSet::with_capacity(registration.descriptor_ids.len());
            for descriptor_id in registration.descriptor_ids {
                if !known_descriptors.contains(&descriptor_id) {
                    return Err(RuntimeIndexBuildError::UnknownDescriptor {
                        definition_id,
                        descriptor_id,
                    });
                }
                if associations.insert(descriptor_id) {
                    by_descriptor.entry(descriptor_id).or_default().push(slot);
                }
            }
            definitions.push(registration.definition);
        }

        Ok(Self {
            definitions: definitions.into_boxed_slice(),
            by_descriptor: by_descriptor
                .into_iter()
                .map(|(id, slots)| (id, slots.into_boxed_slice()))
                .collect(),
        })
    }

    #[must_use]
    pub fn definition_count(&self) -> usize {
        self.definitions.len()
    }

    /// Expected O(1) lookup for one descriptor.
    #[must_use]
    pub fn definition_slots(&self, descriptor_id: DescriptorId) -> &[usize] {
        self.by_descriptor
            .get(&descriptor_id)
            .map_or(&[], AsRef::as_ref)
    }

    /// Collect the union for matched descriptors, deduplicated by stable
    /// logical definition slot. Scratch resets only slots touched by the prior
    /// event. A fixed-pass radix ordering keeps output in snapshot definition
    /// order without an O(N) scan or O(k log k) comparison sort.
    pub fn candidates<'index, 'scratch>(
        &'index self,
        descriptor_ids: &[DescriptorId],
        scratch: &'scratch mut CandidateScratch,
    ) -> CandidateDefinitions<'index, 'scratch> {
        scratch.begin(self.definitions.len());
        for descriptor_id in descriptor_ids {
            if let Some(slots) = self.by_descriptor.get(descriptor_id) {
                for &slot in slots.iter() {
                    if !scratch.seen[slot] {
                        scratch.seen[slot] = true;
                        scratch.touched.push(slot);
                        scratch.candidates.push(slot);
                    }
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
}
