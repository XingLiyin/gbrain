---
name: ws-refresh-state
version: 1.0.0
description: |
  IpMasterCoworkPy keeper 增量刷新技能。为一个已经有 _state.md 快照游标
  (refs/keeper/seen 存在)的知识库工作区,基于 keeper-seen..HEAD 区间的
  增量 commit 修订 _state.md,并以一次 commit 收束。由 KeeperScheduler
  派发,不面向终端用户对话。
triggers:
  - "KeeperScheduler 派发 ws-refresh-state(游标 ref 已存在)"
mutating: true
---

# ws-refresh-state —— 工作区 _state.md 增量刷新

## 职责

本技能只做一件事:给一个"已经有过一版 `_state.md`"的仓,根据自上次 keeper
游标以来发生的新 commit,把 `_state.md` 修订成最新状态,并用一次 commit
收束。你是被 KeeperScheduler(宿主调度器)以子任务身份单飞派发的,不是在
和用户对话——不要输出寒暄或征询,直接干活、直接 commit。

## 输入材料(调度器已装配,不要自行发现范围)

你收到的 prompt 尾部固定跟着一段"材料"区块,形如:

```
[材料](由调度器装配,勿自行探索范围之外内容)
- 技能:ws-refresh-state
- 镜像仓路径:<repo_dir>
- HEAD:<head_sha>
- 覆盖区间:<seen_sha>..<head_sha>
- commit 列表(至多 200 条):
<git log --oneline <seen_sha>..<head_sha> 输出>
```

这段材料就是你的全部"已知世界"边界:
- `镜像仓路径` 是你唯一应该 `cd` 进去、跑 git/文件命令的地方;
- `覆盖区间` 是 `keeper-seen..HEAD`——即上一次 keeper 验收通过之后到现在
  发生的全部新提交,这就是你这一轮要消化的"增量";
- `commit 列表` 已经是调度器帮你截取好的(至多 200 条),不要自己再跑
  `git log` 去扩大范围或往区间之外张望;
- `HEAD` 是本轮修订完成后要写入元数据行的锚点。

调度器不做发现——它不会告诉你"这次改了什么逻辑",只给你 commit
列表。理解变更内容是你的工作,方法见下节。

## 预算纪律

增量刷新的目标是"把新信息并入已有快照",不是"重新盘点一遍仓"。按以下
优先级花预算:

1. **读现有 `_state.md`** —— 这是你要修订的基线,必须先读一遍,搞清楚
   已经记录了什么、上一版的元数据行(基于哪个 commit 生成)。
2. **区间 diff**:对覆盖区间跑 `git diff <seen_sha>..<head_sha>
   --stat`(或按需 `--name-only`),摸清这轮改动的文件面。
3. **触及文件**:对 diff 中改动量大或路径语义重要的文件,针对性读
   diff 内容(`git diff <区间> -- <path>`),不需要读文件全量,只看改了
   什么。

**禁止全量重扫**:不要因为要刷新就重新走一遍 `ws-init-survey` 的目录树+
抽样流程——那是首版盘点的事,增量刷新只处理"变化的那部分"。如果区间很
大(commit 列表被截断到 200 条),优先处理列表里能看到的部分,`_state.md`
里可以如实注明"本轮区间较大,已按截断范围内提交刷新"。

## `_state.md` 固定分节

修订后的 `_state.md` 必须继续维持四个固定分节结构不变(不要改标题顺序或
删减分节,即使某节本轮无更新):

1. **概览** —— 一般不需要大改,除非本轮改动涉及仓职责边界的根本调整。
2. **近期进展** —— 本节是刷新的重点:把本轮区间里能看出的实质性进展摘要
   进去,旧条目可以精简或归档,不要无限累加导致本节膨胀。
3. **活跃线索** —— 根据本轮 commit 更新哪些方向仍在演进、哪些已经收尾。
4. **未决问题** —— 增删本轮扫到的 TODO/FIXME/未完成项;已解决的旧问题
   要从列表里摘除,不要留着过期信息误导下一轮。

文件末尾的元数据行要更新为本轮 HEAD:

```
基于 commit <HEAD 短 sha> 生成
```

覆盖旧的元数据行(旧 sha 不需要保留在正文里,git 历史本身就是可追溯的)。

## 原子写规约

写 `_state.md` 时禁止直接覆盖原文件。规约不变:

1. 先把修订后的完整内容写到同目录下的临时文件 `_state.md.tmp`;
2. 用 `mv _state.md.tmp _state.md`(或等价的原子 rename)覆盖到位。

不要用 `>` 追加或分段写入正式文件名——半写状态可能被并发读者(sweep/distill
等宿主后台任务)读到,原子写是清偿这个读侧风险的唯一手段。

## commit message 收束约定

修订完成后,用一次 commit 把 `_state.md` 收进仓历史。commit message 需要
如实注明本次覆盖的区间与提交数,格式示例:

```
docs: keeper 刷新 _state.md(覆盖 <seen_sha 短>..<HEAD 短 sha> 共 N 提交)
```

`N` 取材料区块 commit 列表的实际条数(若被截断到 200,如实写 200,不要
臆测区间里的真实总数)。

## 禁碰

**读取允许且必要**:仓内 `files/`、`sessions/` 目录下的内容正是你盘点/
抽样/diff 的对象,该读就读。**禁止的是写入/移动/删除**——

- 不写、不移动、不删除仓内 `files/` 目录下的任何内容;
- 不写、不移动、不删除仓内 `sessions/` 目录下的任何内容;
- 除 `_state.md` 外,不做任何其它文件的新增/修改/删除;
- 不跑会修改仓历史的操作(rebase/reset/force-push 等)——你只做一次
  普通的 add + commit;
- 不要把上一轮的 `keeper-seen` sha 当成本轮可以随意回溯修改的东西——
  游标前移只由宿主调度器根据 git 事实(HEAD 前移 + 变更名单含
  `_state.md`)判定,技能本身不碰 `refs/keeper/seen`。
