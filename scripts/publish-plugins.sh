#!/usr/bin/env bash
set -euo pipefail

branch=refs/heads/plugin-marketplace
source=$(git rev-parse HEAD)
tree=$(git rev-parse HEAD:plugins)
refs=$(git ls-remote origin refs/heads/main "$branch")

if [[ $(awk '$2 == "refs/heads/main" {print $1}' <<< "$refs") != "$source" ]]; then
  echo "Skipping an older main build."
  exit 0
fi

commit_args=("$tree")
if [[ -n $(awk -v branch="$branch" '$2 == branch {print $1}' <<< "$refs") ]]; then
  git fetch --no-tags --depth=1 origin "$branch"
  if [[ $(git log -1 --format=%s FETCH_HEAD) != "Publish Foundry plugins from "* ]]; then
    echo "Refusing to replace an unmanaged $branch." >&2
    exit 1
  fi
  if [[ $(git rev-parse 'FETCH_HEAD^{tree}') == "$tree" ]]; then
    echo "Marketplace is up to date."
    exit 0
  fi
  commit_args+=(-p FETCH_HEAD)
fi

commit=$(git -c user.name='github-actions[bot]' \
  -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
  commit-tree "${commit_args[@]}" -m "Publish Foundry plugins from $source")
git push origin "$commit:$branch"
