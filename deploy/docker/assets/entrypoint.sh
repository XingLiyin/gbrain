#!/bin/bash
# gbrain-server 入口:密钥/gitolite 收敛(幂等)→ 起 sshd + pull-sync + purge-loop + gbrain serve
set -u

MARKER=/home/git/.gitolite-initialized
ADMIN_PUB=/bootstrap/admin.pub          # compose 挂载:管理员公钥(必需)
# 种子 ACL 放镜像自有路径:/bootstrap 是 compose 的挂载点,放那里会被挂载遮蔽
SEED_CONF=/usr/local/share/gbrain/gitolite-seed.conf
GBRAIN_HOME=/home/gbrain/.gbrain
# 服务端两把钥匙落在 .gbrain 卷内:容器重建(升级镜像)不丢。
#   gbrain-svc   —— 只读发现(gitolite-sync 拉仓)
#   gbrain-admin —— 写 gitolite-admin(开通写 keydir、清扫删 keydir)
GBRAIN_KEYS="$GBRAIN_HOME/ssh"
SVC_KEY="$GBRAIN_KEYS/gbrain-svc"
ADMIN_KEY="$GBRAIN_KEYS/gbrain-admin"

log() { echo "[entrypoint] $*"; }
die() { echo "[entrypoint] FATAL: $*" >&2; exit 1; }

# Both Compose and plain docker run can bind empty, root-owned directories.
chown git:git /home/git && chown gbrain:gbrain /srv/gbrain-checkouts "$GBRAIN_HOME" &&
  chmod 700 /home/git /srv/gbrain-checkouts "$GBRAIN_HOME" || die "无法初始化应用卷权限"
if [ -n "${NLC_SUBSTRATE_BASE_URL:-}" ]; then
  export NLC_SUBSTRATE_CLIENT_SECRET_FILE=/run/gbrain-substrate.secret
  [ -s /bootstrap/substrate-client.secret ] &&
    install -m 600 -o gbrain -g gbrain /bootstrap/substrate-client.secret "$NLC_SUBSTRATE_CLIENT_SECRET_FILE" ||
    die "缺少有效的 bootstrap/substrate-client.secret"
fi
if [ -n "${NLC_SUBSTRATE_CA_FILE:-}" ] && [ "${NLC_SUBSTRATE_TLS_VERIFY:-false}" = true ]; then
  su --whitelist-environment=NLC_SUBSTRATE_CA_FILE - gbrain -c 'test -r "$NLC_SUBSTRATE_CA_FILE" && test -s "$NLC_SUBSTRATE_CA_FILE"' ||
    die "gbrain 无法读取 NLC_SUBSTRATE_CA_FILE，请检查挂载和父目录权限"
fi

# 存量卷里的 .bash_logout(建卷时从镜像继承)同样会污染 `su -` 退出码,
# 镜像侧已删,这里补收存量(/home/git 是卷,镜像的删除不会回溯)。
rm -f /home/git/.bash_logout /home/gbrain/.bash_logout

# ── 服务端密钥(每次启动收敛;卷内持久)────────────────────────────
mkdir -p "$GBRAIN_KEYS"
chown -R gbrain:gbrain "$GBRAIN_HOME"
chmod 700 "$GBRAIN_KEYS"
for k in "$SVC_KEY" "$ADMIN_KEY"; do
  name=$(basename "$k")
  if [ ! -f "$k" ]; then
    log "生成服务端密钥 $name"
    su - gbrain -c "ssh-keygen -t ed25519 -N '' -q -f '$k' -C '$name@gbrain-server'" \
      || die "生成 $name 失败"
  fi
  # 半状态自愈:私钥在、公钥丢 → 从私钥重导出(不触发 ssh-keygen 覆盖询问)
  [ -f "$k.pub" ] || su - gbrain -c "ssh-keygen -y -f '$k' > '$k.pub'" || die "导出 $name.pub 失败"
  chown gbrain:gbrain "$k" "$k.pub"
  chmod 600 "$k"; chmod 644 "$k.pub"
done

