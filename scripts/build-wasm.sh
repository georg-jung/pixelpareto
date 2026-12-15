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
cargo build -p pixelpareto-wasm --profile "$profile" --target wasm32-unknown-unknown

src="target/wasm32-unknown-unknown/$profile/pixelpareto_wasm.wasm"
dest_dir="web/src/wasm"
mkdir -p "$dest_dir"
cp "$src" "$dest_dir/pixelpareto.wasm"

bytes=$(wc -c < "$dest_dir/pixelpareto.wasm" | tr -d ' ')
echo "wrote $dest_dir/pixelpareto.wasm ($bytes bytes)"
