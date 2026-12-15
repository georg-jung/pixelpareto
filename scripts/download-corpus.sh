#!/usr/bin/env bash
# Download public test images for `pixelpareto bench --suite pareto`
# into corpus/ (git-ignored; never commit these images).
#
#   scripts/download-corpus.sh [kodak] [clic2020-pro-valid]   (default: both)
#
# Sets:
#   kodak               24 Kodak PhotoCD images, 768×512 or 512×768, 8-bit PNG (~15 MB).
#                       Released by Kodak for unrestricted use.
#   clic2020-pro-valid  41 photos from the CLIC 2020 professional validation
#                       set, 0.2–2.8 MP, 8-bit PNG (135 MB zip). Unsplash
#                       license (free to use, no redistribution as a
#                       competing collection).
#
# Files are checked against scripts/corpus-sha256.txt, so every run measures
# the same bytes. Then run e.g.:
#   cargo run --release -p pixelpareto-cli -- bench --suite pareto --images corpus
set -euo pipefail

cd "$(dirname "$0")/.."
sets=("$@")
[ ${#sets[@]} -eq 0 ] && sets=(kodak clic2020-pro-valid)

fetch() { # url dest
  curl -fL --retry 3 --proto '=https' --tlsv1.2 -o "$2.part" "$1"
  mv "$2.part" "$2"
}

for set in "${sets[@]}"; do
  case "$set" in
    kodak)
      mkdir -p corpus/kodak
      for i in $(seq -w 1 24); do
        f="corpus/kodak/kodim$i.png"
        [ -s "$f" ] || fetch "https://r0k.us/graphics/kodak/kodak/kodim$i.png" "$f"
      done
      ;;
    clic2020-pro-valid)
      d=corpus/clic2020-pro-valid
      if [ -z "$(ls "$d"/*.png 2>/dev/null)" ]; then
        mkdir -p corpus/.download "$d"
        zip=corpus/.download/professional_valid_2020.zip
        [ -s "$zip" ] || fetch "https://data.vision.ee.ethz.ch/cvl/clic/professional_valid_2020.zip" "$zip"
        # -j: flatten paths (no directory traversal from the archive).
        unzip -q -j -o "$zip" '*.png' -x '__MACOSX/*' '*/._*' -d "$d"
        rm -f "$zip"
        rmdir corpus/.download 2>/dev/null || true
      fi
      ;;
    *)
      echo "unknown set '$set' (kodak, clic2020-pro-valid)" >&2
      exit 2
      ;;
  esac
done

# Verify the sets that were requested.
if command -v shasum >/dev/null; then sum=(shasum -a 256); else sum=(sha256sum); fi
pattern=$(printf '%s|' "${sets[@]}")
if ! out=$(grep -E "  corpus/(${pattern%|})/" scripts/corpus-sha256.txt | LC_ALL=C "${sum[@]}" -c 2>&1); then
  echo "$out" | grep -v ': OK$' >&2 || true
  echo "checksum mismatch: delete the affected set's folder (e.g. corpus/kodak) and run again" >&2
  exit 1
fi
echo "corpus ready: $(find corpus -name '[!.]*.png' | wc -l | tr -d ' ') PNG files in corpus/"
