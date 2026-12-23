# gbrain 服务端部署与验收

系统管理员和领域管理员分别维护通用仓与领域仓，参见 [Git 仓库开通与撤权](cowork-ssh.md)。该入口默认关闭，当前采用静态授权，管理员角色变化后需运维手动撤权。

适用于 Netlive Cowork 地端和云端接入同一套 gbrain。上游基线为 `v0.60.824.0`，服务端代码来自 `feat/gitolite-kb-integration`，宿主来自 NetliveCoworkPy 的 `codex/gbrain-integration`。下文从空库安装到首个工作区完成索引。[gbrain 架构图与权限模型](../../docs/architecture/netlive-cowork.md)

## 1. 部署前确认地址和凭据

| 配置项 | 谁访问谁 | 示例与用途 |
| --- | --- | --- |
| `NLC_SUBSTRATE_BASE_URL` | gbrain → Substrate | 例 `https://netlive.example.com/substrate`。接受部署根地址或以 `/api` 结尾的地址，保留部署路径前缀。 |
| `NLC_SUBSTRATE_INTERNAL_URL` | gbrain → Substrate 内网入口 | 需要可达 `/api/platform/oauth/token` 和 `/api/internal/auth/introspect`。内部接口仅在私网开放。HTTPS 与业务入口共用 `NLC_SUBSTRATE_TLS_VERIFY`，默认 `false`。 |
| `NLC_SUBSTRATE_CLIENT_ID` | gbrain 服务客户端 | 在 Substrate 注册允许 `auth.introspect` 的服务客户端，使用 client_credentials。 |
| `GBRAIN_PUBLIC_URL` / `NLC_GBRAIN_URL` | Netlive 后端 → gbrain HTTPS 入口 | `https://brain.example.org`。前者由 gbrain 返回给客户端，后者在每个 Netlive 后端设置。反代将 `/api/provision`、`/api/provision/workspace-status`、`/token`、`/mcp` 原路径转发到 3001，并支持 MCP 流式响应 |
| `GBRAIN_GITOLITE_PUBLIC_HOST` | Netlive 桌面和云端 → 对外 Git SSH 地址 | `git@brain.example.org`。填可达的主机名或 IPv4，可与 HTTPS、运维 SSH 共用服务器 IP。用户名可以写入，端口单独配置 |
| `GBRAIN_GITOLITE_PUBLIC_PORT` | 对外 Git SSH 端口 | gbrain 默认公布 `2222`。Compose 用同一个值映射到容器 22，客户端按响应中的 `git_port` 连接 |
| `GBRAIN_GITOLITE_HOST` | gbrain 容器内 → Gitolite | 同容器部署使用默认 `git@localhost`（22），用于开通写公钥和同步拉仓。服务端未设置对外主机时沿用此地址 |

地端和云端后端均携带当前用户的业务 JWT 直接向 gbrain 开通，GBrain 通过 Substrate 内网 introspect 接口鉴权。工作区索引状态查询及通用目录浏览仍使用用户授权清单 `/api/me/agents`。Netlive 后端通过 `NLC_HTTP_SSL_VERIFY`（默认 `false`）控制访问 gbrain 入口的 TLS 校验。Netlive 的 MCP 客户端直接向已配置的 gbrain 地址换令牌。若另接依赖 OAuth discovery 的客户端，检查元数据中的 `issuer`；当前容器入口脚本没有把 `GBRAIN_PUBLIC_URL` 同时传给 `serve --public-url`，部署这类客户端时应给服务启动命令显式加上该参数。

### 设备身份和服务密钥

将服务密钥单独写入部署目录下的 `bootstrap/substrate-client.secret`，设置权限 0600。容器启动时复制到仅 gbrain 用户可读的 `/run/gbrain-substrate.secret`。非容器启动时将 `NLC_SUBSTRATE_CLIENT_SECRET_FILE` 指向服务密钥文件。不要将服务密钥放入桌面或云端 Agent 配置。

首次开通和 `POST /api/provision` 的 `identity_sync` 请求统一通过 `/api/internal/auth/introspect` 验证用户令牌、subject、当前工号和 Cowork 成员资格。个人仓按永久身份和领域分配，成员为 `<cowork_id>-<username>`，自动加入 `cowork-<cowork_id>`。登录同步核对已登记设备及公钥指纹，不轮换密钥。设备重新开通在最终设备登记时一次性计算个人、工作区和目录源的读权限，实际权限变化时才写入。工号变更仅更新所在领域的有效设备和组关系，停用旧成员，页面中的旧成员授权需人工核对。409 表示设备或成员冲突，503 时检查服务客户端、内网地址、证书和上游响应。

