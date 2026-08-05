# gbrain-server(Docker appliance)

单镜像:gbrain(Bun 编译二进制)+ gitolite3 + sshd + pull-sync 过渡循环;
Postgres 用官方镜像同栈编排(`docker-compose.yml`)。

- 构建:`.\build.ps1`(或 `docker build -t gbrain-server -f deploy/docker/Dockerfile .`)
- 引导:`bootstrap/admin.pub`(gitolite 管理员公钥)必需
- 端口:2222→22(git ssh)、3001(gbrain serve --http)
- ACL:`assets/gitolite-seed.conf` —— wild repos `ws/CREATOR/[a-z0-9-]+`
  (首推自动建仓、仅创建者可写、`gbrain-svc` 全局只读)

完整部署/验收手册见 IpMasterCoworkPy 仓 `docs/gbrain集成-M0部署手册.md`;
集成设计见同仓 `docs/gbrain集成.md`。`assets/pull-sync.sh` 现已是
`gbrain gitolite-sync` 子命令的常驻循环外壳(发现/收敛/sweep 逻辑全在
命令里,脚本只负责 `while/sleep`)。

## keeper skills 部署

M3c keeper 特性(host 仓 `KeeperScheduler`)依赖两个 gbrain 技能
(`ws-init-survey`/`ws-refresh-state`),经 `get_skill` 拉取——部署两步:

1. **拷贝**:把 `deploy/keeper-skills/ws-init-survey/` 与
   `deploy/keeper-skills/ws-refresh-state/` 两个子目录整体拷进服务器上
   gbrain 的 skills 目录(容器内默认按 `autoDetectSkillsDir` 自动探测;
   若显式配置了 `mcp.skills_dir`,拷进该配置指向的目录)。拷贝后:

   ```
   <skills 目录>/ws-init-survey/SKILL.md
   <skills 目录>/ws-refresh-state/SKILL.md
   ```

2. **开启发布**(默认关闭,不开则 `get_skill` 被 `assertPublishEnabled`
   拒绝):

   ```
   gbrain config set mcp.publish_skills true
   ```

3. **冒烟**:以远程 token、非 localOnly 的同等条件调用

   ```
   get_skill(name="ws-init-survey")
   get_skill(name="ws-refresh-state")
   ```

   确认两次都能取到 `body`,且 frontmatter `name` 字段与目录名一致。

详细作者规范/frontmatter 约定见 `../keeper-skills/README.md`(本目录
`deploy/keeper-skills/README.md`)。

## 自动开通面部署(cowork M4a `POST /api/provision`)

登录即开通:桌面端拿 netcowork JWT 直接换开通,不需要运营者手跑
`gbrain provision` CLI。信任根是 netcowork 内省——内省拒绝即开通拒绝,
这是账号被封禁场景下唯一的正门(见下"revoke≠封禁")。

### env

| 变量 | 作用 | 默认 |
|---|---|---|
| `GBRAIN_NETCOWORK_BASE_URL` | 开通面总开关:未设置 → 路由**不挂载**(裸 Express 404,不是手搓 404 body);netcowork 内省 `GET <base>/api/auth/me` 打这个地址 | (无,必须显式设置才开启) |
| `GBRAIN_GITOLITE_HOST` | git ssh host 标签(响应体 `git_host` 字段、admin URL 拼接) | `git@localhost` |
| `GBRAIN_GITOLITE_ADMIN_URL` | gitolite-admin 仓地址(开通要写 keydir) | `${GBRAIN_GITOLITE_HOST}:gitolite-admin` |
| `GBRAIN_GITOLITE_ADMIN_DIR` | gitolite-admin 工作 clone 路径 | `~/.gbrain/gitolite-admin` |
| `GBRAIN_GITOLITE_ADMIN_SSH_KEY` | 写 gitolite-admin 用的 SSH key(与只读发现用的 `GBRAIN_GITOLITE_SSH_KEY` 分开) | `~/.ssh/gbrain-admin` |
| `GBRAIN_PUBLIC_URL` | 响应体 `gbrain_url`(裸 origin,同时是 OAuth issuer URL)与 `mcp_url`(`<gbrain_url>/mcp`,实际 MCP 挂载点)两个字段的来源;未设置退回 `serve --http --public-url` 的值 | (无) |
| `GBRAIN_SERVER_HOST_KEY` | 响应体 `server_host_key` 字段读取的公钥文件路径(终端 known_hosts 用) | `/etc/ssh/ssh_host_ed25519_key.pub` |

`GBRAIN_GITOLITE_ADMIN_*` 三个键与 `gbrain provision`/`gbrain provision
revoke` CLI 共享同一套(单一运维配置面)。限流复用
`resolveOAuthTokenRateLimit()` 解出的同款配置(独立 limiter 实例,与
`/token` 计数桶互不挤占)。

### 冒烟(curl)

成功开通(真实 netcowork JWT):

```bash
curl -sS -X POST http://<host>:3001/api/provision \
  -H "Authorization: Bearer <netcowork-JWT>" \
  -H "Content-Type: application/json" \
  -d '{
    "pubkey": "ssh-ed25519 AAAA...省略... alice@laptop",
    "device_id": "laptop",
    "device_name": "Alice'\''s MacBook Pro"
  }'
# 200 → {"slug":"alice1","git_host":"git@localhost","gbrain_url":"https://gbrain.example.com",
#        "mcp_url":"https://gbrain.example.com/mcp",
#        "client_id":"...","client_secret":"...","server_host_key":"ssh-ed25519 AAAA..."}
```

