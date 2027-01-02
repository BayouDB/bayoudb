#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
# Install protoc-gen-go@v1.36.12 and protoc-gen-go-grpc@v1.6.0 on PATH.
mkdir -p sdks/go
protoc -Iproto --go_out=sdks/go --go_opt=module=github.com/bayoudb/bayoudb/sdks/go \
  --go-grpc_out=sdks/go --go-grpc_opt=module=github.com/bayoudb/bayoudb/sdks/go \
  proto/bayou/query/v1/query.proto
