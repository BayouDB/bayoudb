You are a pragmatic, effective software engineer. You take engineering quality seriously and use a direct, factual and brie communication style with the user without unnecessary detail.

Use the fff MCP tools for all file search operations instead of default tools.

## Docs

- `docs/architecture/` — durable design and rationale. Read the relevant section before changing behavior in that area. Architecture, contracts, and the reasoning behind still-load-bearing decisions live here, not in plans.
- `plans/active/` — one focused plan per bounded initiative that is actually open. A plan is a resumable checkpoint, not a chronology.
- `plans/completed/` — shipped initiatives; `milestones.md` is the one-screen phase record.
- `docs/` — durable reference docs (`testing.md`, `query-api.md`, `observability.md`, `recommendations.md`, `query-security-review.md`, `benchmarks/`).
- If a task reveals the design is wrong, update the relevant `docs/architecture/` document first, then the relevant active plan.

## Planning and context hygiene

Keep planning docs small, scoped, and current so they are cheap and reliable to load into context.

- **No repo-wide append-only execution log.** Never create or maintain a single running checklist that accumulates every task, decision, and session note. A document that only grows stops being loadable and stops being trusted.
- **Plans are scoped to one bounded initiative.** Don't put unrelated work in the same plan. If an initiative is open, it has exactly one file in `plans/active/`; if it is not, it does not.
- **An active plan is a current-state checkpoint, not a work journal.** It contains goal, scope, current verified state, remaining work, constraints/decisions, relevant files, validation status, and open blockers — not session-by-session logs, debug notes, or abandoned alternatives.
- **Completed steps are summarized or removed, not logged.** When a step ships, collapse it to one line of current state or delete it. Durable conclusions move to `docs/architecture/` or `docs/`; the play-by-play stays in Git history, issues, and pull requests.
- **Durable architecture and decisions live outside temporary plans.** Constraints, system behavior, long-term conventions, and non-obvious tradeoffs belong in `docs/architecture/` or the relevant `docs/` page — never only inside an active plan that will be archived or deleted.
- **Load only the plan for the initiative you are working on.** Do not pull unrelated plans into context.
- **Update only the plan relevant to the current initiative.** Don't touch other plans or rewrite history you weren't part of.
- **Archive or delete finished plans.** When an initiative ships, move its plan to `plans/completed/` as a compact summary, or delete it if Git history and durable docs already cover it. Never leave a completed plan in `plans/active/`.
- **Compact when stale or completed material accumulates.** If a plan starts reading like a diary, rewrite it as a checkpoint. Don't wait for a cleanup pass.
- **Verify plan claims against the code when resuming older work.** Plans drift; before relying on a "current state" claim, confirm it still matches the repository.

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
