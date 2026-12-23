#!/usr/bin/env bash
# Docker 24, Linux. Run from the offline package. No Compose or outbound pulls.
set -Eeuo pipefail
umask 077
cd -- "$(dirname -- "$0")"
root=$(pwd -P)
owner=org.netlive.gbrain.directory
db=gbrain-db
brain=gbrain-brain
network=gbrain-net
die() { echo "[FAIL] $*" >&2; exit 1; }
warn() { echo "[WARN] $*" >&2; }
trap 'echo "[FAIL] deploy.sh line $LINENO" >&2' ERR
action=${1:-help}
case "$action" in
  check|install|start|recreate|diagnose|status|stop|logs) ;;
  *) echo 'bash deploy.sh check|install|start|recreate|diagnose|status|stop|logs'; exit 2 ;;
esac

# Do not adopt or remove containers from a manual deployment or another directory.
managed() {
  local label
  label=$(docker "$1" inspect -f '{{if .Config.Labels}}{{index .Config.Labels "org.netlive.gbrain.directory"}}{{end}}' "$2" 2>/dev/null) || return 1
  [[ "$label" == "$root" ]] || die "$2 已存在且不属于本部署目录"
}
docker version --format 'Docker {{.Server.Version}}' || die '请检查 Docker 服务及访问权限'
case "$action" in
  status|stop|logs|diagnose)
    managed container "$brain" || die "$brain 不存在"
    managed container "$db" || die "$db 不存在"
    case "$action" in
      status) docker inspect -f '{{.Name}} {{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}} DNS={{.HostConfig.Dns}}' "$db" "$brain" ;;
      stop) docker stop -t 120 "$brain" && docker stop -t 120 "$db" ;;
      logs) docker logs --timestamps --tail 120 "$brain" ;;
      diagnose) docker exec -u gbrain "$brain" gbrain netlive-check ;;
    esac
    exit ;;
esac

# Read only named, unquoted fields. Never source user-supplied shell code.
[[ -f .env ]] || die '请先按 README 配置 .env'
unset GBRAIN_HTTP_BIND GBRAIN_HTTP_PORT GBRAIN_GITOLITE_PUBLIC_PORT GBRAIN_EMBEDDING_MODEL \
  GBRAIN_EMBEDDING_DIMENSIONS GBRAIN_CATALOG_GENERAL_SOURCE NETLIVE_RERANKER_ENABLED \
  GBRAIN_DNS_1 GBRAIN_DNS_2 NLC_SUBSTRATE_TLS_VERIFY NLC_SUBSTRATE_CA_FILE OLLAMA_TLS_VERIFY \
  OLLAMA_BASE_URL OLLAMA_API_KEY EMBEDDING_PROXY_BASE_URL EMBEDDING_PROXY_API_KEY \
  EMBEDDING_PROXY_DOCUMENT_BATCH_SIZE EMBEDDING_PROXY_MAX_CONCURRENCY EMBEDDING_PROXY_MAX_CLIENTS EMBEDDING_PROXY_QUEUE_TIMEOUT_MS
declare -A seen=()
while IFS= read -r line || [[ -n "$line" ]]; do
  line=${line%$'\r'}
  [[ "$line" =~ ^[[:space:]]*(#|$) ]] && continue
  [[ "$line" =~ ^([A-Z][A-Z0-9_]*)=(.*)$ ]] || die '.env 仅支持 KEY=value'
  key=${BASH_REMATCH[1]}
  value=${BASH_REMATCH[2]}
  case "$key" in
    NLC_SUBSTRATE_INTERNAL_URL|NLC_SUBSTRATE_CLIENT_ID|OLLAMA_TLS_VERIFY|OLLAMA_API_KEY|EMBEDDING_PROXY_BASE_URL|EMBEDDING_PROXY_API_KEY|EMBEDDING_PROXY_DOCUMENT_BATCH_SIZE|EMBEDDING_PROXY_MAX_CONCURRENCY|EMBEDDING_PROXY_MAX_CLIENTS|EMBEDDING_PROXY_QUEUE_TIMEOUT_MS) ;;
    GBRAIN_COWORK_AUTHORITY_URL) die '旧变量 GBRAIN_COWORK_AUTHORITY_URL 已停用，请配置 NLC_SUBSTRATE_BASE_URL' ;;
    POSTGRES_PASSWORD|GBRAIN_PUBLIC_URL|GBRAIN_HTTP_BIND|GBRAIN_HTTP_PORT|GBRAIN_GITOLITE_PUBLIC_HOST|GBRAIN_GITOLITE_PUBLIC_PORT|NLC_SUBSTRATE_BASE_URL|NLC_SUBSTRATE_TLS_VERIFY|NLC_SUBSTRATE_CA_FILE|OLLAMA_BASE_URL|GBRAIN_EMBEDDING_MODEL|GBRAIN_EMBEDDING_DIMENSIONS|GBRAIN_CATALOG_GENERAL_SOURCE|NETLIVE_RERANKER_ENABLED|GBRAIN_DNS_1|GBRAIN_DNS_2) ;;
    *) die "未支持的 .env 配置项 $key" ;;
  esac
  [[ -z "${seen[$key]:-}" ]] || die "重复配置 $key"
  [[ "$value" =~ ^[a-zA-Z0-9_./:@+-]*$ ]] || die "$key 含不支持的字符，请使用未加引号的值"
  seen[$key]=1
  export "$key=$value"
