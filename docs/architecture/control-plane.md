# Control plane design

See [Runtime storage connections](storage-connections.md) for connection ownership, setup, and runtime distribution.

## Components

### Frontend / API (Next.js)

<!-- API shape (REST/gRPC/GraphQL?), auth, tenancy -->

Next.js — UI and API routes in one app. Owns **metadata and UI**. It is not on the producer ingestion path. The sole exception is the bounded validation operation described below.

- UI for browsing the data and authoring metric definitions and descriptors.
- CRUD for metric definitions and data descriptors (backed by the metadata store).
- Serves those definitions and descriptors to the Rust core, which fetches them to build its in-memory index.
- Query surface over the aggregations stored in ClickHouse.
- Foundation for higher layers (e.g. Grafana plugin).

**Base extraction uses an explicit row-source contract.** A definition carries `rowSource: { kind: "event" } | { kind: "array"; expression: string }` and ordered base labels `{ name, path, source: "event" | "item" }`. Array sources are event-root Zen expressions; the simple array-field picker and explicit Use an expression control author the same source contract. Item labels are legal only for array rows. Computed-item suggestions are discovered from authoritative evaluated sample output, never inferred by guessing a transform's shape; until it resolves, the UI retains event fields but does not reuse item fields from another source. Filters and timestamps remain event-scoped, while the array value expression receives `{event,item}`. Query and derived metadata retain the unscoped `{name,path}` label shape.


**Derived metrics are a second catalog the control plane owns outright.** A derived metric is a named,
versioned calculation over two through eight base metric aggregates, stored in Postgres and evaluated
only when queried. It is never sent to the engine and must not bump `snapshot_version`, because it has
no ingestion behavior. `/metrics` is the single namespace-scoped browser for both base and derived
definitions. Both kinds are visible by default; its `Metrics` and `Derived` controls are inclusive
filters, and at least one must remain active. Base-metric authoring stays event- and extraction-focused.
Full model: [Derived metrics](derived-metrics.md).

Two consequences for this layer:

- **Discovery is a base/derived union, and status is load-bearing.** A derived entry exposes its
  status, minimum granularity, canonical dimensions, output unit, formula summary, and dependency
  issues — never the formula AST, generated SQL, input filters, or credentials. Dependency status is
  computed with a left-join/anti-join from *every* pinned input so a missing row cannot vanish from
  the result, with precedence `unavailable > deleted > disabled > superseded`. A live enabled
  definition is `needs_review` when any issue exists; an `unavailable` issue additionally makes query
  resolution fail explicitly rather than return partial data.
- **The query surface takes a discriminated source.** `POST /api/query/v1` stays v1 but replaces
  top-level `definitionId`/`version`/`aggregation` with `source.kind = "metric" | "derived_metric"`.
  A derived source forbids a caller-supplied aggregation — the published formula *is* the value — and
  forbids all-history reads. Both kinds share the one `queries:read` boundary; there is no
  derived-specific permission or credential.

The Next.js process validates metadata, builds typed parameters and trusted SQL fragments, executes
one statement, and serializes the rows. It must not fetch independent input series, build label maps
for joining, or evaluate a formula point by point.

**Namespaces are the control plane's own scope, and it owns their whole lifecycle.** Both catalogs hang off one `namespaces` table the engine never sees; see [Namespaces and Name Uniqueness](storage.md#namespaces-and-name-uniqueness) for the persistence shape. Namespace discovery is filtered to the principal's authorized namespace set, except that a holder of organization-wide `namespaces:manage` sees the full live list. `GET /api/control/namespaces` and catalog reads require `definitions:read` in the requested namespace; `POST`, `PATCH`, and `DELETE` namespace mutations require organization-wide `namespaces:manage`. This permission split keeps namespace lifecycle separate from metric authoring.