# ── gitolite 首启初始化 ──────────────────────────────────────────
if [ ! -f "$MARKER" ]; then
  log "首次启动:初始化 gitolite"
  [ -f "$ADMIN_PUB" ] || die "缺少 /bootstrap/admin.pub(管理员公钥)"

  # 命名卷首挂时归属可能是 root(镜像内该路径若不存在,卷即空且 root 属主),
  # gitolite setup 会在 repositories/ 下建仓,属主不对则 mkdir Permission denied。
  mkdir -p /home/git/repositories && chown git:git /home/git/repositories

  # Gitolite 的 admin 更新钩子及下方种子推送使用 master。
  su - git -c "git config --global init.defaultBranch master" || die "无法设置管理仓默认分支"

  # gitolite 以 git 用户初始化,admin 公钥即引导密钥
  cp "$ADMIN_PUB" /tmp/admin.pub && chown git /tmp/admin.pub
  su - git -c "gitolite setup -pk /tmp/admin.pub" \
    || die "gitolite setup 失败(不落初始化标记,重启可重试)"
  # 后续创建的领域仓与个人仓使用 main。
  su - git -c "git config --global init.defaultBranch main" || die "无法设置业务仓默认分支"

  touch "$MARKER"
fi

# ── 破壳:本地管理态先落种子 ACL + 服务钥(每次启动幂等自愈)──────────
# 这一步只为让 ssh 面可用(gbrain-admin 拿到 gitolite-admin 的 RW+);
# 真正的固化在下面「经仓下发」那步——见那里的注释。
KEYDIR=/home/git/.gitolite/keydir
[ -d "$KEYDIR" ] || die "$KEYDIR 不存在(gitolite 未初始化?)"
changed=0
for k in "$SVC_KEY" "$ADMIN_KEY"; do
  dst="$KEYDIR/$(basename "$k").pub"
  cmp -s "$k.pub" "$dst" || { install -o git -g git -m 644 "$k.pub" "$dst" || die "写入 $dst 失败"; changed=1; }
done
cmp -s "$SEED_CONF" /home/git/.gitolite/conf/gitolite.conf \
  || { install -o git -g git -m 644 "$SEED_CONF" /home/git/.gitolite/conf/gitolite.conf || die "写种子 conf 失败"; changed=1; }
if [ "$changed" = 1 ] || [ ! -s /home/git/.ssh/authorized_keys ]; then
  log "本地管理态收敛(种子 ACL + 服务钥)"
  su - git -c "gitolite compile && gitolite trigger POST_COMPILE" || die "gitolite compile 失败"
fi
[ -s /home/git/.ssh/authorized_keys ] || die "/home/git/.ssh/authorized_keys 未生成"

# gbrain 配置(每次启动收敛;由环境变量驱动)
# mcp.skills_dir 指向镜像内的 keeper 技能目录;publish_skills 必须开,否则
# get_skill 被 assertPublishEnabled 拒绝,cowork keeper 拿不到技能正文。
# 该 appliance 的技能目录只有 keeper 两个技能,发布面即预期暴露面。
# embedding_model / embedding_dimensions 决定向量列宽度,**建库时定死**:
# 首次 apply-migrations 之后再改模型维度需要重建库(见部署手册 §2.4)。
# 缺省留空 = 走 gbrain 自身默认;ollama 形态示例:
#   GBRAIN_EMBEDDING_MODEL=ollama:bge-m3 GBRAIN_EMBEDDING_DIMENSIONS=1024
#   OLLAMA_BASE_URL=http://<ollama 地址>:11434/v1
if [[ "${GBRAIN_EMBEDDING_MODEL:-}" == ollama:* && -z "${OLLAMA_BASE_URL:-}" ]]; then
  die "ollama 需要配置 OLLAMA_BASE_URL（包含 /v1）"
fi
START_EMBEDDING_PROXY=0
if [[ "${GBRAIN_EMBEDDING_MODEL:-}" == embedding-proxy:* && -z "${EMBEDDING_PROXY_BASE_URL:-}" ]]; then
  [[ -n "${OLLAMA_BASE_URL:-}" ]] || die "内置 embedding-proxy 需要配置 OLLAMA_BASE_URL（包含 /v1）"
  export EMBEDDING_PROXY_BASE_URL=http://127.0.0.1:3100/v1
  START_EMBEDDING_PROXY=1
