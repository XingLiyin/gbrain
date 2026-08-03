# gbrain 侧改造方案:cowork 集成(git 原生单轨)

权威设计:`IpMasterCoworkPy/docs/gbrain集成.md`(2026-08-03)。本文档只覆盖
**gbrain 仓要做的事**;cowork 终端侧的改造在 cowork 仓自有计划,这里仅作为
外部参与者出现在图里。

结构:①预期系统形态 → ②当前缺口 → ③逐条改造。

---

## 1. 预期系统形态(改造完成后,gbrain 这一侧应当是什么样)

### 1.1 总体拓扑

```
   成员终端(cowork,N 台)          │              团队服务器(单机 / 单容器)
──────────────────────────────────┼──────────────────────────────────────────────────
                                  │
  本地镜像仓                       │   ┌─ sshd + gitolite ──────────────────────────┐
  ws-<user>-<wsid>/               │   │  裸仓 ws/<user>/<wsid>(wild repos)        │
  ├ gbrain.yml   ← pack 声明      │   │    C   = @all        首推自动建仓          │
  ├ _state.md                 git push  RW+ = CREATOR     仅本人可写           │
  ├ files/**      ────────────────┼──▶│    R   = @gbrain-ro  gbrain-svc 只读       │
  └ sessions/*.md                 │   └───────────────┬────────────────────────────┘
                                  │                   │ ssh git@localhost(SSH 回环,
                                  │                   │ 走 ACL 正门,无文件系统旁路)
                                  │                   ▼
                                  │   ┌─ gbrain gitolite-sync(cron 周期)──────────┐
                                  │   │ ① info 发现可读仓 ws/<u>/<w>               │
                                  │   │ ② clone/pull → /srv/gbrain-checkouts/      │
                                  │   │      ws-<u>-<w>/   (路径↔source id 互换)  │
                                  │   │ ③ sources add <id> --path <dir>(幂等)    │
                                  │   │ ④ HEAD 变化 → sync --source <id>           │
                                  │   └───────────────┬────────────────────────────┘
                                  │                   ▼
                                  │   ┌─ gbrain 引擎(Postgres,无生成式 LLM)─────┐
                                  │   │ sync → extract(links/facts/timeline)      │
                                  │   │      → embed                               │
                                  │   │ cowork-workspace pack(仓内 gbrain.yml     │
                                  │   │   声明,决议链第 5 层):                    │
                                  │   │   files/**    → type=workspace-file        │
                                  │   │   sessions/** → type=session(extractable) │
                                  │   │   _state      → type=state                 │
                                  │   └───────────────┬────────────────────────────┘
                                  │                   ▼
  cowork 读侧四通道 ◀─────────────┼── serve --http(MCP + OAuth)
  query/get_page(检索)          │     读:query / get_page / list_pages
  put_page → cap-<user>(能力)   │     写:仅 cap-<user>(唯一 MCP 写面)
```

要点:**内容上行只有 git 一条道**(gitolite ACL 即权限层);gbrain 的 DB 是
派生索引,能读什么完全由 gitolite ACL 决定;MCP 面上不存在 workspace 内容
写入通道。

### 1.2 索引管线(单个镜像仓视角)

```
checkout(可信本地导入,remote=false)
   │ sync --source ws-<u>-<w>          (增量,content-hash 去重)
   ▼
pages:slug = 仓内路径去 .md(files/docs/notes.md → files/docs/notes)
   │                type 由 cowork-workspace pack 的 path_prefixes 推断
   ▼
extract(全部确定性,零 LLM):
   links     ← [[files/...]] / [[sessions/...|显示名]] / [Name](files/x.md) /
                裸路径引用 —— 四种形状全部产出候选(#2576 行为),
                死边由页面存在性检查兜底
   facts     ← session 页 facts fence(extractable=true 的 type 门),
                visibility 列剥离私密行
   timeline  ← timeline 哨兵
   ▼
embed(embedding 属检索基建,保留)
   ▼
query:通道 3(type=session)/ 通道 4(type=workspace-file)按 type 过滤
```

