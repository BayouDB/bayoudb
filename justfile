# BayouDB — developer entry points.
#
# One command for a fresh clone — the whole stack, with data flowing:
#
#     just demo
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
docker       := if os() == "linux" { "sudo docker" } else { "docker" }
compose      := docker + " compose " + env_file_arg + " -f docker/compose.yaml"
demo_compose := compose + " -f docker/compose.demo.yaml"
otel_compose := docker + " compose " + env_file_arg + " -f docker/compose.observability.yaml"

web_dir := "apps/web"

dev_env := '''
if [ -z "${BAYOU_STORAGE_ENCRYPTION_KEY:-}" ] || [[ "$BAYOU_STORAGE_ENCRYPTION_KEY" == replace-with-* ]]; then
    mkdir -p .local
    if [ ! -f .local/storage-encryption-key ]; then
        storage_key_candidate="$(mktemp .local/storage-encryption-key.XXXXXX)"
        node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64"))' > "$storage_key_candidate"
        # Publish the complete key atomically; concurrent recipes keep the winner.
        ln "$storage_key_candidate" .local/storage-encryption-key 2>/dev/null || test -f .local/storage-encryption-key
        rm "$storage_key_candidate"
    fi
    BAYOU_STORAGE_ENCRYPTION_KEY="$(cat .local/storage-encryption-key)"
fi
export BAYOU_STORAGE_ENCRYPTION_KEY
: "${DATABASE_URL:=postgres://bayoudb:bayoudb_dev_password@127.0.0.1:5432/bayoudb}"
: "${BAYOU_ENGINE_SYNC_TOKEN:=bayoudb-local-development-sync-token}"
: "${BAYOU_VALIDATION_INGEST_TOKEN:=bayoudb-local-development-validation-ingest-token}"
: "${BAYOU_VALIDATION_INGEST_URL:=http://127.0.0.1:8080/ingest/validation}"
: "${BAYOU_CONTROL_PLANE_URL:=http://127.0.0.1:3100}"
: "${BAYOU_PUBLIC_URL:=http://127.0.0.1:3100}"
: "${BAYOU_AUTH_SECRET:=bayoudb-local-auth-secret-at-least-32-bytes}"
: "${BAYOU_ADMIN_USERNAME:=admin}"
: "${BAYOU_ADMIN_PASSWORD:=admin}"
: "${BAYOU_SESSION_SECONDS:=28800}"
export DATABASE_URL BAYOU_ENGINE_SYNC_TOKEN BAYOU_VALIDATION_INGEST_TOKEN BAYOU_VALIDATION_INGEST_URL
export BAYOU_CONTROL_PLANE_URL BAYOU_PUBLIC_URL BAYOU_AUTH_SECRET BAYOU_ADMIN_USERNAME BAYOU_ADMIN_PASSWORD BAYOU_SESSION_SECONDS
control_port="$(node -e 'process.stdout.write(new URL(process.env.BAYOU_CONTROL_PLANE_URL).port || "3100")')"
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
    @echo "Start here: just demo    (whole stack + sample data + Grafana)"
    @echo "            just bootstrap  (databases and dependencies only)"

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
    elif ! {{docker}} compose version >/dev/null 2>&1; then
        echo "  MISSING  docker compose (v2 plugin)  https://docs.docker.com/compose/install/"; missing=1
    elif ! {{docker}} info >/dev/null 2>&1; then
        echo "  ERROR    docker is installed but the daemon is not reachable — start Docker Desktop / dockerd"; missing=1
    fi
    if ! command -v cargo >/dev/null 2>&1; then
        echo "  MISSING  cargo/rustc   https://rustup.rs  (rust-toolchain.toml pins the version; rustup fetches it)"; missing=1
    fi
    want_go=$(cat apps/grafana-datasource/.go-version)
    if ! command -v go >/dev/null 2>&1; then
        echo "  MISSING  go            https://go.dev/dl/  (need $want_go for the Grafana backend)"
        echo "           With mise: mise use --global --pin go@$want_go"
        missing=1
    elif ! have_go=$(go env GOVERSION); then
        echo "  ERROR    go is installed but cannot run — install Go $want_go for the Grafana backend"
        missing=1
    else
        if [ "go$want_go" != "$have_go" ]; then
            echo "  WARN     $have_go installed, apps/grafana-datasource/.go-version pins $want_go"
        fi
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
    echo "==> Toolchains OK (docker, cargo, go, bun, node)"

# Bring up the databases and dependencies (no application processes)
bootstrap: check-tools
    @echo "==> Starting ClickHouse + Postgres and waiting on their health checks"
    {{compose}} up -d --wait --wait-timeout 180
    @echo "==> Installing web dependencies ({{web_dir}})"
    cd {{web_dir}} && bun install --frozen-lockfile
    @just migrate
    @just auth-bootstrap
    @just storage-bootstrap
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
    @echo "  Next steps: 'just demo' (everything, with sample data), 'just dev-web', 'just test'"

# ---------------------------------------------------------------------------
# Demo — one command to see the whole product working
# ---------------------------------------------------------------------------

# Run everything (databases, control plane, engine, Grafana) with sample traffic.
# Pass --https for LAN TLS, --local for loopback URLs, --saas for tenants, or --release for optimized builds.
# Pass --no-events to skip historical seeding and automated live traffic.
# Pass --engine-port PORT to change the ingest port or --no-sampling to disable sampling for this run.
[positional-arguments]
demo *args: check-tools
    #!/usr/bin/env bash
    set -euo pipefail
    cd "{{justfile_directory()}}"
    engine_cargo_args=()
    engine_build="debug"
    web_command="dev"
    demo_saas=false
    demo_local=false
    demo_https=false
    demo_events=true
    demo_no_sampling=false
    engine_port_override=""
    seed_args=()
    while (( $# )); do
      option="$1"
      shift
      case "$option" in
        --engine-port|--engine-port=*)
            if [[ "$option" = --engine-port ]]; then
                engine_port_override="${1:-}"
                if (( $# )); then shift; fi
            else
                engine_port_override="${option#*=}"
            fi
            if ! [[ "$engine_port_override" =~ ^[1-9][0-9]{0,4}$ ]] || (( engine_port_override > 65535 )); then
                echo "--engine-port requires a port number from 1 to 65535" >&2
                exit 2
            fi
            ;;
        --release)
            engine_cargo_args+=(--release)
            engine_build="release"
            web_command="start"
            ;;
        --saas)
            demo_saas=true
            ;;
        --local)
            demo_local=true
            ;;
        --https)
            demo_https=true
            ;;
        --no-events)
            demo_events=false
            seed_args=(--no-events)
            ;;
        --no-sampling)
            demo_no_sampling=true
            ;;
        *)
            echo "usage: just demo [--engine-port PORT] [--https] [--local] [--saas] [--release] [--no-events] [--no-sampling]" >&2
            exit 2
            ;;
      esac
    done
    if $demo_https; then
        for tool in mkcert caddy; do
            command -v "$tool" >/dev/null || { echo "HTTPS demo requires $tool; see docs/demo.md" >&2; exit 1; }
        done
    fi

    # .env is written before anything reads it, and sourced here rather than
    # relying on just's dotenv-load: that runs at parse time, which is before
    # this recipe could have created the file on a fresh clone. Persistent
    # deployment URLs stay untouched; this process splits bind, host-local,
    # browser, and container perspectives explicitly.
    node scripts/demo.mjs env
    set -a; source .env; set +a
    if $demo_no_sampling; then
        export BAYOU_SAMPLING_ENABLED=false
        echo "==> Engine event sampling disabled for this run"
    fi
    configured_control_url="${BAYOU_CONTROL_PLANE_URL:-http://127.0.0.1:3100}"
    control_port="$(node -e 'process.stdout.write(new URL(process.argv[1]).port || "3100")' "$configured_control_url")"
    engine_port="$engine_port_override"
    if [[ -z "$engine_port" ]]; then
        configured_engine_addr="${BAYOU_ENGINE_ADDR:-127.0.0.1:8080}"
        engine_port="$(node -e 'process.stdout.write(new URL(`http://${process.argv[1]}`).port || "8080")' "$configured_engine_addr")"
    fi
    grafana_port="${GRAFANA_PORT:-3001}"
    for port in "$control_port" "$grafana_port" "${POSTGRES_PORT:-5432}" "${CLICKHOUSE_HTTP_PORT:-8123}" "${CLICKHOUSE_NATIVE_PORT:-9000}"; do
        if [[ "$engine_port" = "$port" ]]; then
            echo "Engine port ${engine_port} conflicts with another demo service. Choose a different --engine-port." >&2
            exit 2
        fi
    done
    check_engine_port() {
        if (exec 3<>"/dev/tcp/127.0.0.1/${engine_port}") 2>/dev/null; then
            echo "Engine port ${engine_port} is already in use. Choose a free port with 'just demo --engine-port PORT'." >&2
            exit 1
        fi
    }
    check_engine_port
    if $demo_local; then
        demo_host="127.0.0.1"
    else
        demo_host="$(node scripts/demo.mjs host)"
    fi

    export BAYOU_DEMO_MODE=1
    export BAYOU_DEMO_HOST="$demo_host"
    export BAYOU_CONTROL_PLANE_URL="http://127.0.0.1:${control_port}"
    export BAYOU_PUBLIC_URL="http://${demo_host}:${control_port}"
    if $demo_https; then
        https_port="${BAYOU_DEMO_HTTPS_PORT:-3443}"
        if ! [[ "$https_port" =~ ^[1-9][0-9]{0,4}$ ]] || (( https_port > 65535 )) || [[ "$https_port" = "$control_port" || "$https_port" = "$engine_port" || "$https_port" = "$grafana_port" ]]; then
            echo "BAYOU_DEMO_HTTPS_PORT must be a free port from 1 to 65535 distinct from the control-plane, engine, and Grafana ports" >&2
            exit 1
        fi
        if (exec 3<>"/dev/tcp/127.0.0.1/${https_port}") 2>/dev/null; then
            echo "HTTPS port ${https_port} is already in use. Stop that listener or change BAYOU_DEMO_HTTPS_PORT." >&2
            exit 1
        fi
        export BAYOU_PUBLIC_URL="https://${demo_host}:${https_port}"
        mkdir -p .demo/tls
        chmod 700 .demo/tls
        export BAYOU_DEMO_TLS_CERT="$PWD/.demo/tls/cert.pem"
        export BAYOU_DEMO_TLS_KEY="$PWD/.demo/tls/key.pem"
        mkcert -cert-file "$BAYOU_DEMO_TLS_CERT" -key-file "$BAYOU_DEMO_TLS_KEY" "$demo_host" localhost 127.0.0.1 ::1
        chmod 600 "$BAYOU_DEMO_TLS_KEY"
        cp "$(mkcert -CAROOT)/rootCA.pem" .demo/tls/rootCA.pem
        # Node fetches the canonical HTTPS JWKS. Extend trust without disabling
        # verification or dropping an operator's existing extra CA bundle.
        cat .demo/tls/rootCA.pem > .demo/tls/node-ca.pem
        if [[ -n "${NODE_EXTRA_CA_CERTS:-}" && "$NODE_EXTRA_CA_CERTS" != "$PWD/.demo/tls/node-ca.pem" ]]; then
            cat "$NODE_EXTRA_CA_CERTS" >> .demo/tls/node-ca.pem
        fi
        export NODE_EXTRA_CA_CERTS="$PWD/.demo/tls/node-ca.pem"
        caddy validate --config scripts/demo.Caddyfile --adapter caddyfile
    fi
    export BAYOU_ENGINE_ADDR="0.0.0.0:${engine_port}"
    export BAYOU_ENGINE_GRPC_ADDR="127.0.0.1:0"
    export BAYOU_QUERY_GRPC_ADDR="127.0.0.1:0"
    local_engine_origin="http://127.0.0.1:${engine_port}"
    export BAYOU_VALIDATION_INGEST_URL="${local_engine_origin}/ingest/validation"
    export BAYOU_PUBLIC_INGEST_URL="http://${demo_host}:${engine_port}/ingest"
    export BAYOU_GRAFANA_URL="http://${demo_host}:${grafana_port}"
    export BAYOU_GRAFANA_API_URL="http://host.docker.internal:${control_port}"
    export BAYOU_GRAFANA_DATASOURCE_UID=bayoudb-demo
    export BAYOU_GRAFANA_ORG_ID=1
    export BAYOU_GRAFANA_DASHBOARD_UID=bayoudb-demo-dashboard

    mkdir -p .demo/logs
    pids=()
    # Each job is a subshell whose real work (Next.js under Node, cargo's child
    # binary) is a grandchild, so killing the recorded pid alone would leave the
    # ports held. Walk the tree instead.
    kill_tree() {
        local pid=$1 child
        for child in $(pgrep -P "$pid" 2>/dev/null); do kill_tree "$child"; done
        kill "$pid" 2>/dev/null || true
    }
    cleanup() {
        if [ ${#pids[@]} -eq 0 ]; then return 0; fi
        echo ""
        echo "==> Stopping the control plane, engine, and traffic generator"
        if [[ -n "${query_pid:-}" && -f .demo/query-session ]] && grep -q "^$query_pid " .demo/query-session; then
            rm -f .demo/query-session
        fi
        for pid in "${pids[@]:-}"; do [ -n "$pid" ] && kill_tree "$pid"; done
        wait 2>/dev/null || true
        echo "    Containers are still running. 'just demo-down' stops them."
    }
    # Ctrl-C is how this recipe is meant to end, so it exits 0 rather than
    # reporting 130 as a failed recipe. Cleanup runs either way.
    trap cleanup EXIT
    trap 'exit 0' INT TERM

    if $demo_https; then
        caddy run --config scripts/demo.Caddyfile --adapter caddyfile >.demo/logs/https.log 2>&1 &
        https_pid=$!
        pids+=("$https_pid")
        # Check TLS and the bind before doing expensive builds. A 502 is
        # expected while the HTTP control plane has not started yet.
        https_ready=false
        for attempt in {1..50}; do
            kill -0 "$https_pid" 2>/dev/null || { echo "HTTPS proxy exited; see .demo/logs/https.log" >&2; exit 1; }
            if curl -s --connect-timeout 1 --max-time 2 --cacert .demo/tls/rootCA.pem "$BAYOU_PUBLIC_URL/login" -o /dev/null; then
                https_ready=true
                break
            fi
            sleep 0.1
        done
        $https_ready || { echo "HTTPS proxy did not start; see .demo/logs/https.log" >&2; exit 1; }
    fi

    echo "==> Starting ClickHouse + Postgres"
    {{compose}} up -d --wait --wait-timeout 180 postgres clickhouse

    echo "==> Installing dependencies"
    (cd {{web_dir}} && bun install --frozen-lockfile)
    (cd apps/grafana-datasource && bun install --frozen-lockfile)
    if $demo_events; then just build-demo-sdk; fi
    just migrate
    just auth-bootstrap
    just storage-bootstrap

    # The plugin artifact is origin-agnostic; Compose provisions the control
    # plane origin into this demo's editable datasource.
    echo "==> Building the Grafana datasource plugin"
    (cd apps/grafana-datasource && bun run build >/dev/null)

    # Fail fast if the control-plane port is already bound. Without this, Next.js
    # exits with EADDRINUSE and the demo appears to hang in its readiness loop.
    if command -v lsof >/dev/null 2>&1; then
        control_plane_pids="$(lsof -nP -iTCP:"${control_port}" -sTCP:LISTEN -t 2>/dev/null | tr '\n' ' ' | tr -s ' ' || true)"
    else
        control_plane_pids=""
    fi
    if [ -z "$control_plane_pids" ] && (exec 3<>"/dev/tcp/127.0.0.1/${control_port}") 2>/dev/null; then
        exec 3>&-
        control_plane_pids="(unknown pid)"
    fi
    if [ -n "$control_plane_pids" ]; then
        echo "==> Control plane port ${control_port} is already in use."
        if [ "$control_plane_pids" != "(unknown pid)" ]; then
            for pid in $control_plane_pids; do
                ps -p "$pid" -o pid=,ppid=,stat=,etime=,command= || true
            done
        else
            echo "    A process is bound to port ${control_port}, but no PID was captured."
        fi
        echo "    Kill that process first (for example: \`kill \$(lsof -tiTCP:${control_port} -sTCP:LISTEN)\`)"
        echo "    or set BAYOU_CONTROL_PLANE_URL to a free port for this run."
        exit 1
    fi

    # Recheck after the build before the offline storage upgrade.
    check_engine_port
    echo "==> Checking the saved ClickHouse schema and applying offline upgrades"
    just storage-migrate

    if [ "$web_command" = "start" ]; then
        echo "==> Building the control plane for production"
        (cd {{web_dir}} && bun run build)
    else
        # Turbopack's persistent dev cache can retain corrupted Tailwind class
        # candidates from an earlier editing session and serve CSS parse 500s.
        # Start development demos from a cold cache instead of inheriting one.
        rm -rf {{web_dir}}/.next/dev/cache
    fi

    echo "==> Starting the control plane ($web_command) and the engine ($engine_build build; first engine build can take a few minutes)"
    (cd {{web_dir}} && bun run query:grpc) >.demo/logs/query-grpc.log 2>&1 &
    query_pid=$!
    pids+=("$query_pid")
    (cd {{web_dir}} && bun run "$web_command" --port "$control_port" --hostname 0.0.0.0) >.demo/logs/web.log 2>&1 &
    pids+=($!)
    cargo run "${engine_cargo_args[@]:0}" -p bayou-engine >.demo/logs/engine.log 2>&1 &
    pids+=($!)

    deadline=$((SECONDS + 600))
    until curl -sf "$BAYOU_CONTROL_PLANE_URL/login" >/dev/null 2>&1; do
        [ $SECONDS -lt $deadline ] || { echo "control plane did not start; see .demo/logs/web.log"; exit 1; }
        sleep 1
    done
    if $demo_https; then
        kill -0 "$https_pid" 2>/dev/null || { echo "HTTPS proxy exited; see .demo/logs/https.log" >&2; exit 1; }
        curl -fsS --cacert .demo/tls/rootCA.pem "$BAYOU_PUBLIC_URL/.well-known/oauth-authorization-server/api/auth" >/dev/null
    fi
    until curl -sf "${local_engine_origin}/health" >/dev/null 2>&1; do
        [ $SECONDS -lt $deadline ] || { echo "engine did not start; see .demo/logs/engine.log"; exit 1; }
        sleep 2
    done

    grpc_addr="$(sed -n 's/^Demo gRPC ingest listening on //p' .demo/logs/engine.log | tail -n 1)"
    [ -n "$grpc_addr" ] || { echo "missing gRPC ingest address; see .demo/logs/engine.log"; exit 1; }
    export BAYOU_INGEST_ENDPOINT="$grpc_addr"
    node scripts/demo.mjs seed "${seed_args[@]}"
    if $demo_saas; then node scripts/demo-saas.mjs seed "${seed_args[@]}"; fi

    echo "==> Starting Grafana"
    {{demo_compose}} up -d --force-recreate --wait --wait-timeout 180 grafana

    if $demo_events; then
        node scripts/demo.mjs traffic >.demo/logs/traffic.log 2>&1 &
        pids+=($!)
    fi

    echo ""
    echo "  Demo host       ${demo_host}"
    echo "  Control plane   ${BAYOU_PUBLIC_URL}  (${BAYOU_ADMIN_USERNAME} / ${BAYOU_ADMIN_PASSWORD})"
    echo "  Grafana         ${BAYOU_GRAFANA_URL}  (${BAYOU_ADMIN_USERNAME} / ${BAYOU_ADMIN_PASSWORD})"
    echo "                  Starfall Arena: Player & Match Analytics, Economy, Live Ops"
    ingestion_key="$(node scripts/demo.mjs ingestion-key)"
    echo "  Ingest          ${BAYOU_PUBLIC_INGEST_URL}"
    echo "  BAYOU_INGEST_KEY   ${ingestion_key}  (demo ingestion only)"
    query_port="$(sed -n 's/^Query gRPC listening on port //p' .demo/logs/query-grpc.log | tail -n 1)"
    [ -n "$query_port" ] || { echo "query gRPC did not start; see .demo/logs/query-grpc.log"; exit 1; }
    echo "  gRPC query      127.0.0.1:${query_port}  (BAYOU_QUERY_ENDPOINT, disable TLS)"
    if query_key="$(node scripts/demo.mjs query-key)"; then
        echo "  BAYOU_QUERY_KEY    ${query_key}  (read-only, default tenant)"
        echo "$query_pid $query_port" >.demo/query-session
        echo "  Python notebook    just demo-notebook  (new terminal, requires uv)"
    fi
    echo "  gRPC ingest     ${grpc_addr}  (BAYOU_INGEST_ENDPOINT; local only, disable TLS in the SDK)"
    echo "  MCP resource    ${BAYOU_PUBLIC_URL}/api/mcp"
    if $demo_https; then
        echo "  Pi setup        pi mcp add bayoudb --url ${BAYOU_PUBLIC_URL}/api/mcp"
        echo "  Pi login        NODE_EXTRA_CA_CERTS=\"$PWD/.demo/tls/rootCA.pem\" pi mcp login bayoudb"
        echo "  Pi sessions also need NODE_EXTRA_CA_CERTS for tool calls and token refresh."
        echo "  Trust the mkcert root on each browser machine; see docs/demo.md."
    fi
    if $demo_saas; then
        if $demo_events; then
            node scripts/demo-saas.mjs traffic >.demo/logs/saas-traffic.log 2>&1 &
            pids+=($!)
        fi
        node scripts/demo-saas.mjs accounts
    fi
    echo ""
    echo "  WARNING: Trusted-LAN demo: internal control-plane, Grafana, and ingest HTTP"
    echo "           remain plaintext on ports ${control_port}, ${grafana_port}, and ${engine_port}."
    echo ""
    if $demo_events; then
        echo "  A day of history is loaded and fresh events keep arriving every 5s."
    else
        echo "  Automated events are disabled: no history seeding or live traffic. Existing data is kept."
    fi
    echo "  Logs: .demo/logs/{web,engine,traffic,https}.log      Ctrl-C stops the host processes."
    echo ""
    wait

# Open an editable marimo playground against the running demo's query listener.
demo-notebook action="edit":
    #!/usr/bin/env bash
    set -euo pipefail
    if [[ ! -r .demo/query-session ]] || ! read -r pid port <.demo/query-session || \
       ! [[ "$pid" =~ ^[1-9][0-9]*$ && "$port" =~ ^[1-9][0-9]{0,4}$ ]] || \
       (( port > 65535 )) || ! kill -0 "$pid" 2>/dev/null; then
        echo "Start 'just demo' in this checkout and wait for the connection details first." >&2
        exit 1
    fi
    command -v uv >/dev/null || { echo "Install uv to run the notebook (https://docs.astral.sh/uv/)." >&2; exit 1; }
    : "${BAYOU_DEMO_QUERY_KEY:?Missing demo query key. Restart 'just demo'.}"
    umask 077
    mkdir -p .demo/notebooks
    case {{quote(action)}} in
        edit)
            if [[ ! -e .demo/notebooks/starfall.py ]]; then
                cp notebooks/starfall.py .demo/notebooks/starfall.py
            fi
            cmd=(marimo edit --config runtime.auto_instantiate=true --no-sandbox --host 127.0.0.1 --token --headless starfall.py)
            ;;
        check) cmd=(python ../../notebooks/check_starfall.py) ;;
        *) echo "Usage: just demo-notebook [edit|check]" >&2; exit 1 ;;
    esac
    # just loads .env for the stack. Keep unrelated credentials out of the editor.
    while read -r name; do
        case "$name" in
            BAYOU_*|POSTGRES_*|CLICKHOUSE_*|DATABASE_URL|GRAFANA_*) export -n "$name" ;;
        esac
    done < <(compgen -e)
    export BAYOU_QUERY_KEY="$BAYOU_DEMO_QUERY_KEY" BAYOU_QUERY_ENDPOINT="127.0.0.1:$port"
    export no_grpc_proxy=127.0.0.1
    cd .demo/notebooks
    exec uv run --isolated --no-project --no-env-file --python 3.13 \
        --with-requirements ../../notebooks/requirements.txt --with-editable ../../sdks/python \
        "${cmd[@]}"

# Verify HTTPS OAuth/MCP through Caddy with a temporary CA and isolated database.
test-demo-https:
    cd {{web_dir}} && bun test ./integration/mcp-https.live.ts

# Stop demo containers, including Grafana. Pass --volumes (or -v) to also
# delete Postgres/ClickHouse storage under docker/data.
demo-down storage="":
    {{ if storage == "" { ":" } else if storage == "--volumes" { ":" } else if storage == "-v" { ":" } else { "echo \"usage: just demo-down [--volumes|-v]\" >&2; exit 2" } }}
    {{ if storage == "--volumes" { demo_compose + " down --volumes" } else if storage == "-v" { demo_compose + " down --volumes" } else { demo_compose + " down" } }}
    {{ if storage == "--volumes" { "rm -rf docker/data/postgres docker/data/clickhouse" } else if storage == "-v" { "rm -rf docker/data/postgres docker/data/clickhouse" } else { ":" } }}
    {{ if storage == "--volumes" { "echo \"==> Demo containers and local database storage removed.\"" } else if storage == "-v" { "echo \"==> Demo containers and local database storage removed.\"" } else { "echo \"==> Demo containers stopped; local database storage kept.\"" } }}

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

# Create the fixed Better Auth administrator after Postgres migrations.
auth-bootstrap:
    #!/usr/bin/env bash
    set -euo pipefail
    {{dev_env}}
    (cd {{web_dir}} && bun run auth:bootstrap)

# Apply Postgres migrations to the development database
migrate:
    #!/usr/bin/env bash
    set -euo pipefail
    {{dev_env}}
    (cd {{web_dir}} && bun run db:migrate)

# Seed only: existing control-panel configuration is never overwritten.
storage-bootstrap:
    #!/usr/bin/env bash
    set -euo pipefail
    {{dev_env}}
    cd {{web_dir}} && bun run storage:bootstrap

# Upgrade the saved ClickHouse destination. Stop ingestion before running.
storage-migrate:
    #!/usr/bin/env bash
    set -euo pipefail
    {{dev_env}}
    cd {{web_dir}} && bun run storage:migrate

# Run the Next.js control plane in dev mode (http://localhost:3100 by default)
dev-web:
    #!/usr/bin/env bash
    set -euo pipefail
    {{dev_env}}
    cd {{web_dir}} && bun run dev -- --port "$control_port"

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
    bun test scripts/demo.test.mjs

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

# Sustained ingest + concurrent time-series queries; HTML/JSON/CSV (requires just up)
[positional-arguments]
benchmark-ingest *args:
    #!/usr/bin/env bash
    set -euo pipefail
    export BAYOU_TEST_CLICKHOUSE_URL="${BAYOU_TEST_CLICKHOUSE_URL:-${CLICKHOUSE_URL:-http://${CLICKHOUSE_HOST:-127.0.0.1}:${CLICKHOUSE_HTTP_PORT:-8123}}}"
    export BAYOU_TEST_CLICKHOUSE_USER="${BAYOU_TEST_CLICKHOUSE_USER:-${CLICKHOUSE_USER:-bayoudb}}"
    export BAYOU_TEST_CLICKHOUSE_PASSWORD="${BAYOU_TEST_CLICKHOUSE_PASSWORD:-${CLICKHOUSE_PASSWORD:-bayoudb_dev_password}}"
    cargo run --release --locked -p bayou-bench --example ingest_capacity -- "$@"

# Run the frozen authenticated Query API capacity workload (long; not a CI gate)
#
# `--conditions react-server` is required because this script reaches the real
# `lib/clickhouse/client.ts`, which is `server-only`. Same mechanism as the
# server-side query scripts.
benchmark-query-capacity:
    cd {{web_dir}} && bun --conditions react-server scripts/query-capacity.ts

# Run the derived-metrics SQL-shape proof: both harnesses, then the selection.
# Long operator run; not a CI gate. Requires `just up`. See
# specs/derived-metrics.md §16 and docs/architecture/derived-metrics.md.
#
# Pass `series="256"` for a fast development run that reproduces every semantic
# fixture but is NOT decision evidence; the recorded `scale.isDecisionScale`
# flag says which one a result file is.
benchmark-derived-query-capacity series="":
    #!/usr/bin/env bash
    set -euo pipefail
    BAYOU_RUN_CLICKHOUSE_BENCH=1 \
    BAYOU_DERIVED_SHAPES_RESULT="{{justfile_directory()}}/target/benchmark-results/derived-query-shapes-local.json" \
        cargo bench --locked -p bayou-bench --bench query_projection -- \
        --derived-inputs 2,4,8 --samples 5 {{ if series == "" { "--series 10000" } else { "--series " + series } }}
    cd {{web_dir}} && bun --conditions react-server scripts/query-capacity.ts --derived-proof {{ if series == "" { "" } else { "--series=" + series } }}
# Measure the advertised derived operand/range bound on a production-class host
benchmark-derived-query-shipping-capacity:
    cd {{web_dir}} && bun --conditions react-server scripts/query-capacity.ts --derived-shipping-capacity

# Exercise the built datasource through a real pinned Grafana proxy runtime
test-grafana-live:
    cd {{web_dir}} && bun run scripts/grafana-live.ts

# Verify chart equations against the shared stack and an already-running Grafana
test-grafana-equations-live:
    cd apps/grafana-datasource && bun run build
    cd {{web_dir}} && bun run scripts/grafana-equation-live.ts

# Verify every game-demo panel and render all three dashboards in a running Grafana.
test-game-demo-live: build-demo-sdk
    cd apps/grafana-datasource && bun run build
    cd {{web_dir}} && bun --env-file ../../.env ../grafana-datasource/scripts/game-demo-live.mjs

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

# Reproduce the site benchmarks with committed ingestion and live Query API reads.
[positional-arguments]
benchmark-http *args:
    #!/usr/bin/env bash
    set -euo pipefail
    docker compose {{ env_file_arg }} -f docker/compose.yaml up -d --wait postgres clickhouse
    export BAYOU_TEST_POSTGRES_URL="${BAYOU_TEST_POSTGRES_URL:-${DATABASE_URL:-postgres://bayoudb:bayoudb_dev_password@127.0.0.1:5432/postgres}}"
    export BAYOU_TEST_CLICKHOUSE_URL="${BAYOU_TEST_CLICKHOUSE_URL:-${CLICKHOUSE_URL:-http://127.0.0.1:${CLICKHOUSE_HTTP_PORT:-8123}}}"
    export BAYOU_TEST_CLICKHOUSE_USER="${BAYOU_TEST_CLICKHOUSE_USER:-${CLICKHOUSE_USER:-bayoudb}}"
    export BAYOU_TEST_CLICKHOUSE_PASSWORD="${BAYOU_TEST_CLICKHOUSE_PASSWORD:-${CLICKHOUSE_PASSWORD:-bayoudb_dev_password}}"
    cargo build --release --locked -p bayou-engine
    cd apps/web
    bun install --frozen-lockfile
    BAYOU_NEXT_DIST_DIR=.next bun run build
    bun scripts/benchmark-http.ts "$@"

# Run the query listener using the web process environment.
query-grpc:
    #!/usr/bin/env bash
    set -euo pipefail
    {{dev_env}}
    (cd {{web_dir}} && bun run query:grpc)

# Compile the Node producer for demo history.
build-demo-sdk:
    cd sdks/typescript && bun install --frozen-lockfile && bun run build
