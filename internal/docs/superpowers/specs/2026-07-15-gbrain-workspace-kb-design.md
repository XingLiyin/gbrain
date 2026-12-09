# gbrain 作为 IpMaster Cowork 每-workspace 知识库 + 能力召回 — 设计

- **日期**: 2026-07-15
- **状态**: 设计已确认，待评审 → 实现计划
- **涉及项目**:
  - `gbrain`（本仓，TS/Bun，Postgres-native RAG 知识大脑）— **不改代码**，仅作后端（配置 Postgres + embedding/LLM key）+ 被 CLI 调用
  - `IpMasterCoworkPy`（Python + FastAPI + Electron，可控 agent 运行时平台）— **实现落点**
  - `ctx-weft`（vendored wheel，纯 agent 运行时引擎，Loop/Assembler/EventBus）— **不改代码**，通过其现成 provider 协议接入
- **实现代码归属**: `IpMasterCoworkPy/src/ipmastercowork/`。本 spec 按要求存放于 gbrain 仓。

---

## 1. 背景与目标

IpMaster Cowork 把纯引擎 `ctx-weft` 包成可部署服务。`ctx-weft` 定义了 `KnowledgeProvider` / `CapabilityProvider` / `MemoryProvider` 协议，但知识实现是空 stub、`MemoryProvider.recall_semantic` 是 `return []  # No pgvector`。**整个栈今天没有任何 RAG/向量/文档摄取/记忆语义召回能力** —— 正是 gbrain 要填的洞。

**目标**：让 gbrain 成为 IpMaster Cowork **每个 workspace 的知识库**，并承担 **task 相关的召回**（背景 / 能力 / 相近记忆 / 文件）。

**核心原则**：**最大化复用 gbrain 已有能力，host 侧不重复造轮子。** 检索的"改写更精准"用 gbrain 的 `expand`/意图/关系/重排；source 的"整理"用 gbrain 的 dream 阶段。host 只做 gbrain 给不了的：跨进程胶水、实现 ctx-weft provider 协议、per-workspace 隔离、二进制→文本抽取、以及一个"最后一公里成形"的后台 agent。

---

## 2. 设计决策汇总（决策日志）

| # | 决策点 | 选择 |
|---|---|---|
| 1 | 交互模式 | host 侧实现 ctx-weft 的 provider（读=环境式织入，非 MCP 工具） |
| 2 | 知识隔离 | 每 workspace 一族 source，共享一个 Postgres gbrain |
| 3 | 进料口 | 文件自动镜像摄取 + blackboard 沉淀 + capability 同步；**无用户上传接口**（用户直接往 workspace 丢文件） |
| 4 | 进程通信 | gbrain **CLI 子进程**统一（`--source` 路由） |
| 5 | source 不指向 workspace | 派生**纯文本镜像目录**作 source path，二进制文档抽取成文本，原文件变动即刷新 |
| 6 | capability 分区 | 全局共享一个 `_capabilities` source |
| 7 | 召回 = 4 通道 | 背景 / 能力 / 相近 blackboard / 文件 RAG（见 §5） |
| 8 | 召回改写 | **复用 gbrain 的 `expand`/意图/关系/重排，不自建 host 改写组件** |
| 9 | 现状维护 | 新增 **project-curator agent 角色 + 后台任务**，**复用 gbrain dream 阶段做整理**，agent 只做最后成形 |
| 10 | 记忆语义 | 通道 3 = gbrain hybrid（非裸向量）+ recency/salience；阶段 3 融合 facts（实体/时序/矛盾） |

---

## 3. 架构总览