### 1.3 新成员开通(管理员一个命令)

```
gbrain provision <user> --pubkey alice.pub
   │
   ├─① gitolite-admin 仓:写 keydir/<user>.pub → commit → push
   │     (wild repos ACL 已覆盖,无需改 conf;吊销=删 pub 再提交)
   ├─② auth register-client(现成命令):
   │     --scopes read,write --source cap-<user>
   │     --federated-read ws-<user>-…,<授权团队源>
   └─③ stdout 输出终端配置 JSON:
         { host, user_slug, client_id, client_secret, server_host_key }
         → cowork 装机导入,known_hosts 预置无 TOFU 窗口
```

### 1.4 运行状态一览(目标态的可观测面)

- cron 里一行 `gbrain gitolite-sync`,每轮输出结构化收敛报告(`--json`):
  发现了哪些仓、克隆/拉取/同步了谁、谁失败(单仓失败不阻塞其余)、
  哪些 checkout 已在 gitolite 消失待运维清理。
- 全链幂等:命令重复跑无副作用;服务端索引损坏 → checkout 重建 + rebuild +
  sync 即恢复(仓是系统记录)。
- gbrain 上**没有**生成式 LLM key;keeper 等 LLM 工作全在终端侧。

---

## 2. 当前缺口(现状 → 目标差在哪)

基线:分支 `feat/gitolite-kb-integration` = 上游 master(v0.42.72.1,346 提交
已同步)+ deploy 两提交;`feat/write-op-source-id` 已按 spec 废弃删除。

### 2.1 已经就位、无需改造

| 目标态要求 | 现状 | 结论 |
|---|---|---|
| §1.2 的四种链接形状建图 | 上游 #2576:markdown/裸路径引用改 `ANY_DIR_SEGMENT`(任意目录形状);白名单外斜杠 wikilink(`[[files/x]]`)无条件产出带动词类型的直连候选;死边由下游三道存在性检查兜底(`src/core/link-extraction.ts:115, 529-538`) | **抽取代码零改动**,只差防回退钉板(→G2) |
| schema pack 机制 | 完整:Zod manifest、7 层决议链(`gbrain.yml` 第 5 层 / per-source 第 3 层)、bundled 注册、type 推断、extractable 门 | 只差一个 pack 内容(→G1) |
| per-user OAuth 授权面 | `auth register-client --scopes --source --federated-read` 现成(`src/commands/auth.ts`) | provision 直接复用(→G4) |
| 单容器部署 | `deploy/docker/`:appliance(gbrain+gitolite+sshd 单镜像)、`gitolite-seed.conf`(§1.1 的 ACL 原文)、`pull-sync.sh`(轮询同步的过渡脚本) | M0 可手工走通 |
| sync/extract/embed 管线 | gbrain 本职循环;checkout 是可信本地导入(`remote=false`),auto_link 远程禁令与此路径无关 | 原生(待 G5 核实) |

### 2.2 真实缺口

| # | 缺口 | 后果 |
|---|---|---|
| g1 | 无 `cowork-workspace` pack | 读侧通道 3/4 无 type 可过滤;session 页不进 extract_facts 的 type 门(facts fence 不落表) |
| g2 | #2576 行为无集成回归钉板 | 上游改动可让镜像仓建图静默断掉 |
| g3 | 同步只有 `pull-sync.sh` 过渡脚本:无收敛报告、无已删仓处理、无单飞锁、无进度/JSON 面、错误不可观测 | 达不到 §1.4 的可观测/幂等目标,M4"零人工接入"验收不了 |
| g4 | 开通是三段手工(公钥登记、client 注册、终端配置拼装) | 达不到 §1.3 一个命令 |
| g5 | 四个关键假设未验证:path 源上 `gbrain.yml` 第 5 层生效性、`_state` 的 type 推断与读回、fence reconcile 服务端周期跑通、链接端到端落表 | 假设塌了会返工到 pack/管线 |

