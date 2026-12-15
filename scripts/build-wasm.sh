#!/usr/bin/env bash
# Build the PixelPareto WebAssembly modules and copy them into the web app.
#
# Two builds of the same code:
# - pixelpareto.wasm: SIMD128 (all supported browsers, Safari included).
# - pixelpareto-relaxed.wasm: SIMD128 + relaxed SIMD, loaded where the engine
#   supports it (web/src/capabilities.ts). Relaxed SIMD gives the hardware
#   fused multiply-add that SSIMULACRA2 (fast-ssim2) relies on; without it
#   that operation is emulated in software and quality measurement is several
#   times slower (docs/decisions.md, "Two WASM builds").
#
# The outputs (web/src/wasm/*.wasm) are gitignored; Vite imports them with
# `?url` so the deployed file names carry a content hash.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

profile="${PIXELPARETO_WASM_PROFILE:-release}"
# Panic locations embed source paths: map the builder's cargo home and
# checkout to neutral prefixes so no local path ships in the module. The
# flags include .cargo/config.toml's SIMD flag (repeating it is harmless).
cargo_home="${CARGO_HOME:-$HOME/.cargo}"
remap="\"--remap-path-prefix=$cargo_home=/cargo\", \"--remap-path-prefix=$root=/pixelpareto\""
dest_dir="web/src/wasm"
mkdir -p "$dest_dir"

# name, target features, target dir (separate, so neither build invalidates the other)
for variant in "pixelpareto +simd128 target" "pixelpareto-relaxed +simd128,+relaxed-simd target/wasm-relaxed"; do
  read -r name features target_dir <<<"$variant"
  cargo build --locked -p pixelpareto-wasm --profile "$profile" --target wasm32-unknown-unknown \
    --target-dir "$target_dir" \
    --config "target.wasm32-unknown-unknown.rustflags=[\"-C\", \"target-feature=$features\", $remap]"
  cp "$target_dir/wasm32-unknown-unknown/$profile/pixelpareto_wasm.wasm" "$dest_dir/$name.wasm"
  bytes=$(wc -c < "$dest_dir/$name.wasm" | tr -d ' ')
  echo "wrote $dest_dir/$name.wasm ($bytes bytes)"
done
