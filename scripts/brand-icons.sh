#!/usr/bin/env bash
# Regenerate every raster brand icon from public/favicon.svg (the single
# source of truth). Run from anywhere: bun run scripts/brand-icons.sh or
# ./scripts/brand-icons.sh. Needs rsvg-convert and ImageMagick 7 `magick`.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RSVG="${RSVG:-/opt/homebrew/bin/rsvg-convert}"
MAGICK="${MAGICK:-/opt/homebrew/bin/magick}"
SVG="$ROOT/public/favicon.svg"

for tool in "$RSVG" "$MAGICK"; do
  if [ ! -x "$tool" ]; then
    echo "brand-icons: missing tool: $tool" >&2
    exit 1
  fi
done

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# Small icons keep the rounded tile: three crisp frames built from the SVG
# rather than from one resized bitmap, so every ICO size stays sharp.
for size in 16 32 48; do
  "$RSVG" -w "$size" -h "$size" "$SVG" -o "$TMP/favicon-$size.png"
done
"$MAGICK" "$TMP/favicon-16.png" "$TMP/favicon-32.png" "$TMP/favicon-48.png" \
  "$ROOT/public/favicon.ico"

# Apple touch and the PWA icons are full-square: the OS applies the mask, so
# the tile has no rounded corners. Rendering the same SVG with rx="0" keeps
# these byte-for-byte reproducible (flattening in ImageMagick quantises the
# palette differently between runs). The mark stays inside the central 80%
# safe circle, so the 512px file also works as `maskable`.
sed 's/rx="14"/rx="0"/' "$SVG" > "$TMP/square.svg"
for spec in "180:apple-touch-icon.png" "192:logo192.png" "512:logo512.png"; do
  size="${spec%%:*}"
  name="${spec#*:}"
  "$RSVG" -w "$size" -h "$size" "$TMP/square.svg" -o "$ROOT/public/$name"
done

echo "brand-icons: generated favicon.ico, apple-touch-icon.png, logo192.png, logo512.png"