```
        ctx-weft 引擎 (vendored, 不改)
        ├─ Assembler.KnowledgeSource ────► KnowledgeProvider.retrieve(query, ctx)     [通道4 文件RAG]
        ├─ Assembler.SemanticRecall ─────► MemoryProvider.recall_semantic(query,...)  [通道3 相近blackboard]
        ├─ Assembler.BlackboardSource ───► MemoryProvider.recall_topic(bg-topic)      [通道1 项目现状]
        └─ CapabilityResolver(prepare) ──► CapabilityProvider.retrieve(ctx)           [通道2 能力召回]
                         │
   ┌─────────────── IpMasterCoworkPy host (新增代码) ──────────────────────────┐
   │  providers/knowledge/                                                      │
   │    client.py           GbrainClient        (唯一碰 gbrain 的子进程封装)     │
   │    source_map.py       SourceMap           session→workspace→sources        │
   │    knowledge.py        GbrainKnowledgeProvider   [通道4]                     │
   │    capability.py       GbrainCapabilityProvider  [通道2]                     │
   │    memory.py           GbrainMemoryProvider       [通道1+3, 包住旧 provider] │
   │    mirror.py           WorkspaceMirror     (二进制→文本镜像 + 刷新)          │
   │    distiller.py        BlackboardDistiller (blackboard→结构化md→镜像)        │
   │    capability_sync.py  CapabilitySync      (skill providers→_capabilities)   │
   │    project_state.py    ProjectStateMaintainer (去抖触发 project-curator)     │
   │    curator_tools.py    curator 的 gbrain 整理/读/写 能力(ToolCapability)     │
   │  resources/agents/project-curator/SOUL.md (+ROLE.md)   现状维护 agent 角色   │
   └───────────────────────────┬───────────────────────────────────────────────┘
                               │ subprocess: gbrain call/sync/sources/capture/dream --source <id>
                               ▼
        一个 gbrain (Postgres + pgvector)
          ├─ source: ws-<id>       文件知识 + slug `_state`(现状) ; dream 阶段整理
          ├─ source: ws-<id>-bb    blackboard(可语义检索, 结构化)
          └─ source: _capabilities 技能/工具描述符 (全局共享)
```

`gbrain` 与 `ctx-weft` 均不改代码。

---

## 4. gbrain 后端与分区布局

- 一个 gbrain 实例，**engine = postgres**（并发安全）。配好 **embedding provider**（否则退化关键词）+ **LLM key**（`expand` 扩展、`dream` 整理、`extract_facts` 都要）。
- 每 workspace 两个 source：
  - `ws-<id>`：文件知识（来自 WorkspaceMirror）+ 保留 slug `_state`（现状）。gbrain dream 阶段在此整理。
  - `ws-<id>-bb`：blackboard 沉淀（来自 BlackboardDistiller）。**单独 source 因为 gbrain `query` 无 page-type 过滤**，靠 source 隔离把"相近 blackboard 召回"与"文件 RAG"分开。
- 全局 `_capabilities` source：技能/工具描述符。
- `<id>` = 由 workspace 绝对路径确定性派生的 slug 安全 id。

**gbrain 命令面（均已在代码核实为现成）**：
- `sources add <id> --path <p>`（建 source，幂等）
- `call [--source <id>] <op> '<json>'` → JSON（`commands/call.ts:51`，`remote=false`）—— 读/写主接口
- `sync --source <id>`（摄取 source path 文件，content-hash 去重）；`capture --file <p> --slug <s> --source <id>`（单文件）
- `dream --phase <名> --source <id>`（**phase-selectable + source-scoped** 整理，`dream.ts`）；`enrich`（独立 CLI）
- ops：`query`（`expand`/`recency`/`salience`/`mode`/`limit`，**无 type 过滤**）、`get_page`/`list_pages`/`put_page`、`recall`（entity/since）、`find_trajectory`/`find_contradictions`/`find_anomalies`/`get_recent_salience`、`chronicle_since`/`chronicle_day`、`extract_facts`

---

## 5. 召回阶段：4 通道，全部复用 gbrain 检索

| # | 内容 | ctx-weft 源 | provider 方法 | gbrain 后端 | 时机 |
|---|---|---|---|---|---|
| 1 | 项目现状 | `blackboard.py`（`long_term_background`→system） | `recall_topic(bg-topic)` | 读 `ws-<id>` 的 `_state`（由 curator 维护） | 每 task 注入 |
| 2 | task 相关能力集 | `capability.py` | `CapabilityProvider.retrieve(ctx)` | `_capabilities` query | 每 task 召回 |
| 3 | task 相近 blackboard | `long_memory.py`（`SemanticRecallSource`） | `recall_semantic(query=task.user_prompt)` | `ws-<id>-bb` query | 每 task 召回 |
| 4 | 文件逐块知识 RAG | `knowledge.py`（`KnowledgeRetrievalSource`） | `KnowledgeProvider.retrieve(query, ctx)` | `ws-<id>` query | 每轮 loop |