The catalog routes become scope-explicit in the same pass. `GET /api/control/definitions` and `GET /api/control/derived` require `namespaceId=<uuid>` and return only that namespace, with `history=true` as their second parameter; `POST`/`PATCH` bodies carry the draft's namespace. The existing ID-based enable, delete, and activity routes take no namespace parameter at all — they derive ownership from the definition row, because a caller-supplied scope beside a definition UUID is a second source of truth that can only ever disagree. Descriptor schema, matching, authoring routes, and engine schedules stay organization-scoped and namespace-free; only the metric references a descriptor read returns gain `namespaceId`/`namespaceName`, rendered as `namespace/name` so an operator can tell two same-named metrics apart.

**Deleting a namespace is a soft delete of an empty scope.** The non-default namespace must hold zero live base and zero live derived definitions; the row is then marked deleted so historical objects keep their foreign key. "Empty" means no *live* definitions — soft-deleted definitions may still reference the namespace and stay reachable through the existing explicit-version rules, which is why the row cannot simply go away. The default namespace is exempt from both mutations entirely.

Conflict messages are fixed text, because operators and clients both read them: 409 `A namespace with this name already exists`, `A metric with this name already exists in the selected namespace`, and `An equation with this name already exists in the selected namespace` are the mapped forms of the three live-name unique indexes, and `Namespace must be empty before it can be deleted` carries `details: { metricCount, derivedMetricCount }` so the dialog can name what is in the way. Rename and delete are revision-checked (409 `Namespace was changed by another request`), a missing or deleted row is 404 `Namespace not found`, and either mutation against the default row is 409 `The default namespace cannot be renamed or deleted`.

**Catalog writes serialize through one shared name-lock protocol.** Uniqueness is enforced by the indexes, but two concurrent writers racing for the same name would otherwise deadlock or return an unmapped driver error, so every namespace, base, and derived mutation acquires the same locks in the same order. The helper asks Postgres to canonicalize each candidate name exactly as the matching index does and to return the distinct signed-bigint `hashtextextended` advisory lock IDs sorted numerically; it acquires those IDs sequentially in the order Postgres returned them, then locks distinct namespace rows by ascending UUID, source `metric_definitions` rows by ascending UUID, and finally the mutated base or derived row. Sorting and deduplicating the *actual lock IDs* rather than the pre-hash strings is what makes the order total: a hash collision can then only over-serialize two unrelated names, never invert two writers' acquisition order. Every mutation-time liveness and membership check runs in that same row order before the write. The indexes stay authoritative; the locks only decide who reaches them first.

**Authorization has two deliberately separate entry points.** Browser and REST handlers authenticate a Better Auth browser session, then load the current Bayou `UserPrincipal` by its internal user ID. Better Auth authenticates local credentials and owns session state; Bayou-owned role grants authorize application actions and namespace access. Each role grant keeps its permissions and `all`/`selected` namespace scope together, so a scoped permission and namespace cannot be combined across roles. Hosted MCP accepts OAuth bearer tokens only at `POST /api/mcp`, checks one exact tool scope, then loads the same current Bayou authorization by token subject, generation, tenant, and current membership. Namespace ownership and descriptor association remain application rules rather than Better Auth policy. See [Hosted MCP control plane](mcp.md).
Authentication and same-origin mutation checks happen before request-body or parameter parsing and before storage access. Resource permission checks run only after an authoritative namespace or owner row is known; an explicit inaccessible namespace or object is reported as 404 rather than confirming cross-scope existence.

**Validation ingestion is a narrow server-to-server exception.** A cookie-authenticated user whose current role grants organization-wide `validation:write`, or an MCP token with the exact scope plus the current Bayou permission, may invoke the shared validation-event application service; MCP never calls the browser route. The input is keyless, and neither boundary accepts or creates a `byu_` key.

The service validates one JSON object of at most 256 KiB, checks optional descriptor and current metric targets, then uses a deployment-only credential to call `POST /ingest/validation` control-plane → engine. The private `x-bayou-tenant-id` header comes from the authenticated principal. It preflights snapshot readiness once with `[]`, sends the real event at most once only when ready, and never retries it automatically.

The credential never reaches browser or MCP output, logs, persistence, caches, URLs, or request bodies. It is distinct from the engine → control-plane snapshot credential. Public `POST /ingest` remains the snapshot-distributed `byu_` producer path and is not a fallback.

