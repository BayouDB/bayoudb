# Default sampling and console AI removal

## Shipped state

- Raw-event sampling is enabled by default and `BAYOU_SAMPLING_ENABLED=false` disables all sample planning in an engine process without affecting metric extraction.
- Descriptor samples retain for seven days and unmatched samples for 24 hours. The console and MCP expose retained-event reads but no runtime sampling mutation.
- The built-in model-provider integration, recommendation worker, AI consent, suggestion storage/routes/UI, and their permissions and dependencies are removed.
- Hosted MCP remains the product AI boundary for discovery, retained-event inspection, authoring, validation, and queries.
- Postgres migration `0020_default_sampling_remove_console_ai.sql` removes obsolete tables, enums, permissions, and per-scope sampling controls while preserving the stable unmatched sample scope identity.

## Validation

- `cargo test --workspace`
- `bun run typecheck`
- `bun run test:node`
- `bun run test:ui`
- `bun run lint` (passes with existing warnings)
- `just build-web`
- `bun test ./integration/postgres.live.ts`
