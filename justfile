# BayouDB — developer entry points.
#
# One bootstrap command for a fresh clone:
#
#     just bootstrap
#
# Everything else here is a convenience wrapper around commands you could run
# by hand. Nothing in this file is required by the build.

set shell := ["bash", "-eu", "-o", "pipefail", "-c"]

# Recipes that talk to the databases themselves (status, test-clean) need the
# same credentials and ports Compose resolved. Loading the repo-root .env means
# a user who followed the README and changed a port or password gets correct
# output instead of a wrong endpoint or an auth failure. Note the precedence
# differs slightly from Compose's: here .env wins over an inherited shell
# variable. Per-value defaults below match docker/compose.yaml and .env.example.
set dotenv-load := true
set dotenv-override := true

# docker compose resolves `.env` relative to the compose file's directory
# (docker/), so a repo-root .env is only picked up if we pass it explicitly.
env_file_arg := if path_exists(justfile_directory() / ".env") == "true" { "--env-file .env" } else { "" }
compose      := "docker compose " + env_file_arg + " -f docker/compose.yaml"
otel_compose := "docker compose " + env_file_arg + " -f docker/compose.observability.yaml"

web_dir := "apps/web"

dev_env := '''
: "${DATABASE_URL:=postgres://bayoudb:bayoudb_dev_password@127.0.0.1:5432/bayoudb}"
: "${BAYOU_ENGINE_SYNC_TOKEN:=bayoudb-local-development-sync-token}"
: "${BAYOU_CONTROL_PLANE_URL:=http://127.0.0.1:3000}"
export DATABASE_URL BAYOU_ENGINE_SYNC_TOKEN BAYOU_CONTROL_PLANE_URL
'''

# ---------------------------------------------------------------------------
# Help
# ---------------------------------------------------------------------------

# Show this help
[private]
default:
    @echo "BayouDB — just recipes"
    @echo ""
    @just --list --unsorted --list-heading '' --list-prefix '  '
    @echo ""
    @echo "Start here: just bootstrap"

# ---------------------------------------------------------------------------
# Bootstrap
# ---------------------------------------------------------------------------

# Verify required toolchains are installed (installs nothing)
check-tools:
    #!/usr/bin/env bash
    set -uo pipefail
    missing=0
    if ! command -v docker >/dev/null 2>&1; then
        echo "  MISSING  docker        https://docs.docker.com/get-docker/"; missing=1
    elif ! docker compose version >/dev/null 2>&1; then
        echo "  MISSING  docker compose (v2 plugin)  https://docs.docker.com/compose/install/"; missing=1
    elif ! docker info >/dev/null 2>&1; then
        echo "  ERROR    docker is installed but the daemon is not reachable — start Docker Desktop / dockerd"; missing=1
    fi
    if ! command -v cargo >/dev/null 2>&1; then
        echo "  MISSING  cargo/rustc   https://rustup.rs  (rust-toolchain.toml pins the version; rustup fetches it)"; missing=1
    fi
    if ! command -v bun >/dev/null 2>&1; then
        echo "  MISSING  bun           https://bun.sh  (need $(cat .bun-version); add ~/.bun/bin to PATH)"; missing=1
    else
        want=$(cat .bun-version); have=$(bun --version)
        if [ "$want" != "$have" ]; then
            echo "  WARN     bun $have installed, .bun-version pins $want — run: bun upgrade --to $want"
        fi
    fi
    if ! command -v node >/dev/null 2>&1; then
        echo "  MISSING  node          https://nodejs.org  (need v$(cat .nvmrc); nvm/fnm/asdf read .nvmrc)"
        echo ""
        echo "           Why this is a hard failure and not a warning: Next.js must build and"
        echo "           serve on the NODE runtime. When node is absent, Bun silently shims"
        echo "           'node' to itself for package.json scripts, so 'bun run build' still"
        echo "           exits 0 — while running 'next build' under the Bun runtime. Nothing"
        echo "           anywhere reports that this happened. Checking here is the only place"
        echo "           the substitution is visible."
        echo ""
        missing=1
    else
        want=$(cat .nvmrc); have=$(node --version)
        case "$have" in
            v$want.*) ;;
            *) echo "  WARN     node $have installed, .nvmrc pins v$want" ;;
        esac
    fi
    if [ "$missing" -ne 0 ]; then
        echo ""
        echo "Install the tools listed above, then re-run 'just bootstrap'."
        exit 1
    fi
    echo "==> Toolchains OK (docker, cargo, bun, node)"

