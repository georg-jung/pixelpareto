#!/usr/bin/env bash
# Requires Typst only when regenerating icons after a favicon change.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../web/public"
mkdir -p icons

render() {
  local name=$1 size=$2 inset=$3
  typst compile --ppi 72 - "icons/$name.png" <<EOF
#set page(width: ${size}pt, height: ${size}pt, margin: ${inset}pt, fill: rgb("#0b0b0b"))
#image("favicon.svg", width: 100%)
EOF
}

render apple-touch-icon 180 0
render icon-192 192 0
render icon-512 512 0
# A 288px square fits inside the maskable safe circle (80% of 512px).
render maskable-512 512 112
