# Shared helpers for the Chronicles status scripts. Sourced, not executed.
# Every script is read-only and exits 0: a non-zero exit aborts the skill that invokes it.

project="${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"
root="$project/docs/chronicles"

# Extracts a blockquote metadata field (> **Key:** value), including wrapped continuation lines.
field() {
  awk -v key="$2" '
    BEGIN { prefix = "> **" key ":**"; plen = length(prefix); found = 0; out = "" }
    !found && substr($0, 1, plen) == prefix {
      found = 1
      val = substr($0, plen + 1)
      sub(/^[[:space:]]+/, "", val)
      out = val
      next
    }
    found {
      if ($0 ~ /^>[[:space:]]*\*\*/ || $0 !~ /^>[[:space:]]+[^[:space:]]/) {
        exit
      }
      cont = $0
      sub(/^>[[:space:]]+/, "", cont)
      out = out " " cont
    }
    END { if (found) print out }
  ' "$1"
}

section() {
  awk -v h="## $2" '$0 == h {f=1; next} /^## /{f=0} f' "$1"
}

efforts() {
  for d in "$root"/*/; do
    [ -d "$d" ] || continue
    d=${d%/}
    printf '%s\n' "${d##*/}"
  done
}

resolve() {
  if [ -d "$root/$1" ]; then
    printf '%s\n' "$1"
    return
  fi
  matches=$(efforts | grep -iF -- "$1" || true)
  if [ "$(printf '%s\n' "$matches" | grep -c . || true)" -eq 1 ]; then
    printf '%s\n' "$matches"
  fi
}

list_efforts() {
  echo "Efforts under docs/chronicles:"
  efforts | sed 's/^/- /'
}
