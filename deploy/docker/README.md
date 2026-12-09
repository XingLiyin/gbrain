# gbrain 服务端部署与验收

适用于 Netlive Cowork 地端和云端接入同一套 gbrain。上游基线为 `v0.60.824.0`，服务端代码来自 `feat/gitolite-kb-integration`，宿主来自 NetliveCoworkPy 的 `codex/gbrain-integration`。下文从空库安装到首个工作区完成索引。[gbrain 架构图与权限模型](../../docs/architecture/netlive-cowork.md)

## 1. 部署前确定三个地址

| 配置项 | 谁访问谁 | 示例与用途 |
| --- | --- | --- |
| `GBRAIN_COWORK_AUTHORITY_URL` | gbrain → Netlive 云端网关 | `https://cowork.example.org`。填根地址，服务自动拼 `/api/v1/coworks/{cowork_id}/knowledge-identity`。桌面开通也需要这条链路 |
| `GBRAIN_PUBLIC_URL` / `NLC_GBRAIN_URL` | Netlive 后端 → gbrain HTTPS 入口 | `https://brain.example.org`。前者由 gbrain 返回给客户端，后者在每个 Netlive 后端设置。反代将 `/api/provision`、`/api/provision/workspace-status`、`/token`、`/mcp` 原路径转发到 3001，并支持 MCP 流式响应 |
| `GBRAIN_GITOLITE_PUBLIC_HOST` | Netlive 桌面和云端 → 对外 Git SSH 地址 | `git@brain.example.org`。填可达的主机名或 IPv4，可与 HTTPS、运维 SSH 共用服务器 IP。用户名可以写入，端口单独配置 |
| `GBRAIN_GITOLITE_PUBLIC_PORT` | 对外 Git SSH 端口 | gbrain 默认公布 `2222`。Compose 用同一个值映射到容器 22，客户端按响应中的 `git_port` 连接 |
| `GBRAIN_GITOLITE_HOST` | gbrain 容器内 → Gitolite | 同容器部署使用默认 `git@localhost`（22），用于开通写公钥和同步拉仓。服务端未设置对外主机时沿用此地址 |

Netlive 网关须向后端传递用户 Bearer JWT，后端须能访问 Substrate 的桌面授权清单或云端套件授权。gbrain 和两种 Netlive 部署均须信任各自访问地址的 TLS 证书。Netlive 的 MCP 客户端直接向已配置的 gbrain 地址换令牌。若另接依赖 OAuth discovery 的客户端，检查元数据中的 `issuer`；当前容器入口脚本没有把 `GBRAIN_PUBLIC_URL` 同时传给 `serve --public-url`，部署这类客户端时应给服务启动命令显式加上该参数。

## 2. 首次安装

下方 Compose 的数据库仅在同机 Docker 私有网络中开放，连接串显式使用 `sslmode=disable`。使用外部数据库时启用 TLS，并按部署证书配置 `sslmode=verify-full`。

以下示例在 Linux 部署机上使用 Docker Compose、同一服务器 IP 上的 Git SSH 2222、同机 HTTPS 反代和可达的 Ollama `bge-m3` 服务。数据库示例为 PostgreSQL 16 + pgvector。仓内通用 [Compose 模板](docker-compose.yml) 的默认值是 `postgres:16`、`2222:22`，也没有向容器传入新的授权地址。**Netlive 首次安装使用下方完整 Compose**。

**构建。** 从包含本次改造的 gbrain 工作树根目录运行。离线环境可在同架构构建机上构建并用 `docker save` / `docker load` 传输镜像。

```bash
docker build -t gbrain-server:netlive -f deploy/docker/Dockerfile .
```

**密钥和配置。** 在部署机的专用目录中准备下列文件。`bootstrap/admin.pub` 是运维管理员的公钥，`hostkeys/ssh_host_ed25519_key` 是这台 Git 服务的主机私钥；两者用途不同。`.env` 中的密码用纯十六进制字符生成，可直接用于示例的数据库 URL。

```bash
umask 077
mkdir -p bootstrap hostkeys
cp "$ADMIN_PUBLIC_KEY_FILE" bootstrap/admin.pub
ssh-keygen -q -t ed25519 -N '' -f hostkeys/ssh_host_ed25519_key
printf 'POSTGRES_PASSWORD=%s\n' "$(openssl rand -hex 32)" > .env
```

在 `.env` 中设置客户端可达的主机和端口。例如：

```dotenv
GBRAIN_GITOLITE_PUBLIC_HOST=git@brain.example.org
GBRAIN_GITOLITE_PUBLIC_PORT=2222
```

在同一目录保存 `compose.yaml`，替换 HTTPS 服务地址及 `OLLAMA_BASE_URL`。端口分工为 **服务器 22 → 运维 SSH，服务器 2222 → 容器 22 → Gitolite**。防火墙向桌面和云端后端放行所选 TCP 端口。示例的 3001 仅供本机反代转发。创建数据库前确认 Ollama 上可用的模型及其向量维度与下方配置一致。