## 2. 首次安装

**先确认接入和主机条件。** 在桌面和云端分别用 TCP 检查目标 HTTP 和 Git 端口，禁用 ICMP 不影响部署。确认部署账号有 SSH 登录、目录写入和 Docker 访问权限。用 `docker info`、`df -h` 检查 Docker 数据根和部署目录所在分区。20 GiB 仅作初始容量参考。使用 devicemapper 时还要比较可用池容量和最小保留量。脚本不会更换存储驱动、迁移 Docker 根目录、重启守护进程或修改宿主 DNS。

下方 Compose 的数据库仅在同机 Docker 私有网络中开放，连接串显式使用 `sslmode=disable`。使用外部数据库时启用 TLS，并按部署证书配置 `sslmode=verify-full`。

离线包适用于 Linux x86-64，包含固定版本的 gbrain 和 PostgreSQL 18 + pgvector。包内的 `compose.yaml` 来自仓库的 [Netlive 部署 Compose](compose.netlive.yaml)，实际镜像标签见包内 `images.txt`。仓内的[通用冒烟模板](docker-compose.yml)使用同样的服务器目录布局，其中 PostgreSQL 16 的容器挂载点为 `/var/lib/postgresql/data`。

以下命令针对新包。要使用证书校验开关，请同时更新应用镜像、部署脚本和 Compose 文件。部署机不需要联网。将离线包解压到支持 Linux 文件权限的专用目录（例如 `/opt/gbrain`），进入目录，先校验再装入镜像。

```bash
sha256sum -c SHA256SUMS
docker load -i images.tar
```

从源码自行构建应用时，使用 `docker build -t gbrain-server:0.60.826.0-netlive.20261215-2303 -f deploy/docker/Dockerfile .`。部署机还需要 Compose 指定的本地数据库镜像。

**构建机导出离线包。** 在仓库根目录执行 `./deploy/docker/export-offline.ps1 -Destination ./deploy/docker/out/offline`，目标须为新目录。该命令检查本地 Linux amd64 镜像和诊断入口，导出镜像、Compose 文件、脚本、示例配置、说明和校验清单。可选 `-AppImage gbrain-server:自己的构建标签` 只更新导出包引用，不重打本机标签。传输时保留隐藏文件 `.env.example`，不要复制真实环境变量、证书或数据卷。

**密钥和配置。** 在部署机的专用目录中准备下列文件。`bootstrap/admin.pub` 是运维管理员的公钥，`hostkeys/ssh_host_ed25519_key` 是这台 Git 服务的主机私钥；两者用途不同。`.env` 中的密码用纯十六进制字符生成，可直接用于示例的数据库 URL。

```bash
umask 077
mkdir -p bootstrap hostkeys
# 外层 data 仅供部署用户访问；PG 18 的 postgres 进程需能穿过挂载根。
install -d -m 0700 data data/git-home data/checkouts data/gbrain-home
install -d -m 0755 data/pgdata
cp "$ADMIN_PUBLIC_KEY_FILE" bootstrap/admin.pub
ssh-keygen -q -t ed25519 -N '' -f hostkeys/ssh_host_ed25519_key
cp .env.example .env
printf 'POSTGRES_PASSWORD=%s\n' "$(openssl rand -hex 32)" >> .env
```

在 `.env` 中设置客户端可达的主机和端口。例如：

```dotenv
GBRAIN_GITOLITE_PUBLIC_HOST=git@brain.example.org
GBRAIN_GITOLITE_PUBLIC_PORT=2222
```

在同一目录的 `.env` 中填写 `GBRAIN_PUBLIC_URL`、`NLC_SUBSTRATE_BASE_URL`、`OLLAMA_BASE_URL` 和 Git 对外主机。按部署环境确认嵌入模型和维度。示例把服务器 2222 映射到容器 22，HTTP 默认在本机 3001 供 HTTPS 反代转发。

### 注册 Substrate 服务客户端

每套 GBrain 部署首次接入时，由 **Substrate 系统管理员** 通过 `POST /api/admin/service-clients` 注册一次。地端和云端共用同一套 GBrain 时只需注册一次。当前管理台没有通用的服务客户端注册页面。

先编辑部署目录中的 `.env`，替换下面的示例地址。第一项使用能访问管理 API 和 `/api/me/agents` 的 HTTPS 入口，第二项使用 GBrain 容器能访问的内网入口。不要把 `/api/internal/` 开放到公网。

```dotenv
NLC_SUBSTRATE_BASE_URL=https://netlive.example.org/substrate
NLC_SUBSTRATE_INTERNAL_URL=https://substrate.internal.example.org
NLC_SUBSTRATE_CLIENT_ID=gbrain
```

