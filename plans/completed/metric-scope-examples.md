# Metric scope and automatic examples — completed

New metric associations default to explicit Specific values for each index key. One searchable, paged picker opens at a time, uses other key selections as conditions, and offers all observed values when changing scope. Selected and unseen typed values are preserved; existing saved Any bindings reopen unchanged.

Completing scope automatically loads up to three authorized retained examples, carries them through measurement/review, and keeps them stable during expression edits. Scope changes cancel requests and remove old automatic evidence before field discovery or inference. Custom JSON remains a secondary, independent test source. Read and memory budgets, permission/error/empty states, payload revalidation, and explicit refresh are covered by tests. Mobile authoring grids now constrain their columns so controls remain visible.

Durable behavior and read budgets: `docs/architecture/control-plane.md`. Rust matching and server discovery queries are unchanged.

Validation:
- Node suites passed (740 + 9 + 17 tests).
- All 157 UI tests passed; final targeted scope/example/wizard checks passed (20 tests).
- Typecheck and production build passed. Lint: 43 pre-existing warnings, no errors.
- All three authoring browser journeys passed in both Phase 4 and Phase 5 modes: create/collect/edit, dependent selection and automatic preview, Zen assistance. Desktop/mobile screenshots inspected; bounds assertions cover the actual scope controls.
- Generated Next test/build paths were removed from tsconfig; no dependency changes.
