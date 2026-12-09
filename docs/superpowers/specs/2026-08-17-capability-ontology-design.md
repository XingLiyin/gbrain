# 能力本体层：关联召回与短语召回

> 2026-08-17 提案，2026-12-08 按 gbrain 集成提交 `9e3aefb7dc`（上游 `v0.60.824.0`）及 NetliveCoworkPy 集成提交 `24358e2f` 复核。能力本体 pack、跨源展开和团队本体授权待实现，P0 仍需端到端验证。
> 当前 Netlive 仅开通用户在单个 Cowork 内的私有知识。下文算法、参数、示例输出和 P0–P5 为拟议设计。团队源的管理条件见[配套权限提案](2026-08-24-ontology-repo-acl-and-team-onboarding.md)。

---

## 1. 要解决的问题

一个 agent 平台把它的全部能力（本地技能、各 MCP server 的工具）的 `name` +
`description` 同步进 gbrain，由 gbrain 按任务正文做语义召回，只把最相关的少数
几个能力装进本轮上下文。这套 gating 已经在跑，两个缺口挡住了它：

**问题一 · 关联能力召回不到一起。** 召回是按描述相似度独立打分的，能力之间的
关系完全不参与。后果是：

- 某个技能的执行过程需要用到某几个 MCP 工具，召回到技能时那些工具不在场；
- 某个 MCP server 的若干工具必须搭配使用（读 + 写 + 格式化），召回只带回其中
  一个，agent 拿着半套工具硬凑。

拟用固定的任务样本衡量搭配工具被一并召回的比例，例如读取工作簿后还需写回结果。

**问题二 · 短语能否命中正确的能力。** “读一下这个 Excel”与完整工具描述可能措辞不同。当前已有中文词法检索，提案希望验证受维护的任务名和别名能否带来额外收益。

## 2. 当前基线与待验证的问题

| 部件 | 当前实现 | 本提案的增量 |
| --- | --- | --- |
| 中文关键词检索 | PostgreSQL 与 PGLite 共用 CJK 查询构造。支持多项匹配、候选预算及回退处理 | 在同一任务集上比较启用词表前后的召回，分别覆盖中文、混合文本及歧义别名 |
| 实体与别名词表 | `buildGazetteer` 按 source 加载 pack，纳入符合条件的页面标题和 `page_aliases`，并处理别名碰撞 | 将查询热路径限定在获授权的本体源，并复用现有别名与实体类型规则 |
| 提及边更新 | 已有 `extract links --by-mention --rebuild` 及逐页事务对账测试 | 验证定向更新“个人能力源 → 被准许的本体源”时对其他边的保留、失败重试和权限边界 |
| 混合检索与图 | 候选生成和排序已拆入 `search/hybrid/arms.ts` 和 `rank.ts`，已有别名、关系和证据信号 | 衡量任务/工具组合关系是否能找回原候选中遗漏的能力 |
| Netlive 能力查询 | `KnowledgeRuntime.find` 查 `cap-<slug>`，用当前 provider 清单校验返回 ID；工作区工具另查当前工作区 source | 新功能只在明确授予本体读权的能力查询中启用。普通项目工具继续限于会话的工作区 |