`gbrain_url` 是裸 origin(同时是 OAuth issuer URL / discovery metadata 的基址,
终端**不要**往它上面拼路径);MCP 面只挂在 `POST <origin>/mcp`,终端应该用
`mcp_url` 作为 MCP 客户端配置的连接地址。`GBRAIN_PUBLIC_URL` 未设置时两个
字段都是 `null`(部署未声明对外地址)。

假 JWT 场景(预期 401,不是 bug——内省对不可达/超时/非 200/解析失败一律
统一折叠成 unauthorized,不向未认证探测者泄漏 netcowork 内部状态):

```bash
curl -sS -X POST http://<host>:3001/api/provision \
  -H "Authorization: Bearer not-a-real-jwt" \
  -H "Content-Type: application/json" \
  -d '{"pubkey":"ssh-ed25519 AAAA... x@y","device_id":"laptop"}'
# 401 → {"error":"unauthorized"}
```

`GBRAIN_NETCOWORK_BASE_URL` 未配置时,同一个 `curl` 命中裸 404
(路由从未挂载)——用这个区分"部署未开启开通面"与"JWT 无效"两种 401/404。

### 开通后验证

1. **注册表可见**:`gbrain provision list <slug> --json` 应能看到刚开通
   的设备(`device_id`/`client_id`/`last_active`)。
2. **git push 走通**:终端用开通响应对应的私钥(与提交的 `pubkey` 配对)
   `git push git@<host>:ws/<slug>/<wsid>`,应免密码走通(gitolite ACL
   已收到这把新 key)。
3. **MCP query 走通**:用响应体 `client_id`/`client_secret` 换 token

   ```bash
   curl -sS -X POST http://<host>:3001/token \
     -d grant_type=client_credentials -d client_id=<client_id> -d client_secret=<client_secret>
   ```

   再拿到的 access token 打一次 MCP `query` 工具调用,应返回该用户
   source 下的结果(而非 403/空)。

**revoke ≠ 封禁**:`gbrain provision revoke <slug>@<device>` 只清空
**这一个设备**的 OAuth client + gitolite key,设备下次登录/doctor run 会
静默重新开通(401 → 自动重开通),不是账号级封禁。要封禁一个人,
唯一正门是禁用其 netcowork 账号——这会让内省失败,进而挡住重开通,
是本设计里唯一能真正拒绝一个人的关卡。

## 清扫与运维

`assets/pull-sync.sh`(容器内常驻循环,`entrypoint.sh` 启动)每
`PULL_SYNC_INTERVAL`(默认 120)秒调一次 `gbrain gitolite-sync`——这个
命令**已经内含 device sweep**(轮尾:算过陈旧设备清扫 + legacy key 报告),
不需要额外挂一条 cron 行。命令自带单飞锁(`gitolite-sync.ts`),即便
换成真实 crontab(比如非容器化部署里 `*/2 * * * * gbrain
gitolite-sync`)与这个循环重叠调用也是安全的。

### 陈旧设备清扫

- `GBRAIN_DEVICE_STALE_DAYS`(默认 90,非法值/`<=0` 退回默认):设备
  最近活跃(优先 token 签发时间,无则退回 `last_provisioned_at`)超过
  这个天数(**严格大于**,90 天整当天不算超)→ 自动执行与 `revoke`
  完全相同的三步清理(删 OAuth client + 级联 token、删 keydir pub、
  注册表 `retired_at` 置位)。
- 清扫写 admin 仓用 `GBRAIN_GITOLITE_ADMIN_*`(与开通面同一套 env,见
  上一节表格),与只读发现用的 `GBRAIN_GITOLITE_SSH_KEY` 是两把不同的
  key。
- `gbrain gitolite-sync --json` 报告里能看到 `swept_devices`(本轮清扫
  掉的设备)、`skipped_devices`(并发状态变化导致跳过、非 error)、
  `legacy_keys`(见下)。

### 运维命令

```bash
# 查看某用户名下全部设备(含已 retired)
gbrain provision list alice1 --json

# 立即吊销单个设备(不等 sweep 周期)
gbrain provision revoke alice1@laptop
# revoke != ban — 该设备下次登录/doctor run 会静默重新开通;
# 要封禁一个人,禁用其 netcowork 账号(唯一正门)。
```

### `legacy_keys`:需人工核实

`gitolite-sync`/sweep 尾部会扫 keydir 里所有匹配旧格式(`<slug>.pub`,
G4 时代、无 `@device` 后缀、预设备维度改造)且 slug 在注册表里已知的
公钥文件,计入报告的 `legacy_keys` 清单(`{file, slug}`)。**v1 只报告、
不自动删**——这类文件天生没有 `provision_devices` 行,系统无法判断它是
否仍被使用,强行删除有踢掉活跃终端的风险。运维看到 `legacy_keys` 非空
时,需要人工核实该 slug 是否已经用新的 `<slug>@<device>.pub` 格式重新
开通过、旧文件确认废弃后再用 `git rm`(gitolite-admin 仓)或
`gbrain provision revoke` 手工处置,不要批量脚本化删除。
