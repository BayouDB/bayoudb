# Metric authoring UX — completed

Implemented Events → Measurement → Review with explicit descriptor replacement/addition, Any / Specific typed key values, server-side value search and independent bounded examples. Samples never change scope, and inspecting another example cannot change the inferred value type.

The lazy-loaded CodeMirror editor uses GoRules' pinned grammar and generated function/method reference, with completion, snippets, parameter help, hover documentation, native diagnostics and live extraction results. All 86 documented functions/methods have native-engine-tested examples. Unicode diagnostics convert native byte spans into browser character spans. Event/item labels, array extraction, inherited/overridden timestamps, disabled saves without samples, versioning and first-run continuity are preserved. Ephemeral sample IDs also work on the trusted-LAN HTTP demo.

Durable contracts: `docs/architecture/control-plane.md` and `docs/architecture/events.md`.

Validation:

- Web node suite, 151 UI tests, typecheck and production build passed; lint has 43 existing warnings and no errors.
- Chromium journeys passed for pasted and retained examples, creation, collection, versioned edits, arrays, labels, inherited timestamps, editor completion/snippets/undo, heterogeneous examples, mobile layout and the LAN crypto capability boundary.
- Six live discovery tests passed with 5,000 payload shapes, typed descriptor filtering, search beyond 200 values, paging and latest-state replacement.
- ClickHouse scope predicates and read ceilings remain intact (`schema-pk-filter-on-orderby`, `agent-query-safety`); no schema or join changes.
- `bun run zen:reference --check` verified the generated reference against the pinned upstream package.
