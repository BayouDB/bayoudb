# BayouDB — developer entry points.
#
# One bootstrap command for a fresh clone:
#
#     make bootstrap
#
# Everything else here is a convenience wrapper around commands you could run
# by hand. Nothing in this file is required by the build.

SHELL := /bin/bash

COMPOSE_FILE  := docker/compose.yaml
# docker compose resolves `.env` relative to the compose file's directory
# (docker/), so a repo-root .env is only picked up if we pass it explicitly.
ENV_FILE_ARG  := $(if $(wildcard .env),--env-file .env,)
COMPOSE       := docker compose $(ENV_FILE_ARG) -f $(COMPOSE_FILE)
OTEL_COMPOSE  := docker compose $(ENV_FILE_ARG) -f docker/compose.observability.yaml

WEB_DIR       := apps/web

# Targets that talk to the databases themselves (status, test-clean) need the
# same credentials and ports Compose resolved. Source the repo-root .env so a
# user who followed the README and changed a port or password gets correct
# output instead of a wrong endpoint or an auth failure. Note the precedence
# differs slightly from Compose's: here .env wins over an inherited shell
# variable. Per-value defaults below match docker/compose.yaml and .env.example.
LOAD_ENV := $(if $(wildcard .env),set -a; . ./.env; set +a;,)
DEV_ENV := $(LOAD_ENV) \
	: "$${DATABASE_URL:=postgres://bayoudb:bayoudb_dev_password@127.0.0.1:5432/bayoudb}"; \
	: "$${BAYOU_ENGINE_SYNC_TOKEN:=bayoudb-local-development-sync-token}"; \
	: "$${BAYOU_CONTROL_PLANE_URL:=http://127.0.0.1:3000}"; \
	export DATABASE_URL BAYOU_ENGINE_SYNC_TOKEN BAYOU_CONTROL_PLANE_URL;

.DEFAULT_GOAL := help

# ---------------------------------------------------------------------------
# Help
# ---------------------------------------------------------------------------

.PHONY: help
help: ## Show this help
	@echo "BayouDB — make targets"
	@echo ""
	@grep -hE '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) \
		| sort \
		| awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-18s\033[0m %s\n", $$1, $$2}'
	@echo ""
	@echo "Start here: make bootstrap"

# ---------------------------------------------------------------------------
# Bootstrap
# ---------------------------------------------------------------------------

.PHONY: check-tools
check-tools: ## Verify required toolchains are installed (installs nothing)
	@set -e; \
	missing=0; \
	if ! command -v docker >/dev/null 2>&1; then \
		echo "  MISSING  docker        https://docs.docker.com/get-docker/"; missing=1; \
	elif ! docker compose version >/dev/null 2>&1; then \
		echo "  MISSING  docker compose (v2 plugin)  https://docs.docker.com/compose/install/"; missing=1; \
	elif ! docker info >/dev/null 2>&1; then \
		echo "  ERROR    docker is installed but the daemon is not reachable — start Docker Desktop / dockerd"; missing=1; \
	fi; \
	if ! command -v cargo >/dev/null 2>&1; then \
		echo "  MISSING  cargo/rustc   https://rustup.rs  (rust-toolchain.toml pins the version; rustup fetches it)"; missing=1; \
	fi; \
	if ! command -v bun >/dev/null 2>&1; then \
		echo "  MISSING  bun           https://bun.sh  (need $$(cat .bun-version); add ~/.bun/bin to PATH)"; missing=1; \
	else \
		want=$$(cat .bun-version); have=$$(bun --version); \
		if [ "$$want" != "$$have" ]; then \
			echo "  WARN     bun $$have installed, .bun-version pins $$want — run: bun upgrade --to $$want"; \
		fi; \
	fi; \
	if ! command -v node >/dev/null 2>&1; then \
		echo "  MISSING  node          https://nodejs.org  (need v$$(cat .nvmrc); nvm/fnm/asdf read .nvmrc)"; \
		echo ""; \
		echo "           Why this is a hard failure and not a warning: Next.js must build and"; \
		echo "           serve on the NODE runtime. When node is absent, Bun silently shims"; \
		echo "           'node' to itself for package.json scripts, so 'bun run build' still"; \
		echo "           exits 0 — while running 'next build' under the Bun runtime. Nothing"; \
		echo "           anywhere reports that this happened. Checking here is the only place"; \
		echo "           the substitution is visible."; \
		echo ""; \
		missing=1; \
	else \
		want=$$(cat .nvmrc); have=$$(node --version); \
		case "$$have" in \
			v$$want.*) ;; \
			*) echo "  WARN     node $$have installed, .nvmrc pins v$$want" ;; \
		esac; \
	fi; \
	if [ "$$missing" -ne 0 ]; then \
		echo ""; \
		echo "Install the tools listed above, then re-run 'make bootstrap'."; \
		exit 1; \
	fi; \
	echo "==> Toolchains OK (docker, cargo, bun, node)"

