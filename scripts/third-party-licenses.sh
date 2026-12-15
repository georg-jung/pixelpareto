#!/usr/bin/env bash
# Generate third-party license notices for the Rust crates compiled into the
# WebAssembly module (web/public/third-party-licenses.html). Requires cargo-about.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p web/public
cargo about generate --manifest-path crates/pixelpareto-wasm/Cargo.toml about.hbs \
  --output-file web/public/third-party-licenses.html
echo "wrote web/public/third-party-licenses.html"
