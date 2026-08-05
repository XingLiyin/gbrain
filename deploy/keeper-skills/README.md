# keeper-skills —— IpMasterCoworkPy keeper 两技能部署资产

本目录承载 IpMasterCoworkPy(host 仓)M3c keeper 特性依赖的两个 gbrain 技能:

- `ws-init-survey/SKILL.md` —— 工作区首版 `_state.md` 盘点(游标 ref 不存在时派发)
- `ws-refresh-state/SKILL.md` —— 工作区 `_state.md` 增量刷新(游标 ref 已存在时派发)

两技能的调用方是 host 仓 `src/ipmastercowork/mirror/keeper.py` 的
`KeeperScheduler`,不是终端用户对话——它们经 gbrain 原生 `get_skill(name)`
读接口被拉取 body 后直接拼进派发 prompt,服务端本身不需要任何自定义代码、
不需要 source 种子、不需要授权扩展。

## 作者规范(本目录两技能遵循)

**过渡纪律**:在 gbrain 远程资产面(references/scripts 的跨仓分发机制)
落地之前,本目录下的 SKILL.md 一律 prose 自包含——正文不得引用
`references/*` 或 `scripts/*` 之类的旁挂文件路径,任何脚本级操作需求都以
prose 内联的命令描述表达(keeper 侧的执行体本身带 bash 能力,能直接照描述
跑命令)。这条规范只针对本目录;仓内其它已有技能(如
`skills/brain-ops/SKILL.md`)如果本来就依赖 references/scripts,不受此约束
追溯影响。

修订本目录任何 SKILL.md 时,新增内容同样要遵守这条纪律——不要为了图方便
拆出一个 `references/` 子目录再从正文引用它。

## Frontmatter 约定

两技能的 frontmatter 声明 `name`/`version`/`description`/`triggers`/
`mutating` 五个字段,对齐仓内 `src/core/skill-frontmatter.ts` 解析的字段
集合。该解析器额外认得 `writes_pages`/`writes_to`/`tools`/`brain_first`,
这几个描述的是"写 brain 页面"这一类语义——keeper 两技能操作的是镜像仓
文件而非 brain 页面,不适用,故不声明。但 `mutating` 不在此列:按
`ParsedFrontmatter` 的注释("Does this skill have side effects? Distinct
from writes_pages."),它是一个独立于 brain 页面语义的**通用副作用标志**,
标注的是"这个技能会不会产生副作用"。keeper 两技能都会写 `_state.md` 并
提交 git commit,显然有副作用,必须如实声明 `mutating: true`——省略会让
`get_skill` 返回给客户端的 `client_guidance.mutating` 错误报告为 `false`。

## 部署步骤

1. **拷入服务器 skills 目录**:把本目录下的 `ws-init-survey/` 与
   `ws-refresh-state/` 两个子目录整体拷贝进服务器上 gbrain 的 skills 目录
   (默认按 `autoDetectSkillsDir` 自动探测;如服务器显式配置了
   `mcp.skills_dir`,则拷进该配置指向的目录)。拷贝后目录结构应为:

   ```
   <skills 目录>/ws-init-survey/SKILL.md
   <skills 目录>/ws-refresh-state/SKILL.md
   ```

2. **开启技能发布**:确认服务器上 `mcp.publish_skills` 为开(默认关闭,
   需显式开启,否则远程 `get_skill` 调用会被 `assertPublishEnabled` 拒绝):

   ```
   gbrain config set mcp.publish_skills true
   ```

3. **验证**:以 keeper 侧同等条件(远程 token、非 localOnly)调用
   `get_skill(name="ws-init-survey")` 与 `get_skill(name="ws-refresh-state")`,
   确认能取到 `body` 且 frontmatter 中 `name` 字段与目录名一致。

部署完成后,host 侧 `IpMasterCoworkPy` 的 KeeperScheduler 才能在
`kb_mirror_enabled ∧ kb_base_url` 均具备的前提下正常拉取这两个技能;拉不到
时按设计走"本轮跳过退避",不会硬失败。

**注**:M0 部署手册(host 仓 `docs/` 下)应在服务器部署步骤中补一条,指向
本 README 的两步(拷贝 + 开 `mcp.publish_skills`),避免手册与本仓部署资产
脱节。