**Long-lived, not serverless.** The engine polls this API every 5–10s per node, and the deferred push path needs streaming connections — neither fits a serverless model.

**Postgres access via Drizzle.** SQL-shaped and fully typed, with a thin runtime. Chosen over a heavier ORM because the snapshot endpoint is a frequently-hit read path and we want the emitted SQL to stay legible.

**UI authentication.** Better Auth is the authentication and session provider for local credentials; it does not store Bayou roles or decide application permissions. A local credential establishes an internal Bayou `user.id`. The environment-managed `deployment-admin` remains the bootstrap/emergency administrator and source of `BAYOU_ADMIN_PASSWORD`, but managed local users coexist and are not a fixed-admin-only surface. Production browser and authentication origins are HTTPS-only outside loopback. Exact `BAYOU_DEMO_MODE=1` is the sole exception: it permits a canonical non-loopback HTTP origin for the trusted-LAN demo. The HTTP demo also accepts browser requests on localhost and 127.0.0.1, plus the machine hostname for the LAN launcher, on the configured port only. Origin must match Host. OAuth stays on the canonical origin. Each host has its own session, whose session cookie remains host-only, `HttpOnly`, non-`Secure`, and `SameSite=Lax`. Cookie-authenticated mutations retain exact same-origin enforcement in every mode. Outside that demo exception, Better Auth stores each browser session's host-only, `HttpOnly`, `Secure` (outside loopback development), `SameSite=Lax` cookie in Postgres. Login attempts use shared Postgres lockout state keyed per canonical credential, with progressive temporary lockout, `429`/`Retry-After`, and reset after success. Custom login/logout/password, signup, and invitation acceptance routes own the credential surface (see [Tenant isolation](tenancy.md)). Direct Better Auth signup/sign-in, organization mutation, profile mutation, and reset endpoints are rejected. Browser sessions, Query API `byq_` keys, engine credentials, ingestion keys, and MCP OAuth bearer tokens are non-interchangeable.
**Bayou authorization state.** Each user carries `disabledAt`, `mustChangePassword`, `authorizationRevision`, and `sessionGeneration`; a Better Auth session carries the issued `userSessionGeneration`. Disabled users cannot authenticate, reset-required users may use only logout or their own password-change flow, and a generation mismatch invalidates older browser and OAuth sessions without relying on synchronous session deletion. Authorization is loaded fresh rather than cached in sessions or OAuth claims.

The immutable `Administrator` system role grants every current and future control permission. Custom roles use the exact `ControlPermission` set, with `definitions:read`, `definitions:write`, and `queries:read` scoped to namespaces; descriptor, ingestion-key, validation, sample, and `namespaces:manage` permissions are organization-wide. Each role grants `all` current and future namespaces or a selected set. A scoped check succeeds only when one same-role grant contains both the permission and the requested namespace.
### First-run continuity

The operator’s first successful journey is **Connect data → Describe event → Create metric → Verify live collection → Visualize**. Collection verification leads to the metric catalog or Grafana. The console has no standalone Query screen; the Query API, Grafana integration, and bounded catalog previews remain.

The browser keeps a one-event journey seed only in mounted client memory. It never enters a URL, server persistence, browser storage, or a query cache. Reload/logout loses the seed. New metrics collect future matching events after snapshot activation; enabled new metrics may also request [backfill from an opt-in descriptor archive](backfill.md).

[Ingest overview](ingest-overview.md) defines the shared ClickHouse operational rollups, permissions, and delivery semantics. Configuration counts render independently of these asynchronous statistics.


**Product visual language.** The [visual system](DESIGN.md) defines the dark workspace, typography, navigation and use of the landing page art. The console uses a persistent sidebar on desktop and a labelled drawer on small screens. A route header, optional toolbar and scrollable work area share local UI primitives. The overview explains the first event and surfaces current traffic. Authoring uses staged decisions, inline guidance and optional examples. Advanced settings and Zen stay directly reachable.

