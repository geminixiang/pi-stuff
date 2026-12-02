#!/usr/bin/env bash
set -eu

name=${0##*/}
label=""
if [[ ${REX_BLOCK:-} =~ ^block:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]]; then
  label=$(rex --autostart=false --timeout=2s api call target.resolve \
    "{\"kinds\":[\"session\"],\"queries\":[\"${REX_BLOCK}\"]}" 2>/dev/null | jq -er --arg block "$REX_BLOCK" \
    '.results | select(length == 1) | .[0] | select(.query == $block and .status == "resolved" and .target.kind == "session") | .target.label' 2>/dev/null) || label=""
fi

if [[ $label != manager ]]; then
  printf '%s: refused; the current Rex pane must belong to the session labeled manager. Found: %s\n' \
    "$name" "${label:-unverified}" >&2
  exit 1
fi

printf '%s: retired; use pi-manager tools in this pane instead. Do not restart legacy watchers or auto-approvers.\n' "$name" >&2
exit 1
