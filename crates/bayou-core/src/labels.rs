//! Label sets and `label_hash`.

use std::collections::BTreeMap;
use std::collections::btree_map::Iter as BTreeIter;
use std::hash::Hasher as _;

use siphasher::sip128::{Hasher128 as _, SipHasher24};

/// The 16-byte SipHash key used for every `label_hash`, forever.
///
/// All zeroes, and pinned here rather than left to a `Default` impl. The point
/// of `label_hash` is that two writes months apart, from different processes
/// on different machines, produce the same value for the same label set. A key
/// that is randomly seeded per process (`RandomState`), or that a dependency
/// could change between releases, destroys that property silently — every
/// series would fork on every restart. `label_hash` is not a defence against
/// hash-flooding a local hash map, so there is nothing for a secret key to buy
/// here.
const LABEL_HASH_KEY: [u8; 16] = [0u8; 16];

/// A metric's full label set: the `Map(String, String)` that lands in the
/// `labels` column.
///
/// Backed by a `BTreeMap`, so a set is canonically ordered by construction —
/// there is no unsorted state a caller could accidentally hash. `String`'s
/// `Ord` compares raw UTF-8 bytes, which is exactly the ordering
/// [`LabelSet::canonical_bytes`] requires.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LabelSet(BTreeMap<String, String>);

impl LabelSet {
    /// An empty label set. A metric with no labels is a single series, not an
    /// absent one, and it hashes to a real value.
    #[must_use]
    pub fn new() -> Self {
        Self(BTreeMap::new())
    }

    /// Build a set from any iterable of pairs. A repeated key keeps the last
    /// value, matching JSON object semantics.
    #[must_use]
    pub fn from_pairs<K, V>(pairs: impl IntoIterator<Item = (K, V)>) -> Self
    where
        K: Into<String>,
        V: Into<String>,
    {
        Self(
            pairs
                .into_iter()
                .map(|(k, v)| (k.into(), v.into()))
                .collect(),
        )
    }

    /// Insert a label, returning the value it replaced.
    pub fn insert(&mut self, key: impl Into<String>, value: impl Into<String>) -> Option<String> {
        self.0.insert(key.into(), value.into())
    }

    #[must_use]
    pub fn get(&self, key: &str) -> Option<&str> {
        self.0.get(key).map(String::as_str)
    }