# Bring the whole local stack up (the one command a fresh clone needs)
bootstrap: check-tools
    @echo "==> Starting ClickHouse + Postgres and waiting on their health checks"
    {{compose}} up -d --wait --wait-timeout 180
    @echo "==> Installing web dependencies ({{web_dir}})"
    cd {{web_dir}} && bun install --frozen-lockfile
    @just migrate
    @echo ""
    @just status

# Show stack status and the endpoints it exposes
status:
    @{{compose}} ps
    @echo ""
    @echo "  ClickHouse HTTP   http://localhost:${CLICKHOUSE_HTTP_PORT:-8123}   (user ${CLICKHOUSE_USER:-bayoudb}, db ${CLICKHOUSE_DB:-bayoudb})"
    @echo "  ClickHouse native localhost:${CLICKHOUSE_NATIVE_PORT:-9000}"
    @echo "  Postgres          postgres://${POSTGRES_USER:-bayoudb}@localhost:${POSTGRES_PORT:-5432}/${POSTGRES_DB:-bayoudb}"
    @echo ""
    @echo "  Next steps: 'just dev-web' (http://localhost:3000), 'just test'"

# ---------------------------------------------------------------------------
# Stack lifecycle
# ---------------------------------------------------------------------------

# Start the stack and wait for both services to report healthy
up:
    {{compose}} up -d --wait --wait-timeout 180

# Stop the stack (database files under docker/data are kept)
down:
    {{compose}} down

# Stop the stack and DELETE all local database files
reset:
    {{compose}} down
    rm -rf docker/data/postgres docker/data/clickhouse
    @echo "==> Local database state removed. 'just up' starts from empty."

# Tail stack logs
logs:
    {{compose}} logs -f

# Start opt-in OTel backend + dogfood adapter (requires dedicated key)
observability-up:
    {{otel_compose}} up -d --wait

# Stop the opt-in OTel backend + dogfood adapter
observability-down:
    {{otel_compose}} down

# ---------------------------------------------------------------------------
# Development
# ---------------------------------------------------------------------------

# Install web dependencies
install:
    cd {{web_dir}} && bun install --frozen-lockfile

# Apply Postgres and ClickHouse migrations to the development databases
migrate:
    #!/usr/bin/env bash
    set -euo pipefail
    {{dev_env}}
    (cd {{web_dir}} && bun run db:migrate)
    ch_user=${CLICKHOUSE_USER:-bayoudb}; ch_pass=${CLICKHOUSE_PASSWORD:-bayoudb_dev_password}
    ch_db=${CLICKHOUSE_DB:-bayoudb}; ch_port=${CLICKHOUSE_HTTP_PORT:-8123}
    for f in migrations/clickhouse/[0-9]*.sql; do
        if [ "$(basename "$f")" = "0008_materialize_correlated_label_index.sql" ] && [ "${BAYOU_MATERIALIZE_LABEL_INDEX:-0}" != "1" ]; then
            echo "skipping one-time $f (set BAYOU_MATERIALIZE_LABEL_INDEX=1 once per existing database)"; continue
        fi
        curl -sS --fail-with-body -u "$ch_user:$ch_pass" \
            "http://127.0.0.1:$ch_port/?database=$ch_db" --data-binary "@$f" >/dev/null
    done

