#!/bin/bash
# gbrain-server 入口:首启初始化(幂等)→ 起 sshd + pull-sync 循环 + gbrain serve
set -u

MARKER=/home/git/.gitolite-initialized
ADMIN_PUB=/bootstrap/admin.pub          # compose 挂载:管理员公钥(必需)
GBRAIN_HOME=/home/gbrain/.gbrain

log() { echo "[entrypoint] $*"; }

# ── 首启初始化(卷为空时执行一次)────────────────────────────────
if [ ! -f "$MARKER" ]; then
  log "首次启动:初始化 gitolite"
  [ -f "$ADMIN_PUB" ] || { echo "缺少 /bootstrap/admin.pub(管理员公钥)"; exit 1; }

  # gitolite 以 git 用户初始化,admin 公钥即引导密钥
  cp "$ADMIN_PUB" /tmp/admin.pub && chown git /tmp/admin.pub
  su - git -c "gitolite setup -pk /tmp/admin.pub"

  # gbrain-svc 回环只读钥
  su - gbrain -c "ssh-keygen -t ed25519 -N '' -q -f ~/.ssh/gbrain-svc"
  cp /home/gbrain/.ssh/gbrain-svc.pub /home/git/gbrain-svc.pub.tmp
  chown git /home/git/gbrain-svc.pub.tmp

  # 服务端本地管理路径:直接写 conf + keydir,compile 生效(等价于 admin 提交)
  su - git -c '
    cp ~/gbrain-svc.pub.tmp ~/.gitolite/keydir/gbrain-svc.pub
    cp /bootstrap/gitolite-seed.conf ~/.gitolite/conf/gitolite.conf
    gitolite compile && gitolite trigger POST_COMPILE
    rm ~/gbrain-svc.pub.tmp
  '
  touch "$MARKER"
fi

# gbrain 配置(每次启动收敛;由环境变量驱动)
mkdir -p "$GBRAIN_HOME" && chown gbrain "$GBRAIN_HOME"
su - gbrain -c "cat > $GBRAIN_HOME/config.json" <<EOF
{
  "engine": "postgres",
  "database_url": "${DATABASE_URL:?需要 DATABASE_URL}",
  "openai_api_key": "${OPENAI_API_KEY:-}",
  "voyage_api_key": "${VOYAGE_API_KEY:-}"
}
EOF

# ── 起服务 ──────────────────────────────────────────────────────
/usr/sbin/sshd -D -e &
SSHD_PID=$!

# gbrain 回环 ssh 的 known_hosts(sshd 起来后)
sleep 1
su - gbrain -c "ssh-keyscan -H localhost >> ~/.ssh/known_hosts 2>/dev/null" || true

# migrations + serve(gbrain 用户)
su - gbrain -c "gbrain apply-migrations --yes" || log "apply-migrations 非零退出(首启库可能尚未就绪,serve 侧会重试)"
su - gbrain -c "GBRAIN_SERVE=1 gbrain serve --http --port 3001 --bind 0.0.0.0" &
SERVE_PID=$!

# pull-sync 循环(M4 gitolite-sync 命令化之前的过渡)
su - gbrain -c "PULL_SYNC_INTERVAL=${PULL_SYNC_INTERVAL:-120} /usr/local/bin/pull-sync.sh" &

log "gbrain-server 就绪:sshd(22) + serve(3001) + pull-sync"
wait -n $SSHD_PID $SERVE_PID
log "关键进程退出,容器终止(交给 restart 策略)"
exit 1