在部署目录的交互式终端运行以下命令，需要 Python 3。确认管理地址正确，脚本按 `.env` 中的 `NLC_SUBSTRATE_TLS_VERIFY` 设置证书校验。提示时粘贴系统管理员的令牌原文，省略 `Bearer ` 前缀。脚本先查重，再注册仅含 `auth.introspect` 权限的客户端。Substrate 只在注册响应中返回一次 `clientSecret`，脚本将它写入权限为 `0600` 的文件，终端只显示保存路径。

```bash
python3 - <<'PY'
import getpass, http.client, json, os, ssl
from pathlib import Path
from urllib.parse import urlsplit

env = dict(line.split("=", 1) for line in Path(".env").read_text().splitlines()
           if line.startswith("NLC_SUBSTRATE_") and "=" in line)
base = urlsplit(env["NLC_SUBSTRATE_BASE_URL"].rstrip("/"))
if base.scheme != "https" or not base.hostname or base.username or base.query or base.fragment:
    raise SystemExit("请检查 Substrate 管理入口 HTTPS 地址")
verify = env.get("NLC_SUBSTRATE_TLS_VERIFY", "").strip() or "false"
if verify not in ("true", "false"):
    raise SystemExit("NLC_SUBSTRATE_TLS_VERIFY 只能是 true 或 false")
if verify == "true":
    ca = env.get("NLC_SUBSTRATE_CA_FILE", "").strip()
    context = ssl.create_default_context(cafile="." + ca if ca else None)
else:
    context = ssl._create_unverified_context()
path = base.path if base.path.endswith("/api") else base.path + "/api"
path += "/admin/service-clients"
client = env["NLC_SUBSTRATE_CLIENT_ID"]
target = Path("bootstrap/substrate-client.secret")
if target.exists() or not target.parent.is_dir():
    raise SystemExit("请先创建 bootstrap 目录并确认密钥文件尚不存在")
token = getpass.getpass("Substrate 管理员令牌: ").strip()
headers = {"Authorization": "Bearer " + token, "Content-Type": "application/json"}

def request(method, body=None):
    conn = http.client.HTTPSConnection(base.hostname, base.port, timeout=15, context=context)
    try:
        conn.request(method, path, body, headers)
        response = conn.getresponse()
        if not 200 <= response.status < 300:
            raise SystemExit(f"{method} {path} HTTP {response.status}")
        return json.load(response)
    finally:
        conn.close()

if any(row["clientId"] == client for row in request("GET")):
    raise SystemExit("客户端已存在，请核对权限并复用原密钥")
result = request("POST", json.dumps({"clientId": client, "displayName": "GBrain",
                                    "allowedActions": "auth.introspect"}))
if result.get("clientId") != client or not result.get("clientSecret"):
    raise SystemExit("注册响应异常，请先核对客户端状态")
os.umask(0o077)
with target.open("x") as output:
    output.write(result["clientSecret"] + "\n")
print("已保存", target)
PY
```

- **已有客户端**可通过 `GET /api/admin/service-clients` 核对 `clientId`、`enabled: true`、`hasPublicKey: false` 和 `allowedActions` 包含 `auth.introspect`。权限不符时使用新的专用 ID 注册，同步更新 `.env`。登记了公钥的客户端无法使用当前 GBrain 的密钥认证方式。
- **密钥丢失**时先确认影响范围。管理员调用 `POST /api/admin/service-clients/{clientId}/rotate` 会立即作废该客户端的旧密钥和已签发令牌。安全保存新密钥，替换部署目录的密钥文件并重建 GBrain 容器。不要把管理员令牌或服务密钥写入 `.env`。
- **验收**时用授权账号完成一次设备开通或登录身份同步，确认 `POST /api/provision` 返回 200。`deploy.sh check` 的匿名探测无法验证服务权限。

### 内网 TLS、DNS 与模型

