#!/bin/sh
# Fetch the tested Compose files and simulator for this machine. No source build.
set -eu
start_demo() {
  docker compose version >/dev/null && docker info >/dev/null || {
    echo "Start Docker with Compose v2, then try again." >&2
    exit 1
  }
  if [ -e bayoudb-demo ]; then
    echo "Choose a new directory or resume with: cd bayoudb-demo && ./demo.sh" >&2
    exit 1
  fi
  umask 077
  bundle=$(mktemp)
  trap 'rm -f "$bundle"' EXIT
  docker run --rm --pull always --network none ghcr.io/bayoudb/bayoudb-demo:latest > "$bundle" || {
    echo "Could not download the BayouDB demo. Check your connection to ghcr.io and use Linux containers on amd64 or arm64." >&2
    exit 1
  }
  mkdir -m 700 bayoudb-demo
  tar -xf "$bundle" -C bayoudb-demo
  echo "To resume or stop the demo later, run cd bayoudb-demo first."
  (cd bayoudb-demo && ./demo.sh)
}
start_demo
