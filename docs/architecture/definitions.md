# Definition lifecycle design

## Schema Lifecycle

Owned entirely by the frontend. **The engine never issues DDL** — it is on the hot path, runs N replicas, and must stay stateless; having it mutate schema would mean N nodes racing to alter the same table. The frontend is the single writer of both metadata and schema.

There are two distinct schema surfaces with different lifecycles:

| Surface | Changes when | Driven by |
| --- | --- | --- |
| **Postgres** (definitions, descriptors, config) | We ship code | Migrations at deploy |
| **ClickHouse** (metrics, samples) | We ship code — *not* when a user creates a metric | Migrations at deploy |

### Static Schema, Not Per-Metric DDL

The important decision: **creating a metric definition must not create a ClickHouse table or column.** One wide, generic table holds every metric, keyed by `metric_id`, with a fixed set of aggregate-state columns.

The alternative — DDL per definition — fails at this scale for several reasons at once: thousands of tables or columns, a schema-change round trip in the user's save path, DDL replication lag before the engine can write, and a migration burden every time the shape changes. With a static schema, authoring a metric is a plain `INSERT` into Postgres and nothing else. The engine picks it up on its next poll and starts writing rows that the existing table already accommodates.

Concretely, one row per `(metric_id, bucket, label set)` with both the numeric aggregate-state columns and the string ones present; a definition writes whichever its value type calls for and leaves the rest empty. Sparse columns cost effectively nothing in ClickHouse.

