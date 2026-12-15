#!/bin/sh
# POLISH-230: one app icon. src/main/assets/code-gremlin-icon.png (1024 px, the macOS icon grid and
# margins already drawn in) is the only source. This script derives the bundle icon build/icon.icns and
# the Windows icon build/icon.ico (make-ico.ts, WIN-245) from it and refreshes the copies in design/assets/. checks/app-icon.test.ts fails when they drift apart.
# Run from anywhere: `pnpm --filter @code-gremlin/desktop icon`. macOS only (sips, iconutil).
set -eu

desktop=$(cd "$(dirname "$0")/.." && pwd)
src="$desktop/src/main/assets/code-gremlin-icon.png"
icns="$desktop/build/icon.icns"
design="$desktop/../../design/assets"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
set="$work/icon.iconset"
mkdir "$set"

for size in 16 32 128 256 512; do
  sips -z "$size" "$size" "$src" --out "$set/icon_${size}x${size}.png" >/dev/null
  double=$((size * 2))
  if [ "$double" -eq 1024 ]; then
    cp "$src" "$set/icon_512x512@2x.png"
  else
    sips -z "$double" "$double" "$src" --out "$set/icon_${size}x${size}@2x.png" >/dev/null
  fi
done

iconutil -c icns -o "$icns" "$set"

for size in 16 20 24 32 40 48 64 128 256; do
  sips -z "$size" "$size" "$src" --out "$work/$size.png" >/dev/null
done
bun "$desktop/scripts/make-ico.ts" "$desktop/build/icon.ico" "$work/16.png" "$work/20.png" "$work/24.png" "$work/32.png" \
  "$work/40.png" "$work/48.png" "$work/64.png" "$work/128.png" "$work/256.png"
cp "$src" "$design/code-gremlin-icon.png"
cp "$icns" "$design/code-gremlin-icon.icns"
echo "wrote $icns, icon.ico and the copies in design/assets"
