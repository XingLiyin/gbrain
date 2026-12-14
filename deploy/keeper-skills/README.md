# Netlive 工作区 Keeper 技能

宿主的 `WorkspaceKeeper` 通过 gbrain 的 `get_skill(name)` 读取技能正文，附上本轮固定快照和前次验收的版本，派发给工作区 Keeper。

| 技能 | 调用时机 | 取材顺序 |
| --- | --- | --- |
| [ws-init-survey](ws-init-survey/SKILL.md) | 首次盘点 | 查看工作区文档和会话目标，沿任务链接读 publication 和 Process Report |
| [ws-refresh-state](ws-refresh-state/SKILL.md) | 已有现状且输入变化 | 从旧现状和变更路径出发，复核受影响任务与前序工作 |

宿主提供 `list_files`、`changes`、`read_file`、`submit_state` 四个工具。技能正文应自包含。Keeper 用一次 `submit_state(body, relations)` 提交现状和有依据的引用，宿主验收后将两者写入同一 Git 提交。gbrain 从工作区的 Markdown 页抽取关系。

## 部署

gbrain-server 镜像将本目录复制到 `/usr/local/share/gbrain/keeper-skills`。使用自管技能目录时，配置 `GBRAIN_SKILLS_DIR` 并启用 `GBRAIN_PUBLISH_SKILLS`。部署后，使用与 Keeper 相同授权的远程客户端分别调用 `get_skill`，核对两份正文及版本。详情见 [Docker 部署说明](../docker/README.md)。
