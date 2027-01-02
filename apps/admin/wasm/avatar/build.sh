#!/bin/sh
set -eu
cd "$(dirname "$0")"
export RUSTFLAGS="-Clink-arg=--max-memory=268435456"
build() {
  cargo build --locked --target wasm32-unknown-unknown --release "$@"
}
artifact=target/wasm32-unknown-unknown/release/avatar.wasm
build
install -m 644 "$artifact" ../../src/features/settings/avatar/avatar.wasm
build --features verify
install -m 644 "$artifact" ../../../api/src/infra/avatar-verify.wasm
