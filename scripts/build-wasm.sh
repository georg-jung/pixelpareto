#!/usr/bin/env bash
# Build the PixelPareto WebAssembly module and copy it into the web app.
#
# SIMD128 is enabled for wasm32 in .cargo/config.toml. The output
# (web/src/wasm/pixelpareto.wasm) is gitignored; Vite imports it with `?url`
# so the deployed file name carries a content hash.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

profile="${PIXELPARETO_WASM_PROFILE:-release}"
# Panic locations embed source paths: map the builder's cargo home and
# checkout to neutral prefixes so no local path ships in the module. The
# flags include .cargo/config.toml's SIMD flag (repeating it is harmless).
cargo_home="${CARGO_HOME:-$HOME/.cargo}"
flags="\"-C\", \"target-feature=+simd128\", \"--remap-path-prefix=$cargo_home=/cargo\", \"--remap-path-prefix=$root=/pixelpareto\""
cargo build --locked -p pixelpareto-wasm --profile "$profile" --target wasm32-unknown-unknown \
  --config "target.wasm32-unknown-unknown.rustflags=[$flags]"

src="target/wasm32-unknown-unknown/$profile/pixelpareto_wasm.wasm"
dest_dir="web/src/wasm"
mkdir -p "$dest_dir"
cp "$src" "$dest_dir/pixelpareto.wasm"

bytes=$(wc -c < "$dest_dir/pixelpareto.wasm" | tr -d ' ')
echo "wrote $dest_dir/pixelpareto.wasm ($bytes bytes)"