done < .env
for key in POSTGRES_PASSWORD GBRAIN_PUBLIC_URL GBRAIN_GITOLITE_PUBLIC_HOST NLC_SUBSTRATE_BASE_URL NLC_SUBSTRATE_INTERNAL_URL NLC_SUBSTRATE_CLIENT_ID; do
  [[ -n "${seen[$key]:-}" && -n "${!key}" ]] || die "缺少 $key"
done
[[ "$POSTGRES_PASSWORD" =~ ^[a-zA-Z0-9._-]+$ ]] || die 'POSTGRES_PASSWORD 请使用 URL 安全字符'
export GBRAIN_HTTP_BIND=${GBRAIN_HTTP_BIND:-127.0.0.1} GBRAIN_HTTP_PORT=${GBRAIN_HTTP_PORT:-3001}
export GBRAIN_GITOLITE_PUBLIC_PORT=${GBRAIN_GITOLITE_PUBLIC_PORT:-2222}
export GBRAIN_EMBEDDING_MODEL=${GBRAIN_EMBEDDING_MODEL:-ollama:bge-m3} GBRAIN_EMBEDDING_DIMENSIONS=${GBRAIN_EMBEDDING_DIMENSIONS:-1024}
export EMBEDDING_PROXY_DOCUMENT_BATCH_SIZE=${EMBEDDING_PROXY_DOCUMENT_BATCH_SIZE:-32}
[[ "$EMBEDDING_PROXY_DOCUMENT_BATCH_SIZE" =~ ^[1-9][0-9]{0,15}$ && "$EMBEDDING_PROXY_DOCUMENT_BATCH_SIZE" -le 9007199254740991 ]] || die 'EMBEDDING_PROXY_DOCUMENT_BATCH_SIZE 必须为正整数'
export OLLAMA_BASE_URL=${OLLAMA_BASE_URL:-}
if [[ "$GBRAIN_EMBEDDING_MODEL" == ollama:* ]]; then
  [[ -n "$OLLAMA_BASE_URL" ]] || die '缺少 OLLAMA_BASE_URL'
fi
local_embedding_proxy=false
if [[ "$GBRAIN_EMBEDDING_MODEL" == embedding-proxy:* && -z "${EMBEDDING_PROXY_BASE_URL:-}" ]]; then
  [[ -n "$OLLAMA_BASE_URL" ]] || die '内置 embedding-proxy 需要配置 OLLAMA_BASE_URL（包含 /v1）'
  local_embedding_proxy=true
fi
export NETLIVE_RERANKER_ENABLED=${NETLIVE_RERANKER_ENABLED:-preserve}
[[ "$NETLIVE_RERANKER_ENABLED" =~ ^(true|false|preserve)$ ]] || die 'NETLIVE_RERANKER_ENABLED 无效'
[[ "$GBRAIN_EMBEDDING_DIMENSIONS" =~ ^[1-9][0-9]*$ ]] || die '嵌入维度无效'
for port in "$GBRAIN_HTTP_PORT" "$GBRAIN_GITOLITE_PUBLIC_PORT"; do
  [[ "$port" =~ ^[1-9][0-9]{0,4}$ && "$port" -le 65535 ]] || die '端口无效'
