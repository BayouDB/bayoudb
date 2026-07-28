//! Exact typed descriptor matching through a compiled path trie.

use std::collections::{HashMap, HashSet};

use rust_decimal::Decimal;
use uuid::Uuid;
use zen_types::variable::Variable;

use crate::{StaticPath, StaticPathParseError};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct DescriptorId(Uuid);

impl DescriptorId {
    #[must_use]
    pub const fn from_uuid(id: Uuid) -> Self {
        Self(id)
    }

    #[must_use]
    pub const fn from_u128(id: u128) -> Self {
        Self(Uuid::from_u128(id))
    }

    #[must_use]
    pub const fn as_uuid(self) -> Uuid {
        self.0
    }
}

impl From<Uuid> for DescriptorId {
    fn from(value: Uuid) -> Self {
        Self(value)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum DescriptorScalar {
    String(String),
    Number(Decimal),
    Boolean(bool),
    Null,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DescriptorSelector {
    pub path: StaticPath,
    pub expected: DescriptorScalar,
}

impl DescriptorSelector {
    pub fn compile(path: &str, expected: DescriptorScalar) -> Result<Self, StaticPathParseError> {
        Ok(Self {
            path: StaticPath::parse(path)?,
            expected,
        })
    }
}

#[derive(Debug, Clone)]
pub struct CompiledDescriptor {
    id: DescriptorId,
    selectors: Box<[DescriptorSelector]>,
}

impl CompiledDescriptor {
    pub fn compile(
        id: DescriptorId,
        selectors: Vec<DescriptorSelector>,
    ) -> Result<Self, DescriptorCompileError> {
        if selectors.is_empty() {
            return Err(DescriptorCompileError::EmptySelectors(id));
        }
        Ok(Self {
            id,
            selectors: selectors.into_boxed_slice(),
        })
    }

    #[must_use]
    pub const fn id(&self) -> DescriptorId {
        self.id
    }

    #[must_use]
    pub fn selectors(&self) -> &[DescriptorSelector] {
        &self.selectors
    }
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum DescriptorCompileError {
    #[error("descriptor {0:?} has no selectors")]
    EmptySelectors(DescriptorId),
}

#[derive(Debug, Default)]
struct PathTrieNode {
    children: HashMap<String, PathTrieNode>,
    postings: TypedPostings,
}

/// Typed scalar keys stay inverted at each path. Keeping separate maps avoids
/// allocating a `DescriptorScalar::String` from every event value just to do a
/// lookup, while preserving exact no-coercion matching.
#[derive(Debug, Default)]
struct TypedPostings {
    strings: HashMap<String, Box<[usize]>>,
    numbers: HashMap<Decimal, Box<[usize]>>,
    booleans: [Option<Box<[usize]>>; 2],
    null: Option<Box<[usize]>>,
}

impl TypedPostings {
    fn from_values(values: HashMap<DescriptorScalar, Vec<usize>>) -> Self {
        let mut postings = Self::default();
        for (scalar, slots) in values {
            let slots = slots.into_boxed_slice();
            match scalar {
                DescriptorScalar::String(value) => {
                    postings.strings.insert(value, slots);
                }
                DescriptorScalar::Number(value) => {
                    postings.numbers.insert(value, slots);
                }
                DescriptorScalar::Boolean(value) => postings.booleans[value as usize] = Some(slots),
                DescriptorScalar::Null => postings.null = Some(slots),
            }
        }
        postings
    }

    fn matching_slots(&self, value: &Variable) -> Option<&[usize]> {
        match value {
            Variable::String(value) => self.strings.get(value.as_ref()).map(AsRef::as_ref),
            Variable::Number(value) => self.numbers.get(value).map(AsRef::as_ref),
            Variable::Bool(value) => self.booleans[*value as usize].as_deref(),
            Variable::Null => self.null.as_deref(),
            _ => None,
        }
    }
}

#[derive(Debug)]
pub struct DescriptorResolver {
    descriptors: Box<[DescriptorId]>,
    selector_counts: Box<[usize]>,
    root: Box<PathTrieNode>,
}

impl DescriptorResolver {
    pub fn compile(descriptors: &[CompiledDescriptor]) -> Result<Self, DescriptorResolverError> {
        let mut ids = HashSet::with_capacity(descriptors.len());
        let mut postings: HashMap<StaticPath, HashMap<DescriptorScalar, Vec<usize>>> =
            HashMap::new();
        let mut descriptor_ids = Vec::with_capacity(descriptors.len());
        let mut selector_counts = Vec::with_capacity(descriptors.len());

        for (slot, descriptor) in descriptors.iter().enumerate() {
            if !ids.insert(descriptor.id) {
                return Err(DescriptorResolverError::DuplicateDescriptor(descriptor.id));
            }
            descriptor_ids.push(descriptor.id);
            selector_counts.push(descriptor.selectors.len());
            for selector in descriptor.selectors.iter() {
                postings
                    .entry(selector.path.clone())
                    .or_default()
                    .entry(selector.expected.clone())
                    .or_default()
                    .push(slot);
            }
        }

        let mut root = PathTrieNode::default();
        for (path, values) in postings {
            let mut node = &mut root;
            for segment in path.segments() {
                node = node.children.entry(segment.clone()).or_default();
            }
            node.postings = TypedPostings::from_values(values);
        }

        Ok(Self {
            descriptors: descriptor_ids.into_boxed_slice(),
            selector_counts: selector_counts.into_boxed_slice(),
            root: Box::new(root),
        })
    }

    /// Resolve all exact conjunctive matches. Only trie-relevant event branches
    /// are read; descriptors themselves are never scanned.
    pub fn resolve<'a>(
        &self,
        event: &Variable,
        scratch: &'a mut DescriptorScratch,
    ) -> &'a [DescriptorId] {
        scratch.begin(self.descriptors.len());
        visit(&self.root, event, scratch);
        scratch.resolved.extend(
            scratch
                .touched
                .iter()
                .copied()
                .filter(|slot| scratch.counts[*slot] == self.selector_counts[*slot])
                .map(|slot| self.descriptors[slot]),
        );
        scratch.resolved.sort_unstable();
        &scratch.resolved
    }
}

fn visit(node: &PathTrieNode, value: &Variable, scratch: &mut DescriptorScratch) {
    if let Some(slots) = node.postings.matching_slots(value) {
        for &slot in slots {
            if scratch.counts[slot] == 0 {
                scratch.touched.push(slot);
            }
            scratch.counts[slot] += 1;
        }
    }
    let Variable::Object(object) = value else {
        return;
    };
    let object = object.borrow();
    for (segment, child_value) in object.iter() {
        if let Some(child_node) = node.children.get(segment.as_ref()) {
            visit(child_node, child_value, scratch);
        }
    }
}

#[derive(Debug, Default)]
pub struct DescriptorScratch {
    counts: Vec<usize>,
    touched: Vec<usize>,
    resolved: Vec<DescriptorId>,
}

impl DescriptorScratch {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    fn begin(&mut self, slots: usize) {
        if self.counts.len() < slots {
            self.counts.resize(slots, 0);
        }
        for slot in self.touched.drain(..) {
            self.counts[slot] = 0;
        }
        self.resolved.clear();
    }
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum DescriptorResolverError {
    #[error("duplicate descriptor identity {0:?}")]
    DuplicateDescriptor(DescriptorId),
}
