#!/usr/bin/env bash
# Sanity checks on the production web build (web/dist) before it is
# published: license notices present, test hooks stripped, no source maps
# pointing at local paths.
set -euo pipefail

dist="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/web/dist"
fail() { echo "check-dist: $*" >&2; exit 1; }

[ -s "$dist/sw.js" ] || fail "sw.js missing"
precache=$(grep '^const PRECACHE = ' "$dist/sw.js") || fail "no precache list in sw.js"
# Both builds of scripts/build-wasm.sh: plain SIMD128 and relaxed SIMD.
shopt -s nullglob
wasm=("$dist"/assets/*.wasm)
shopt -u nullglob
[ "${#wasm[@]}" -eq 2 ] || fail "expected 2 WASM modules in assets/, found ${#wasm[@]}"
ls "$dist"/assets/pixelpareto-relaxed-*.wasm >/dev/null 2>&1 || fail "relaxed-SIMD WASM module missing"
for file in index.html third-party-licenses.html manifest.webmanifest favicon.svg \
  icons/icon-192.png icons/icon-512.png icons/maskable-512.png icons/apple-touch-icon.png \
  pixelpareto-tiff.lrtemplate "$dist"/assets/*; do
  file=${file#"$dist"/}
  [[ $file == *.map ]] && continue
  [ -s "$dist/$file" ] || fail "$file missing"
  grep -Fq "\"./$file\"" <<<"$precache" || fail "$file missing from precache"
done
grep -q "AGPL-3.0" "$dist/third-party-licenses.html" || fail "license notices lack the AGPL text"
if grep -Fq '.map"' <<<"$precache"; then
  fail "source map in precache"
fi
# Source maps embed the original source, so only the shipped JS counts.
if grep -lq "__pixelparetoTest" "$dist"/assets/*.js; then
  fail "test hook __pixelparetoTest found in the production bundle"
fi
if grep -rlqE "/(Users|home)/[^\"/]+/" "$dist"; then
  fail "absolute home-directory path found in the production bundle"
fi
echo "check-dist: ok"
