#!/usr/bin/env bash
# Sanity checks on the production web build (web/dist) before it is
# published: license notices present, test hooks stripped, no source maps
# pointing at local paths.
set -euo pipefail

dist="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/web/dist"
fail() { echo "check-dist: $*" >&2; exit 1; }

[ -s "$dist/index.html" ] || fail "index.html missing"
[ -s "$dist/third-party-licenses.html" ] || fail "third-party-licenses.html missing"
grep -q "AGPL-3.0" "$dist/third-party-licenses.html" || fail "license notices lack the AGPL text"
ls "$dist"/assets/*.wasm >/dev/null 2>&1 || fail "no WASM module in assets/"
# Source maps embed the original source, so only the shipped JS counts.
if grep -lq "__pixelparetoTest" "$dist"/assets/*.js; then
  fail "test hook __pixelparetoTest found in the production bundle"
fi
if grep -rlqE "/(Users|home)/[^\"/]+/" "$dist"; then
  fail "absolute home-directory path found in the production bundle"
fi
echo "check-dist: ok"
