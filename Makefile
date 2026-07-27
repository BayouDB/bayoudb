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

WEB_DIR       := apps/web

# Credentials used by the housekeeping targets below. Defaults match
# docker/compose.yaml and .env.example.
CLICKHOUSE_USER     ?= bayoudb
CLICKHOUSE_PASSWORD ?= bayoudb_dev_password
CLICKHOUSE_DB       ?= bayoudb
POSTGRES_USER       ?= bayoudb
POSTGRES_DB         ?= bayoudb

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
	if [ "$$missing" -ne 0 ]; then \
		echo ""; \
		echo "Install the tools listed above, then re-run 'make bootstrap'."; \
		exit 1; \
	fi; \
	echo "==> Toolchains OK (docker, cargo, bun)"

.PHONY: bootstrap
bootstrap: check-tools ## Bring the whole local stack up (the one command a fresh clone needs)
	@echo "==> Starting ClickHouse + Postgres and waiting on their health checks"
	$(COMPOSE) up -d --wait --wait-timeout 180
	@echo "==> Installing web dependencies ($(WEB_DIR))"
	cd $(WEB_DIR) && bun install --frozen-lockfile
	@echo ""
	@$(MAKE) --no-print-directory status

.PHONY: status
status: ## Show stack status and the endpoints it exposes
	@$(COMPOSE) ps
	@echo ""
	@echo "  ClickHouse HTTP   http://localhost:$${CLICKHOUSE_HTTP_PORT:-8123}   (user $(CLICKHOUSE_USER), db $(CLICKHOUSE_DB))"
	@echo "  ClickHouse native localhost:$${CLICKHOUSE_NATIVE_PORT:-9000}"
	@echo "  Postgres          postgres://$(POSTGRES_USER)@localhost:$${POSTGRES_PORT:-5432}/$(POSTGRES_DB)"
	@echo ""
	@echo "  Next steps: 'make dev-web' (http://localhost:3000), 'make test'"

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

# ---------------------------------------------------------------------------
# Development
# ---------------------------------------------------------------------------

.PHONY: install
install: ## Install web dependencies
	cd $(WEB_DIR) && bun install --frozen-lockfile

.PHONY: dev-web
dev-web: ## Run the Next.js control plane in dev mode (http://localhost:3000)
	cd $(WEB_DIR) && bun run dev

.PHONY: dev-engine
dev-engine: ## Run the Rust ingest engine
	cargo run -p bayou-engine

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
	cargo clippy --workspace --all-targets -- -D warnings

.PHONY: typecheck
typecheck: ## Typecheck the web app (CI check)
	cd $(WEB_DIR) && bun run typecheck

.PHONY: lint
lint: ## Lint the web app (CI check)
	cd $(WEB_DIR) && bun run lint

.PHONY: test
test: ## Run unit tests (Rust + web). Does not need the stack.
	cargo test --workspace
	cd $(WEB_DIR) && bun run test

.PHONY: test-integration
test-integration: ## Run integration tests against the running stack. See docs/testing.md.
	cargo test --workspace -- --include-ignored

.PHONY: ci
ci: fmt-check clippy test typecheck lint ## Run every check CI runs, except integration tests

# ---------------------------------------------------------------------------
# Test housekeeping — see docs/testing.md § Cleaning up
# ---------------------------------------------------------------------------

.PHONY: test-clean
test-clean: ## Drop leaked bayou_test_* databases from the running stack
	@set -e; \
	echo "==> ClickHouse"; \
	for db in $$($(COMPOSE) exec -T clickhouse clickhouse-client \
			--user $(CLICKHOUSE_USER) --password $(CLICKHOUSE_PASSWORD) \
			--query "SELECT name FROM system.databases WHERE startsWith(name, 'bayou_test_')"); do \
		echo "    DROP DATABASE $$db"; \
		$(COMPOSE) exec -T clickhouse clickhouse-client \
			--user $(CLICKHOUSE_USER) --password $(CLICKHOUSE_PASSWORD) \
			--query "DROP DATABASE IF EXISTS \`$$db\`"; \
	done; \
	echo "==> Postgres"; \
	for db in $$($(COMPOSE) exec -T postgres psql -U $(POSTGRES_USER) -d postgres -tAc \
			"SELECT datname FROM pg_database WHERE datname LIKE 'bayou_test_%'"); do \
		echo "    DROP DATABASE $$db"; \
		$(COMPOSE) exec -T postgres psql -U $(POSTGRES_USER) -d postgres -c \
			"DROP DATABASE IF EXISTS \"$$db\" WITH (FORCE)"; \
	done; \
	echo "==> Done."
