#!/bin/sh
# POLISH-230: one app icon. src/main/assets/code-gremlin-icon.png (1024 px, the macOS icon grid and
# margins already drawn in) is the only source. This script derives the bundle icon build/icon.icns from
# it and refreshes the copies in design/assets/. checks/app-icon.test.ts fails when they drift apart.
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
cp "$src" "$design/code-gremlin-icon.png"
cp "$icns" "$design/code-gremlin-icon.icns"
echo "wrote $icns and the copies in design/assets"