fi
EMB_JSON=""
if [ -n "${GBRAIN_EMBEDDING_MODEL:-}" ]; then
  EMB_JSON="  \"embedding_model\": \"${GBRAIN_EMBEDDING_MODEL}\","
fi
if [ -n "${GBRAIN_EMBEDDING_DIMENSIONS:-}" ]; then
  EMB_JSON="$EMB_JSON
  \"embedding_dimensions\": ${GBRAIN_EMBEDDING_DIMENSIONS},"
fi

su - gbrain -c "cat > $GBRAIN_HOME/config.json" <<EOF
{
  "engine": "postgres",
  "embedding_disabled": ${GBRAIN_EMBEDDING_DISABLED:-false},
${EMB_JSON}
  "database_url": "${DATABASE_URL:?需要 DATABASE_URL}",
  "openai_api_key": "${OPENAI_API_KEY:-}",
  "voyage_api_key": "${VOYAGE_API_KEY:-}",
  "mcp": {
    "skills_dir": "${GBRAIN_SKILLS_DIR:-/usr/local/share/gbrain/keeper-skills}",
    "publish_skills": ${GBRAIN_PUBLISH_SKILLS:-true}
  }
}
EOF

# 两把服务钥的路径经环境变量交给 serve 与 pull-sync(`su -` 会重置环境,
# 必须逐条显式传;缺省值指向 ~/.ssh/* 那套在本 appliance 里并不存在)。
export GBRAIN_GITOLITE_SSH_KEY="${GBRAIN_GITOLITE_SSH_KEY:-$SVC_KEY}"
export GBRAIN_GITOLITE_ADMIN_SSH_KEY="${GBRAIN_GITOLITE_ADMIN_SSH_KEY:-$ADMIN_KEY}"

# ── 起服务 ──────────────────────────────────────────────────────
if [ ! -s /etc/ssh/ssh_host_ed25519_key ]; then
  ssh-keygen -q -t ed25519 -N "" -f /etc/ssh/ssh_host_ed25519_key || die "SSH host key generation failed"
fi
/usr/sbin/sshd -D -e &
SSHD_PID=$!

# gbrain 回环 ssh 的 known_hosts(sshd 起来后;覆盖写,避免每次启动追加膨胀)
sleep 1
su - gbrain -c "mkdir -p ~/.ssh && chmod 700 ~/.ssh && ssh-keyscan -H localhost > ~/.ssh/known_hosts 2>/dev/null" || true