- `NLC_SUBSTRATE_TLS_VERIFY=false` 是默认值，业务入口、内网服务令牌和身份回查、管理员注册与回查均跳过证书链及主机名校验。GBrain 启动时记录 `substrate_tls_verification_disabled`。该设置下无需配置 CA。
- **仅限可信内网。** 此设置保留 HTTPS 加密，但无法确认对方身份。能劫持连接的人可以获取用户或管理员 JWT、伪造授权结果。
- `OLLAMA_TLS_VERIFY=false` 是默认值，Ollama 模型探测、Embedding 和对话请求使用该设置。设为 `true` 可恢复证书链和主机名校验。Netlive 地端及云端的 GBrain 访问和云端 GBrain 工作区镜像请求使用宿主的 `NLC_HTTP_SSL_VERIFY`，默认 `false`。
- **已有环境升级**时保留原 `.env`、密钥和数据目录。导入新镜像并更新部署文件后，确认原 `.env` 中的 `NLC_SUBSTRATE_TLS_VERIFY` 为 `false` 或未设置，再执行 `bash deploy.sh recreate`。Compose 部署按下文重新预检并执行 `docker compose up -d --pull never`。仅重启旧容器不会加载新配置。
- **恢复校验**时设为 `true` 并重建容器。使用证书覆盖的 HTTPS 域名。公共 CA 留空即可。使用企业 CA 时，执行 `install -d -m 0755 certs` 和 `install -m 0644 "$APPROVED_CA" certs/internal-root-ca.crt`，再设置 `NLC_SUBSTRATE_CA_FILE=/certs/internal-root-ca.crt`。支持多个 PEM CA 证书，目录中不要放私钥。
- 用 `getent hosts` 分别验证 Substrate 和 Ollama 域名。若需固定内网 DNS，填写 `GBRAIN_DNS_1` 和 `GBRAIN_DNS_2`。下方脚本支持单个 DNS。Compose 使用双 DNS 覆盖文件。更改后须重建容器。
- Ollama 地址示例为 `http://ollama.example.org:11434/v1`，模型名应与 `/api/tags` 返回值匹配。新包示例用 `NETLIVE_RERANKER_ENABLED=false` 关闭外部重排序。设为 `true` 需另配可用的重排序服务。旧部署未配置时默认 `preserve`，保留数据库原设置。显式 true/false 在每次启动时写入 gbrain 配置。
- 启用内置 HAProxy embedding 调度：设置 `GBRAIN_EMBEDDING_MODEL=embedding-proxy:bge-m3`、`GBRAIN_EMBEDDING_DIMENSIONS=1024`，保留实际 Ollama 的 `OLLAMA_BASE_URL` 并清空 `EMBEDDING_PROXY_BASE_URL`。容器启动一个仅监听 `127.0.0.1:3100` 的代理，MCP 与 Git 同步共享同一上游并发额度。`EMBEDDING_PROXY_MAX_CONCURRENCY`（默认 2）限制发往 Ollama 的连接数；`EMBEDDING_PROXY_MAX_CLIENTS`（默认 128）限制代理端连接数；`EMBEDDING_PROXY_QUEUE_TIMEOUT_MS`（默认 30000）限制排队时间。代理读取 HTTP Header `X-Embedding-Input-Type`，Query 优先获得空闲连接，删除该 Header 后转发完整请求体。支持 `EMBEDDING_PROXY_API_KEY` 入站 Bearer 鉴权及独立 `OLLAMA_API_KEY` 上游鉴权，HTTPS 上游沿用 `OLLAMA_TLS_VERIFY`。
- 多个 GBrain 实例使用同一独立调度服务时，设置 `EMBEDDING_PROXY_BASE_URL=http://embedding-scheduler:3100/v1`，切换为外部服务入口。可以复用镜像中的 `/usr/local/bin/start-embedding-proxy.sh` 启动 HAProxy，并通过 `EMBEDDING_PROXY_BIND=0.0.0.0`、`EMBEDDING_PROXY_PORT=3100` 和 `EMBEDDING_PROXY_CONFIG_PATH=/tmp/embedding-proxy.cfg` 指定独立进程的监听与配置路径。代理约定为 OpenAI 兼容 `/v1/embeddings`，接受 `X-Embedding-Input-Type: query` 或 `X-Embedding-Input-Type: document`，缺失或未知值按文档优先级调度。切换至此协议时需同步更新 GBrain 和独立调度服务。已有脑库的 Provider 标识发生变化时，先按嵌入迁移流程核对当前索引身份。
- `embedding-proxy` 的 JSON 请求体只包含 `model` 和 `input`。响应可通过 `data` 数组返回 `embedding`、`index`、`tokens`，GBrain 按 `index` 对齐向量并汇总 token 用量。`GBRAIN_EMBEDDING_DIMENSIONS` 必须与服务实际输出的向量维度一致。
- 在各 GBrain 实例的 `.env` 中配置 `EMBEDDING_PROXY_DOCUMENT_BATCH_SIZE`（默认 32），控制 `embedding-proxy` 每次文档嵌入请求最多携带多少个文本片段。该设置同时适用于在线服务和 Git 同步。Token 上限仍可能将批次进一步拆小；上游请求并发数由 `EMBEDDING_PROXY_MAX_CONCURRENCY` 控制。
- 默认 `GBRAIN_HTTP_BIND=127.0.0.1`。需要 IP 直连时可指定服务器内网 IPv4，并同步设置外部 URL 和网络访问范围。HTTP 会明文传递 JWT 和 OAuth 凭据。建议在前端部署 HTTPS 反代，地端和云端分别配置信任。Substrate 的出站 CA 设置不负责此段连接。

