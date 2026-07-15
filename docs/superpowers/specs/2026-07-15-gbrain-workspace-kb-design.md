# gbrain 作为 IpMaster Cowork 每-workspace 知识库 + 能力召回 — 设计

- **日期**: 2026-07-15
- **状态**: 设计已确认，待评审 → 实现计划
- **涉及项目**:
  - `gbrain`（本仓，TS/Bun，Postgres-native RAG 知识大脑）— **不改动**，仅作为后端配置 + 被 CLI 调用
  - `IpMasterCoworkPy`（Python + FastAPI + Electron，可控 agent 运行时平台）— **实现落点**
  - `ctx-weft`（vendored wheel，纯 agent 运行时引擎，Loop/Assembler/EventBus）— **不改动**，通过其现成 provider 协议接入
- **实现代码归属**: `IpMasterCoworkPy/src/ipmastercowork/providers/`（host 侧）。本 spec 文档按要求存放于 gbrain 仓。

---

## 1. 背景与目标

IpMaster Cowork 是一个可控、可观测、可私有部署的 AI-agent 运行时平台。它把纯引擎 `ctx-weft` 包成可部署服务：注入 LLM adapter、事件落盘、REST+SSE、崩溃恢复。

**目标**：让 gbrain 成为 IpMaster Cowork **每个 workspace 的知识库**，并额外承担 **task 相关的能力（capability）召回**。

**关键事实（决定了接入形态）**：
- `ctx-weft` 定义了 `KnowledgeProvider` / `CapabilityProvider` / `MemoryProvider` 协议，但知识实现是空 stub（`knowledge_file` 空）、`MemoryProvider.recall_semantic` 是 `return []  # No pgvector in V1`。**整个栈今天没有任何 RAG/向量/文档摄取能力** —— 正是 gbrain 要填的洞。
- `ctx-weft` 的 Assembler 有现成的上下文源：`knowledge` / `long_memory`（SemanticRecall）/ `blackboard` / `capability`，只要注册对应 provider，检索结果就会被自动织进 prompt。
- IpMaster 的 "workspace" 不是多租户实体，而是 `sessions` 表上一个 `workspace` 字段（agent 的绝对工作目录）。
- gbrain 是 TS/Bun，IpMaster 是 Python → 只能**跨进程**通信（CLI 子进程）。

---

## 2. 设计决策汇总（决策日志）

| # | 决策点 | 选择 | 理由 |
|---|---|---|---|
| 1 | 交互模式 | host 侧实现 ctx-weft 的 provider（读=环境式织入，非 MCP 工具） | per-workspace 隔离只在 provider 路径上"免费"成立（`ProviderContext` 自带 scope）；MCP 全局注册与 per-workspace 打架 |
| 2 | 知识隔离粒度 | 每 workspace 一族 source，共享一个 gbrain brain（Postgres） | 一套 embedding 配置、一个库；source-scope 隔离；IpMaster 多 session 并发 → 必须 Postgres 引擎 |
| 3 | 进料口 | ① 文件自动镜像摄取 ② blackboard 沉淀 ③ capability 同步（**无用户上传接口**：用户直接往 workspace 丢文件） | agent 只读不写；知识由系统喂入 |
| 4 | 进程通信 | gbrain **CLI 子进程**统一（`--source` 显式路由） | 唯一能覆盖全部进料口（`sync`/`capture` 是 CLI-only）；source 路由是一个 flag |
| 5 | source 不能指向 workspace | 派生一个**纯文本镜像目录**作为 source path，二进制文档（docx/pptx…）抽取成文本，原文件变动即刷新 | workspace 大多是二进制；gbrain 是 markdown-centric，不认 docx/pptx |
| 6 | capability 分区 | 全局共享一个 `_capabilities` source | 技能库是公用的 |
| 7 | 召回阶段 = 4 通道 | background 摘要 + 能力召回 + blackboard 语义召回 + 文件逐块 RAG | 见 §7 |

---

## 3. 架构总览

