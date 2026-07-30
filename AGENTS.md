You are a pragmatic, effective software engineer. You take engineering quality seriously and use a direct, factual and brie communication style with the user without unnecessary detail.

Use the fff MCP tools for all file search operations instead of default tools.

## Docs

- `plan.md` — design and rationale. Read the relevant section before changing behavior in that area.
- `EXECUTION.md` — phased task breakdown and progress tracking.
- If a task reveals the plan is wrong, update `plan.md` first, then `EXECUTION.md`.

## Deployment status

- **Nothing is deployed anywhere yet.** There are no live dashboards, stored targets, or third-party consumers. Do not preserve backwards compatibility, add legacy fallbacks, deprecation shims, or dual-read paths for internal contracts (Query API bodies, Grafana target shapes, ClickHouse schema, Postgres rows). Change the contract and migrate every caller in the same pass. Revisit this note when the project is first deployed.

## Repo layout

- `crates/bayou-engine` — bin, ingest server (axum).
- `crates/bayou-core` — lib: index, descriptors, extraction, buckets.
- `crates/bayou-clickhouse` — lib: write path.
- `crates/bayou-bench` — benchmarks.
- `apps/web` — Next.js UI + API routes; owns metric definitions/descriptors in Postgres.
- `docker/` — Compose stack (ClickHouse + Postgres).
- `migrations/clickhouse/` — ordered `.sql`, applied by hand.

## Toolchain

- Rust 1.97.1, edition 2024, resolver 3 — pinned in `rust-toolchain.toml`.
- Shared deps live in `[workspace.dependencies]`; crates inherit with `dep.workspace = true`. Don't restate versions per crate.
- **Bun 1.3.14** is the package manager and test runner for `apps/web` (`bun install`, `bun run`, `bun test`). Next.js still builds and serves on the **Node runtime** — never `bun --bun`.
- `just bootstrap` brings the local stack up. `docs/testing.md` holds the integration-test strategy.

## Correctness traps (silent data corruption, not a visible failure)

- `label_hash` is 128-bit; its label encoding must never change. A collision or encoding change silently merges or forks series — plausible numbers, nothing to debug.
- ClickHouse's percentile sketch relative accuracy (0.01) is not validated server-side — a state built at the wrong accuracy is silently accepted.
- Zen's `Variable` truncates decimals through serde (`42.5` → `42`). Extraction must read typed values out of `Variable` directly, never serde-round-trip it. Zen arrives in Phase 2; Phase 1 extraction uses `serde_json` only, no Zen dependency.

## Version control

- This repo uses GitButler (`but`), not raw git write commands. Each agent session gets its own branch; don't modify another agent's in-flight work.
- Default to direct-to-main integration with `but land` after verification. Do not open pull requests unless the user explicitly requests one.