**Search responsiveness.** Catalog text filtering runs against the loaded catalog immediately; changing search text and normalizing its selection update browser history without a server navigation. Namespace changes and mutations retain their existing authorization and refresh boundaries. Typed text is not replaced by an older URL while an update is pending; back/forward restores URL search state. Sample-backed discovery still coalesces requests, cancels superseded work, and disables stale choices while replacement results load. Field readouts reuse an exact parsed payload within the mounted component rather than parsing JSON on every character; replacing the payload replaces that lookup. No payload cache outlives its component.

#### Authoring Experience

A **first-class** part of the product, not a nice-to-have. Zen's TypeScript bindings mean the UI runs the same rule engine that will later evaluate the rule in Rust — so authoring feedback is exact, not an approximation.

Authors with sample access can start on a retained event. **Measure**, **Zen expression** and **Count events** explicitly bind all typed index values for that identity and pin the authorized payload as a test case in memory. All entry points share one measurement editor. Every new metric reaches Review with an empty name, including checkout and retained-event drafts. Only Review can save or activate a metric. Changing the extraction preserves any name the author entered on Review. Existing definitions reopen with their saved names. Starting with Zen permits drafting and testing custom JSON before selecting events. Event scope remains mandatory for publication. Single-event field browsing searches up to 50,000 paths across eight levels and pages results in groups of 24. Grouping selections live in the draft across searches. Zen completion keeps a smaller discovery budget because it merges fields across examples. Large JSON views switch to plain preformatted text to keep the full sample available without mounting a component for every token.

New equations offer Custom formula alongside five two-input presets in Compose. Presets use current versions in the selected namespace and opt-in grouping by shared labels. Custom starts with the preset's inputs, grouping and formula. Once edited, the custom draft remains available in memory while the author tries presets. Custom formula resumes it. Edit formula on a preset asks before replacing an existing custom draft. Changing namespace clears both after confirmation. Only the visible draft participates in validation, preview, review and publication. Existing equations open directly in the formula editor.

Full base-metric authoring is **Events → Measurement → Review**. Event scope determines automatic example discovery; selecting or receiving an example never changes descriptor associations or key bindings. New descriptor associations start with an unfinished Specific values selection for every index key; existing saved bindings, including Any, reopen unchanged. Choosing a replacement descriptor replaces that association; adding another descriptor is a separate explicit action. Any explicitly includes future scalar values. Only one value picker opens at a time. Searchable, paged value lists use the other selected keys as conditions, state that context, and offer Show all observed values when changing a broader selection. Selected values stay visible and are never silently removed or widened when another key changes. Unseen typed values remain valid selections; absence from retained samples is not proof that a combination is invalid.

The Event Catalog’s **Edit matching rules** action initializes a new draft with the selected descriptor and exact values for every index key. The URL carries only descriptor and sample references; the server checks sample permission and reads the retained entry before constructing the draft. Numeric values retain their canonical decimal text. Missing, expired, oversized, or incompatible samples leave key selections unfinished with an explicit message; they never widen the scope. The completed scope uses normal automatic example discovery.

Measurement offers Field value, Zen expression, and Count events locally, with Each event / Each array item as the row source. Ordered event/item labels, the event-scoped filter, value type, bucket and timestamp overrides remain available beside their relevant decisions. The first switch from a field to Zen seeds its path. A written expression and a field choice survive subsequent switches independently. The field picker inserts at the active editor selection and uses the larger single-event discovery budget. Changing source does not silently reinterpret an existing expression. Type inference follows measurement edits; inspecting another example does not change an already inferred type. Conflicting inherited timestamps are resolved in Measurement. Review states the full event scope, extraction, storage bucket, time policy, version consequences, and explicit activation choice. A structurally valid, syntax-checked definition may be saved disabled without test examples; absent samples are not syntax errors.