    #[must_use]
    pub fn len(&self) -> usize {
        self.0.len()
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// Iterate labels in canonical (key-byte) order.
    pub fn iter(&self) -> impl Iterator<Item = (&str, &str)> {
        self.0.iter().map(|(k, v)| (k.as_str(), v.as_str()))
    }

    /// The underlying map, for writers that need to hand ClickHouse a
    /// `Map(String, String)`.
    #[must_use]
    pub fn as_map(&self) -> &BTreeMap<String, String> {
        &self.0
    }
    /// The bytes retained by the rendered label keys and values.
    ///
    /// This deliberately counts payload bytes rather than allocator metadata.
    /// The ingestion engine uses it for its fixed per-request extraction
    /// ceiling before cloning labels into a new metric row.
    #[must_use]
    pub fn rendered_bytes(&self) -> usize {
        self.0
            .iter()
            .map(|(key, value)| key.len().saturating_add(value.len()))
            .sum()
    }

    /// The canonical byte string this label set hashes to.
    ///
    /// # THIS ENCODING IS FROZEN. CHANGING IT FORKS EVERY STORED SERIES.
    ///
    /// `label_hash` is part of the `metrics` table's `ORDER BY`, so it is what
    /// makes two writes carrying the same `(metric_id, bucket_ts, label set)`
    /// recognise each other and collapse inside `AggregatingMergeTree`. If
    /// these bytes change, historical rows keep their old hash, new rows get a
    /// new one, and every live series silently splits in two. There is no
    /// error, no log line, and no artifact left to debug — just a graph that
    /// halves. A change here is a data migration that rewrites history, not a
    /// refactor.
    ///
    /// The encoding is:
    ///
    /// ```text
    /// u32 LE  entry count
    /// per entry, ordered by the key's raw UTF-8 bytes:
    ///     u32 LE  key byte length
    ///     bytes   key, UTF-8, verbatim
    ///     u32 LE  value byte length
    ///     bytes   value, UTF-8, verbatim
    /// ```
    ///
    /// Two properties earn their keep:
    ///
    /// * **Sorting by raw bytes** makes the hash independent of JSON object
    ///   order, which producers vary freely and which carries no meaning. Byte
    ///   order, not `char` order and never a locale collation, so the result
    ///   does not depend on the host.
    ///
    /// * **Length prefixes, not delimiters**, make the encoding injective:
    ///   distinct label sets always produce distinct bytes. This is not a
    ///   stylistic preference. An earlier revision of this design used
    ///   `key \0 value` per entry joined with `\n`, unescaped, and it collided
    ///   in production-reachable input — `{"a":"x","b":"y"}` and
    ///   `{"a":"x\nb\0y"}` both serialise to `61 00 78 0a 62 00 79` under it,
    ///   merging two unrelated series into one plausible-looking number.
    ///   Label values come from raw user-supplied JSON, so a caller can
    ///   *choose* to collide. Because every field states its length before its
    ///   bytes, no delimiter exists to forge and there is nothing to escape.
    ///   Do not "simplify" this back to delimiters.
    ///
    /// Little-endian lengths are stated explicitly so the bytes do not depend
    /// on the host's endianness.
    ///
    /// # Panics
    ///
    /// If a single key or value exceeds `u32::MAX` bytes (4 GiB), or the set
    /// holds more than `u32::MAX` entries. Both are far outside anything an
    /// HTTP event body can carry, and truncating a length silently would
    /// reintroduce exactly the ambiguity the prefixes exist to prevent — so
    /// this fails loudly instead.
    #[must_use]
    pub fn canonical_bytes(&self) -> Vec<u8> {
        let entry_count = u32::try_from(self.0.len()).expect("label count exceeds u32::MAX");

        let body_len: usize = self
            .0
            .iter()
            .map(|(k, v)| 8 + k.len() + v.len())
            .sum::<usize>();
        let mut out = Vec::with_capacity(4 + body_len);

        out.extend_from_slice(&entry_count.to_le_bytes());
        // BTreeMap iterates in key order, and `String: Ord` compares raw UTF-8
        // bytes — this is the canonical order, not a re-sort of it.
        for (key, value) in &self.0 {
            write_length_prefixed(&mut out, key.as_bytes(), "label key");
            write_length_prefixed(&mut out, value.as_bytes(), "label value");
        }
        out
    }

    /// The 128-bit `label_hash` for the `metrics` table's `UInt128` column.
    ///
    /// # HASH: SipHash-2-4, 128-bit output, all-zero 16-byte key, digest read little-endian.
    ///
    /// # THIS IS FROZEN, FOR THE SAME REASON THE ENCODING IS.
    ///
    /// Changing the hash function, the round counts, the key, or the byte
    /// order forks every stored series exactly as surely as changing the bytes
    /// fed in. This function and [`LabelSet::canonical_bytes`] are one
    /// contract, and it is shared with `migrations/clickhouse/README.md` —
    /// ClickHouse computes the same value from the same label set, so the two
    /// sides must agree bit for bit or the engine and the documented schema
    /// diverge silently.
    ///
    /// Every parameter, stated so none of it can drift:
    ///
    /// * **SipHash-2-4** — two compression rounds, four finalisation rounds.
    ///   Not SipHash-1-3.
    /// * **The REFERENCE 128-bit construction** — the one with the `0xEE` /
    ///   `0xDD` finalisation tweaks, as implemented by
    ///   [`siphasher::sip128::SipHasher24`]. This matters: two mutually
    ///   incompatible 128-bit SipHash finalisations are in circulation, and
    ///   ClickHouse ships both. The reader on the ClickHouse side must use
    ///   `sipHash128Reference`, **not** `sipHash128`, which is the legacy
    ///   non-reference variant and produces plausible-looking but different
    ///   values. Not the 64-bit output truncated or doubled either.
    /// * **Key: 16 zero bytes** ([`LABEL_HASH_KEY`]).
    /// * **Digest read as little-endian `u128`**, i.e. the reference
    ///   implementation's 16 output bytes in order, interpreted LE. For the
    ///   label set `{"a":"x","b":"y"}` the digest bytes are
    ///   `CE9DC9D903BB5ACA361CD249B3E91CAF` and the `u128` is
    ///   `232765023580524407200334433242952867278`.
    ///
    /// `std::collections::hash_map::DefaultHasher`, `RandomState`, or any
    /// hasher whose seed is per-process or unspecified across releases would
    /// be catastrophic here and must never be substituted: the stored value
    /// would stop matching itself across restarts.
    ///
    /// A note on what this hash does and does not defend against. SipHash is a
    /// PRF, not a collision-resistant hash, and with a publicly known
    /// all-zero key an adversary who controls label values could in principle
    /// search for a colliding pair. That risk is accepted deliberately: the
    /// value must be reproducible by ClickHouse from the stored `labels` map,
    /// which rules out a secret key, and the 128-bit width puts accidental
    /// collisions — the realistic failure mode — far out of reach. What the
    /// length-prefixed encoding removes is the *deterministic* collision, the
    /// one a caller could hit without trying.
    #[must_use]
    pub fn label_hash(&self) -> u128 {
        let mut hasher = SipHasher24::new_with_key(&LABEL_HASH_KEY);
        hasher.write(&self.canonical_bytes());
        u128::from_le_bytes(hasher.finish128().as_bytes())
    }
}

/// Shared with [`crate::sample_key`], which freezes the same length-prefixed
/// discipline for the same injectivity reason. One implementation, so the two
/// encodings cannot drift apart in how they frame a field.
pub(crate) fn write_length_prefixed(out: &mut Vec<u8>, bytes: &[u8], what: &str) {
    let len = u32::try_from(bytes.len())
        .unwrap_or_else(|_| panic!("{what} exceeds u32::MAX bytes; refusing to truncate a length"));
    out.extend_from_slice(&len.to_le_bytes());
    out.extend_from_slice(bytes);
}

impl FromIterator<(String, String)> for LabelSet {
    fn from_iter<T: IntoIterator<Item = (String, String)>>(iter: T) -> Self {
        Self(iter.into_iter().collect())
    }
}

impl<'a> IntoIterator for &'a LabelSet {
    type Item = (&'a String, &'a String);
    type IntoIter = BTreeIter<'a, String, String>;

    fn into_iter(self) -> Self::IntoIter {
        self.0.iter()
    }
}