```
        ctx-weft 引擎 (vendored, 不改)
        ├─ Assembler.KnowledgeSource ────► KnowledgeProvider.retrieve(query, ctx)     [通道4]
        ├─ Assembler.SemanticRecall ─────► MemoryProvider.recall_semantic(query,...)  [通道3]
        ├─ Assembler.BlackboardSource ───► MemoryProvider.recall_topic(bg-topic)      [通道1]
        └─ CapabilityResolver(prepare) ──► CapabilityProvider.retrieve(ctx)           [通道2]
                         │
   ┌─────────────── IpMasterCoworkPy host (新增代码) ──────────────────────┐
   │  providers/knowledge/                                                  │
   │    client.py           GbrainClient       (唯一碰 gbrain 的子进程封装)  │
   │    source_map.py        SourceMap          session→workspace→sources    │
   │    knowledge.py         GbrainKnowledgeProvider   [通道4 文件RAG]        │
   │    capability.py        GbrainCapabilityProvider  [通道2 能力召回]       │
   │    memory.py            GbrainMemoryProvider       [通道1+3, 包住旧的]   │
   │    mirror.py            WorkspaceMirror    (二进制→文本镜像 + 刷新)       │
   │    distiller.py         BlackboardDistiller (blackboard→md→镜像)         │
   │    capability_sync.py   CapabilitySync     (skill providers→_capabilities)│
   │    project_state.py     ProjectStateMaintainer (维护现状摘要)            │
   └───────────────────────────┬───────────────────────────────────────────┘
                               │ subprocess: gbrain call/sync/sources/capture --source <id>
                               ▼
        一个 gbrain (Postgres + pgvector)
          ├─ source: ws-<id>       文件知识 + slug `_state`(维护现状)
          ├─ source: ws-<id>-bb    blackboard(可语义检索)
          └─ source: _capabilities 技能/工具描述符 (全局共享)
```

`gbrain` 与 `ctx-weft` 均不改动；host 侧新增约 8 个小文件，全部经 `gbrain` CLI 子进程。

---

## 4. gbrain 后端与分区布局

- 一个 gbrain 实例，**engine = postgres**（并发安全；PGLite 单连接扛不住多 session）。
- 每个 workspace 两个 source：
  - `ws-<id>`：文件知识（来自 WorkspaceMirror）+ 保留 slug `_state`（ProjectStateMaintainer 维护的现状摘要）。
  - `ws-<id>-bb`：blackboard 沉淀（来自 BlackboardDistiller）。**单独 source 因为 gbrain `query` 无 page-type 过滤**，靠 source 隔离才能把"blackboard 语义召回"和"文件 RAG"分开。
- 一个全局 `_capabilities` source：技能/工具描述符。
- `<id>` = 由 workspace 绝对路径确定性派生的 slug 安全 id。

**gbrain 命令面（已在代码中核实）**：
- `gbrain sources add <id> --path <path>`（建 source，幂等处理"已存在"）
- `gbrain call [--source <id>] <tool> '<json>'` → `console.log(JSON.stringify(result))`（`commands/call.ts:51`，`remote=false` 可信派发；`--source` 是 6 级链最高优先级）—— **读路径主接口**
- `gbrain sync --source <id>`（摄取 source path 下的文件；content-hash 去重）
- `gbrain capture --file <p> --slug <s> --source <id>`（单文件入库，备用）
- ops：`query` / `get_page` / `list_pages` / `put_page`（`query` 参数含 `limit`/`offset`/`source_id`，**无 type/tags 过滤**）

---

## 5. 召回阶段：4 通道（各接一个 ctx-weft 现成源）

| # | 内容 | ctx-weft 源 | provider 方法 | gbrain 后端 | 时机 |
|---|---|---|---|---|---|
| 1 | 项目 background·维护现状 | `blackboard.py`（`long_term_background`→system） | `recall_topic(bg-topic)` | `ws-<id>` 的 `_state` page | 每 task 注入；后台维护 |
| 2 | task 相关能力集 | `capability.py` | `CapabilityProvider.retrieve(ctx)` | `_capabilities` query（task 正文经 `ctx.extra`） | 每 task 召回 |
| 3 | task 相近 blackboard | `long_memory.py`（`SemanticRecallSource`） | `recall_semantic(query=task.user_prompt)` | `ws-<id>-bb` query | 每 task 召回 |
| 4 | 文件逐块知识 RAG | `knowledge.py`（`KnowledgeRetrievalSource`） | `KnowledgeProvider.retrieve(query, ctx)` | `ws-<id>` query | 每轮 loop |

