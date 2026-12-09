# gbrain 运行机制与 Netlive Cowork 集成

配套的[交互架构图](index.html)包含两个视图。图一解释知识如何进入索引，图二跟踪一个工作区从开通、发布到被会话读回的全过程。本文对照 2026-12-08 的 gbrain 集成提交 `9e3aefb7dc`（上游 `v0.60.824.0`）及 NetliveCoworkPy 集成提交 `24358e2f`。

## 图一　从镜像仓到检索结果

1. **内容与身份分别存放。** 工作区镜像在 Git 中保留发布过的 Markdown 和提交历史。一个 brain 对应一个数据库，里面可以有多个 source。工作区 source 有 Git 工作副本，能力目录 source 由宿主通过 MCP 写入。数据库还保存设备登记、OAuth 授权和索引进度。备份时同时保留数据库、Git 仓和部署密钥。
2. **按 source 索引。** 同步器把仓内路径映射为页面 slug，正文切块入库。镜像根目录的 `gbrain.yml` 选择 `cowork-workspace` pack。`files/` 对应 `workspace-file`，`sessions/` 对应 `session`，`_state.md` 对应 `state`。例如两个工作区都能有 `files/notes`，完整地址包含各自的 source ID。
3. **检索受授权和配置约束。** 关键词检索可直接利用文本，启用嵌入后还能按语义召回。标题、别名及关系信号可参与检索，RRF 融合候选名次，重排和预算裁剪取决于运行配置。取回页面时仍校验 source。具体查询计划见[上游检索实现](../../src/core/search/hybrid.ts)。

## 图二　从开通到会话读回

| 环节 | 当前行为 |
| --- | --- |
| 开通 | 用户在已获授权的 Cowork 中打开带工作区的会话。Netlive 后端携用户 JWT、`user_id`、`cowork_id`、`device_id` 和设备公钥调用 `POST /api/provision`。gbrain 通过 `NLC_SUBSTRATE_BASE_URL` 调用 Substrate 的用户授权清单，以已验证 JWT 的 `surrogate_id` 核对身份，并要求清单中的 `agentId` 精确匹配 `cowork_id`。桌面和云端遵循同一规则。 |
| 身份与设备 | gbrain 按 `(business_user_id, cowork_id)` 唯一登记并分配稳定的 `slug`。同一用户在两个 Cowork 有两个 slug；同一组合下桌面和云端分别登记设备。`tenant_id` 用于 ctx-weft 执行上下文。重复开通同一设备会保留 OAuth client ID 并轮换 secret。 |
| 工作区发布 | 桌面后端从本地工作区读取文件。云端后端通过独立文件服务枚举和读取文件，多节点共享发布身份并用租约协调。两端将允许发布的文件和会话页写入镜像，Keeper 可用当前 Cowork 的模型生成 `_state.md`。 |
| Git 传输 | 发布端校验开通响应中的 SSH 主机公钥，按 `git_host` 和 `git_port` 将镜像的 `main` 推到 `ws/<slug>/<wsid>`。部署示例在同一 IP 将服务器 `2222` 映射到容器 `22`。 |
| 建索引 | `gitolite-sync` 用只读服务身份发现裸仓、拉取并注册 `ws-<slug>-<wsid>`，为该组合的有效设备补上工作区读授权。同步器对照 checkout HEAD 与数据库记录的提交，索引落后时后续轮次会继续追赶。 |
| 会话读取 | 设备凭据通过 `/token` 换取访问令牌，MCP 按设备的 source 读写范围授权。宿主将 `kb_search` 和 `kb_get` 限定到当前工作区；能力描述符单独写入 `cap-<slug>`。会话读取项目背景时可先查本机镜像，再回到授权工作区的 `_state` 页。 |

## 如何验证

用三个身份组合发布同一个页面 slug，并让内容分别带上不同标记。让同一用户跨两个 Cowork，再让另一用户加入其中一个 Cowork。分别确认各自能读到自己的标记、另一个范围的 Git 读写及 MCP 读取被拒绝。发布侧的 `pushed_commit` 与服务端 `indexed_commit` 相同，才表示该次 Git 推送已被索引。首次索引之前，后者可以为空。

[部署手册](../../deploy/docker/README.md)给出 HTTPS 地址、SSH 端口和两种部署的验收步骤。[容器端到端回归](../../tests/docker/netlive-cowork-e2e.py)使用真实 gbrain、PostgreSQL、Gitolite 和测试授权服务验证上述隔离。团队本体和跨成员共享仍是后续提案，当前开通范围为该用户在该 Cowork 的私有知识。
