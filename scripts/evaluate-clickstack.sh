#!/usr/bin/env bash
set -euo pipefail

# Reproduce the ClickStack input reviewed in docs/observability.md. This script
# is intentionally read-only: the recorded conclusion rejects adding the full
# stack to BayouDB's default deployment.
COMMIT=31a461db46d23439c4b72c80be02d6991e924921
BASE="https://raw.githubusercontent.com/hyperdxio/hyperdx/${COMMIT}"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl --fail --location --silent --show-error "$BASE/docker-compose.yml" -o "$tmp/compose.yml"
curl --fail --location --silent --show-error "$BASE/LICENSE" -o "$tmp/LICENSE"

printf 'upstream_commit=%s\n' "$COMMIT"
printf 'compose_sha256=%s\n' "$(shasum -a 256 "$tmp/compose.yml" | awk '{print $1}')"
printf 'license_sha256=%s\n' "$(shasum -a 256 "$tmp/LICENSE" | awk '{print $1}')"
printf 'services='; awk '/^  [a-zA-Z0-9_-]+:$/ {gsub(/[: ]/, ""); printf "%s,", $0}' "$tmp/compose.yml"; echo
printf 'clickhouse_image='; awk '/image: clickhouse\/clickhouse-server:/ {print $2; exit}' "$tmp/compose.yml"
printf 'otel_ports='; grep -E "4317:4317|4318:4318" "$tmp/compose.yml" | tr '\n' ','; echo

grep -q 'MIT License' "$tmp/LICENSE"
grep -q 'image: mongo:' "$tmp/compose.yml"
grep -q 'image: clickhouse/clickhouse-server:26.5-alpine' "$tmp/compose.yml"
grep -q "'4318:4318'" "$tmp/compose.yml"
echo 'conclusion_inputs=PASS'