**注意 ctx.extra 的非对称**：通道 3/4 的 query 由 assembler 直接传 `task.user_prompt`（不需要 ctx.extra）；只有通道 2 的 `CapabilityProvider.retrieve(ctx)` 仅收 `ctx`，**task 正文需要在 prepare 阶段塞进 `ctx.extra`**（见 §10 待核实项）。

---

## 6. 组件清单

### 6.1 `GbrainClient`（`client.py`）
唯一封装 gbrain 的地方，方法即命令，`asyncio.to_thread` 跑子进程、读超时上限、gbrain 缺失/报错抛可识别异常：
- `query(source, text, limit) -> list[dict]` → `gbrain call --source <s> query '{...}'`
- `get_page(source, slug) -> dict` → `gbrain call --source <s> get_page '{...}'`
- `put_page(source, slug, content)` → `gbrain call --source <s> put_page '{...}'`
- `list_pages(source) -> list[dict]`
- `ensure_source(id, path)` → `gbrain sources add <id> --path <path>`（幂等）
- `sync_source(id)` → `gbrain sync --source <id>`

### 6.2 `GbrainKnowledgeProvider`（`knowledge.py`）— 通道 4
实现 ctx-weft `KnowledgeProvider`。`retrieve(query, ctx)`：`ctx.session_id`→`SourceMap`→`ws-<id>` → `client.query()` → 逐条 `yield KnowledgeDoc(id, content, score, source=f"gbrain:{id}", metadata, citation)`（字段对齐 `protocols/knowledge.py:36`）。检索排除保留 slug `_state`。`describe()` 返回 `KnowledgeProviderInfo`。**fail-open**：出错返回空、绝不打断 loop。`register_knowledge(...)`。

### 6.3 `GbrainCapabilityProvider`（`capability.py`）— 通道 2
实现 `SkillCapabilityProvider`：
- `retrieve(ctx)` → 从 `ctx.extra` 取 task 正文 → `client.query("_capabilities", task, k)` → 映射 top-k → `list[SkillCapability]`（L1 描述符来自 page frontmatter）。**这是 task 相关能力召回**，per-task 由 `CapabilityResolver`（`prepare.py:109`）调用。
- `list(ctx)` → `client.list_pages("_capabilities")` → 全部描述符（供 required refs/兜底）。
- `load_definition(name, ctx)` → `client.get_page("_capabilities", name)` → body → `SkillDefinition`（**Level 2 按需**）。
- `describe(ctx)`；`retrieve` 内再兜一层空返回（resolver 已 catch）。
- builtin 工具保持永远在（走各自 provider 的 `list()`），召回只管长尾（技能/MCP工具/子agent）。`register_capability(...)`。

**capability page 结构**（存于 `_capabilities` source）：
```
slug: local_skill:pdf-extract
---
kind: skill                # tool | skill | agent
name: PDF 抽取
triggers: [处理pdf, 提取表格]     # 何时用（召回信号）
version: "1.2"
purposes: [act]
provider: local_skill             # 靠 id 前缀关联回 CapabilityProvider
input_schema: {...}               # kind=tool 才有
---
<SKILL.md 正文 = SkillDefinition.instructions（Level 2）>
```
frontmatter = L1（`SkillCapability`），body = L2。嵌入后 description+triggers+body 全可向量检索。这与 gbrain 渐进披露哲学（薄描述符检索 + 胖正文按需）一致。