# Run the Next.js control plane in dev mode (http://localhost:3000)
dev-web:
    #!/usr/bin/env bash
    set -euo pipefail
    {{dev_env}}
    cd {{web_dir}} && bun run dev

# Run the Rust ingest engine
dev-engine:
    #!/usr/bin/env bash
    set -euo pipefail
    {{dev_env}}
    cargo run -p bayou-engine

# ---------------------------------------------------------------------------
# Checks — these mirror CI exactly
# ---------------------------------------------------------------------------

# Format Rust code
fmt:
    cargo fmt --all

# Check Rust formatting (CI check)
fmt-check:
    cargo fmt --all -- --check

# Lint Rust with warnings denied (CI check)
clippy:
    cargo clippy --workspace --all-targets --locked -- -D warnings

# Typecheck the web app (CI check)
typecheck:
    cd {{web_dir}} && bun run typecheck

# Lint the web app (CI check)
lint:
    cd {{web_dir}} && bun run lint

# Build the Next.js control plane (CI check)
build-web:
    cd {{web_dir}} && bun run build

# Run unit tests (Rust + web). Does not need the stack.
test:
    cargo test --workspace --locked
    cd {{web_dir}} && bun run test

# Run integration tests against the running stack. See docs/testing.md.
test-integration:
    cargo test --workspace --locked -- --include-ignored
    cd {{web_dir}} && bun run test:integration

# Run deterministic CI benchmark regression gates
benchmark-gates:
    BAYOU_BENCH_RESULT="{{justfile_directory()}}/target/benchmark-results/ci-gates.json" \
        cargo bench --locked -p bayou-bench --bench ci_gate

# Measure live POST-to-ack latency/throughput (not a CI gate; requires just up)
benchmark-ingest-ack:
    BAYOU_RUN_INGEST_ACK_BENCH=1 \
    BAYOU_ACK_RESULT="{{justfile_directory()}}/target/benchmark-results/ingest-ack-local.json" \
        cargo bench --locked -p bayou-bench --bench ingest_ack

# build-web is last: it is the slowest, and typecheck/lint fail faster on the
# same code. It is also the only check that exercises next.config.ts as it is
# actually loaded — `tsc --noEmit` accepts things a real build rejects.

# Run every check CI runs, except integration tests
ci: fmt-check clippy test typecheck lint build-web

# ---------------------------------------------------------------------------
# Test housekeeping — see docs/testing.md § Cleaning up
# ---------------------------------------------------------------------------

# Drop leaked bayou_test_* databases from the running stack
test-clean:
    #!/usr/bin/env bash
    set -euo pipefail
    ch_user=${CLICKHOUSE_USER:-bayoudb}; ch_pass=${CLICKHOUSE_PASSWORD:-bayoudb_dev_password}
    pg_user=${POSTGRES_USER:-bayoudb}
    echo "==> ClickHouse"
    ch_dbs=$({{compose}} exec -T clickhouse clickhouse-client \
            --user "$ch_user" --password "$ch_pass" \
            --query "SELECT name FROM system.databases WHERE startsWith(name, 'bayou_test_')")
    for db in $ch_dbs; do
        echo "    DROP DATABASE $db"
        {{compose}} exec -T clickhouse clickhouse-client \
            --user "$ch_user" --password "$ch_pass" \
            --query "DROP DATABASE IF EXISTS \`$db\`"
    done
    echo "==> Postgres"
    pg_dbs=$({{compose}} exec -T postgres psql -U "$pg_user" -d postgres -tAc \
            "SELECT datname FROM pg_database WHERE datname LIKE 'bayou_test_%'")
    for db in $pg_dbs; do
        echo "    DROP DATABASE $db"
        {{compose}} exec -T postgres psql -U "$pg_user" -d postgres -c \
            "DROP DATABASE IF EXISTS \"$db\" WITH (FORCE)"
    done
    echo "==> Done."