---

## 3. 逐条改造(改哪里、怎么改)

### G5 M0 手工核实(补 g5;零代码,**先于一切**)

在 appliance 上手工走通:测试仓 push → `pull-sync.sh` 的 clone +
`sources add --path` + `sync --source` → `query`。逐条核实 2.2/g5 的四个
假设,不成立就地补。这一步的产出同时是 M0 验收(服务端手工全链通)与
G1/G2 的事实输入。

### G1 捆绑 `cowork-workspace` schema pack(补 g1)

**改哪里:**
- 新建 `src/core/schema-pack/base/cowork-workspace.yaml`
- 登记为 bundled:与 `gbrain-recommended` 同一注册点(grep 定位,
  `src/core/schema-pack/loader.ts` / `registry.ts` 一带)
- 新建 `test/schema-pack-cowork-workspace.test.ts`

**怎么改**(page_types 字段形状照 `gbrain-recommended.yaml`,`primitive`
取其文档类条目所用值):

```yaml
api_version: gbrain-schema-pack-v1
name: cowork-workspace
version: 0.1.0
gbrain_min_version: <仓根 VERSION 当前值>
extends: gbrain-base
description: |
  cowork workspace mirror repos: files/ mirrored workspace documents,
  sessions/ distilled session pages, _state project-state page.
page_types:
  - name: workspace-file      # files/ 镜像页
    path_prefixes: [files/]
    extractable: false
    expert_routing: false
  - name: session             # sessions/ 沉淀页;facts fence → facts 表
    path_prefixes: [sessions/]
    extractable: true
    expert_routing: false
  - name: state               # _state 现状页
    path_prefixes: [_state]
    extractable: false
    expert_routing: false
```

