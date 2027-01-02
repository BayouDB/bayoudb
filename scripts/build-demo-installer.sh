#!/bin/sh
# Build the launcher from the immutable app references for one native runner.
set -eu
image=${1:?image repository required}
version=${2:?build identifier and architecture required}
revision=${3:?git revision required}

reference() {
  digest=$(docker buildx imagetools inspect "$image:$1-$version" --format '{{.Manifest.Digest}}')
  case "$digest" in
    sha256:*) printf '%s@%s' "$image" "$digest" ;;
    *) echo "Missing digest for $1" >&2; exit 1 ;;
  esac
}
web=$(reference web)
engine=$(reference engine)
grafana=$(reference grafana)
traffic=$(reference traffic)
docker buildx build --load --provenance=false -f docker/Dockerfile.demo \
  --label org.opencontainers.image.source=https://github.com/BayouDB/bayoudb \
  --label "org.opencontainers.image.revision=$revision" \
  --build-arg "WEB_IMAGE=$web" --build-arg "ENGINE_IMAGE=$engine" \
  --build-arg "TRAFFIC_IMAGE=$traffic" \
  --build-arg "GRAFANA_IMAGE=$grafana" -t "$image:installer-$version" .