Labels live in a `Map` on that row — see [Required Query Shapes](storage.md#required-query-shapes) for why that representation is the one that satisfies partial rollup.

### Namespace Scope

Every logical definition — base and derived alike — belongs to exactly one **namespace**: a Postgres-owned, stable UUID scope that lives on the *logical identity* layer and nowhere below it. A namespace is not part of metric-version identity, not a descriptor property, and not a ClickHouse key. A breaking edit still mints a new metric version UUID, and that UUID is still the only series identity the write path knows; Rust ingest, engine snapshots, descriptors, `tenant_id`, RowBinary, and `label_hash` are untouched. See [Namespaces and Name Uniqueness](storage.md#namespaces-and-name-uniqueness) for the table and its indexes.

Migration 0014 seeds exactly one live namespace named `default`, with `is_default = true` and `revision = 1`. `default` always means the row marked `is_default`, never a hard-coded UUID, so the seeded ID stays an ordinary generated value that no caller or fixture may assume. That row's name cannot be changed and the row cannot be deleted: it is the scope every unscoped surface resolves to, and renaming or removing it would leave that fallback undefined.

**Naming and uniqueness.** Namespace display names are trimmed, 1–63 characters, and unique case-insensitively among live rows. Base-metric and equation names share one portable syntax contract: trim outer whitespace, then require 1–63 ASCII characters matching `^[a-z][a-z0-9]*(_[a-z0-9]+)*$`. Future writes reject rather than slugify uppercase, punctuation, Unicode, repeated or trailing underscores, and overlength input. Base names remain unique case-insensitively among **live** definitions in the same namespace; equation names likewise, and independently — so a base metric and an equation may share a name. Collision semantics remain PostgreSQL `lower(btrim(name))`. Soft-deleting a definition releases its name. Renaming increments the logical row revision but does not mint a base/equation version, alter the immutable UUID identity used by queries and storage, or touch ClickHouse rows.

Namespace names are display names, not URL slugs. URLs and wire contracts carry the namespace UUID, so a rename never invalidates a saved console or Grafana view.

**`namespaceId` is required on every draft.** A create or edit names its namespace explicitly, and the mutation verifies inside its own transaction that the UUID names a live namespace. There is no permanent column default and no inference from a bare definition UUID — a silently defaulted scope is a mis-filed metric nobody notices.

**Moving a base metric is guarded and never cascades.** Because namespace sits on the logical definition, a move is a catalog-only edit: it does not touch versions and is not a data-incompatible change, so an unreferenced base definition may move after creation. A definition pinned by *any* historical `derived_metric_inputs.source_definition_id` — including a pin owned by a soft-deleted derived metric — may not, and the attempt returns 409 `Cannot move a metric that is pinned by a derived metric` with the dependent IDs, qualified names, and namespaces. Immutable versions and pins are never rewritten, which is precisely why there is no cascading or partial move to offer; [Derived metrics](derived-metrics.md) records the same-namespace invariant this guard protects.

### Definition Lifecycle

**Create.** Validated in the UI (Zen intellisense + preview against samples), written to Postgres, version bumped. Live within one engine poll interval. No schema change.

**Update — non-breaking.** Filter tweaks, description and display-name edits, retiming a poll. Applied in place; the series continues uninterrupted.

**Update — breaking.** Changing the value type, value expression, row source kind/path, ordered scoped label declarations, or the *effective* timestamp source/path/encoding makes new data incomparable to old under the same `metric_id`. These **mint a new metric version UUID** rather than mutating in place, so history stays coherent and the UI can render a version boundary on the chart instead of a silent discontinuity. The stable logical definition UUID remains unchanged.

Because a definition's timestamp policy may be inherited from its descriptors, "effective" covers three cases, all breaking for the same reason — the policy that produced the stored points is no longer the policy in force: setting or removing an override, changing an override's source/path/encoding, and re-associating an *inheriting* definition to descriptors whose common default differs in source/path/encoding. Changing only the timestamp parse-failure policy is non-breaking, at either level, because it decides what happens to an event whose timestamp cannot be read rather than what an already-stored point means.

**Label declarations.** A base definition stores an ordered list of output name, source-relative static path, and explicit scope (`event` or `item`). Item scope is legal only for an array row source; event labels are copied to every emitted row. Query metadata and persisted derived `sourceLabels` deliberately project back to the existing unscoped `{name,path}` shape. Output names must be unique within a definition. Extraction reads scalar values directly from Zen `Variable`: strings and booleans render as their ordinary textual values, and numbers use one canonical decimal rendering fixed by golden tests. Missing, null, object, array, or otherwise unsupported values reject only the affected output. `LabelSet::canonical_bytes` and the existing 128-bit hash algorithm remain unchanged.

Granularity changes are a special case worth calling out, because they are asymmetric:

- **Coarsening** (5s → 60s) is safe. Old finer-grained rows roll up into the new buckets at query time; the series stays continuous.
- **Refining** (60s → 5s) is not. Historical buckets cannot be subdivided after the fact — that detail was discarded at write time. The series can only be fine-grained from the change forward.

**Phase 4 decision:** refinement is breaking and mints a new metric version UUID. Coarsening retains the current metric UUID. This keeps historical coarse rows from being presented as if they had detail that was discarded at ingest.

**Disable.** Engine stops extracting; historical data untouched. Reversible.

**Delete.** Soft-delete by default. Removing a definition should stop collection without destroying the history that was already collected — those are separate user intents, and conflating them makes deletion unnecessarily destructive. Phase 4 has no restore or history-purge operation: versions, descriptor associations, and ClickHouse rows remain intact while normal lists and snapshots omit the definition.

**Orphaned data stays orphaned.** Deleting a definition leaves its ClickHouse rows in place; nothing chases them down. Simple and non-destructive, at the cost of rows nobody can reach through the UI. Acceptable now — revisit if orphaned volume becomes material.

**Phase 4 descriptor lifecycle:** descriptor deletion is a soft delete with no hard delete and no cascade. `DELETE /api/control/descriptors/<id>?revision=<n>` marks the descriptor deleted and disabled; hidden or deleted descriptors do not enter console lists or engine snapshots, while associations, AI records, suggestions, retained samples, and historical metric rows survive untouched. The transaction rejects the delete when an enabled metric would lose its last active descriptor and returns the affected metric names in a lifecycle conflict, so the operator can disable or reassign them first.

