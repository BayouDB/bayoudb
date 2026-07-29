//! Exact typed descriptor matching through a compiled path trie.

use std::collections::{HashMap, HashSet};

use rust_decimal::Decimal;
use uuid::Uuid;
use zen_types::variable::Variable;

use crate::sample_key::{TAG_BOOLEAN, TAG_NULL, TAG_NUMBER, TAG_STRING};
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

impl DescriptorScalar {
    /// The frozen sample-key `(type tag, canonical value text)` pair for this
    /// declared scalar.
    ///
    /// This is the bridge between a declaration and an observation. An index
    /// binding says "this definition applies when `eventName` is `"login"`";
    /// the engine answers that not by comparing values but by hashing the
    /// event's *actual* values with [`crate::descriptor_sample_key`] and looking
    /// the result up. The lookup can only succeed if the bytes produced here are
    /// the bytes `sample_key`'s private `scalar_value_text` produces for the
    /// equal [`Variable`] — same tag, same value text, byte for byte.
    ///
    /// Divergence has no symptom. A binding whose text differs by a trailing
    /// zero, an unescaped quote, or a different tag hashes to something no event
    /// can ever produce, so the definition is simply never scheduled: no error,
    /// no log line, an empty series that looks like traffic nobody sent. That
    /// silence is why the two functions are pinned against each other by test
    /// rather than merely reviewed side by side, and why the tag bytes are
    /// shared constants from [`crate::sample_key`] instead of a second spelling
    /// of `b's'` here.
    ///
    /// Numbers are normalised (`Decimal::normalize().to_string()`) for the same
    /// reason the event side normalises: `42.50` and `42.5` are one number, and
    /// a binding written either way must match an event written either way.
    #[must_use]
    pub fn key_encoding(&self) -> (u8, String) {
        match self {
            Self::String(text) => (
                TAG_STRING,
                serde_json::to_string(text.as_str())
                    .expect("serialising a &str to JSON cannot fail"),
            ),
            Self::Number(number) => (TAG_NUMBER, number.normalize().to_string()),
            Self::Boolean(true) => (TAG_BOOLEAN, "true".to_owned()),
            Self::Boolean(false) => (TAG_BOOLEAN, "false".to_owned()),
            Self::Null => (TAG_NULL, "null".to_owned()),
        }
    }
}

/// What a selector requires of the value at its path.
///
/// The two modes are deliberately not collapsed into `expected: Option<_>` at
/// this layer: `Exact(DescriptorScalar::Null)` matches a literal JSON `null`
/// and is a different requirement from [`SelectorMatch::AnyScalar`], which
/// only requires *some* scalar to be there. The wire format encodes that
/// distinction as "no `expected` property" versus `{"type":"null"}`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SelectorMatch {
    /// The path must hold exactly this scalar, with no type coercion.
    Exact(DescriptorScalar),
    /// The path must hold *any* scalar — string, number, boolean, or JSON
    /// `null`. An object or array there does not satisfy it. The value found
    /// becomes part of the descriptor's sample key (see
    /// [`crate::sample_key`]).
    AnyScalar,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DescriptorSelector {
    pub path: StaticPath,
    pub expected: SelectorMatch,
}

impl DescriptorSelector {
    /// A match selector: the path must hold exactly `expected`.
    pub fn exact(path: &str, expected: DescriptorScalar) -> Result<Self, StaticPathParseError> {
        Ok(Self {
            path: StaticPath::parse(path)?,
            expected: SelectorMatch::Exact(expected),
        })
    }

    /// A key selector: the path must hold some scalar, and that value
    /// identifies the event instance.
    pub fn key(path: &str) -> Result<Self, StaticPathParseError> {
        Ok(Self {
            path: StaticPath::parse(path)?,
            expected: SelectorMatch::AnyScalar,
        })
    }

