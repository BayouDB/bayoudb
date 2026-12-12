#!/bin/sh
# One private, Docker-only evaluation per directory. No development .env or sudo.
set -eu
cd "$(dirname "$0")"
case "${1:-start}" in
  start|stop|logs|status|remove) ;;
  *) echo "Usage: ./demo.sh [start|status|logs|stop|remove]" >&2; exit 2 ;;
esac
docker compose version >/dev/null && docker info >/dev/null || {
  echo "Start Docker with Compose v2 and check your access to the daemon." >&2
  exit 1
}
if [ -f docker/compose.try.images.yaml ]; then
  overlay=docker/compose.try.images.yaml
  build=--no-build
elif [ -f docker/compose.try.build.yaml ]; then
  overlay=docker/compose.try.build.yaml
  build=--build
else
  echo "Missing demo files. Reinstall in a fresh directory." >&2
  exit 1
fi
umask 077
settings=.demo/try.env
if [ ! -f "$settings" ]; then
  if [ "${1:-start}" != start ]; then
    echo "No local demo here. Run ./demo.sh first." >&2
    exit 1
  fi
  mkdir -p .demo
  tmp=$(mktemp .demo/try.XXXXXX)
  trap 'rm -f "$tmp"' EXIT
  docker run --rm node:22-bookworm-slim node -e '
    const random = n => require("node:crypto").randomBytes(n)
    console.log("TRY_PROJECT=bayou-try-" + random(6).toString("hex"))
    for (const key of ["AUTH_SECRET","POSTGRES_PASSWORD","CLICKHOUSE_PASSWORD","SYNC_TOKEN","VALIDATION_TOKEN"])
      console.log("TRY_" + key + "=" + random(32).toString("hex"))
    console.log("TRY_ADMIN_PASSWORD=" + random(10).toString("hex"))
    console.log("TRY_STORAGE_KEY=" + random(32).toString("base64"))
    console.log("TRY_QUERY_KEY=byq_" + random(32).toString("base64url"))
  ' > "$tmp"
  ln "$tmp" "$settings"
fi
project=$(sed -n 's/^TRY_PROJECT=\(bayou-try-[0-9a-f]\{12\}\)$/\1/p' "$settings")
if [ -z "$project" ]; then
  echo "Missing or invalid demo project in $settings. Restore this demo's original file." >&2
  exit 1
fi
# Keep inherited secrets from overriding the credentials saved for this project.
unset TRY_AUTH_SECRET TRY_POSTGRES_PASSWORD TRY_CLICKHOUSE_PASSWORD TRY_SYNC_TOKEN \
  TRY_VALIDATION_TOKEN TRY_ADMIN_PASSWORD TRY_STORAGE_KEY TRY_QUERY_KEY
compose() {
  docker compose -p "$project" --env-file "$settings" -f docker/compose.try.yaml -f "$overlay" "$@"
}
case "${1:-start}" in
  stop) compose down; exit ;;
  logs) compose logs --tail=80; exit ;;
  status) compose ps; exit ;;
  remove) compose down --volumes; rm "$settings"; exit ;;
esac
if [ "$build" = --build ]; then
  echo "Building BayouDB from this checkout. The first build can take several minutes."
else
  echo "Starting the prebuilt demo. Docker will download missing images."
fi
echo "Allow time to initialize the databases and load an hour of game traffic."
compose up "$build" -d --wait --wait-timeout 660 || {
  echo "Check ./demo.sh logs and the host ports. Stop with ./demo.sh stop." >&2
  exit 1
}
echo "BayouDB  http://$(compose port web 3100)"
echo "Grafana  http://$(compose port grafana 3000)"
echo "Ingest   http://$(compose port web 8080)/ingest"
echo "Sign in to both as admin with password $(sed -n 's/^TRY_ADMIN_PASSWORD=//p' "$settings")"
echo "Stop with ./demo.sh stop. Keep .demo/try.env with this directory to resume."