**"改写更精准"= 复用 gbrain，不自建 host 改写组件（决策 8）。** 通道 2/3/4 的 query 一律带 `expand: true`，让 gbrain 用**它自己的 gateway LLM** 做多查询扩展；意图分类、关系臂（实体在 gbrain 内解析）、cross-encoder 重排、recency/salience 自动探测都是 gbrain 内置；结果进 gbrain `query_cache`（`knobs_hash` 含 expansion，重复查命中缓存）。host 只做不需要 LLM 的：选**种子文本** + 每通道**旋钮预设** + 打到**哪个 source**（通道意图靠 source 区分，结构性的）。

**`ctx.extra` 的非对称**：通道 3/4 的 query 由 assembler 直接传 `task.user_prompt`；只有通道 2 的 `retrieve(ctx)` 仅收 `ctx`，task 正文需在 prepare 塞进 `ctx.extra`（见 §10 待核实项 2）。

**gbrain query 是混合管线，不是裸向量**（`search/hybrid.ts`）：keyword FTS + HNSW 向量 → RRF(k=60) → compiled_truth 加成 → cosine 重打分(0.7/0.3) → salience/recency/graph/title/backlink 加成 → cross-encoder reranker → autocut。

---

## 6. 组件清单

### 6.1 `GbrainClient`（`client.py`）
唯一封装 gbrain 处，`asyncio.to_thread` 跑子进程、读超时上限、缺失/报错抛可识别异常：
`query(source, text, *, expand, recency, salience, mode, limit)` / `get_page` / `put_page` / `list_pages` / `recall(source, entity, since)` / `find_trajectory` / `find_contradictions` / `chronicle_since(source)` / `ensure_source(id, path)` / `sync_source(id)` / `dream_phase(id, phase)`。

### 6.2 `GbrainKnowledgeProvider`（`knowledge.py`）— 通道 4
`retrieve(query, ctx)`：`ctx.session_id`→`SourceMap`→`ws-<id>` → `client.query(text=query.text, expand=True, mode="balanced")` → 逐条 `yield KnowledgeDoc(id, content, score, source, metadata, citation)`（字段对齐 `protocols/knowledge.py:36`），排除保留 slug `_state`。**fail-open**。`register_knowledge(...)`。

### 6.3 `GbrainCapabilityProvider`（`capability.py`）— 通道 2
实现 `SkillCapabilityProvider`：
- `retrieve(ctx)` → `ctx.extra` 取 task 正文 → `client.query("_capabilities", text, expand=True)` → 映射 top-k → `list[SkillCapability]`（L1 描述符来自 frontmatter）。per-task 由 `CapabilityResolver`（`prepare.py:109`）调用。
- `list(ctx)` → `client.list_pages("_capabilities")`；`load_definition(name, ctx)` → `client.get_page` → body → `SkillDefinition`（**Level 2 按需**）；`describe(ctx)`。
- builtin 工具保持永远在（各自 `list()`），召回只管长尾。`register_capability(...)`。

**capability page 结构**（`_capabilities`）：frontmatter=`kind/name/triggers/version/purposes/provider/(input_schema)`=L1；body=SKILL.md 全文=L2。

### 6.4 `GbrainMemoryProvider`（`memory.py`）— 通道 1 + 3
**包住**现有 `PostgresMemoryProvider`（`register_memory` 换成它）：
- override `recall_semantic(query, scope, top_k, ctx)` → `ws-<id>-bb` `client.query(query, expand=True, recency="on", salience="on", mode="balanced")` → `list[MemoryRecord]`（通道 3，填掉 stub）。
  - **阶段 3 融合**：若 query 抽出实体，追加结构臂 `recall(--entity)` + `find_trajectory` + `find_contradictions`（实体/时序/矛盾），与语义臂合并去重。实体解析优先靠 gbrain relational 臂，不在 host 做。
- override `recall_topic(topic, since, ctx)`：仅 `topic == "__project_bg__"` → 读 `ws-<id>` 的 `_state` → 单条 `MemoryRecord`（通道 1 注入）；其余**委派** inner。
- 其它方法全部委派 inner（live blackboard pub/sub 不动）。持有 `SourceMap`。