**Expressions are first-class authoring.** The value and filter editors share multiline editing, syntax highlighting, bracket matching, undo, cursor-aware field/function completion, parameter help, hover documentation, and a searchable language reference. Upstream GoRules grammar and function/method metadata are pinned and reused. `bun run zen:reference` generates a checked-in metadata snapshot from the pinned GoRules WASM package during development; the browser loads a static reference, not a second evaluator. Bayou supplies executable examples for every documented function/method, tested against the installed native engine. Explicit, tested corrections cover upstream date signature errors. Field suggestions are grounded in bounded attached examples, with event/item context explicit; they are advisory, not a schema guarantee. Server-side Zen remains authoritative for syntax, evaluation, and save. Metric creation and editing require authoring permissions, while retained-sample reads independently require `descriptor_samples:read`; pasting examples and configuring known paths remain available without that permission. Browser language assistance cannot reject a definition solely because its parser or observed sample types differ. Diagnostics use source spans and distinguish syntax failure, missing data, incompatible output, and unavailable evaluation. Repairs require an explicit action and never silently introduce a fallback value. Callback completion resolves `#` against the nearest supported array callback's static source and offers bounded observed item fields, including nested objects/arrays; unknown computed sources get no invented schema. Expression feedback shows the evaluated type and a bounded value preview separately from syntax validity and measurement compatibility. While coalesced evaluation is pending, the previous result stays visible and explicitly marked as previous/updating, only within the same example and row context; stale results never drive type inference, runtime annotations, or activation evidence. The [visual-system contract](DESIGN.md) defines neutral identifiers, non-error syntax accents, fixed feedback slots, pause-settled presentation, and opt-in reference/result explanations; presentation timing never substitutes for authoritative validation.

**Test examples remain mounted client memory.** Completing event scope automatically discovers up to three retained key combinations across the selected active descriptors and reads their latest authorized payloads. Discovery reads at most three references per descriptor across 16 descriptors, with three concurrent metadata reads; it interleaves descriptors and attempts at most nine payload reads to obtain three distinct examples. A scope beyond this preview budget is identified in the UI. Each loaded payload is checked against the current descriptor and binding because retention may change between reads. Scope changes cancel discovery and immediately exclude old automatic examples from field suggestions, inference, evaluation, and activation evidence. Examples remain stable during measurement edits and incoming traffic; Refresh examples explicitly reloads them. A secondary Try custom JSON action and explicitly accepted sent events supply independent test cases which remain through scope changes. The combined collection is capped at 20 examples / 4 MiB, with custom cases taking space before automatic examples. Missing permission, incomplete scope, loading, empty retention, partial read failures, and size limits have distinct feedback and do not prevent configuring or saving a disabled metric.

Exact extraction results appear while editing and on Review, distinguish outside scope and filter exclusions from missing/failed rows, and show array fan-out, scoped labels, and human-readable time. Syntax validity and sample results are separate statuses. Debounced, cancellable requests discard stale responses; previous evaluation evidence stays visible with an Out of date label until replaced. Example counts describe only retained or custom examples, never traffic coverage; retention supplies one latest payload per key combination, not a history of that combination. Drafts and payloads never enter browser storage, query caches, or URLs.

Descriptor authoring is **Define → Review** over shared identity fields, with optional test examples. A descriptor identifies an event family; it does not validate the entire payload schema.

- **Define** — name the descriptor and add shared static paths under **Index events by**. Each key accepts any scalar value; other payload fields may vary. Paths can be entered directly or added from an attached example. Exact scalar conditions are a separate **Restrict events** action. Timestamp defaults remain arrival time unless the operator explicitly changes them, regardless of example source.
- **Examples** — retained samples, pasted JSON objects (including a bounded array of objects), and explicitly accepted sent events all enter one in-memory collection. No source takes precedence, no example is automatically selected, and changing/removing examples never changes selectors, selector ordering, timestamp policy, or stage. A sent event is offered with **Add to examples** and **Dismiss**. Pasting only previews; sending stays in ingestion diagnostics. Valid definitions can be saved without examples or with non-matching examples.
- **Discovery** — a separate, optional browser searches authorized retained samples across live descriptors and unmatched traffic by shared field paths and text, then groups by a chosen path or top-level field set. Browse filters never mutate the definition. Server-side filtering precedes result limits; groups and examples use bounded keyset pages and explicit refresh rather than an assumed frozen traffic snapshot. Counts describe retained sample entries, never event volume or complete traffic coverage.
- **Review** — summarize all selected paths and exact conditions, timestamp policy, and match/miss reasons for the attached examples. Zero examples is explicitly untested, not a validation failure. Creation leads to the saved descriptor and offers metric creation; particular key values are chosen in metric authoring.

