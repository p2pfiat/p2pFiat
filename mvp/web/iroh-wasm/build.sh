#!/usr/bin/env bash
# Rebuild web/src/iroh/ (the committed WebAssembly build of iroh, used by the web app and the LP).
#
# Needs: Rust with the wasm32-unknown-unknown target, clang (ring compiles C to WebAssembly), and
# wasm-bindgen-cli at the same version as the wasm-bindgen crate in Cargo.lock:
#   rustup target add wasm32-unknown-unknown
#   cargo install wasm-bindgen-cli --version 0.2.130 --locked
# Set CLANG=/path/to/clang if clang is not on PATH.
set -euo pipefail
cd "$(dirname "$0")"
CLANG="${CLANG:-clang}"
CC_wasm32_unknown_unknown="$CLANG" cargo build --release --locked
wasm-bindgen --target web --out-dir ../src/iroh --out-name iroh_rpc \
  target/wasm32-unknown-unknown/release/p2pfiat_iroh_wasm.wasm
ls -l ../src/iroh