### 6.5 `WorkspaceMirror`（`mirror.py`）— 进料：文件
每 workspace 一个 host 管理镜像目录（workspace 外，`<IPMC_DATA_DIR>/gbrain_mirror/<id>/`），gbrain source path 指向它。按扩展名分派：`.docx/.pptx/.xlsx/.pdf/.html` → `markitdown` 抽取成 `<原名>.md`；`.md/.txt/.csv/.json/.py/.ts…` → 逐字复制；图片/音视频/`.venv`/`node_modules`/未知二进制 → 忽略。`refresh_file(rel)` 增量抽取 → 写镜像 → `client.sync_source`（content-hash 去重）；删除和解；`rebuild()` 全量。

### 6.6 `BlackboardDistiller`（`distiller.py`）— 进料：blackboard
`SessionFinished`（+可选周期）触发：通过 inner MemoryProvider 读该 session blackboard（`memory_events` where `session_id`, `topic IS NOT NULL`, `is_superseded=False`, order `topic_seq_no`）→ 渲染 markdown、**带结构化 frontmatter（entities/topic/outcome/时间戳）**（为阶段 3 facts 抽取铺路）→ `put_page` 到 `ws-<id>-bb`（slug `session/<sid>`）→ sync。多 session 在同一 workspace 累积。

### 6.7 `CapabilitySync`（`capability_sync.py`）— 进料：capabilities
复用现成 skills `DirectoryWatcher`（`startup.py:_setup_watcher`）：启动 + skills 变动 → 枚举各 `SkillCapabilityProvider.list()` → `load_definition()` → `put_page` 进 `_capabilities`（frontmatter=L1 + body=L2）→ 嵌入（content-hash 去重）。

### 6.8 project-curator agent（`resources/agents/project-curator/SOUL.md` + `curator_tools.py`）— 通道 1 维护
**新 agent 角色**：
- SOUL.md：`tools` = curator 的 gbrain 整理/读/写能力（下）；`loop_config` 步数上限。body（actor）："你是项目档案维护师。先让 gbrain 整理这个 source，再从整理产物综合出简洁准确的'当前项目现状'，写入 `_state`。只记现状，不臆测。"
- `curator_tools.py`（ToolCapabilityProvider，**仅绑给 curator，不给用户 task-agent**）：
  - 整理（gbrain 自己的 LLM 干重活）：`dream --phase extract_facts|consolidate|synthesize_concepts|enrich_thin --source ws-<id>`（挑相关阶段，**跳过** takes/calibration/skillopt/purge）
  - 读整理产物：`find_contradictions` / `get_recent_salience` / `chronicle_since` / `recall` / 概念页
  - 写：`put_page --slug _state`（**唯一允许写的系统角色**；用户 task-agent 仍只读）
- **分工**：gbrain dream 阶段做重整理（抽事实/综合概念/补页/找矛盾），产出 gbrain 自己的结构化 artifact；curator 只做"最后一公里"——挑跑哪些阶段 + 综合成 background 块要的现状 prose。

`ProjectStateMaintainer`（`project_state.py`）：`SessionFinished`/显著变化（**去抖、合并**）→ `asyncio` 后台 `runtime.run_single_task(template_id="project-curator", user_prompt="刷新 workspace <id> 现状")`，不阻塞正在结束的 session。`_state` 一旦生成，每 task 只**读**注入（通道 1），读不花 LLM。

### 6.9 `SourceMap`（`source_map.py`）
`session_id → workspace → {ws-<id>, ws-<id>-bb, mirror_dir, state_slug}`；`<id>` 确定性派生；持久化（复用 `sessions.workspace` + 新列/内存映射，重启重建）。

---

## 7. 生命周期接线

- **session 创建**（`api/sessions.py:188` 附近）：`ensure_source(ws-<id>, mirror_dir)` + `ensure_source(ws-<id>-bb, bb_dir)` + `WorkspaceMirror.rebuild` + `subscribe_topic("__project_bg__", intent="long_term_background")`（通道 1 注入）。
- **startup**（`api/startup.py:run_startup`）：建 `GbrainClient`/`SourceMap` → `register_knowledge` + `register_capability` + `register_memory(GbrainMemoryProvider(inner=PostgresMemoryProvider))` → `CapabilitySync` 首刷 + 挂 watcher → TemplateSyncer 会自动同步 `project-curator` 模板。启动自检 `gbrain --version`，缺失则相关 provider 自禁用 + 告警，**不阻塞启动**。
- **session 结束**（`SessionFinished`）：`BlackboardDistiller` + `ProjectStateMaintainer`（去抖）触发。

---

## 8. 分阶段落地