# ── 固化:把种子 ACL + 服务钥经 gitolite-admin 仓推一遍(每次启动收敛)──
#
# 为什么不能只停在上面的本地管理态:开通(provision 写
# keydir/<slug>@<device>.pub)是往 gitolite-admin 仓 push,post-update 钩子
# 会用**仓内容**覆盖 ~/.gitolite —— 只存在于本地态、不在仓里的种子 ACL 会被
# 第一次开通静默抹掉(wild repo 规则 / @gbrain-ro 只读 / gbrain-admin 写权限
# 全失,后续开通 DENIED by fallthru)。所以必须让仓成为真源,与开通同源。
# 必须走 ssh:本地文件路径 push 绕过 gitolite 的 ssh 包装,update 钩子拿不到
# GL_LIBDIR 会直接崩(hook declined)。
SEED_KEYS=/tmp/gbrain-seed-keys
rm -rf "$SEED_KEYS" && mkdir -p "$SEED_KEYS"
cp "$SVC_KEY.pub" "$SEED_KEYS/gbrain-svc.pub"
cp "$ADMIN_KEY.pub" "$SEED_KEYS/gbrain-admin.pub"
cp "$SEED_CONF" "$SEED_KEYS/gitolite.conf"
chown -R gbrain:gbrain "$SEED_KEYS" && chmod 644 "$SEED_KEYS"/*
su - gbrain -c "
  set -e
  export GIT_SSH_COMMAND=\"ssh -i '$ADMIN_KEY' -o BatchMode=yes\"
  rm -rf /tmp/gl-seed
  git clone -q '${GBRAIN_GITOLITE_HOST:-git@localhost}:gitolite-admin' /tmp/gl-seed
  cd /tmp/gl-seed
  cp '$SEED_KEYS'/gitolite.conf conf/gitolite.conf
  cp '$SEED_KEYS'/gbrain-svc.pub keydir/gbrain-svc.pub
  cp '$SEED_KEYS'/gbrain-admin.pub keydir/gbrain-admin.pub
  git add -A
  git diff --cached --quiet && exit 0        # 已收敛,不产生空提交
  git -c user.email=gbrain@localhost -c user.name=gbrain-server \
      commit -qm 'gbrain-server: 种子 ACL + 服务钥收敛'
  git push -q origin HEAD:master
" || die "种子经 admin 仓固化失败"
rm -rf "$SEED_KEYS"
su - gbrain -c "rm -rf /tmp/gl-seed" || true

# Start one shared embedding proxy for both serve and pull-sync. When an
# external URL is configured the proxy is owned by that deployment instead.
if [[ "$START_EMBEDDING_PROXY" == 1 ]]; then
  install -d -o gbrain -g gbrain -m 700 /run/embedding-proxy || die "无法初始化 embedding-proxy 目录"
  export EMBEDDING_PROXY_BIND=127.0.0.1 EMBEDDING_PROXY_PORT=3100
  su --whitelist-environment=OLLAMA_BASE_URL,OLLAMA_TLS_VERIFY,OLLAMA_API_KEY,EMBEDDING_PROXY_API_KEY,EMBEDDING_PROXY_BIND,EMBEDDING_PROXY_PORT,EMBEDDING_PROXY_MAX_CONCURRENCY,EMBEDDING_PROXY_MAX_CLIENTS,EMBEDDING_PROXY_QUEUE_TIMEOUT_MS - gbrain -c 'exec /usr/local/bin/start-embedding-proxy.sh' &
  EMBEDDING_PROXY_PID=$!
  proxy_ready=0
  for ((i=0; i<30; i++)); do
    kill -0 "$EMBEDDING_PROXY_PID" 2>/dev/null || die "embedding-proxy 启动失败"
    if (exec 3<>/dev/tcp/127.0.0.1/3100 &&
        printf 'GET /health HTTP/1.0\r\nHost: localhost\r\n\r\n' >&3 &&
        read -rt 2 reply <&3 && [[ "$reply" == HTTP/*" 200 "* ]]) 2>/dev/null; then
      proxy_ready=1
      break
    fi
    sleep 1
  done
  [[ "$proxy_ready" == 1 ]] || die "embedding-proxy 启动超时"
  log "embedding-proxy 就绪:3100"
fi

# migrations + serve(gbrain 用户)
su - gbrain -c "gbrain apply-migrations --yes" || log "apply-migrations 非零退出(首启库可能尚未就绪,serve 侧会重试)"
if [ "${NETLIVE_GBRAIN_RELATION_LINES:-0}" = 1 ]; then
  su - gbrain -c "gbrain config set line_grammar.enabled true" || die "无法启用 Keeper 引用的原生关系行"
fi
case "${NETLIVE_RERANKER_ENABLED:-preserve}" in
  true|false)
    su - gbrain -c "gbrain config set search.reranker.enabled $NETLIVE_RERANKER_ENABLED" || die "无法配置重排序"
    ;;
  preserve) ;;
  *) die "NETLIVE_RERANKER_ENABLED 只接受 true、false 或 preserve" ;;
esac
su --whitelist-environment=GBRAIN_GITOLITE_PUBLIC_HOST,GBRAIN_GITOLITE_PUBLIC_PORT,GBRAIN_CATALOG_GENERAL_SOURCE,NLC_SUBSTRATE_BASE_URL,NLC_SUBSTRATE_TLS_VERIFY,NLC_SUBSTRATE_CA_FILE,NLC_SUBSTRATE_INTERNAL_URL,NLC_SUBSTRATE_CLIENT_ID,NLC_SUBSTRATE_CLIENT_SECRET_FILE,EMBEDDING_PROXY_BASE_URL,EMBEDDING_PROXY_API_KEY,EMBEDDING_PROXY_DOCUMENT_BATCH_SIZE - gbrain -c "\
  GBRAIN_SERVE=1 \
  GBRAIN_GITOLITE_SSH_KEY='$GBRAIN_GITOLITE_SSH_KEY' \
  GBRAIN_GITOLITE_ADMIN_SSH_KEY='$GBRAIN_GITOLITE_ADMIN_SSH_KEY' \
  GBRAIN_GITOLITE_HOST='${GBRAIN_GITOLITE_HOST:-git@localhost}' \
  GBRAIN_GITOLITE_ADMIN_DIR='${GBRAIN_GITOLITE_ADMIN_DIR:-$GBRAIN_HOME/gitolite-admin}' \
  GBRAIN_PUBLIC_URL='${GBRAIN_PUBLIC_URL:-}' \
  GBRAIN_SERVER_HOST_KEY='${GBRAIN_SERVER_HOST_KEY:-/etc/ssh/ssh_host_ed25519_key.pub}' \
  GBRAIN_DEVICE_STALE_DAYS='${GBRAIN_DEVICE_STALE_DAYS:-}' \
  OLLAMA_BASE_URL='${OLLAMA_BASE_URL:-}' \
  OLLAMA_TLS_VERIFY='${OLLAMA_TLS_VERIFY:-false}' \
  OLLAMA_API_KEY='${OLLAMA_API_KEY:-ollama}' \
  gbrain serve --http --port 3001 --bind 0.0.0.0" &
SERVE_PID=$!

# pull-sync 循环(gitolite-sync 的 while/sleep 外壳;轮尾含 device sweep)
su --whitelist-environment=GBRAIN_CATALOG_GENERAL_SOURCE,NLC_SUBSTRATE_BASE_URL,EMBEDDING_PROXY_BASE_URL,EMBEDDING_PROXY_API_KEY,EMBEDDING_PROXY_DOCUMENT_BATCH_SIZE - gbrain -c "\
  PULL_SYNC_INTERVAL=${PULL_SYNC_INTERVAL:-120} \
  GBRAIN_GITOLITE_SSH_KEY='$GBRAIN_GITOLITE_SSH_KEY' \
  GBRAIN_GITOLITE_ADMIN_SSH_KEY='$GBRAIN_GITOLITE_ADMIN_SSH_KEY' \
  GBRAIN_GITOLITE_HOST='${GBRAIN_GITOLITE_HOST:-git@localhost}' \
  GBRAIN_GITOLITE_ADMIN_DIR='${GBRAIN_GITOLITE_ADMIN_DIR:-$GBRAIN_HOME/gitolite-admin}' \
  GBRAIN_DEVICE_STALE_DAYS='${GBRAIN_DEVICE_STALE_DAYS:-}' \
  OLLAMA_BASE_URL='${OLLAMA_BASE_URL:-}' \
  OLLAMA_TLS_VERIFY='${OLLAMA_TLS_VERIFY:-false}' \
  OLLAMA_API_KEY='${OLLAMA_API_KEY:-ollama}' \
  /usr/local/bin/pull-sync.sh" &

# 独立的每日保留期清理循环，执行 dream 的 purge 阶段。
su --whitelist-environment=EMBEDDING_PROXY_BASE_URL,EMBEDDING_PROXY_API_KEY,EMBEDDING_PROXY_DOCUMENT_BATCH_SIZE,OLLAMA_BASE_URL,OLLAMA_TLS_VERIFY,OLLAMA_API_KEY - gbrain -c 'exec /usr/local/bin/purge-loop.sh' &
PURGE_PID=$!

log "gbrain-server 就绪:sshd(22) + serve(3001) + pull-sync + purge-loop"
critical_pids=("$SSHD_PID" "$SERVE_PID" "$PURGE_PID")
if [[ "$START_EMBEDDING_PROXY" == 1 ]]; then critical_pids+=("$EMBEDDING_PROXY_PID"); fi
wait -n "${critical_pids[@]}"
log "关键进程退出,容器终止(交给 restart 策略)"
exit 1
