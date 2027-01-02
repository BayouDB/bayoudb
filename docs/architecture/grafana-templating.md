# Grafana dashboard templating

The datasource resolves dashboard variables through Grafana's `TemplateSrv`,
using each request's scoped variables (including repeated panels). Interpolation
produces a new target before namespace validation and Query API serialization;
the dashboard keeps its expressions. No template text is evaluated as SQL.

Namespace and definition selectors accept a single UUID-valued variable. Query
variables return display names as `text` and UUIDs as `value`. Discovery supports
namespaces, metrics, saved equations, labels/dimensions, and label values.
Label-value queries use the dashboard range and other label filters, enabling
chained variables without an additional backend endpoint. Discovery remains
subject to the existing credential and Query API budgets.

Filter values and grouping accept multi-value substitutions. Unformatted
variables expand into individual literal values, including embedded references;
commas, quotes, percent signs, and backslashes remain literal characters. Grafana
format suffixes explicitly request a formatted scalar. Default Include All
expands the variable's options; custom All values remain literal (there is no
implicit wildcard). Empty selections and expansions exceeding the API's 50-value
filter bound fail visibly rather than silently dropping a predicate. Scalar
selectors reject multiple selections. Unknown variables fail before a query is
sent. Formula expressions may substitute numeric constants and are then compiled
by the existing bounded arithmetic parser; legend text supports Grafana formats.

Editors offer dashboard variables alongside discovered choices, allow typed
template references in value pickers, and use resolved values only to discover
metadata and validate the current query. Changes in variable selection refresh
discovery without replacing the saved template or discarding its filters.
Builder accepts a new namespace variable only if it resolves to a single
readable namespace UUID. A rejected selection leaves the target unchanged.
An accepted variable preserves authored sources without running the query;
explicit literal scope changes instead clear sources and run the cleared target.
Discovery reports unavailable saved namespaces without clearing their sources
in either Builder or Code.
Builder immediately rejects a new definition or input variable that does not
resolve to a compatible source in the current namespace, leaving the target
unchanged. Once the variable resolves, select it again explicitly. Passive
variable changes preserve previously saved templates and version pins rather
than rewriting the target. Code validates selectors before Apply replaces the
panel target.
Bucket widths accept a single variable in metric rollups and formula intervals.
The resolved value is a positive whole number of seconds, or a duration with an
`s`, `m`, `h`, `d`, or `w` suffix, capped at the API's 31-day limit. The Query API
still receives numeric seconds and enforces compatibility with stored metric
resolutions. Entire-range queries ignore bucket widths, including unresolved
variables left in an inactive series draft. Versions, aggregation kinds, and
percentiles remain explicit typed controls. Ad hoc filters are outside this
contract.

Grafana integration follows the pinned 12.4 runtime's `CustomVariableSupport`
and `TemplateSrv` APIs. Variable refresh, Regex, sorting, multi-selection, All,
URL synchronization, and panel repetition remain Grafana-owned behavior.

The generated Starfall Arena demo has three linked dashboards for player/match
analytics, economy, and live operations. Each fixes its seeded namespace and
label-discovery metric in hidden constants. The Region → Platform query chain
uses current-range label discovery, multi-selection, and default All expansion.
A label-name variable controls grouping on the dashboard's anchor metric;
regional Live Ops panels repeat with scoped filters. Links carry region,
platform, granularity, and time, but not the dashboard-specific metric or split.
Every metric/equation panel shares both filters; chart formulas explicitly apply
those filters to each input. A Granularity selector controls all series bucket
widths; stats merge the entire range. Refresh is independently 30 seconds.
`scripts/demo-dashboards.mjs` owns provisioning; `docs/demo.md` records the fixture
semantics and live-authoring recipes. The production request builders and real
Grafana acceptance exercise these generated targets.