done
[[ "$GBRAIN_HTTP_PORT" != "$GBRAIN_GITOLITE_PUBLIC_PORT" ]] || die 'HTTP 和 SSH 端口重复'
[[ "$GBRAIN_HTTP_BIND" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || die 'GBRAIN_HTTP_BIND 必须为本机 IPv4 地址'
for key in GBRAIN_PUBLIC_URL NLC_SUBSTRATE_BASE_URL NLC_SUBSTRATE_INTERNAL_URL OLLAMA_BASE_URL EMBEDDING_PROXY_BASE_URL; do
  case "$key" in OLLAMA_BASE_URL|EMBEDDING_PROXY_BASE_URL) [[ -n "${!key:-}" ]] || continue ;; esac
  [[ "${!key}" =~ ^https?://[A-Za-z0-9._-]+(:[0-9]+)?(/[^@]*)?$ ]] || die "$key 地址无效"
done
[[ "$GBRAIN_PUBLIC_URL" == https://* ]] || warn '公开 HTTP 地址将明文传输业务凭据，建议配置 HTTPS 反代'
[[ "$NLC_SUBSTRATE_BASE_URL" == https://* ]] || warn 'Substrate 回查使用明文 HTTP'
dns=()
for ip in "${GBRAIN_DNS_1:-}" "${GBRAIN_DNS_2:-}"; do
  [[ -z "$ip" ]] || dns+=(--dns "$ip")
done
if ! grep -Eq '^[[:space:]]*nameserver[[:space:]]+' /etc/resolv.conf; then warn '宿主机没有 nameserver，请确认容器 DNS'; fi
export NLC_SUBSTRATE_TLS_VERIFY=${NLC_SUBSTRATE_TLS_VERIFY:-false}
[[ "$NLC_SUBSTRATE_TLS_VERIFY" =~ ^(true|false)$ ]] || die 'NLC_SUBSTRATE_TLS_VERIFY 只能是 true 或 false'
export OLLAMA_TLS_VERIFY=${OLLAMA_TLS_VERIFY:-false}
[[ "$OLLAMA_TLS_VERIFY" =~ ^(true|false)$ ]] || die 'OLLAMA_TLS_VERIFY 只能是 true 或 false'
substrate_args=(-e NLC_SUBSTRATE_BASE_URL -e NLC_SUBSTRATE_TLS_VERIFY -e NLC_SUBSTRATE_CA_FILE)
if [[ "$NLC_SUBSTRATE_TLS_VERIFY" == false && ( "$NLC_SUBSTRATE_BASE_URL" == https://* || "$NLC_SUBSTRATE_INTERNAL_URL" == https://* ) ]]; then
  warn '已跳过 Substrate HTTPS 证书及主机名校验，仅限可信内网'
fi
if [[ -n "${NLC_SUBSTRATE_CA_FILE:-}" && "$NLC_SUBSTRATE_TLS_VERIFY" == true ]]; then
  [[ "$NLC_SUBSTRATE_CA_FILE" =~ ^/certs/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$ && -s ".$NLC_SUBSTRATE_CA_FILE" ]] || die '请将 CA 放入 certs 并填写 /certs/文件名'
  [[ "$NLC_SUBSTRATE_BASE_URL" == https://* ]] || die '配置 CA 时必须使用 HTTPS'
  substrate_args+=(-v "$root/certs:/certs:ro")
fi
[[ -d bootstrap && ! -L bootstrap ]] || die 'bootstrap 必须是部署目录下的真实目录'
[[ -f bootstrap/substrate-client.secret && ! -L bootstrap/substrate-client.secret && -s bootstrap/substrate-client.secret ]] || die '缺少有效的 bootstrap/substrate-client.secret'
[[ -f bootstrap/admin.pub ]] && ssh-keygen -lf bootstrap/admin.pub >/dev/null || die '缺少有效的 bootstrap/admin.pub'
[[ -s hostkeys/ssh_host_ed25519_key && -s hostkeys/ssh_host_ed25519_key.pub ]] || die '请先按 README 生成 SSH 主机密钥'
if [[ "$action" != check ]]; then
  chmod 600 .env hostkeys/ssh_host_ed25519_key bootstrap/substrate-client.secret
  chmod 644 hostkeys/ssh_host_ed25519_key.pub bootstrap/admin.pub
  # Let the unprivileged server stat /bootstrap/cowork-ssh.enabled on the read-only mount.
  # Keep the secret owner-only and never create the opt-in marker here.
  chmod 0711 bootstrap
fi
pub=$(ssh-keygen -y -P '' -f hostkeys/ssh_host_ed25519_key) || die '检查私钥权限（0600）和格式'
[[ $(awk '{print $1,$2}' <<< "$pub") == "$(awk '{print $1,$2}' hostkeys/ssh_host_ed25519_key.pub)" ]] || die '主机公私钥不匹配'

# Reuse the two literal image names from the shipped Netlive manifest.
manifest=compose.yaml
[[ -f "$manifest" ]] || manifest=compose.netlive.yaml
[[ -f "$manifest" ]] || die '找不到 Netlive Compose 清单'
image_for() {
  awk -v service="$1:" '/^  [^ ]/ {active=($1==service)} active && $1=="image:" {sub(/\r$/, "", $2); print $2}' "$manifest"
}
db_image=$(image_for db)
app_image=$(image_for brain)
[[ "$db_image" =~ ^gbrain-pg:[a-zA-Z0-9._-]+$ && "$app_image" =~ ^gbrain-server:[a-zA-Z0-9._-]+$ ]] || die '无法读取部署清单中的镜像名'
docker_root=$(docker info -f '{{.DockerRootDir}}')
docker info | grep -E 'Storage Driver|Docker Root Dir|Data Space Available|Thin Pool Minimum Free Space' || true
for location in "$root" "$docker_root"; do
  if [[ -d "$location" ]]; then
    df -h "$location"
    free_kb=$(df -Pk "$location" | awk 'NR==2 {print $4}')
    ((free_kb >= 20*1024*1024)) || warn "$location 可用空间不足 20 GiB，请按数据规模确认容量"
  else
    warn "无法检查 $location 容量"
  fi
done
if [[ "$action" == install ]]; then
  [[ -f SHA256SUMS && -f images.tar ]] && grep -Eq '^[[:xdigit:]]{64} [ *](\./)?images\.tar[[:space:]]*$' SHA256SUMS || die '缺少 images.tar 或其校验记录'
  sed 's/\r$//' SHA256SUMS | sha256sum -c -
  docker load -i images.tar
fi
for image in "$db_image" "$app_image"; do
  docker image inspect -f '{{.Id}}' "$image" || die "缺少本地镜像 $image"
done

# A second server opening the same PGDATA can corrupt it. Also refuse stale
# containers owned by a different deployment even if they happen to be stopped.
for name in "$brain" "$db"; do
  if managed container "$name" && [[ "$action" == install ]]; then die '已安装，更新请用 recreate'; fi
done
ids=$(docker ps -aq)
for id in $ids; do
  mounts=$(docker inspect -f '{{range .Mounts}}{{println .Source}}{{end}}' "$id")
  if grep -Fxq "$root/data/pgdata" <<< "$mounts"; then
    [[ $(docker inspect -f '{{.Name}}' "$id") == "/$db" ]] || die '数据库目录已挂载到其他容器，请先迁移旧部署'
  fi
done
if command -v ss >/dev/null && ! managed container "$brain"; then
  for port in "$GBRAIN_HTTP_PORT" "$GBRAIN_GITOLITE_PUBLIC_PORT"; do
    [[ -z "$(ss -H -ltn "sport = :$port")" ]] || die "端口 $port 已被占用"
  done
fi
if docker network inspect "$network" >/dev/null 2>&1; then
  [[ $(docker network inspect -f '{{index .Labels "org.netlive.gbrain.directory"}}' "$network") == "$root" ]] || die "$network 已存在且不属于本部署"
elif [[ "$action" == check ]]; then
  network=$(docker network create --label "$owner=$root" "gbrain-check-$$")
  trap 'docker network rm "$network" >/dev/null' EXIT
else
  docker network create --label "$owner=$root" "$network"
fi

# Test DNS, TLS, Ollama and the local HAProxy configuration before stopping anything.
embedding_args=(-e OLLAMA_BASE_URL -e OLLAMA_TLS_VERIFY -e OLLAMA_API_KEY -e EMBEDDING_PROXY_BASE_URL -e EMBEDDING_PROXY_API_KEY -e EMBEDDING_PROXY_DOCUMENT_BATCH_SIZE -e EMBEDDING_PROXY_MAX_CONCURRENCY -e EMBEDDING_PROXY_MAX_CLIENTS -e EMBEDDING_PROXY_QUEUE_TIMEOUT_MS)
probe_args=("${substrate_args[@]}" "${embedding_args[@]}" -e GBRAIN_EMBEDDING_MODEL)
docker run --rm --pull=never --network "$network" "${dns[@]}" --user gbrain --entrypoint gbrain \
  "${probe_args[@]}" "$app_image" netlive-check
if [[ "$local_embedding_proxy" == true ]]; then
  docker run --rm --pull=never --network "$network" "${dns[@]}" --user gbrain --entrypoint /usr/local/bin/start-embedding-proxy.sh \
    "${embedding_args[@]}" -e EMBEDDING_PROXY_CONFIG_PATH=/tmp/embedding-proxy.cfg "$app_image" --check
fi

# Query the image account rather than assuming 999. Only initialize an empty
# mount root. Existing clusters are checked read-only, never recursively chowned.
pgdata="$root/data/pgdata"
[[ ! -L "$root/data" && ! -L "$pgdata" ]] || die '请使用独立数据目录，不支持符号链接'
contents=
if [[ -d "$pgdata" ]]; then contents=$(ls -A "$pgdata") || die '无法检查数据目录'; fi
if [[ -n "$contents" ]]; then
  docker run --rm --pull=never --network none --user postgres --entrypoint sh \
    -v "$pgdata:/var/lib/postgresql:ro" "$db_image" -ec '
      test "$(cat "$PGDATA/PG_VERSION")" = 18 &&
      test "$(stat -c %u "$PGDATA")" = "$(id -u)" &&
      test -x "$PGDATA" && test -r "$PGDATA/global/pg_control"
    ' || die '已有集群路径、版本或权限不符，请备份后检查，未更改属主'
fi
if [[ "$action" == check ]]; then echo '[OK] 预检通过'; exit 0; fi

mkdir -p data data/git-home data/checkouts data/gbrain-home "$pgdata"
chmod 700 data
if [[ -z "$contents" ]]; then
  docker run --rm --pull=never --network none --entrypoint sh \
    -v "$pgdata:/var/lib/postgresql" "$db_image" -ec '
      chown postgres:postgres /var/lib/postgresql && chmod 0755 /var/lib/postgresql'
fi
if [[ "$action" == recreate ]]; then
  for name in "$brain" "$db"; do
    if managed container "$name"; then
      docker stop -t 120 "$name"
      docker rm "$name"
    fi
  done
fi
run_args=(--pull=never -d --restart unless-stopped --label "$owner=$root" --network "$network" "${dns[@]}")
if managed container "$db"; then
  docker start "$db"
else
  docker run "${run_args[@]}" --name "$db" --network-alias db \
    -e POSTGRES_DB=gbrain -e POSTGRES_USER=gbrain -e POSTGRES_PASSWORD \
    --health-cmd 'pg_isready -U gbrain -d gbrain' --health-interval 5s --health-timeout 3s --health-retries 30 \
    -v "$pgdata:/var/lib/postgresql" "$db_image"
fi
for ((i=0; i<90; i++)); do
  health=$(docker inspect -f '{{.State.Health.Status}}' "$db")
  [[ "$health" != healthy ]] || break
  [[ "$health" != unhealthy ]] || die "数据库异常，请检查 docker logs $db"
  sleep 2
done
[[ "$health" == healthy ]] || die '等待数据库超时'
export DATABASE_URL="postgres://gbrain:$POSTGRES_PASSWORD@db:5432/gbrain?sslmode=disable"
if managed container "$brain"; then
  docker start "$brain"
else
  docker run "${run_args[@]}" --name "$brain" "${probe_args[@]}" \
    -e DATABASE_URL -e GBRAIN_PUBLIC_URL -e GBRAIN_GITOLITE_PUBLIC_HOST -e GBRAIN_GITOLITE_PUBLIC_PORT \
    -e NLC_SUBSTRATE_INTERNAL_URL -e NLC_SUBSTRATE_CLIENT_ID \
    -e GBRAIN_CATALOG_GENERAL_SOURCE \
    -e GBRAIN_EMBEDDING_DIMENSIONS -e NETLIVE_RERANKER_ENABLED \
    -e NETLIVE_GBRAIN_RELATION_LINES=1 -e PULL_SYNC_INTERVAL=120 \
    -p "$GBRAIN_GITOLITE_PUBLIC_PORT:22" -p "$GBRAIN_HTTP_BIND:$GBRAIN_HTTP_PORT:3001" \
    -v "$root/data/git-home:/home/git" -v "$root/data/checkouts:/srv/gbrain-checkouts" \
    -v "$root/data/gbrain-home:/home/gbrain/.gbrain" -v "$root/bootstrap:/bootstrap:ro" \
    -v "$root/hostkeys/ssh_host_ed25519_key:/etc/ssh/ssh_host_ed25519_key:ro" \
    -v "$root/hostkeys/ssh_host_ed25519_key.pub:/etc/ssh/ssh_host_ed25519_key.pub:ro" "$app_image"
fi
for ((i=0; i<90; i++)); do
  if docker exec "$brain" bash -ec 'exec 3<>/dev/tcp/127.0.0.1/3001
    printf "GET /health HTTP/1.0\r\nHost: localhost\r\n\r\n" >&3
    read -rt 3 reply <&3 && [[ "$reply" == HTTP/*" 200 "* ]]' 2>/dev/null; then
    echo '[OK] PostgreSQL healthy，gbrain /health 200'
    exit 0
  fi
  sleep 2
done
die 'gbrain 启动超时，请运行 bash deploy.sh logs'