容器内管理和只读同步都使用本机 sshd 的 22 端口。引导脚本写入 Gitolite 种子 ACL，生成独立的只读同步钥、管理钥并初始化数据库。镜像自带 `ws-init-survey`、`ws-refresh-state` 两个 Keeper 技能，默认从 `/usr/local/share/gbrain/keeper-skills` 发布。改用自管技能目录时，通过 `GBRAIN_SKILLS_DIR` 和 `GBRAIN_PUBLISH_SKILLS` 配置。[入口脚本](assets/entrypoint.sh) · [Gitolite 访问规则](assets/gitolite-seed.conf)

### Docker 24 无 Compose

使用 Bash 4.4+、OpenSSH、常用 Linux 命令和本机 Docker。脚本按行读取 `.env`，支持 CRLF 和未加引号的 `KEY=value`，不执行 shell 展开。首次启动沿用上面已加载的镜像。若跳过手动加载，准备好配置后可用 `bash deploy.sh install` 一次完成校验、加载和启动。

```bash
bash -n deploy.sh
bash deploy.sh check
bash deploy.sh start
bash deploy.sh status
bash deploy.sh diagnose
bash deploy.sh logs
```

`install`、`start` 和 `recreate` 先将 `bootstrap/substrate-client.secret` 设为 `0600`，再将 `bootstrap/` 设为 `0711`。这样容器内的 `gbrain` 用户可以检查指定的开关文件，其他用户没有列出目录的权限。`check` 不修改权限。管理员开通接口默认关闭，需要时按 [管理员仓库开通说明](cowork-ssh.md) 创建开关。

如果先前已经创建了开关，但预览仍返回 404，可在部署目录执行以下命令。只需重启应用容器，无需重建数据库或重新注册客户端。

```bash
chmod 0600 bootstrap/substrate-client.secret
chmod 0711 bootstrap
docker restart gbrain-brain
# Compose 部署将上一行替换为 docker compose restart brain
```

预检以容器内 gbrain 身份访问 Substrate 和 Ollama。Substrate 匿名请求预期返回 401，只证明授权端点可达。诊断不发送 JWT、不轮换设备密钥。该流程要求 Ollama 提供原生 `/api/tags`。使用 `bash deploy.sh stop` 停止，`start` 复用已有容器。更新配置、DNS 或已加载镜像后，用 `bash deploy.sh recreate` 在预检通过后重建，保留绑定目录。该操作会短暂停服。

不要让两套编排同时打开同一数据目录。脚本拒绝接管未标记的同名容器和网络。已有现场脚本请保留并另存新脚本。迁移时先做一致性备份，核对旧容器实际挂载点、端口和网络。保留原密码、主机密钥、管理员公钥和四个目录。按旧流程停服并解除旧容器与网络的占用后再启用新编排。非空 PostgreSQL 目录只做版本与权限检查，不递归改属主。不要对存量部署重复执行首次生成密钥或密码的命令。

### Docker Compose

包内运行以下命令。直接从仓库运行时，将 `compose.yaml` 换成 `compose.netlive.yaml`，避免误用通用 PostgreSQL 16 模板。

```bash
export COMPOSE_FILE=compose.yaml
# 如需双 DNS，改用以下设置，后续命令在同一 shell 执行
# export COMPOSE_FILE=compose.yaml:compose.dns.yaml
chmod 600 hostkeys/ssh_host_ed25519_key bootstrap/substrate-client.secret
chmod 644 hostkeys/ssh_host_ed25519_key.pub bootstrap/admin.pub
chmod 0711 bootstrap
docker compose config --quiet
docker compose run --rm --no-deps --user gbrain --entrypoint gbrain brain netlive-check
docker compose up -d --pull never
docker compose ps
docker compose port brain 22
docker compose logs --tail=100 brain
curl -fsS http://127.0.0.1:3001/health
```

## 部署目录与备份

四个数据目录均相对于 Compose 文件所在目录。以部署在 `/opt/gbrain` 为例，PostgreSQL 的数据就在 `/opt/gbrain/data/pgdata` 下。选择支持 Linux UID、GID 和文件权限的文件系统。

