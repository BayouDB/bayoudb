# BayouQL is an authoring format

BayouQL is a browser compiler for Grafana's existing structured `BayouQuery`,
not a query transport or a server endpoint. The [grammar](../../specs/bayouql/grammar.ebnf)
accepts one target, not a panel or a batch. Code and Builder author the same
active fields. A dashboard or alert stores only structured targets; canonical
text is reconstructed when needed. Datasource selection, credentials, time
bounds, request budgets, and alert execution stay outside the language.

The compiler lives in `apps/grafana-datasource/src/dsl/` and has no network,
Grafana runtime, or React dependency. `parseBayouQL` returns a spanned AST or
a diagnostic. `bindBayouQL` takes that AST and a caller-supplied authorized catalog
(including optional async historical-version discovery) and optional scoped
`BayouTemplating` validation. `compileBayouQL` runs both. `formatBayouQL`
returns canonical text for a structured target; it does not fetch or bind.
The compiler returns an empty `refId`: the caller preserves panel identity and
unrelated drafts when applying. The compiler reports the first failure; spans
are half-open UTF-16 offsets suitable for editor selections. A missing token at
EOF uses a zero-width span. Formatting failures without equivalent source text
use an empty span. Once selectors and variables resolve, Code and Builder share
pure target validation against the selected metadata and request contracts.
Code attaches errors to source spans; Builder retains incomplete rows and
inactive drafts. Passive discovery of a configured target does not reconcile
its authored fields: incompatible selections stay visible and block Builder
runs until the author fixes them. A new Builder source or input selection must
resolve in the current authorized scope when chosen; otherwise Builder reports
an error without changing or running the target. There is no deferred selection
to apply when discovery or a variable later changes. Selecting a different
spelling of the same source preserves its configuration and version pin.
Code autocomplete declines suggestions when it cannot establish a safe edit
boundary or the scope needed to discover candidates. It does not guess at how
to repair ambiguous text or use a different scope as a fallback.
Source is capped at 32,768 UTF-16 code units and 4,096 tokens;
metric `select` is capped at 11 functions to bound request fan-out. Formula
complexity and request sizes share existing arithmetic and API limits.

## Scope and identity

Each query declares a namespace; names bind exactly (case-sensitive) within the
namespace and source kind. The credential's discovery results are the authority
for authoring, not a grant to execute. Ambiguous names fail with an ID suggestion.
`id("uuid")` pins the definition or namespace identity, independent of `@current`,
`@number`, or compatible metric `@all` history. The formatter may use a unique
name only when the target UUID was found in the supplied catalog snapshot; it
never chooses a fresh UUID by name to format an existing target. It falls back to
IDs for missing/ambiguous names and supports ID-only output. When editing text generated from a prior catalog, use that identity snapshot
for explicit validation so reuse of a name by another UUID fails. Format and
accepting named completions supply identities for the names they introduce.
Pasted name-only text with no prior snapshot is intentionally portable and binds
in the recipient's authorized catalog. Drafts and pending actions belong to the
Grafana target and datasource they started from; a dirty draft cannot overwrite
an externally replaced target.

`@current` remains current for standalone metrics and saved derivations. Chart
formula and analysis inputs always store a numbered pin; `@current` on a `let`
input selects that pin at Apply; Format preserves `@current`. Numbered saved derived metrics use the requested
version's dimension and granularity metadata, not the current definition's view.
Input order in a chart formula defines the driver/grouping; letters A–D are stable
slots, not a sort key. Analysis uses A or A/B in order, and all its inputs share
grouping names. The existing formula compiler owns arithmetic precedence and
bounds; the request builders and validators still own wire shape. The server
remains authoritative for data visibility, dependency availability, cardinality,
and validity at the actual execution time.

## Variables and canonical form

Code is parsed before **any** interpolation. `$name`, `${name:format}`, and
`[[name]]` are Grafana references. Double-quoted JSON strings allow Unicode,
escaped quotes and backslashes, and embedded variable references in templatable
fields. A quoted *selector* is an exact catalog name; use a bare reference or
`id("…")` around an embedded UUID template for a dynamic selector. A variable
namespace requires ID or variable definition selectors; never freeze a name
lookup against the currently selected namespace. Value and grouping references
can expand to lists, while selectors, filter label names, intervals and offsets
are scalar. A formula reference must resolve to one finite number. Interpolation
validates a copy at Apply and then runs as usual with each request's scoped
variables. No substituted value is pasted into code, and no selected variable
value is persisted in place of the original reference. The pinned-copy action is
unavailable when an active namespace or definition selector is templated.

Canonical text has a namespace line, source and function lines (or `let` lines
and a formula/analysis line), and a time/options line. It quotes catalog names
and text with JSON double quotes, keeps standalone references bare, emits
explicit versions, and prints `range` or `every auto|duration`. Signed arithmetic
keeps its interior spelling; outer whitespace is trimmed. Durations are stored
as whole seconds (or original templates) and printed in the largest exact unit.
Omitting time or version means `every auto` and `@current` respectively (inputs
require their own version). `every auto` keeps normal execution's automatic/stored
resolution; metrics with mixed historical resolutions need an explicit bucket.
Lists are nonempty where written, and blank Code predicates are errors. No raw
SQL/pattern predicates, calendar windows, or cross-namespace input selectors are
supported. `top_values` and analysis stay unsampled. In Code, range stats reject
`by peak` and `by latest`; the formatter prints `by range` for an inactive
Builder rank basis. Range also ignores series interval and sampling drafts.

The round-trip invariant is equality of `normalizeBayouQLTarget(q)` and the
normalization of binding formatted `q` against equivalent discovery and scoped
variables. It excludes Grafana `refId`/`hide`, unrelated mode drafts, empty Builder
filter rows that are not sent on the wire, and inactive time options. It expands
implicit defaults, converts literal durations, removes duplicate list entries,
and sorts percentile levels as the existing Builder/API do. It preserves the
order of functions, formula inputs, group names, filters and filter values. An
unconfigured target or empty function selection does not format to an executable
default. Formatting and binding do not change HTTP, protobuf, or headless alert
behavior; saved alerts consume the same structured target and retain their
existing variable and sampling restrictions.
