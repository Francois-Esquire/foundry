#!/usr/bin/env bash
# Lists one effort's artifacts with their own status markers.
# Never prints chronicles.md content, so phase skills stay outside the Chronicle boundary.
# Usage: artifacts.sh [effort]
set -u
. "$(dirname "$0")/lib.sh"

[ -d "$root" ] || { echo "No docs/chronicles directory exists yet."; exit 0; }

effort="${1:-}"
if [ -z "$effort" ]; then
  echo "No effort supplied."
  list_efforts
  exit 0
fi

name=$(resolve "$effort")
if [ -z "$name" ]; then
  echo "No effort uniquely matches '$effort'."
  list_efforts
  exit 0
fi

dir="$root/$name"
echo "Artifacts in docs/chronicles/$name:"
for f in "$dir"/*.md "$dir"/*.html; do
  [ -f "$f" ] || continue
  base=${f##*/}
  [ "$base" = chronicles.md ] && continue
  status=""
  case "$base" in
    *.md) status=$(field "$f" Status) ;;
  esac
  if [ -n "$status" ]; then
    echo "- $base (status: $status)"
  else
    echo "- $base"
  fi
done
for sub in "$dir"/*/; do
  [ -d "$sub" ] || continue
  sub=${sub%/}
  base=${sub##*/}
  count=$(find "$sub" -maxdepth 2 -type f | wc -l | tr -d ' ')
  echo "- $base/ ($count files)"
done