| 服务器目录 | 容器内路径 | 内容 |
| --- | --- | --- |
| `./data/pgdata/` | `/var/lib/postgresql` | PostgreSQL 18 集群位于 `18/docker/`，包含页面、向量索引、设备授权和索引进度 |
| `./data/git-home/` | `/home/git` | Gitolite 裸仓、ACL、设备公钥和初始化状态 |
| `./data/checkouts/` | `/srv/gbrain-checkouts` | 同步器拉取并用于索引的 Git 工作副本 |
| `./data/gbrain-home/` | `/home/gbrain/.gbrain` | gbrain 配置、服务 SSH 密钥、管理仓工作副本 |

`bootstrap/admin.pub` 和 `hostkeys/ssh_host_ed25519_key{,.pub}` 继续从部署目录只读挂载。`.env` 提供部署密码和环境配置。应用启动时按镜像内账号设置三个应用目录的属主；PostgreSQL 初始化自己的集群目录。

**一致性备份。** 在部署目录执行以下命令。它先停止服务，让数据库和 Git 都停止写入，再把配置、密钥和四个目录一起归档到部署目录的上一级。归档包含私钥和数据库凭据，请限制读取权限。

```bash
(
  set -e
  umask 077
  backup="../gbrain-backup-$(date -u +%Y%m%dT%H%M%SZ).tar.gz"
  trap 'docker compose start' EXIT
  docker compose stop -t 120
  set -- compose.yaml compose.dns.yaml deploy.sh .env bootstrap hostkeys data
  if [ -d certs ]; then set -- "$@" certs; fi
  sudo tar --numeric-owner -czf - "$@" > "$backup.partial"
  mv "$backup.partial" "$backup"
  sha256sum "$backup" > "$backup.sha256"
)
```

**恢复。** 从原部署目录运行 `sha256sum -c "$backup.sha256"`（`backup` 取实际归档路径），或在新机器上对照摘要校验归档。用已装入同版镜像的 Linux 主机和空部署目录，运行 `sudo tar --numeric-owner -xzpf /path/to/gbrain-backup.tar.gz -C /path/to/empty-deployment`，进入恢复出的部署目录后执行 `docker compose up -d --pull never`。用 `/health` 和一项已知工作区的 Git 提交、索引提交核验恢复结果。

### 能力目录配置

在部署环境配置通用源。Cowork 能力仓由 Netlive 的 Gitolite 索引进程自动发现。

```dotenv
GBRAIN_CATALOG_GENERAL_SOURCE=team-general
```

系统管理员通过 Netlive 的 `deploy/cowork_admin.py grant --general --apply` 在应用外开通 `general`，再手工维护内容。Substrate 确认系统管理员身份后才可登记专用写密钥。Gitolite 引导身份 `admin` 仅保留管理仓权限，升级前使用该身份维护通用仓的管理员需重新开通。索引账号只读 `general` 与领域仓，每轮同步自动将可读的 `cowork/<id>` 注册为 `team-<id>`，例如 `cowork/dev` 对应 `team-dev`。仓根使用 `capabilities/`。新增仓无需修改配置或重启，注册来源时即授予读权限，索引成功后即可召回页面。未发现专属源的 Cowork 仍可使用通用与个人源。

已开通设备使用设备 OAuth Bearer 凭据通过 MCP 访问 Capability 目录。成员与 Cowork 组关系由首次开通和原有身份同步建立及维护。Netlive 的 Source 注册事务根据已登记的成员与 Cowork 组关系，为该领域所有有效设备追加相应领域源的读权限。新设备开通时也读取已登记的来源。召回阶段使用既有设备 OAuth 权限，无需 Substrate 回查或追加授权。尚无团队源或授权暂不可用时，GBrain 仅检索原请求中实际获准的来源；个人 Skill 发布所需完整清单仍拒绝缺失来源。管理员仍可通过 `gbrain provision catalog-reconcile <slug> --revoke` 撤销设备目录权限，显式撤权后，设备重新开通和 Source 注册均不会恢复领域与通用目录读权限；管理员可显式执行 `catalog-reconcile` 恢复。Git 写密钥须另行收回。

有效用户可携带业务令牌访问 `GET /api/catalog/general`，使用 `q` 查询或 `slug` 读取详情。此入口只读、固定来源，无需加入 Cowork。

## 3. 初始化 Netlive 并启用知识发布

