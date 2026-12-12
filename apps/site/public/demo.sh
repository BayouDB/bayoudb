#!/bin/sh
# Download a fresh copy without changing an existing checkout or installing tools.
set -eu
start_demo() {
  docker compose version >/dev/null && docker info >/dev/null || {
    echo "Start Docker with Compose v2, then try again." >&2
    exit 1
  }
  if ! mkdir -m 700 bayoudb-demo; then
    echo "Choose a new directory or resume with: cd bayoudb-demo && ./demo.sh" >&2
    exit 1
  fi
  cd bayoudb-demo
  echo "Downloading BayouDB into $PWD"
  curl --proto '=https' -fsSL https://codeload.github.com/BayouDB/bayoudb/tar.gz/refs/heads/main -o source.tar.gz
  tar -xzf source.tar.gz --strip-components=1
  rm source.tar.gz
  echo "From the parent directory, stop with: cd bayoudb-demo && ./demo.sh stop"
  ./demo.sh
}
start_demo