.PHONY: bootstrap
bootstrap: check-tools ## Bring the whole local stack up (the one command a fresh clone needs)
	@echo "==> Starting ClickHouse + Postgres and waiting on their health checks"
	$(COMPOSE) up -d --wait --wait-timeout 180
	@echo "==> Installing web dependencies ($(WEB_DIR))"
	cd $(WEB_DIR) && bun install --frozen-lockfile
	@$(MAKE) --no-print-directory migrate
	@echo ""
	@$(MAKE) --no-print-directory status

.PHONY: status
status: ## Show stack status and the endpoints it exposes
	@$(COMPOSE) ps
	@set -e; \
	$(LOAD_ENV) \
	echo ""; \
	echo "  ClickHouse HTTP   http://localhost:$${CLICKHOUSE_HTTP_PORT:-8123}   (user $${CLICKHOUSE_USER:-bayoudb}, db $${CLICKHOUSE_DB:-bayoudb})"; \
	echo "  ClickHouse native localhost:$${CLICKHOUSE_NATIVE_PORT:-9000}"; \
	echo "  Postgres          postgres://$${POSTGRES_USER:-bayoudb}@localhost:$${POSTGRES_PORT:-5432}/$${POSTGRES_DB:-bayoudb}"; \
	echo ""; \
	echo "  Next steps: 'make dev-web' (http://localhost:3000), 'make test'"

# ---------------------------------------------------------------------------
# Stack lifecycle
# ---------------------------------------------------------------------------

.PHONY: up
up: ## Start the stack and wait for both services to report healthy
	$(COMPOSE) up -d --wait --wait-timeout 180

.PHONY: down
down: ## Stop the stack (database files under docker/data are kept)
	$(COMPOSE) down

.PHONY: reset
reset: ## Stop the stack and DELETE all local database files
	$(COMPOSE) down
	rm -rf docker/data/postgres docker/data/clickhouse
	@echo "==> Local database state removed. 'make up' starts from empty."

.PHONY: logs
logs: ## Tail stack logs
	$(COMPOSE) logs -f

.PHONY: observability-up
observability-up: ## Start opt-in OTel backend + dogfood adapter (requires dedicated key)
	$(OTEL_COMPOSE) up -d --wait

.PHONY: observability-down
observability-down: ## Stop the opt-in OTel backend + dogfood adapter
	$(OTEL_COMPOSE) down

# ---------------------------------------------------------------------------
# Development
# ---------------------------------------------------------------------------

.PHONY: install
install: ## Install web dependencies
	cd $(WEB_DIR) && bun install --frozen-lockfile

.PHONY: migrate
migrate: ## Apply Postgres and ClickHouse migrations to the development databases
	@set -e; $(DEV_ENV) cd $(WEB_DIR) && bun run db:migrate
	@set -e; $(LOAD_ENV) \
	ch_user=$${CLICKHOUSE_USER:-bayoudb}; ch_pass=$${CLICKHOUSE_PASSWORD:-bayoudb_dev_password}; \
	ch_db=$${CLICKHOUSE_DB:-bayoudb}; ch_port=$${CLICKHOUSE_HTTP_PORT:-8123}; \
	for f in migrations/clickhouse/[0-9]*.sql; do \
		if [ "$$(basename "$$f")" = "0008_materialize_correlated_label_index.sql" ] && [ "$${BAYOU_MATERIALIZE_LABEL_INDEX:-0}" != "1" ]; then \
			echo "skipping one-time $$f (set BAYOU_MATERIALIZE_LABEL_INDEX=1 once per existing database)"; continue; \
		fi; \
		curl -sS --fail-with-body -u "$$ch_user:$$ch_pass" \
			"http://127.0.0.1:$$ch_port/?database=$$ch_db" --data-binary "@$$f" >/dev/null; \
	done