1. **云端运行时库。** 在 NetliveCoworkPy 的 `deploy/server/database` 部署目录中执行 `bash manage.sh init`。空库基线 `schema.sql` 一次创建运行时表、`knowledge_credentials` 和 `knowledge_workspaces` 并授予业务账号权限。桌面端首次启动时由应用创建本地 SQLite 表。
2. **Substrate。** 配置真实的 Substrate 并确认 `/api/internal/auth/introspect` 验证收到的用户 JWT。用测试账号验收开通时，无效或过期令牌应返回 401。有效令牌返回的 subject 须与请求用户一致，目标 Cowork 的 `member` 须为 `true`；身份或成员资格不符时 GBrain 返回 403。
3. **发布端。** 桌面和各云端 Agent 设置 `NLC_GBRAIN_URL`，并确保 Git 与 OpenSSH 可用。云端另设 `NLC_FILE_SERVICE_URL`。所有云端节点使用同一个 32 字节密钥文件（64 个十六进制字符），可用 `NLC_GBRAIN_KEY_FILE` 指定，正式部署默认使用 `NLC_CLOUD_RECOVERY_KEY_FILE`。启用后，各节点用同一发布身份和共享租约同步独立文件服务中的工作区。

在 gbrain 的 Compose 目录检查数据库。两项查询应分别返回 pgvector 版本和业务身份复合唯一索引。

```bash
docker compose exec -T db psql -U gbrain -d gbrain -v ON_ERROR_STOP=1 <<'SQL'
SELECT extversion FROM pg_extension WHERE extname = 'vector';
SELECT indexdef FROM pg_indexes WHERE tablename = 'provision_users'
  AND indexdef LIKE '%(business_user_id, cowork_id)%';
SQL
```

## 4. 端到端验收

以下用 `COWORK_GATEWAY` 表示云端会话 API、`GBRAIN_URL` 表示 gbrain，用 `NLC_SUBSTRATE_BASE_URL` 表示配置的 Substrate 地址。使用有授权的测试账号、`COWORK_ID` 和这个账号的 `NETLIVE_JWT`。从 gbrain 所在网络验证回查可达；从桌面与云端 Agent 所在网络分别验证 gbrain HTTPS 和配置的 SSH 端口（示例为 2222）可达。

```bash
# 在部署机检查回查链路，预期 Substrate 匿名请求返回 401
docker exec -u gbrain gbrain-brain gbrain netlive-check
# Compose 部署改用 docker compose exec -T -u gbrain brain gbrain netlive-check
curl -fsS "$GBRAIN_URL/health"
```

1. Substrate introspect 对有效用户令牌返回身份及领域成员资格，桌面和云端均按请求 `cowork_id` 精确校验。在桌面或云端用该账号打开这个 Cowork **带工作区的会话**，在工作区放入包含唯一验收词的 `.md` 文件。宿主会自动调用 `POST /api/provision`，发送用户 JWT、`user_id`、`cowork_id`、`device_id` 和 SSH 公钥。用真实会话验收可避免手工重放开通请求轮换线上设备的 OAuth secret。
2. 先查 Netlive 会话的 `/knowledge`。确认本次验收文件已推送，`pushed_commit` 非空且等于 `indexed_commit`，并且 `indexed=true`。`local_commit` 是响应节点能看到的镜像 HEAD，接管节点上可能暂为空。gbrain 的 `workspace-status` 只返回 `user_id`、`cowork_id`、`indexed_commit`、`git_host`、`git_port`。单看索引值非空不能证明本次推送已索引。再在同一会话搜索并读取唯一验收词所在页。切换到同一用户的另一已授权 Cowork，确认该私有内容不可见。
3. 若同时上线桌面和云端，两侧各做一次。相同 `user_id + cowork_id` 对应同一 `slug`，有独立的 `pc-…`、`cloud-…` 发布设备和 `local-…`、`cloud-…` 工作区。云端节点共享一个云端发布身份。Keeper 通过 MCP `get_skill` 取两项技能，再由 Netlive 调用当前 Cowork 模型生成 `_state.md`；首次背景生成和索引均可能晚于 Git 推送。

```bash
# 云端会话示例，SESSION_ID 取上一步的会话 ID；桌面使用本机后端及其认证方式。
curl -fsS "$COWORK_GATEWAY/api/v1/sessions/$SESSION_ID/knowledge" \
  -H "Authorization: Bearer $NETLIVE_JWT"

# WSID 取上面返回的 workspace_id。核对 git_host、git_port（示例为 2222）和 indexed_commit。
curl -fsSG "$GBRAIN_URL/api/provision/workspace-status" \
  -H "Authorization: Bearer $NETLIVE_JWT" \
  --data-urlencode "cowork_id=$COWORK_ID" --data-urlencode "wsid=$WSID"
```

