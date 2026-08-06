#!/bin/bash
# pull-sync:`gbrain gitolite-sync` 的 while/sleep 外壳(容器内常驻)。
# 发现/收敛/报告逻辑全在命令里(src/commands/gitolite-sync.ts);
# 命令自带单飞锁,cron/多实例重叠安全。
set -u
INTERVAL="${PULL_SYNC_INTERVAL:-120}"
export GBRAIN_GITOLITE_HOST="${GBRAIN_GITOLITE_HOST:-git@localhost}"
export GBRAIN_GITOLITE_CHECKOUTS="${GBRAIN_GITOLITE_CHECKOUTS:-/srv/gbrain-checkouts}"
export GBRAIN_GITOLITE_SSH_KEY="${GBRAIN_GITOLITE_SSH_KEY:-$HOME/.gbrain/ssh/gbrain-svc}"

while true; do
  gbrain gitolite-sync || echo "[pull-sync] gitolite-sync reported failures (exit $?)" >&2
  sleep "$INTERVAL"
done