.PHONY: dev-web
dev-web: ## Run the Next.js control plane in dev mode (http://localhost:3000)
	@$(DEV_ENV) cd $(WEB_DIR) && bun run dev

.PHONY: dev-engine
dev-engine: ## Run the Rust ingest engine
	@$(DEV_ENV) cargo run -p bayou-engine

# ---------------------------------------------------------------------------
# Checks — these mirror CI exactly
# ---------------------------------------------------------------------------

.PHONY: fmt
fmt: ## Format Rust code
	cargo fmt --all

.PHONY: fmt-check
fmt-check: ## Check Rust formatting (CI check)
	cargo fmt --all -- --check

.PHONY: clippy
clippy: ## Lint Rust with warnings denied (CI check)
	cargo clippy --workspace --all-targets --locked -- -D warnings

.PHONY: typecheck
typecheck: ## Typecheck the web app (CI check)
	cd $(WEB_DIR) && bun run typecheck

.PHONY: lint
lint: ## Lint the web app (CI check)
	cd $(WEB_DIR) && bun run lint

.PHONY: build-web
build-web: ## Build the Next.js control plane (CI check)
	cd $(WEB_DIR) && bun run build

.PHONY: test
test: ## Run unit tests (Rust + web). Does not need the stack.
	cargo test --workspace --locked
	cd $(WEB_DIR) && bun run test

.PHONY: test-integration
test-integration: ## Run integration tests against the running stack. See docs/testing.md.
	cargo test --workspace --locked -- --include-ignored
	cd $(WEB_DIR) && bun run test:integration

.PHONY: benchmark-gates
benchmark-gates: ## Run deterministic CI benchmark regression gates
	BAYOU_BENCH_RESULT="$(CURDIR)/target/benchmark-results/ci-gates.json" \
		cargo bench --locked -p bayou-bench --bench ci_gate

.PHONY: benchmark-ingest-ack
benchmark-ingest-ack: ## Measure live POST-to-ack latency/throughput (not a CI gate; requires make up)
	BAYOU_RUN_INGEST_ACK_BENCH=1 \
	BAYOU_ACK_RESULT="$(CURDIR)/target/benchmark-results/ingest-ack-local.json" \
		cargo bench --locked -p bayou-bench --bench ingest_ack

# build-web is last: it is the slowest, and typecheck/lint fail faster on the
# same code. It is also the only check that exercises next.config.ts as it is
# actually loaded — `tsc --noEmit` accepts things a real build rejects.
.PHONY: ci
ci: fmt-check clippy test typecheck lint build-web ## Run every check CI runs, except integration tests

# ---------------------------------------------------------------------------
# Test housekeeping — see docs/testing.md § Cleaning up
# ---------------------------------------------------------------------------

.PHONY: test-clean
test-clean: ## Drop leaked bayou_test_* databases from the running stack
	@set -e; \
	$(LOAD_ENV) \
	ch_user=$${CLICKHOUSE_USER:-bayoudb}; ch_pass=$${CLICKHOUSE_PASSWORD:-bayoudb_dev_password}; \
	pg_user=$${POSTGRES_USER:-bayoudb}; \
	echo "==> ClickHouse"; \
	ch_dbs=$$($(COMPOSE) exec -T clickhouse clickhouse-client \
			--user "$$ch_user" --password "$$ch_pass" \
			--query "SELECT name FROM system.databases WHERE startsWith(name, 'bayou_test_')"); \
	for db in $$ch_dbs; do \
		echo "    DROP DATABASE $$db"; \
		$(COMPOSE) exec -T clickhouse clickhouse-client \
			--user "$$ch_user" --password "$$ch_pass" \
			--query "DROP DATABASE IF EXISTS \`$$db\`"; \
	done; \
	echo "==> Postgres"; \
	pg_dbs=$$($(COMPOSE) exec -T postgres psql -U "$$pg_user" -d postgres -tAc \
			"SELECT datname FROM pg_database WHERE datname LIKE 'bayou_test_%'"); \
	for db in $$pg_dbs; do \
		echo "    DROP DATABASE $$db"; \
		$(COMPOSE) exec -T postgres psql -U "$$pg_user" -d postgres -c \
			"DROP DATABASE IF EXISTS \"$$db\" WITH (FORCE)"; \
	done; \
	echo "==> Done."
