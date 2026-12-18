# gbrain 架构与 Netlive Cowork 接入

核对日期为 2026-12-09。下图对应 `feat/gitolite-kb-integration` 分支的 Docker 服务端，包括当前工作树中的 Netlive 集成。箭头标注的是调用方向或数据流向。

```mermaid
flowchart TB
  H["Netlive Cowork 后端"]
  A["Substrate<br/>用户 JWT、成员资格与套件授权"]
  subgraph S["gbrain 服务容器"]
    C["运维 CLI"]
    P["开通与状态 API"]
    O["OAuth / MCP<br/>令牌与 source 授权"]
    G["sshd / Gitolite<br/>工作区裸仓"]
    I["gitolite-sync<br/>拉取、注册 source / 索引"]
    T["共享操作层<br/>检索、读写与能力目录"]
  end
  D[("PostgreSQL + pgvector<br/>身份 / 页面 / 索引进度")]
  M["嵌入模型服务"]
  C --> T
  H -->|"用户 JWT 与 Cowork"| P
  P -->|"开通：introspect；索引状态：GET /api/me/agents"| A
  P -->|"登记身份与设备"| D
  P -->|"维护设备公钥"| G
  H -->|"SSH 推送 main"| G
  G -->|"只读拉取"| I
  I -->|"索引内容、记录提交"| D
  I -.->|"启用向量索引"| M
  H -->|"OAuth / MCP"| O
  O --> T
  T -->|"按 source 读写"| D
```

## 运行边界

一个 **brain** 对应一个数据库，**source** 是这个数据库内独立寻址的内容集合。gbrain 的 CLI 和 MCP 共用操作定义与引擎接口。CLI 也支持本机 PGLite，本部署由长期运行的 HTTP/MCP 服务和同步进程共同访问 PostgreSQL。启用向量检索时，索引器和检索侧使用配置的嵌入模型。[核心操作](../../src/core/operations.ts) · [引擎选择](../../src/core/engine-factory.ts) · [Brain 与 source](brains-and-sources.md)

| 外部入口 | 身份与权限 | 持久结果 |
| --- | --- | --- |
| `POST /api/provision` | Netlive 用户 JWT。GBrain 通过 `/api/internal/auth/introspect` 同时验证令牌、用户 subject、工号与目标 Cowork 成员资格，身份同步使用同一鉴权流程 | `provision_users` 按 `(business_user_id, cowork_id)` 唯一登记并分配稳定的 `slug`。每个 `device_id` 独立拥有 OAuth client 和 Gitolite 公钥，重新开通在最终登记时收敛完整读权限 |
| Git over SSH | Gitolite 根据设备公钥识别所属 `slug`，按仓路径授权 | `ws/<slug>/<wsid>` 的 `main` 保存工作区文件、会话发布页和项目背景 |
| `POST /token`、`POST /mcp` | 设备凭据换取 gbrain 令牌。MCP 校验 source 写范围和 `federated_read` 读范围 | 工作区索引为 `ws-<slug>-<wsid>`。能力描述通过 MCP 写入 `cap-<slug>` |
| `GET /api/provision/workspace-status` | 使用请求中的用户 JWT 查询 `/api/me/agents`，按令牌身份和目标 Cowork 查询索引 | 返回当前组合下指定工作区的 `sources.last_commit`，首次索引前可为 `null` |

## 从 Git 到可检索页面

`gitolite-sync` 用只读服务钥发现仓并拉取工作副本，注册 workspace source，将读权限补给同一用户与 Cowork 下仍有效的设备，然后执行增量索引。若服务端工作副本已经拉到新提交而数据库索引落后，后续轮次会继续追赶。设备写入能力目录的权限独立于工作区的 Git 写权限。[同步实现](../../src/commands/gitolite-sync.ts) · [设备登记与授权](../../src/core/provision-registry.ts)

同一用户进入另一个 Cowork 会获得另一个 `slug`。同一组合的桌面和云端设备可以读取该组合授权的 source，Netlive 的项目检索再限定到当前会话的 `wsid`。当前集成只开通个人工作区。[开通接口](../../src/commands/provision-endpoint.ts) · [部署与端到端验收](../../deploy/docker/README.md)