### 6.4 `GbrainMemoryProvider`（`memory.py`）— 通道 1 + 3
**包住**现有 `PostgresMemoryProvider`（`register_memory` 换成它）：
- override `recall_semantic(query, scope, top_k, ctx)` → `scope`→workspace→`ws-<id>-bb` → `client.query()` → `list[MemoryRecord]`（通道 3，填掉 stub）。
- override `recall_topic(topic, since, ctx)`：仅当 `topic == "__project_bg__"` → 读 `ws-<id>` 的 `_state` → 返回单条 `MemoryRecord`（通道 1 注入）；其余**委派** inner。
- 其它方法（`ingest`/`recall_recent`/`recall_topic`(其它 topic)/`subscribe_topic`/`apply_compact`/`supersede`/`count_recent`/`list_subscriptions`/`describe`）**全部委派** inner —— live blackboard pub/sub 一动不动。
- 持有 `SourceMap` 引用做 scope→source 映射。

### 6.5 `WorkspaceMirror`（`mirror.py`）— 进料：文件
每 workspace 一个 host 管理的镜像目录（在 workspace 外，如 `<IPMC_DATA_DIR>/gbrain_mirror/<id>/`）。gbrain source path 指向镜像，**不是 workspace**。
- 按扩展名分派：`.docx .pptx .xlsx .pdf .html` → 抽取成 `<原名>.md`（推荐 `markitdown`，退化 python-docx/pptx）；`.md .txt .csv .json .py .ts …` → 逐字复制；图片/音视频/`.venv`/`node_modules`/未知二进制 → 忽略。
- `refresh_file(rel_path)`：增量抽取单个变动文件 → 写镜像 → 触发 `client.sync_source(id)`（content-hash 去重）。原文件删除 → 删镜像对应 → sync 和解。
- `rebuild(workspace)`：全量。

### 6.6 `BlackboardDistiller`（`distiller.py`）— 进料：blackboard
`SessionFinished` 事件（`models/session.py` 已有）+（可选）运行中周期性触发：
- 通过 inner MemoryProvider 读该 session 的 blackboard 条目（`memory_events` where `session_id`, `topic IS NOT NULL`, `is_superseded=False`, order by `topic_seq_no`）。
- 渲染成 markdown → 写镜像/直接 `put_page` 到 `ws-<id>-bb`（如 slug `session/<sid>`）→ sync。
- 因 source 是 per-workspace 非 per-session，多 session 的 blackboard 在同一 workspace 累积（正合"workspace 级知识库"）。

### 6.7 `CapabilitySync`（`capability_sync.py`）— 进料：capabilities
复用 IpMaster 现成的 skills `DirectoryWatcher`（`startup.py:_setup_watcher`）：
- 启动 + skills 目录变动 → 枚举各 `SkillCapabilityProvider.list()` → 每个 `load_definition()` → `put_page` 进 `_capabilities`（frontmatter=L1 + body=L2）→ 嵌入（content-hash 去重）。

### 6.8 `ProjectStateMaintainer`（`project_state.py`）— 通道 1 维护
`SessionFinished` / 文件或 blackboard 显著变化（去抖）触发：
- 综合 `ws-<id>`（文件知识）+ `ws-<id>-bb`（近期 blackboard）→ 生成"当前项目现状"摘要 → `put_page` 覆盖 `ws-<id>` 的 `_state`（gbrain `page_versions` 自带历史）。
- 摘要生成：**先用 IpMaster 已有的 LLMProvider**（可控、简单）；后续可切 gbrain 原生 `synthesize`/`consolidate`/`chronicle`（Life Chronicle 就是维护派生现状视图）。

### 6.9 `SourceMap`（`source_map.py`）
`session_id → workspace 路径 → {source_files: ws-<id>, source_bb: ws-<id>-bb, mirror_dir, state_slug}`。`<id>` 由 workspace 路径确定性派生。持久化（复用 `sessions.workspace` 列 + 新列或内存映射，重启重建，对齐现有 `_ensure_workspace_registered`）。

---

## 7. 生命周期接线