    /// Whether this selector contributes to the sample key.
    #[must_use]
    pub const fn is_key(&self) -> bool {
        matches!(self.expected, SelectorMatch::AnyScalar)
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

    /// The key selectors' paths, in declared order.
    ///
    /// Declared order, never sorted: it is the order the sample key tuple is
    /// encoded in, so re-ordering a descriptor's selectors is a new identity
    /// for its catalog entries. Empty when the descriptor is all-match, which
    /// is the single-empty-tuple case rather than an error.
    pub fn key_paths(&self) -> impl Iterator<Item = &StaticPath> + '_ {
        self.selectors
            .iter()
            .filter(|selector| selector.is_key())
            .map(|selector| &selector.path)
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

/// Selector slots gathered for one trie path while compiling, before they are
/// frozen into a [`TypedPostings`].
#[derive(Debug, Default)]
struct PathSlots {
    values: HashMap<DescriptorScalar, Vec<usize>>,
    any: Vec<usize>,
}

/// Typed scalar keys stay inverted at each path. Keeping separate maps avoids
/// allocating a `DescriptorScalar::String` from every event value just to do a
/// lookup, while preserving exact no-coercion matching.
///
/// `any` is the [`SelectorMatch::AnyScalar`] list for this path, and it is
/// kept *beside* the typed maps rather than merged into each of them. Merging
/// would be the cheaper lookup and the wrong answer: a descriptor whose only
/// selector keys this path would then be credited by both the merged copy and
/// the `any` list for one event, pushing its count past its selector count and
/// silently making it unresolvable. One list, one credit per event.
#[derive(Debug, Default)]
struct TypedPostings {
    strings: HashMap<String, Box<[usize]>>,
    numbers: HashMap<Decimal, Box<[usize]>>,
    booleans: [Option<Box<[usize]>>; 2],
    null: Option<Box<[usize]>>,
    any: Option<Box<[usize]>>,
}

impl TypedPostings {
    fn from_slots(slots: PathSlots) -> Self {
        let PathSlots { values, any } = slots;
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
        if !any.is_empty() {
            postings.any = Some(any.into_boxed_slice());
        }
        postings
    }

    /// The posting lists this event value satisfies at this path: the list for
    /// its exact typed value, and the any-scalar list. Both are credited, and
    /// each at most once — a slot appearing in both lists holds two distinct
    /// selectors on the same path (a match and a key), so it owes two credits.
    ///
    /// Objects and arrays satisfy neither: a key selector declares "this path
    /// holds a scalar identifying the event", and a container is not one.
    fn credited_slots(&self, value: &Variable) -> [Option<&[usize]>; 2] {
        match value {
            Variable::String(value) => [
                self.strings.get(value.as_ref()).map(AsRef::as_ref),
                self.any.as_deref(),
            ],
            Variable::Number(value) => [
                self.numbers.get(value).map(AsRef::as_ref),
                self.any.as_deref(),
            ],
            Variable::Bool(value) => [
                self.booleans[*value as usize].as_deref(),
                self.any.as_deref(),
            ],
            Variable::Null => [self.null.as_deref(), self.any.as_deref()],
            _ => [None, None],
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
        let mut postings: HashMap<StaticPath, PathSlots> = HashMap::new();
        let mut descriptor_ids = Vec::with_capacity(descriptors.len());
        let mut selector_counts = Vec::with_capacity(descriptors.len());

        for (slot, descriptor) in descriptors.iter().enumerate() {
            if !ids.insert(descriptor.id) {
                return Err(DescriptorResolverError::DuplicateDescriptor(descriptor.id));
            }
            descriptor_ids.push(descriptor.id);
            selector_counts.push(descriptor.selectors.len());
            for selector in descriptor.selectors.iter() {
                let path_slots = postings.entry(selector.path.clone()).or_default();
                match &selector.expected {
                    SelectorMatch::Exact(expected) => path_slots
                        .values
                        .entry(expected.clone())
                        .or_default()
                        .push(slot),
                    SelectorMatch::AnyScalar => path_slots.any.push(slot),
                }
            }
        }

        let mut root = PathTrieNode::default();
        for (path, slots) in postings {
            let mut node = &mut root;
            for segment in path.segments() {
                node = node.children.entry(segment.clone()).or_default();
            }
            node.postings = TypedPostings::from_slots(slots);
        }

        Ok(Self {
            descriptors: descriptor_ids.into_boxed_slice(),
            selector_counts: selector_counts.into_boxed_slice(),
            root: Box::new(root),
        })
    }

    /// Resolve all conjunctive matches. Only trie-relevant event branches are
    /// read; descriptors themselves are never scanned.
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
    for slots in node.postings.credited_slots(value).into_iter().flatten() {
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
