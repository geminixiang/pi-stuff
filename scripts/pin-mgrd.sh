#!/usr/bin/env bash
set -euo pipefail

manifest=$(realpath "$1")
file=packages/mgrd/releases.json
source=$(jq -er --arg tag "$TAG" --arg sha "$GITHUB_SHA" '
  select(length == 1) | to_entries[0] |
  select((.key | test("^[a-f0-9]{64}$")) and .value.tag == $tag and .value.commit == $sha) | .key
' "$manifest")
[[ "$TAG" =~ ^mgrd-${source:0:12}-[0-9]+\.[0-9]+$ ]]
work=$(mktemp -d)
trap 'if [[ -d "$work/main" ]]; then git worktree remove "$work/main"; fi; rmdir "$work"' EXIT
for attempt in 1 2 3 4 5; do
  git fetch --quiet --no-tags --depth=1 origin refs/heads/main
  base=$(git rev-parse FETCH_HEAD)
  if [[ -d "$work/main" ]]; then
    git -C "$work/main" checkout --quiet --detach "$base"
  else
    git worktree add --quiet --detach "$work/main" "$base"
  fi
  current=$(cd "$work/main" && env -u GH_TOKEN node --input-type=module -e 'import {sourceHash} from "./packages/pi-manager/extensions/service.ts"; console.log(await sourceHash())')
  if [[ "$current" != "$source" ]]; then
    echo "Skip $TAG: main@$base expects $current, not $source."
    exit 0
  fi
  previous=$(jq -r --arg s "$source" '.[$s].tag // empty' "$work/main/$file")
  if [[ "$previous" == "$TAG" ]]; then
    cmp "$manifest" "$work/main/$file"
    echo "Already pinned $TAG on main@$base."
    exit 0
  fi
  if [[ -n "$previous" ]]; then
    [[ "$previous" =~ ^mgrd-${source:0:12}-[0-9]+\.[0-9]+$ ]]
    old_go=$(jq -er --arg s "$source" '.[$s].go' "$work/main/$file")
    new_go=$(jq -er --arg s "$source" '.[$s].go' "$manifest")
    if [[ $(printf '%s\n' "${previous##*-}" "${TAG##*-}" | sort -V | tail -1) != "${TAG##*-}" || $(printf '%s\n' "$old_go" "$new_go" | sort -V | tail -1) != "$new_go" ]]; then
      echo "Skip $TAG ($new_go): main@$base already pins $previous ($old_go)."
      exit 0
    fi
  fi
  echo "main@$base, source $source: pin $file to $TAG ($(sha256sum "$manifest" | cut -d' ' -f1))."
  request=$(jq -n --arg repo "$GITHUB_REPOSITORY" --arg base "$base" --arg path "$file" --arg tag "$TAG" --rawfile data "$manifest" '{
    query: "mutation($input:CreateCommitOnBranchInput!){createCommitOnBranch(input:$input){commit{oid url}}}",
    variables: {input: {branch: {repositoryNameWithOwner: $repo, branchName: "main"}, expectedHeadOid: $base,
      message: {headline: ("chore(mgrd): Pin " + $tag)}, fileChanges: {additions: [{path: $path, contents: ($data | @base64)}]}}}}
  ')
  if [[ "$GITHUB_REF" != refs/heads/main ]]; then
    echo 'Preview only: no main mutation sent.'
    exit 0
  fi
  if gh api graphql --input - --jq '.data.createCommitOnBranch.commit.url' <<< "$request"; then
    exit 0
  fi
  remote=$(git ls-remote --exit-code origin refs/heads/main | cut -f1)
  if [[ "$remote" == "$base" ]]; then
    echo 'Could not write the pin. Check token permissions and branch rules; no bypass attempted.' >&2
    exit 1
  fi
  echo "main moved to $remote; recomputing the pin decision ($attempt/5)."
done
echo 'main kept changing; rerun the pin job.' >&2
exit 1