不加任何链接白名单类字段(#2576 后无此需要)。激活方式零 gbrain 配置:
镜像仓 `gbrain.yml` 写 `schema: cowork-workspace`(第 5 层),cowork 侧
Mirror 初始化仓布局时代写。

**测试断言:** bundled 可加载;三 type 的 prefix/extractable 如上;
未激活 pack 的 source 行为零变化。

### G2 镜像仓链接形状回归钉板(补 g2;纯测试,不改代码)

**改哪里:** 新建 `test/link-extraction-mirror-repo-shapes.test.ts`。

**怎么改:** 对 `extractPageLinks`(stub resolver)断言 §1.2 的四种链接
形状全部产出候选:
① `[[files/docs/notes]]`(白名单外斜杠 wikilink → 直连候选);
② `[[sessions/<id>|显示名]]`;③ `[notes](files/docs/notes.md)`;
④ 裸路径 `files/docs/design`。外加自环剔除断言(自己页面链自己不产边)。
预期一次写完即绿——任何红项都是真实缺口,升级处理而非改断言。

### G3 `gbrain gitolite-sync` 子命令(补 g3;`pull-sync.sh` 命令化)

**改哪里:**
- 新建 `src/commands/gitolite-sync.ts`;`src/cli.ts` 加 dispatch
- `deploy/docker/assets/pull-sync.sh` 主循环改为调用 `gbrain gitolite-sync`
  (脚本退化为 while/sleep 外壳)
- 新建 `test/gitolite-sync.test.ts`(发现解析、id 互换、幂等收敛;
  用本地裸仓 fixture,不依赖 SSH)

**怎么改(行为规格,对应 §1.1 的 ①②③④):**

1. **发现:** `ssh git@<host> info` 走 gitolite ACL 正门,解析
   `ws/<user>/<wsid>` 行;`ws/<u>/<w>` ↔ `ws-<u>-<w>` 确定性互换
   (user slug 无连字符,切分可逆——cowork M1 计划已裁决)。
2. **逐仓收敛**(每仓独立 try/catch,单仓失败不阻塞其余——fail-open):
   - 无 checkout → `git clone` 到 `<checkouts>/<source-id>/` +
     `sources add <id> --path <dir>`(已存在则跳过)+ 首次 `sync --source`
   - 有 checkout → `git pull --ff-only`;HEAD 变化才 `sync --source`
3. **消失仓处理:** info 不再列出的 `ws-*` checkout → 停止同步、入报告
   告警;v1 不自动删 source/数据(删除留给运维)。
4. **工程约定:** 单飞(每 host 一把锁,复用既有每源锁模式);进度走
   `src/core/progress.ts`(phase `gitolite_sync.discover` /
   `gitolite_sync.converge`,stderr);`--json` 输出收敛报告(发现/克隆/
   同步/失败/消失五个清单);退出码 0=全部成功、1=部分仓失败。
5. **配置(env,运维逃生口形态):** `GBRAIN_GITOLITE_HOST`(默认
   `git@localhost`)、`GBRAIN_GITOLITE_CHECKOUTS`(默认
   `/srv/gbrain-checkouts`)、`GBRAIN_GITOLITE_SSH_KEY`(默认
   `~/.ssh/gbrain-svc`)。
6. **边界:** 纯 CLI 命令,不进 `operations.ts`、不暴露 MCP 面(照 doctor
   模式);post-receive 即时同步是 v1.1 优化,不在本条。

### G4 `gbrain provision` 一站式开通(补 g4)

**改哪里:** 新建 `src/commands/provision.ts`(`gbrain provision
<user-slug> --pubkey <file>`);`src/cli.ts` dispatch;
`test/provision.test.ts`(gitolite-admin 用本地裸仓 fixture)。

**怎么改(= §1.3 流程图,幂等):**
1. clone/pull gitolite-admin(admin key 服务器本机持有,绝不进终端)→
   写 `keydir/<user-slug>.pub` → commit + push;user-slug 校验
   `^[a-z0-9]{1,6}$`(与 cowork 命名预算一致)。
2. 复用 `auth register-client` 逻辑:`--scopes read,write --source
   cap-<user> --federated-read <本人 ws-* 逐源枚举,团队源按参数>`
   (`ws-<user>-*` 前缀语义是 M5 后置项,v1 逐源)。
3. stdout 输出 §1.3 的终端配置 JSON;重复执行对同名 user 幂等
   (公钥覆盖、client 已存在则报告不重建)。

### 明确不做(spec 定稿的边界)

- MCP 写面扩展 / 多源远程写(`write-op-source-id` 已废弃;capabilities 用
  原生 `--source cap-<user>` 标量授权)
- 任何生成式 LLM 接入(公理 2;embedding 保留)
- post-receive 钩子(v1.1)、`federated_read` 前缀语义(M5 后置)

### 顺序与验收

```
G5(M0 手工核实)──▶ G1、G2(纯增量,随时可做,建议紧跟 G5)
                        │
                        ▼(期间 pull-sync.sh + M0 手册顶替)
                   G3、G4(M4 收敛)
```

| 里程碑 | 条目 | 验收 |
|---|---|---|
| M0 | G5 | 服务端手工全链通(push → checkout → sync → query) |
| M2(gbrain 部分) | G1(+G2 钉板) | session 沉淀页可按 type 检索,facts 表有行 |
| M4 | G3 + G4(开通部分) | 新用户/新 workspace 零人工接入(cron 一行) |
| M5 | G4(联邦授权)+ 运维文档 | 成员 B 可检索成员 A 的授权内容 |

每条工程纪律照 CLAUDE.md:测试输出重定向到文件再看;文档改动跟
`bun run build:llms`;ship 走 `/ship`。

### 待回写(spec 侧,非本仓任务)

1. spec §7"DIR_PATTERN 白名单 pack 化"→ 标注上游 #2576 已解决,gbrain
   零改动。
2. spec §2/§10 命名预算 → 标注已裁决(user ≤6 无连字符、basename 13,
   出处 cowork M1 计划)。