代码入口及相应回归列在[附录 A](#implementation-references)。

## 3. 拓扑与角色

```
                       ┌─────────────────────────────────────────┐
                       │  gbrain（团队共同托管的 brain）           │
  身份组合 A           │                                          │
    ├─ put_page  ────► │  source: cap-aa1234    ← A 写，A 的能力     │
    └─ git push  ────► │  source: ws-aa1234-*       ← A 写，A 的工作区   │
                       │                                          │
  身份组合 B           │                                          │
    ├─ put_page  ────► │  source: cap-bb5678    ← B 写，B 的能力     │
    └─ git push  ────► │  source: ws-bb5678-*       ← B 写，B 的工作区   │
                       │                                          │
  团队 git push  ────► │  source: team-ontology ← 拟授权的团队词表   │
                       └─────────────────────────────────────────┘
```

A、B 表示不同的 `(user_id, cowork_id)`，即使是同一用户进入不同 Cowork，也拥有不同的 slug。`ws-aa1234-*` 仅用于图示；数据库中的 `federated_read` 枚举具体 source ID。能力描述符经 MCP 写入，workspace 镜像经 Git 发布。

后文用 `ontology` 简写**调用方所属 Cowork 显式获准读取**的本体 source（示例为 `team-ontology`）。部署在同一个 brain 上并不会授予它的读取权限。只有该团队词表的维护者可以更新它。

**核心约束（本设计的公理）：个人源的页之间没有直接边。** 两个能力之所以"相关"，
是因为它们挂到了同一个、或相连的**本体实体**上。个人源只向 `ontology` 出边，
绝不向另一个个人源出边——包括自己的另一个个人源（能力源不向自己的 workspace
源出边，反之亦然）。

这条约束换来三个性质：

1. 关联语义集中在团队维护的一处，不会在 N 个个人源里各长一份；
2. 隔离是结构性的——展开路径的最后一跳受 token 授权约束，A 走不到 B 的页；
3. 个人源可以随时整体重建（能力描述符本来就是机器同步的镜像，workspace 镜像
   本来就是本地文件的投影），不丢关系。

**一个直接推论：`ws-*` 源也会被 gitolite-sync 抽取，也可能提及本体实体。** 一份
工作区文档写了「读取 Excel 表格」，同样会被 by-mention 连到那个实体上。这本身
无害甚至有用（将来可以"顺带给出解释这件事的文档"），但它意味着展开的第 ③ 跳
**不能只按源过滤**——否则一个能力的"兄弟"里会混进工作区文档。见 §6.2。

---

## 4. 数据模型

### 4.1 实体 = page，关系 = links 行

本提案沿用 gbrain 的页面与链接模型：

```
实体  = pages 的一行                 身份 = (source_id, slug)
关系  = links 的一行                 from_page_id → to_page_id，带 link_type
```

本体边连接两个已经持久化的页面。未解析的引用单独记录并在后续批次重试。

### 4.2 本体源的四类实体

| type | primitive | 路径前缀 | 扇出量级 | 参与展开 |
|---|---|---|---|---|
| `ontology-task` | entity | `tasks/` | 少数几个 | ✅ |
| `ontology-bundle` | entity | `bundles/` | 显式枚举的几个 | ✅ |
| `ontology-domain` | entity | `domains/` | **几十** | ❌ 仅作入口 |
| `ontology-artifact` | entity | `artifacts/` | 十几 | ❌ 仅作入口 |

这四类实体拟声明 `primitive: entity`。当前 `buildGazetteer` 已按源加载 pack 并调用 `linkableTypesFor`。P0/P2 应用实际 pack 验证四类实体和别名进入预期词表，以及 domain/artifact 只参与入口匹配。

### 4.3 两类边

| 类别 | 例子 | 谁写 | `link_source` | `link_type` | 是否跨源 |
|---|---|---|---|---|---|
| **归属边** | `tools/excel/read` → `tasks/读取-excel` | 机器（by-mention） | `mentions` | `mentions` | ✅ 个人源 → 本体源 |
| **组合边** | `tasks/读取-excel` → `tasks/写入-excel` | 团队手写 frontmatter | `frontmatter` | `requires`/`pairs_with`/`part_of` | ❌ 本体源内部 |

归属边用 `mentions` 标记；展开时再用目标页的 `pages.type` 判断能否继续遍历。 能力页
提及「读取 Excel 表格」连到 `ontology-task`，提及「表格处理」连到
`ontology-domain`——类型在目标页上，自动生成的边保持统一形状，展开阶段按目标
页 type 过滤即可。

### 4.4 本体页的形态

```markdown
---
title: 读取 Excel 表格
aliases: [读取电子表格, 解析 xlsx, 读 Excel, read excel]
requires: [tasks/定位表格文件]
pairs_with: [tasks/写入-excel-表格]
part_of: [bundles/excel-套件]
---

从 .xlsx / .xls 文件里把工作表内容读出来，得到结构化的行列数据。
不含格式与公式的还原；那是「读取 Excel 样式」。
```

三个字段分工不重叠：

- **`title` 提供规范词条**，必须是规范名。`by-mention` 拿 title 建词表。
- **`aliases` 是词表的扩展词条**，用于覆盖同义表达。一条
  别名同时提高建边覆盖率和短语召回命中率——一个维护面，两处收益。
- **正文是给人看的自然语言定义**，进 chunk 与向量索引，承担短语 query 的**语义**
  入口（别名承担**字面**入口）。末句写边界，否则相邻实体的向量会糊在一起。

领域页与工件页形状相同，但不写组合边。

### 4.5 Schema pack

本体仓根目录放 `gbrain.yml`，一行 `schema: capability-ontology` 用解析链
tier-5 激活自己的 pack（`load-active.ts` 从 `sourceRoot/gbrain.yml` 读；
`cowork-workspace` pack 已经在用这条路径，服务端零配置）。

```yaml
api_version: gbrain-schema-pack-v1
name: capability-ontology
version: 0.1.0
extends: gbrain-base

page_types:
  - {name: ontology-task,     primitive: entity, path_prefixes: [tasks/]}
  - {name: ontology-bundle,   primitive: entity, path_prefixes: [bundles/]}
  - {name: ontology-domain,   primitive: entity, path_prefixes: [domains/]}
  - {name: ontology-artifact, primitive: entity, path_prefixes: [artifacts/]}

link_types:
  - {name: requires,   inverse: required_by}
  - {name: pairs_with}                          # 对称
  - {name: part_of,    inverse: has_part}

frontmatter_links:
  - {page_type: ontology-task, field: requires,   link_type: requires,   direction: outgoing}
  - {page_type: ontology-task, field: pairs_with, link_type: pairs_with, direction: outgoing}
  - {page_type: ontology-task, field: part_of,    link_type: part_of,    direction: outgoing}
```

主干已有 `frontmatter_links` 解析，当前工作区 pack 声明页面类型。以上 YAML 是拟议字段节选；P0 应在真实 pack 加载与同步链路验证类型、正反向关系以及移除声明后的对账。

---

## 5. 运行时数据流

### 5.1 写侧 · Lane A：组合边（团队手写）

```
团队编辑 ontology/tasks/读取-excel-表格.md 的 frontmatter
      │
      ├─ requires: [tasks/定位表格文件]
      ├─ pairs_with: [tasks/写入-excel-表格]
      └─ part_of: [bundles/excel-套件]
      ▼
  git push
      ▼
  gbrain gitolite-sync
      │  repo → source 1:1（sources add --path + sync）
      │  每同步完一个源跑一次 extractStale(sourceId)
      ▼
  extractStaleFromDB → extractPageLinks 的 frontmatter 通道
      │  按 active pack 的 frontmatter_links 映射
      ▼
  links 行：from=tasks/读取-excel, to=tasks/写入-excel,
            link_type='pairs_with', link_source='frontmatter',
            origin_page_id=读取-excel  ← 对账靠这个字段
```

团队仓由授权维护者经 Git 发布；同步器在受信的服务端工作副本中索引。拟用 `origin_page_id` 限定关系对账，验收同一页新增和删除 `requires` 后，数据库相应新增和移除正确的边。

工作区的 `gitolite-sync` 目前显式传入 `includeFrontmatter: false`。P0 要验证仅对拟议的团队 pack 启用该通道，维持私有工作区原有的抽取行为。见 §8.2 接线 #5。

### 5.2 写侧 · Lane B：归属边（机器自动）

```
个人终端 put_page 写 cap-aa1234 的能力页（宿主 MCP 设备写源）
      │
      ▼
  【gbrain 主机侧批处理，与写入异步】
  gbrain extract links --by-mention --source-id cap-aa1234
      │
      ├─ buildGazetteer(source=ontology)
      │     从 ontology 源的 entity 原语页建词表
      │     词条 = title + aliases[]，按首 token 分桶
      │     [复用项 #1 #2；新增范围 #3]
      │
      ├─ 对每个能力页：
      │     ├─ ① 事务开始
      │     ├─ ② DELETE 该页所有 link_source='mentions' 且 to_source_id=ontology 的出边
      │     ├─ ③ findMentionedEntities(description + 触发词行, gazetteer)
      │     │      最长匹配 · 自链守卫 · 跨源白名单 [接线 #4] · 每目标首次提及
      │     ├─ ④ INSERT 本轮命中集合
      │     └─ ⑤ 事务提交 → 之后才提交 checkpoint
      ▼
  links 行：from=tools/excel/read (cap-aa1234),
            to=tasks/读取-excel  (ontology),
            link_type='mentions', link_source='mentions'
```

②④ 拟复用现有逐页事务对账，增加本体目标范围和幂等性验证（§9.1）。

**触发与进度。** 能力描述符发布后由主机处理本体边。记录词表版本、被处理的源和页面变更，以便在任务中断后继续。词表别名发生变更时，对有资格参与该词表的源重新计算匹配；可通过任务进度区分内容已发布与边已更新。

### 5.3 读侧 · 完整链路

```
个人终端                        gbrain serve-http（MCP over streamable_http）
────────                        ──────────────────────────────────────────
task 正文 / 短语 need
  │
  ├─ query(source_id='__all__', text, limit, expand)
  │      __all__ 对远程调用方 = 自己 federated_read 里的源
  │                            = 设备已获授权的具体 source 集合
  ▼
                    hybridSearchCached
                      │
                      ├─ 语义查询缓存（相似度 0.92 / TTL 3600 / knobs_hash 隔离）
                      ▼
                    hybridSearch
                      │
                      ├── 候选生成（并行）
                      │     ① 关键词臂  searchKeyword      依查询和配置
                      │     ② 向量臂    searchVector       ← 长任务正文的主力
                      │     ③ Title 臂  searchTitles       依查询和配置
                      │     ④ 关系臂    buildRelationalArm 依查询和配置
                      │     ⑤ 本体词表臂 buildOntologyLexicalArm   【新增】
                      │           findMentionedEntities(query, gazetteer)
                      │           ← 短语/关键词的主力
                      │
                      ├── RRF 融合（k=60，⑤ 用中性权重 baseRrfK）
                      ├── cosine 重打分 · post-fusion 五个 boost
                      ├── dedupResults
                      ├── applyReranker
                      ├── applyAliasHop
                      ├── stampEvidence
                      ├── applyAdaptiveReturn (offset===0)
                      ├── applyAutocut       (offset===0)
                      │
                      ├── ★ applyOntologyExpansion          【新增，插在这里】
                      │      种子 = autocut 之后的可信集合（取前 N）
                      │      三跳展开 → 兄弟能力追加在有机结果之后
                      │      不占 limit 预算，自己限量
                      │
                      ├── slice(offset, limit)
                      ├── enforceTokenBudget
                      └── emitMeta → _meta.retrieval.ontology
                      ▼
  ◄─ results[]（有机结果 + 标记过的兄弟能力 + 标记过的载体实体页）
  │
  ├─ 如启用宿主侧裁剪，只作用于有机结果段
  ├─ _extract_ids 丢弃载体实体页（无合法 <provider>:<tool> id）
  └─ 按 id 从活 provider 的 list() 捞权威对象
```

---

## 6. 展开阶段（问题一的实现）

### 6.1 为什么插在 autocut 之后

让裁剪决策只作用于"有机命中"。注入的兄弟能力没有 `rerank_score`，放在 autocut
之前会被误砍（`applyAutocut` 已经为 alias-hop 注入的页留了 `preserve` 谓词，正是
同一类问题）。放在之后，autocut 先把有机结果收敛成可信集合，**只从可信集合出发
展开**——种子越干净，展开越准。

### 6.2 三跳算法

种子 = autocut 之后的结果集，再取前 N（默认 5）。

```
①  种子能力页 --[link_source='mentions']--> 本体实体
      过滤：目标页 type ∈ {ontology-task, ontology-bundle}
      （domain / artifact 被 type 挡在外面 —— 扇出控制第一道闸）

②  本体实体 --[link_type ∈ {requires, pairs_with, part_of} + 各自 inverse]--> 兄弟实体
      过滤：本体源内、≤ depth 跳（默认 1）
      深度 0 也是合法路径

③  实体集合 <--[link_source='mentions']-- 兄弟能力页
      过滤：来源 ∈ 调用方授权的源（sourceScopeOpts）
           ∧ 目标页 type = 'capability-descriptor'   ← 挡住 ws-* 的工作区文档
           ∧ 排除种子自身
```

**深度 0 与深度 1 都必须支持**，两个真实案例走不同长度的路径：

```
案例 A（技能提到工具）—— 只用 ①③
  skills/报表生成 ──mentions──► tasks/读取-excel ◄──mentions── tools/excel/read

案例 B（工具必须搭配）—— ①②③ 全用
  tools/excel/read ──mentions──► tasks/读取-excel
                                      │ pairs_with
                                      ▼
                                 tasks/写入-excel ◄──mentions── tools/excel/write
```

实体集合 E = {种子直接提及的实体} ∪ {从它们沿组合边走 ≤depth 跳到的实体}；
兄弟 = 提及 E 中任一实体的能力页。

**种子类型分支：**

| 种子 page type | 走的跳 |
|---|---|
| 能力页（`cap-*` 源） | ①②③ |
| `ontology-task` / `ontology-bundle` | ②③ |
| `ontology-domain` / `ontology-artifact` | **不展开**，只返回实体页本身（v1） |

领域/工件不展开的理由：一个领域挂 40 个能力，选 8 个给你需要一个我们没有的排序
信号。领域页正文是团队写的领域说明，对 agent 本身有信息量，它读到后可以再问一次
更具体的。按 query 向量相似度重排该领域下能力（`cosineReScore` 那套机器现成）是
自然的后续扩展，v1 按 YAGNI 不做。

**第 ③ 跳为什么按页类型过滤而不是按源过滤。** 个人的 workspace 镜像源（`ws-*`）
同样会被 gitolite-sync 抽取、同样可能提及本体实体（§3）。如果 ③ 只按"调用方授权
的源"过滤，一个能力的"兄弟"里就会混进工作区文档——那不是这个特性要交付的东西。
按源名前缀（`cap-`）过滤是脆的（依赖命名约定）；按**页类型**过滤是稳的：能力
描述符页的 frontmatter 里写 `type: capability-descriptor`，`pages.type` 就是它
（frontmatter 的 `type` 是显式声明，优先级高于 pack 的路径推断，
`import-file.ts`），③ 直接 `AND p.type = 'capability-descriptor'`。这需要在
个人终端的描述符渲染器里加一行 frontmatter（§8.3），不需要给能力源配 schema pack。

将来若要把"解释这件事的工作区文档"也一起带出来，就是把这个类型白名单放宽一格
的事，机制不用改。v1 不做（§15）。

**实现形态**：两条查询。一条 CTE 算 E（①+②），一条算 ③ 并水合。都吃现成索引
（`idx_links_from` / `idx_links_to`）。**不复用 `relationalFanout`**——三跳的每跳
过滤条件都不同，硬塞进通用 fanout 会把那个函数搞脏。

### 6.3 扇出控制

四道闸，缺一不可：

| 闸 | 默认 | 作用 |
|---|---|---|
| ① 的 type 白名单 | task + bundle | 领域/工件不参与展开 |
| 每个种子最多取几个实体 | 3 | 一个描述提及五六个实体时不发散 |
| **单实体扇出上限** | 20 | **兜底**：某实体挂了 > 20 个能力，说明它事实上在当领域用（哪怕类型声明是 task），**整个跳过它** |
| 注入总量上限 | 5 | 最终注入的兄弟数硬上限 |

第三道闸最重要。归类边与组合边的区分靠人维护类型，人会写错；这道闸让"写错类型"
的后果从"倒出几十个能力"退化成"这个实体不生效"，并通过
`dropped_by_fanout_cap` 计数暴露出来。

### 6.4 注入形态

**扩展结果追加在有机结果之后，不参与 `limit` 预算，有自己的上限。** 它们不是在跟
有机命中竞争名额，是附着在有机命中上的。调用方要 top_k=5，就该拿到 5 个有机结果
+ 最多 5 个兄弟，而不是被兄弟挤掉有机召回。

分数按种子衰减：

```
sibling.score = seed.score × 0.5^(1 + hop2跳数)
tie-break: (hop, source_id, slug)   ← 全确定性
```

永远低于种子，所以任何按分数排序的下游消费者行为都合理。

按 `relational_*` 的既有约定盖溯源戳：

```
ontology_expanded: true
expanded_from:     <种子 slug>
via_entity:        <经过哪个实体>
via_link_types:    [...]
expansion_hop:     0 | 1
```

**载体实体页不删、只标** `ontology_carrier: true`。跨源查询后本体实体页本身会出现
在结果里，它们是载体不是答案，但 gbrain 不该悄悄删结果——标记后由调用方决定。
个人终端的 `_extract_ids` 本来就会丢弃它们（没有合法的 `<provider>:<tool>` id）。

### 6.5 开关与缓存

```
ontology_expansion              默认 false（三个 bundle 全关）
ontology_expansion_depth        0|1，默认 1
ontology_expansion_max_entities 默认 3
ontology_expansion_max_results  默认 5
ontology_expansion_fanout_cap   默认 20
```

走跟其它 knob 一样的解析链：`per-call SearchOpts → 按键 config → mode bundle`。

**默认全关**，由调用方显式开。绝大多数 brain 没有本体源，默认开等于给所有人加一次
无谓查询；而且这是新行为，先让一个消费者验证过再考虑进 bundle。

**必须折进 `knobs_hash`**（`mode.ts` 的 `KNOBS_HASH_VERSION` 随实现递增）。这是
`relationalRetrieval` v9→v10 踩过的同一类坑：展开开着写进缓存的结果集，不能被展开
关着的查询读到。升级时一次性 miss 尖峰，可接受。

---

## 7. 关键词 / 短语入口（问题二的实现）

### 7.1 腿 1 · 本体词表召回臂

**同一个 gazetteer，换个扫描对象。** 建边时它扫能力页正文，召回时让它扫 **query 本身**：

```
query "读取一下这个 excel"
   → findMentionedEntities(query, gazetteer)     ← 同一个最长匹配器，CJK 逐字符
   → 命中 tasks/读取-excel-表格（经别名「读 excel」）
   → 实体页进候选集（本体词表候选臂，中性权重）
   → 展开阶段识别种子是 ontology-task → 走 ②③
   → tools/excel/read、tools/excel/write 被带出来
```

**为什么它能解决向量解决不了的**：向量臂对短语的失败是结构性的——三五个字的嵌入
跟一段完整工具描述的嵌入本来就不该很近。而字面匹配对短语反而最强：query 越短，
噪音越少，命中越准。两条臂强弱互补，这是它值得单独成臂而不是去调向量臂参数的
原因。

排序：按匹配长度降序、再按在 query 中的位置升序。

**三个工程点：**

1. **gazetteer 不能每次查询都重建。** `buildGazetteer`（`by-mention.ts`）是一次
   全表扫描，放检索热路径上不可接受。做进程内缓存，TTL 默认 300s
   （`serve-http` 是常驻进程，缓存真会命中；本体是 git 推送的团队资产，变更频率以天
   计）。缓存 key 带 brain、本体 source 和词表版本；命中缓存后仍校验本次授权，miss 代价是一次查询。加实体数上限（20k）+ 超限告警。
2. **别名最短长度要比人名严格。** 匹配器门槛是拉丁 4 字符 / CJK 2 字符
   （`by-mention.ts`），那是给人名公司名定的。本体别名里一个两字的「表格」
   会在几乎所有 query 里命中。给这条臂单独的 `min_alias_length`，CJK 默认提到 3，
   并沿用既有 ignore-list（`by-mention.ts`）让团队显式压掉个别词。纯配置，不改
   匹配器。
3. **跨源守卫的参数。** `findMentionedEntities` 的 `fromSourceId` 给自链和跨源守卫
   用；扫 query 时没有"来源页"，传本体源 id 即可（配合接线 #4）。`fromSlug` 传哨兵值。

**隔离**：这条臂在水合实体页时必须过 `sourceScopeOpts`——没有本体授权的调用方，
这条臂返回空，而不是返回它无权看见的实体。

### 7.2 中文短语的基线测量

沿用现有 CJK 关键词路径跑同一批任务，记录 top-K 命中、预算耗尽及降级情况。样本包括完整术语、缺一个词的短语，以及中文夹英文工具名。再启用本体词表候选，对照正确能力、误报和每次查询耗时。只有观察到现有关键词路径的独立缺口，才另立通用检索改动。

## 8. 代码架构

### 8.1 新增模块

| 文件 | 职责 | 纯度 |
|---|---|---|
| `src/core/search/ontology-expansion.ts` | 展开阶段：三跳算法、扇出闸、分数衰减、溯源戳、审计 | 有 IO（两条查询） |
| `src/core/search/ontology-lexical.ts` | 本体词表候选臂：gazetteer 缓存 + 扫 query + 水合 | 有 IO |
| `src/core/gazetteer-cache.ts` | 进程内 TTL 缓存，被上面两处与批处理共用 | 有 IO |
| `src/core/schema-pack/base/capability-ontology.yaml` | 随二进制打包的 pack | 静态 |

按仓库既有惯例：新代码进模块目录，不回填到 façade（`operations.ts` / `doctor.ts`
/ 两个 engine 都已被剥离成模块目录 + façade 再导出）。

### 8.2 改动清单

| # | 位置 | 改什么 | 阶段 |
|---|---|---|---|
| 1 | `buildGazetteer / linkableTypesFor` | 复用按源加载 pack 的实体规则；验证拟议实体类型可入词表 | P2 |
| 2 | `buildGazetteer / page_aliases` | 复用标题和别名规则；验证碰撞、多语言和最短词长 | P2 |
| 3 | `by-mention.ts` | `buildGazetteer` 全库扫 → 加源参数，只从本体源建词表 | P2 |
| 4 | `by-mention.ts` | 复用现有 `allowCrossSource` 的匹配逻辑；本体任务仅允许指向策略命名的具体 source，保持普通提取原有配置 | P2 |
| 5 | `gitolite-sync.ts` | `includeFrontmatter: false` 硬编码 → 按源决定（active pack 声明了 `frontmatter_links` 就开）。**不可简单翻成 true**，那会让所有同步仓开始抽 frontmatter 边 | P1 |
| 6 | by-mention rebuild | 复用现有逐页对账；约束源页、目标本体及边的来源，验证中断恢复 | P2 |
| 7 | `search/hybrid/rank.ts` 裁剪阶段后 | 插入 `applyOntologyExpansion` | P3 |
| 8 | `search/hybrid/arms.ts` 候选组装 | 加入本体词表臂 | P4 |
| 9 | `search/mode.ts` | 5 个新 knob + 随现有 `KNOBS_HASH_VERSION` 递增 | P3 |
| 10 | `ops/search.ts:buildRetrievalResponseMeta` | `_meta.retrieval` 加 `ontology` 块 | P3 |
| 11 | `commands/doctor/` | 新增 `ontology_health` 检查 | P5 |

### 8.3 Netlive 宿主与开通服务的改动

| 位置 | 改什么 |
|---|---|
| 描述符渲染器 | frontmatter 加一行 `type: capability-descriptor`。第 ③ 跳靠它把 `ws-*` 的工作区文档挡在"兄弟能力"之外（§6.2）。frontmatter 的 `type` 是显式声明，优先级高于 pack 路径推断（`import-file.ts`），能力源不需要配 schema pack |
| gbrain 权限策略（服务端） | `source_id = cap-<slug>`（写不变）；`federated_read` 枚举私有源；仅在对应 Cowork 策略明确允许时并入本体源 |
| `query` 调用 | 仅对已授权本体的能力查询解析允许的 source，按能力页类型过滤；工作区工具保留原范围 |
| 结果处理 | 断崖判据只作用于有机结果段（跳过 `ontology_expanded` 标记的行）；载体实体页照旧被 id 合法性过滤丢弃 |

## 9. 需要专门解决的三个问题

### 9.1 本体边的逐页对账

上游 `--by-mention --rebuild` 已覆盖逐页删除与重建 mentions 的事务语义。提案需要把对账限制在指定能力页、提及边种类和获准的本体目标三者的交集。比如技能描述删除“读取 Excel”后，旧本体边应消失，同页的手工边和其他来源的边应保留。沿用事务成功后才推进检查点的原则，并对中断重试做专项回归。

### 9.2 触发时机与滞后

见 §5.2。v1 用 cron / minion job；不补 MCP op。

### 9.3 本体变更的传播代价

见 §5.2。`gazetteerHash` 变化使 checkpoint 整体失效 → 在策略允许的源内重算。记录进度和索引版本，以便运维判断词表变更是否已经生效。

---

## 10. 隔离与安全

### 10.1 授权形状

`oauth_clients` 已有两列分工明确的作用域（`src/schema.sql`）：

```
source_id       = cap-<slug>                              ← 写作用域（标量）
federated_read  = [cap-<slug>, ws-<slug>-<wsid>, ontology]     ← 读作用域（数组）
```

这是启用未来本体策略后的授权示例；实际 `federated_read` 保存具体 ID。当前自动开通只包含该组合的私有源。写操作按设备的 source 写范围授权，本体维护仅开放给具备该 Git 写权的主体。`__all__` 表示此调用方读范围内的源；验证入口使用 `resolveRequestedScope`。

### 10.2 每一跳都受同一个闸约束

词表、种子和每一跳的两端都需与 `sourceScopeOpts(ctx)` 求交，所以 A 的 token 永远走不到 B 的页——即使
B 的能力挂在同一个本体实体上。新增的每一段查询都要显式传入已验证的范围，并用跨 Cowork 用例覆盖。

### 10.3 唯一 fail-closed 的地方

其余所有新增部件 fail-open（§11），**唯独作用域解析不能**。如果 `federated_read`
读不到、或授权投影降级，正确行为是**拒绝这次调用**而不是退回更宽的默认值。仓库
里有先例可照抄：`enforceClientSlugFence` 在 `fenceProjectionDegraded` 时直接抛
`permission_denied`。

---

## 11. 失败姿态

| 部件 | 失败时 | 理由 |
|---|---|---|
| 展开阶段 | 返回未展开的原结果集 + 一行 JSONL 审计 | 展开是增益不是依赖 |
| 词表召回臂 | 返回空列表 | 保留已授权的基础候选 |
| gazetteer 构建 | 空词表 → 臂 no-op + 每进程告警一次 | 静默失效最坏；照抄 `searchTitles` 臂的 `warnOncePerProcess` |
| by-mention 批处理 | 整轮失败、记日志、下轮重来 | 有 checkpoint，重来廉价 |
| gitolite-sync 抽 frontmatter 边 | 该源本轮不产生组合边 | 已有 `extracted[].error` 通道 |
| **作用域解析** | **抛 `permission_denied`** | 唯一 fail-closed |

---

## 12. 可观测性

### 12.1 `_meta.retrieval.ontology`

```json
{ "ontology": { "fired": true, "seeds": 3, "entities": 2,
                "siblings": 4, "dropped_by_fanout_cap": 1, "duration_ms": 12 } }
```

记录本体候选、扇出裁剪和最终返回数；要用集成测试验证 MCP 返回的元数据与实际行数一致。

### 12.2 doctor `ontology_health`

这是**选择"字面提及"而非语义分类的核心理由的兑现**——字面匹配的失败必须可诊断，
就得有东西把它显示出来：

- 本体源是否存在、实体数、各类型分布
- **零边能力清单**：`cap-*` 里一条本体边都没有的能力有多少、是哪些
  → 直接就是别名覆盖度的缺口清单，团队照着补别名
- **超扇出实体**：挂了 > `fanout_cap` 个能力的实体（建模失误，展开时被跳过）
- **悬空组合边**：`requires:` 指向不存在的实体（团队手写，会打错）
- 上次 by-mention sweep 的时间与产出

包含私有能力名称、页面和计数的诊断仅对获准查看该源的调用方可见。团队维护者可以独立查看团队词表自身的问题。

### 12.3 审计

展开与词表臂各自的 JSONL 审计，复用 `createAuditWriter`，doctor 读最近 7 天失败率。

---

## 13. 测试策略

按"坏掉时会怎么伤人"排序。

**安全关键（真实多源夹具，不能用桩）**

1. **跨源隔离**：A 的 token 授权 `[cap-aa1234, team-ontology]`，B 的能力挂在同一实体上 →
   A 的展开结果里**必须没有** B 的能力。唯一"错了就是数据泄漏"的性质。
2. **无本体授权的调用方**：词表臂返回空、展开 no-op。
3. **写作用域**：个人 token 尝试写本体源 → 拒绝。

**引擎一致性**

4. 展开的两条 CTE 是新 SQL 形状，必须同时落在 `postgres-engine` 与
   `pglite-engine`，由 `test/e2e/engine-parity.test.ts` 钉住。跨源 JOIN 行为在两个
   引擎上必须一致。

**缓存污染**

5. `ontology_expansion` 开/关必须被 `knobs_hash` 隔开（照 v9→v10 那个测试的形状）。

**行为正确性（纯函数单测）**

6. gazetteer 构建：别名成词条、按源过滤、`min_alias_length`、ignore-list。
7. 匹配器扫 query：最长匹配、CJK、空 query、超长 query。
8. 展开路径选择：种子是能力页 / task/bundle / domain/artifact 三种分支。
9. **扇出闸**：造一个挂 25 个能力的实体 → 整个跳过，`dropped_by_fanout_cap == 1`。
   同一实体上同时挂一个能力页和一个 `ws-*` 工作区文档 → 展开结果里**只有能力页**
   （第 ③ 跳的类型白名单）。
10. 分数衰减与确定性 tie-break：两次跑逐位一致。

**流水线（需要 DB）**

11. **per-page 对账**：描述从"提到 X"改成"不提 X" → 重扫后边**消失**。
12. 对账事务性：删后插前崩溃 → 边不丢（checkpoint 未提交，重来能补）。
13. `frontmatter_links` 端到端：pack 声明 → gitolite-sync → `link_type='requires'` 落库。
14. 悬空引用：`requires: [tasks/不存在]` → 不建边、不报错、doctor 可见。

**fail-open**

15. 每个新部件各一条：gazetteer 构建抛异常 / 展开 CTE 抛异常 / 本体源不存在 →
    检索照常返回有机结果，且审计里有记录（不是静默）。

**个人终端侧**

16. 断崖判据只对有机结果段生效，`ontology_expanded` 行不参与也不被砍。
17. `_extract_ids` 丢弃载体实体页不影响兄弟能力的提取。

**Eval（一个，不是一套）**

18. 复用既有的真实探针 query + 断崖校准夹具，加一批短语 query，测两个数：
    **关联能力被带出的比例**、**短语 query 命中率**。基线是开关前后的同一套 query，
    不引入外部对比（按仓库 eval 纪律：证明特性对用户有价值，不做算法 bake-off）。

PostgreSQL 与 PGLite 各验证一次建边和读取；另用真实容器验证跨 Cowork 的同名页面、团队授权增加与撤销。现有私有工作区回归可作为夹具起点。

---

## 14. 分期落地

| 阶段 | 内容 | 验收 | 交付价值 |
|---|---|---|---|
| **P0 spike** | 验证 pack 的 `frontmatter_links` 能经 gitolite-sync 路径抽成带类型的边 | 一条 `requires:` → `links` 表出现 `link_type='requires'` | 无（风险出清） |
| **P1** | 本体仓 + pack + 种子实体；接线 #5 | Lane A 通 | 本体可查——问"读取 excel 指什么"能查到团队定义 |
| **P2** | 接线 #1–#4、#6 + 批处理触发 | 描述提及 → 跨源边出现；改描述 → 边消失 | 无（图建好，检索未用） |
| **P3** | 接线 #7 #9 #10 + 个人终端三处改动 | 案例 A、B 端到端 | **问题一** |
| **P4** | 接线 #8 + gazetteer 缓存 + `min_alias_length` | 短语 query 命中实体并带出能力 | **问题二（能力域内）** |
| **P5** | 接线 #11 | 零边能力清单、超扇出实体、悬空边 | 团队维护本体的日常仪表盘 |
| **对照** | 现有 CJK 关键词查询 | 在相同数据集比较本体词表开关 | 衡量短语召回的实际收益 |

**P0 是硬门。** 若 `frontmatter_links` 走不通那条路径，Lane A 得换授权形式（正文
wikilink + pack 的 `link_types[].inference.regex`，走 `--ner` 通道），**§4.4 的页
形状要重写**。必须在 P1 动工前跑完，以该回归结果决定下一步。

**依赖链线性**：P1 → P2 → P3 → P4。P5 位置灵活，团队要大规模补别名就提前到 P2
之后——"零边能力清单"正是补别名的工作清单。

**每阶段都可独立停下**：P1 停下本体仍是可检索的团队词汇表；P2 停下图已建好可被
别的东西消费；P3 之后问题一已解决。没有"做到一半全是负债"的阶段。

---

## 15. 已知限制与后续

1. **领域/工件实体不展开**（§6.2）。后续可按 query 向量相似度对该领域下能力重排
   取 top-K，`cosineReScore` 的机器现成。
2. **工作区文档不进展开结果**（§6.2 第 ③ 跳的类型白名单）。`ws-*` 的页会正常
   连到本体实体上（边照建），但展开只返回 `type: capability-descriptor` 的页。
   将来要交付"顺带给出解释这件事的文档"，是把白名单放宽一格的事，机制不用改。
3. **建边判据是纯字面**。描述写"电子表格"而本体没登记这条别名就连不上。这是
   刻意的取舍：字面匹配的失败可诊断（缺哪个别名一眼看得出，补在团队本体里对所有
   人生效），语义分类的失败不可诊断。若能力描述由不受控的第三方作者撰写、别名覆盖
   度追不上，再考虑 sync 时加一层 LLM 分类（按 content-hash 缓存）。
4. **建边有滞后**（§9.2）。
5. **本体别名维护是批处理**（§9.3）。
6. 中文短语收益须用现有 CJK 关键词路径作为对照测量（§7.2）。
7. 第一版只计划为受管本体建立跨源 mentions。普通写入、限定式链接和其他图遍历各有自己的作用域，不能从本体策略推导额外权限。

<a id="implementation-references"></a>

## 附录 A　当前实现与回归入口

| 核对项 | 当前入口 |
| --- | --- |
| 私有身份登记、逐源设备授权 | [注册表](../../../src/core/provision-registry.ts)、[开通核心](../../../src/commands/provision.ts) |
| 远程请求的读写范围 | [操作上下文与 source 解析](../../../src/core/ops/context.ts) |
| 词表、实体类型、别名、提及重建 | [by-mention](../../../src/core/by-mention.ts)、[重建回归](../../../test/extract-by-mention-rebuild.test.ts) |
| 中文多项匹配与候选预算 | [SQL 构造](../../../src/core/search/cjk-keyword-sql.ts)、[两引擎执行路径](../../../src/core/engine-sql/cjk-search.ts) |
| 查询接线与缓存版本 | [候选组装](../../../src/core/search/hybrid/arms.ts)、[排序](../../../src/core/search/hybrid/rank.ts)、[模式与缓存](../../../src/core/search/mode.ts) |
| pack 与同步抽取 | [编译资源映射](../../../src/core/schema-pack/bundled-assets.ts)、[同步器](../../../src/commands/gitolite-sync.ts) |
| 当前已覆盖的隔离边界 | [容器端到端回归](../../../tests/docker/netlive-cowork-e2e.py) |