Normal authoring preserves the existing ordered selector list. New selectors append in authored order; changing examples cannot reorder them. Typed scalar editors and explicit ordering remain available for exact conditions and advanced edits. Sample payloads and draft examples stay in mounted client memory, never browser storage or URLs. Sample permissions remain independent of descriptor write permissions.

**Equation authoring uses Compose → Review and publish.** Compose keeps pinned inputs,
the multiline formula, and calculated evidence together. Alignment is a local disclosure
for renamed labels, broadcasts, or custom dimensions. Review owns identity, unit, source
review, and publication. Formula and analysis are reversible views over the same pinned
inputs; analysis is exploratory and is never persisted as an arithmetic equation.

Preview supports chart/table inspection, quick time ranges, grouping, filters, and optional
automatic refresh after a pause. Charts show up to eight groups and 5,000 displayed
points; the paginated table retains every returned row. Invalid edits cancel scheduled and in-flight work; old
results remain explicitly out of date. Ctrl/Cmd+Enter runs immediately. Only current
responses may replace evidence, and displayed rows keep their original label schema.

Inputs are summarized as compact rows. Adding or editing one opens a centered transactional modal:
Cancel or closing the modal discards its local edits, while Save applies the complete input atomically.
The Add input affordance follows the configured rows but remains visually smaller than a configured input.
Input filters are compact condition cards: available labels are added with one click, observed values are
clickable suggestions, and a typed value has an explicit Add value action rather than an implicit Enter-only commit.

Two rules carry the design:

- **Alignment is a guided choice, not join vocabulary.** For every non-driver input and every
  canonical dimension the operator picks *match* (map one source label, aligning on exact value
  equality even when the names differ) or an explicit plain-language *broadcast* — "use one value for
  every service". Unmapped source labels are shown as "rolled up". The draft records that a broadcast
  was deliberately confirmed, so an unfinished mapping can never be mistaken for one. Completion is
  blocked when a mapping is ambiguous, duplicated, or would add a dimension the driver does not own.
- **Missing data is an operator assertion.** The UI must never infer zero from absence: each
  non-driver carries an explicit omit-or-zero policy, and the choice is restated in the review
  summary. Divide-by-zero and missing inputs surface as omitted preview points, not query failures.

Formulas are written as multiline arithmetic over input aliases, with completion and insertion
shortcuts, and are stored as a typed AST rather than executable text. Editing any
value-bearing field states plainly that it will mint a new version.


**Phase 4 collection activity is deliberately narrower than the query surface.** To make the authoring journey visibly end to end before Phase 6, an authenticated server-only endpoint reports only whether the current metric-version UUID has rows, the row count, and the latest bucket. The definition card renders `Awaiting data` or `Data received` and polls only while the page is visible. It does not return values, labels, percentiles, rollups, or chart data, and therefore does not pre-empt the Phase 6 query API. ClickHouse credentials remain on the Next.js server and the metric UUID is validated and parameterized before query execution.

## Native query transport

A separate Node process in the web image serves bayou.query.v1. It shares
machine-key authentication, tenant transactions, public catalog projections,
parsers and executors with REST. The engine remains ingestion-only. The two
listeners have independent addresses and credentials. Evaluate and check the
whole bounded result before releasing the transaction and writing stream
messages. Ranking, sampling, and overall limits depend on the complete result.
A summary plus successful gRPC status establishes completeness. See [gRPC](../grpc.md).

The query listener reserves a dedicated pool for tenant transactions
(`BAYOU_QUERY_POOL_SIZE`, default 10). Authentication and deployment storage
lookups use the system pool so a saturated set of transactions can still
resolve storage. ListDefinitions projects the current metric version only.
ListVersions streams the full history one version at a time.