```yaml
services:
  db:
    image: pgvector/pgvector:pg16
    environment:
      POSTGRES_DB: gbrain
      POSTGRES_USER: gbrain
      POSTGRES_PASSWORD: "${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD}"
    volumes:
      - pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U gbrain -d gbrain"]
      interval: 5s
      timeout: 3s
      retries: 30
    restart: unless-stopped

  brain:
    image: gbrain-server:netlive
    depends_on:
      db:
        condition: service_healthy
    environment:
      DATABASE_URL: "postgres://gbrain:${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD}@db:5432/gbrain?sslmode=disable"
      GBRAIN_PUBLIC_URL: "https://brain.example.org"
      GBRAIN_COWORK_AUTHORITY_URL: "https://cowork.example.org"
      GBRAIN_GITOLITE_PUBLIC_HOST: "${GBRAIN_GITOLITE_PUBLIC_HOST:?set public Git host}"
      GBRAIN_GITOLITE_PUBLIC_PORT: "${GBRAIN_GITOLITE_PUBLIC_PORT:-2222}"
      GBRAIN_EMBEDDING_MODEL: "ollama:bge-m3"
      GBRAIN_EMBEDDING_DIMENSIONS: "1024"
      OLLAMA_BASE_URL: "http://ollama.example.org:11434/v1"
      PULL_SYNC_INTERVAL: "120"
    ports:
      - "${GBRAIN_GITOLITE_PUBLIC_PORT:-2222}:22"
      - "127.0.0.1:3001:3001"
    volumes:
      - git-home:/home/git
      - checkouts:/srv/gbrain-checkouts
      - gbrain-home:/home/gbrain/.gbrain
      - ./bootstrap:/bootstrap:ro
      - ./hostkeys/ssh_host_ed25519_key:/etc/ssh/ssh_host_ed25519_key:ro
      - ./hostkeys/ssh_host_ed25519_key.pub:/etc/ssh/ssh_host_ed25519_key.pub:ro
    restart: unless-stopped

volumes:
  pgdata: {}
  git-home: {}
  checkouts: {}
  gbrain-home: {}
```

容器内管理和只读同步都使用本机 sshd 的 22 端口。引导脚本写入 Gitolite 种子 ACL，生成独立的只读同步钥、管理钥并初始化数据库。镜像自带 `ws-init-survey`、`ws-refresh-state` 两个 Keeper 技能，默认从 `/usr/local/share/gbrain/keeper-skills` 发布。改用自管技能目录时，通过 `GBRAIN_SKILLS_DIR` 和 `GBRAIN_PUBLISH_SKILLS` 配置。[入口脚本](assets/entrypoint.sh) · [Gitolite 访问规则](assets/gitolite-seed.conf)

```bash
chmod 644 hostkeys/ssh_host_ed25519_key.pub bootstrap/admin.pub
docker compose config --quiet
docker compose up -d
docker compose ps
docker compose port brain 22
docker compose logs --tail=100 brain
curl -fsS http://127.0.0.1:3001/health
```

## 3. 初始化 Netlive 并启用知识发布

1. **云端运行时库。** 在 NetliveCoworkPy 的 `deploy/server/database` 部署目录中执行 `bash manage.sh init`。空库基线 `schema.sql` 一次创建运行时表、`knowledge_credentials` 和 `knowledge_workspaces` 并授予业务账号权限。桌面端首次启动时由应用创建本地 SQLite 表。
2. **授权网关。** 启动 Netlive 云端后端和网关，从 gbrain 所在网络访问 `GET /api/v1/coworks/{cowork_id}/knowledge-identity`。有效用户 JWT 应返回该用户的 `user_id` 和已授权的 `cowork_id`。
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

以下用 `COWORK_GATEWAY`、`GBRAIN_URL` 表示两个 HTTPS 根地址。使用有授权的测试账号、`COWORK_ID` 和这个账号的 `NETLIVE_JWT`。从 gbrain 所在网络验证回查可达；从桌面与云端 Agent 所在网络分别验证 gbrain HTTPS 和配置的 SSH 端口（示例为 2222）可达。

```bash
curl -fsS "$COWORK_GATEWAY/api/v1/coworks/$COWORK_ID/knowledge-identity" \
  -H "Authorization: Bearer $NETLIVE_JWT"
curl -fsS "$GBRAIN_URL/health"
```

1. 回查应返回预期的 `user_id`（已认证的 `surrogate_id`）和 `cowork_id`。在桌面或云端用该账号打开这个 Cowork **带工作区的会话**，在工作区放入包含唯一验收词的 `.md` 文件。宿主会自动调用 `POST /api/provision`，发送用户 JWT、`user_id`、`cowork_id`、`device_id` 和 SSH 公钥。用真实会话验收可避免手工重放开通请求轮换线上设备的 OAuth secret。
2. 查询下方状态接口。`local_commit` 表示响应节点能看到的镜像 HEAD，接管节点上可能暂为空；`pushed_commit` 是最近确认推到 Gitolite 的提交；`indexed_commit` 来自 gbrain。等待后两者相等且 `indexed=true`，再在同一会话用 `kb_search` 搜索验收词、用 `kb_get` 读取返回页。换到同一用户的另一已授权 Cowork 后，该私有工作区内容应不可见。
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

| 现象 | 首查与判据 |
| --- | --- |
| 开通 400 / 401 / 403 / 404 | 缺少或误填 Cowork ID 返回 400，缺 Bearer 返回 401。用户身份不符、回查遭拒或网关不可达会返回 403。404 时检查 `GBRAIN_COWORK_AUTHORITY_URL` 和反代路径。用同一测试 JWT 直查 `knowledge-identity` 核对授权 |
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

`pull-sync.sh` 周期运行 `gbrain gitolite-sync`，包含每轮末尾的设备清扫，默认 `GBRAIN_DEVICE_STALE_DAYS=90`。为暂停发布，可清空 Netlive 各节点的 `NLC_GBRAIN_URL` 并重启；恢复时使用原 URL、密钥和数据卷。[同步循环](assets/pull-sync.sh) · [开通及返回码](../../src/commands/provision-endpoint.ts)
