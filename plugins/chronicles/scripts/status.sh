#!/usr/bin/env bash
# Prints Chronicles effort state for Core: every effort's status and phase, or one
# effort's Chronicle header, current handoff, and artifacts.
# Usage: status.sh [effort]
set -u
. "$(dirname "$0")/lib.sh"

[ -d "$root" ] || { echo "No docs/chronicles directory exists yet. No efforts exist."; exit 0; }

effort="${1:-}"
if [ -z "$effort" ]; then
  for f in product.md charter.md roadmap.md; do
    [ -f "$root/$f" ] && echo "- docs/chronicles/$f present"
  done
  echo
  echo "| Effort | Status | Active phase |"
  echo "| --- | --- | --- |"
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    c="$root/$name/chronicles.md"
    if [ -f "$c" ]; then
      echo "| $name | $(field "$c" Status) | $(field "$c" 'Active phase') |"
    else
      echo "| $name | (no chronicles.md) | |"
    fi
  done < <(efforts)
  exit 0
fi

name=$(resolve "$effort")
if [ -z "$name" ]; then
  echo "No effort uniquely matches '$effort'."
  list_efforts
  exit 0
fi

c="$root/$name/chronicles.md"
echo "Effort: $name (docs/chronicles/$name)"
if [ -f "$c" ]; then
  echo "Status: $(field "$c" Status)"
  echo "Active phase: $(field "$c" 'Active phase')"
  milestone=$(field "$c" 'Last milestone')
  [ -n "$milestone" ] && echo "Last milestone: $milestone"
  echo
  echo "Current handoff:"
  section "$c" "Current handoff"
else
  echo "No chronicles.md yet."
fi
echo
"$(dirname "$0")/artifacts.sh" "$name"
