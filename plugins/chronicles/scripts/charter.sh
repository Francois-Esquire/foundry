#!/usr/bin/env bash
set -u
. "$(dirname "$0")/lib.sh"

for f in product.md charter.md roadmap.md; do
  if [ -f "$root/$f" ]; then
    echo "- docs/chronicles/$f present"
  else
    echo "- docs/chronicles/$f absent"
  fi
done

for v in "$root"/vision-*.md; do
  [ -f "$v" ] || continue
  echo "- docs/chronicles/${v##*/} (status: $(field "$v" Status))"
done

if [ -f "$root/charter.md" ]; then
  echo
  echo "Order index (charter.md):"
  section "$root/charter.md" "Order index"
fi

if [ -f "$root/roadmap.md" ]; then
  echo
  echo "Global map (roadmap.md):"
  section "$root/roadmap.md" "Global map"
fi