本机可用 `tests/docker/netlive-cowork-e2e.py` 对构建镜像执行同名页面隔离回归。它使用独立的 Docker 网络、数据库和 SSH 密钥，授权回查由测试服务提供。命令和镜像名称见脚本开头。

## 5. 运行维护与故障定位

无 Compose 时使用 `docker exec gbrain-db …` 和 `docker exec -u gbrain gbrain-brain …` 代替 Compose 的 exec。备份前用 `bash deploy.sh stop` 停止两容器，归档相同文件后再 `bash deploy.sh start`。Compose 诊断使用 `docker compose exec -T -u gbrain brain gbrain netlive-check`。

开通和状态请求完成时输出 `provision_http`，授权失败另有 `substrate_authorization`。使用 `docker logs --since 10m gbrain-brain 2>&1 | grep -E '"event":"(provision_http|substrate_authorization)"'` 查看近期记录。按 `status`、`reason`、`upstream_status` 和 `duration_ms` 判断 DNS、证书、连接、超时、上游拒绝或清单格式问题。没有完成日志时也要检查客户端、监听端口和反代。不要打印 Authorization、设备密钥或完整响应。

| 现象 | 首查与判据 |
| --- | --- |
| 开通或索引状态 400 / 401 / 403 / 503 | 400 检查请求和标识。401 检查业务 JWT 及有效期。403 在开通时核对 introspect 返回的 subject、目标 Cowork 成员资格和工号，查询工作区索引状态时核对 `/api/me/agents` 授权清单。503 检查 Substrate 地址、服务凭据、TLS、超时及上游响应。 |
| 能开通，推送失败 | 对照 `workspace-status` 返回的 `git_host`、`git_port` 和 `docker compose port brain 22`。检查 DNS、防火墙与设备登记。非 22 端口的指纹按 `[主机名]:端口` 匹配。核对挂载的主机公钥及开通时的 `server_host_key` |
| 已推送但检索不到 | 先对比 `pushed_commit` 与 `indexed_commit`，再看 `docker compose logs brain` 的 `gitolite_sync`、拉取、数据库或嵌入错误。周期默认 120 秒，索引耗时另计。提交落后会在后续轮次重试 |
| `indexed=true`，语义召回或项目背景仍异常 | 单独测试 `kb_get` 和 `kb_search`。前者检验页面及 source，后者还涉及检索配置。检查嵌入端点、模型、维度；背景另查 Keeper 技能发布、当前 Cowork 模型和宿主日志 |
| 云端状态接口 404 / 403 / 503 | 检查请求是否到了含集成的 Agent、`NLC_GBRAIN_URL`、会话与工作区归属，再查授权和 gbrain 连通性。云端推送停滞时再查共享租约、各节点密钥以及文件服务的列表、下载和元数据 |
| 设备吊销或陈旧清扫 | `gbrain provision list <slug> --json` 查看设备，`gbrain provision revoke <slug>@<device>` 吊销指定设备的 OAuth 凭据与 Git 公钥。要取消 Cowork 资格，在 Netlive 授权源撤权。已签发的 Git/OAuth 凭据如需立即作废，应同时执行设备吊销 |

运维 CLI 应以容器内 `gbrain` 用户运行。手工吊销或同步需要与入口进程相同的 SSH 环境；例如在 `docker compose exec -u gbrain brain bash` 中设置以下变量。并行 HTTP 开通与手工修改同一个 admin 工作副本时，应错开执行窗口。

```bash
export HOME=/home/gbrain
export GBRAIN_GITOLITE_SSH_KEY="$HOME/.gbrain/ssh/gbrain-svc"
export GBRAIN_GITOLITE_ADMIN_SSH_KEY="$HOME/.gbrain/ssh/gbrain-admin"
gbrain provision list "$SLUG" --json
```

`pull-sync.sh` 周期运行 `gbrain gitolite-sync`，包含每轮末尾的设备清扫，默认 `GBRAIN_DEVICE_STALE_DAYS=90`。为暂停发布，可清空 Netlive 各节点的 `NLC_GBRAIN_URL` 并重启；恢复时使用原 URL、密钥和部署数据目录。[同步循环](assets/pull-sync.sh) · [开通及返回码](../../src/commands/provision-endpoint.ts)

`purge-loop.sh` 在容器启动时执行一次 `gbrain dream --phase purge --json`，每轮结束后等待 24 小时再执行。该阶段使用 `purge.retention_hours`（默认 72 小时），永久清理符合条件的软删除页面及其关联 chunk。受内置保护策略保留的页面会记录在清理报告中，可通过容器日志（`[purge-loop]` 和 JSON 报告）查看结果。[清理循环](assets/purge-loop.sh)