- **session 创建**（`api/sessions.py:188` 附近，`_register_workspace` 旁）：`ensure_source(ws-<id>, mirror_dir)` + `ensure_source(ws-<id>-bb, bb_dir)` + 首次 `WorkspaceMirror.rebuild` + `subscribe_topic("__project_bg__", intent="long_term_background")`（供通道 1 注入）。
- **startup**（`api/startup.py:run_startup`）：构建 `GbrainClient`/`SourceMap` → `register_knowledge(GbrainKnowledgeProvider)` + `register_capability(GbrainCapabilityProvider)` + `register_memory(GbrainMemoryProvider(inner=PostgresMemoryProvider))` → `CapabilitySync` 首刷 + 挂 watcher。启动自检 `gbrain --version`，缺失则相关 provider 自禁用 + 告警，**不阻塞服务启动**。
- **session 结束**（`SessionFinished`）：`BlackboardDistiller` + `ProjectStateMaintainer` 触发。

---

## 8. 分阶段落地

- **阶段 1（知识读写骨架）**：`GbrainClient` + `SourceMap` + `WorkspaceMirror` + `GbrainKnowledgeProvider`(通道4) + session 建源建镜像 + `register_knowledge`。跑通"丢文件→抽取→检索进 prompt"。
- **阶段 2（能力召回）**：`GbrainCapabilityProvider`(通道2) + `CapabilitySync`（挂 skills watcher）+ `register_capability`。跑通 per-task 能力召回。
- **阶段 3（记忆通道）**：`GbrainMemoryProvider`(通道1+3) + `BlackboardDistiller` + `ProjectStateMaintainer` + 背景 topic 订阅。跑通 blackboard 语义召回 + 项目现状注入。

---

## 9. 错误处理与不变量

- **所有召回 fail-open**：gbrain 报错/超时/未安装 → 空返回，绝不打断 agent loop（与 gbrain、ctx-weft 两边气质一致；`CapabilityResolver.retrieve` 已 catch）。
- **`ensure_source` 幂等**：吞"已注册"。
- **子进程超时 + 并发**：读路径超时上限（如 5s）；Postgres 引擎下并发 `gbrain call` 各开各的池，安全。
- **content-hash 去重**：镜像/blackboard/capability 没变就不重嵌，刷新廉价。

---

## 10. 落地前待核实项（实现计划前先跑掉）

1. **`gbrain sync` 是否要求 source path 是 git 仓**（sync 走 working tree）。若要，镜像目录 `git init` 一次即可（host 完全掌控镜像，无需把 workspace 变 git 仓）。
2. **prepare 阶段 `ctx.extra` 是否已带 task 正文**（通道 2 能力召回的查询源）。`CapabilityResolver.resolve` 只把 `ctx` 传给 `provider.retrieve`；若 `ctx.extra` 未含 task 正文，需在 host 构造 ctx 处补塞 `task.user_prompt`，或 provider 用 `ctx.task_id` 回查。
3. **gbrain embedding provider 必须配好**，否则退化成纯关键词检索；复用 IpMaster 的 LLM key 或单配一个嵌入源。
4. **`markitdown` 依赖**加入 IpMaster（抽取只能在 Python 侧做）。
5. **热点读延迟**：每轮召回都 fork `gbrain call`（~百毫秒级 Bun 冷启动）。若体感疼，加常驻 `gbrain serve --http` 专供读路径（明确的后续优化位，不在阶段 1）。

---

## 11. 非目标

- 不给 agent 主动写 gbrain 的工具（agent 只读；知识由系统喂入）。
- 不做用户上传 REST 接口（用户直接往 workspace 丢文件）。
- 不改 `gbrain` 与 `ctx-weft` 源码。
- 不做 brain 级硬隔离（每 workspace 独立 DB）；留作将来多租户/合规场景。

---

## 12. 涉及文件

**新增（`IpMasterCoworkPy/src/ipmastercowork/providers/knowledge/`）**：`client.py` `source_map.py` `knowledge.py` `capability.py` `memory.py` `mirror.py` `distiller.py` `capability_sync.py` `project_state.py`。
**改动（IpMaster）**：`api/startup.py`（注册 3 个 provider + CapabilitySync + watcher）、`api/sessions.py`（session 创建时建源/镜像/订阅）、`pyproject.toml`（+`markitdown`）。
**gbrain**：0 改动（配置 Postgres 引擎 + embedding key + `_capabilities` source）。