- **阶段 1（知识读写骨架）**：`GbrainClient` + `SourceMap` + `WorkspaceMirror` + `GbrainKnowledgeProvider`(通道4，`expand`) + session 建源建镜像 + `register_knowledge`。跑通"丢文件→抽取→检索进 prompt"。
- **阶段 2（能力召回）**：`GbrainCapabilityProvider`(通道2) + `CapabilitySync` + `register_capability`。跑通 per-task 能力召回。
- **阶段 3（记忆 + 现状）**：`GbrainMemoryProvider`(通道1+3) + `BlackboardDistiller`（结构化）+ **project-curator agent + curator_tools + ProjectStateMaintainer**（复用 gbrain dream 阶段）+ 背景 topic 订阅 + recall_semantic 的 facts/relational 结构臂融合。跑通相近 blackboard 召回 + 项目现状注入。

---

## 9. 错误处理与不变量

- **所有召回 fail-open**：gbrain 报错/超时/未安装 → 空返回，绝不打断 agent loop（`CapabilityResolver.retrieve` 已 catch）。
- **召回改写复用 gbrain**：host 不做 LLM 查询改写；`expand`/意图/关系/重排全在 gbrain，LLM 成本落 gbrain 一处并缓存。
- **递归安全**：系统角色（project-curator）跑时**不绑 gbrain 召回 provider**（最小 provider 集），避免自触发召回套娃。
- **写权限**：仅 project-curator（系统可信角色）可写 `_state`；用户 task-agent 只读。
- **成本控制**：现状维护是**后台去抖 LLM agent**（session 结束/显著变化才跑），非热路径；`_state` 读注入不花 LLM。
- **`ensure_source` 幂等**；**content-hash 去重**（镜像/blackboard/capability 没变不重嵌）。

---

## 10. 落地前待核实项（实现计划前先跑掉）

1. **`gbrain sync` 是否要求 source path 是 git 仓**。若要，镜像目录 `git init` 一次（host 掌控镜像）。
2. **prepare 阶段 `ctx.extra` 是否已带 task 正文**（通道 2 查询源）。若无，host 构造 ctx 处补塞 `task.user_prompt` 或用 `ctx.task_id` 回查。
3. **gbrain 配置**：Postgres 引擎 + embedding provider + LLM key（`expand`/`dream`/`extract_facts` 都要）。
4. **`markitdown` 依赖**加入 IpMaster（抽取只能 Python 侧做）。
5. **gbrain dream `--phase` 的可用阶段名 + per-source 行为**（`extract_facts`/`consolidate`/`synthesize_concepts`/`enrich_thin` 对任意 workspace 内容开箱效果）。若某阶段不适用，curator 挑着跑或退回轻量成形。
6. **热点读延迟**：每轮召回 fork `gbrain call`（~百毫秒级 Bun 冷启动）。若疼，加常驻 `gbrain serve --http` 专供读路径（后续优化，不在阶段 1）。
7. **`run_single_task` 可从 server 进程内编程调用**（非仅 CLI `cmd_run`）+ headless 后台 agent 不污染 session 注册表/SSE。

---

## 11. 非目标

- 不给用户 task-agent 写 gbrain 的工具（只读；现状由系统 curator 写）。
- 不做用户上传 REST 接口（用户直接往 workspace 丢文件）。
- 不自建 host 侧查询改写机制（复用 gbrain `expand`）；不手搓全量摘要（重整理复用 gbrain dream，curator agent 只做最后一公里成形）。
- 不改 `gbrain` 与 `ctx-weft` 源码。
- 不做 brain 级硬隔离（每 workspace 独立 DB）；留作将来多租户/合规。

---

## 12. 涉及文件

**新增（`IpMasterCoworkPy`）**：
- `src/ipmastercowork/providers/knowledge/`：`client.py` `source_map.py` `knowledge.py` `capability.py` `memory.py` `mirror.py` `distiller.py` `capability_sync.py` `project_state.py` `curator_tools.py`
- `resources/agents/project-curator/SOUL.md`（+ `ROLE.md`）

**改动（IpMaster）**：`api/startup.py`（注册 3 provider + CapabilitySync + watcher）、`api/sessions.py`（建源/镜像/订阅背景 topic）、`pyproject.toml`（+`markitdown`）。

**gbrain**：0 改代码（配置 Postgres 引擎 + embedding/LLM key + `_capabilities` source；per-workspace source 由 IpMaster 运行时建）。
