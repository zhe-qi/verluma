#!/bin/sh
set -eu
cd "$(dirname "$0")"
export CARGO_TARGET_DIR="$PWD/target"
cargo build --release --locked
case "$(uname)" in
  Darwin) ext=dylib ;;
  Linux) ext=so ;;
  *) exit 1 ;;
esac
cp "target/release/libverluma_csv_lab.$ext" target/lab.node
cargo build --release --locked --target wasm32-unknown-unknown
