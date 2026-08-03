#!/bin/bash
# pull-sync:gitolite 仓 → checkout → gbrain sync(M4 `gbrain gitolite-sync` 的过渡版)
# 以 gbrain 用户运行;经 ssh 回环走 gitolite ACL 正门发现与拉取。
set -u
INTERVAL="${PULL_SYNC_INTERVAL:-120}"
CHECKOUTS=/srv/gbrain-checkouts
SSH="ssh -i $HOME/.ssh/gbrain-svc -o BatchMode=yes"

while true; do
  # 发现:gitolite info 列出 gbrain-svc 可读的 ws/<user>/<wsid>
  repos=$($SSH git@localhost info 2>/dev/null | grep -oE 'ws/[a-z0-9]+/[a-z0-9-]+' | sort -u)
  for repo in $repos; do
    id="ws-$(echo "$repo" | cut -d/ -f2)-$(echo "$repo" | cut -d/ -f3)"
    dir="$CHECKOUTS/$id"
    if [ ! -d "$dir/.git" ]; then
      GIT_SSH_COMMAND="$SSH" git clone "git@localhost:$repo" "$dir" \
        && gbrain sources add "$id" --path "$dir" \
        && gbrain sync --source "$id"
      continue
    fi
    before=$(git -C "$dir" rev-parse HEAD 2>/dev/null)
    GIT_SSH_COMMAND="$SSH" git -C "$dir" pull --ff-only >/dev/null 2>&1
    after=$(git -C "$dir" rev-parse HEAD 2>/dev/null)
    [ "$before" != "$after" ] && gbrain sync --source "$id"
  done
  sleep "$INTERVAL"
done
