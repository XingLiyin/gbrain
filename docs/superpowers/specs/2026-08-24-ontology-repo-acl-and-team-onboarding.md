# 本体仓权限管理与团队 gbrain 引入路径

> 2026-08-24 提案，2026-12-08 按集成提交 `9e3aefb7dc`、上游 `v0.60.824.0` 复核。团队仓、维护者组和团队读策略均待实现。
> 本文承接[能力本体层设计](2026-08-17-capability-ontology-design.md)，讨论未来谁能向本体仓推送、哪些设备可以读取本体。当前上线流程见[部署手册](../../../deploy/docker/README.md)，现有设备只会经 Netlive 自助开通获得自己的能力和工作区 source。

---

## 0. 部署形态的三个硬事实

设计必须绕开的三条既有约束，全部来自 appliance 实现，不是假设：

**① `gitolite.conf` 每次启动被覆盖。** `entrypoint.sh` 把镜像里的
`assets/gitolite-seed.conf` 装到 `~/.gitolite/conf/gitolite.conf`，再 clone
`gitolite-admin` 仓、覆盖 `conf/gitolite.conf`、commit push（"固化"那段）。
理由是正当的：开通往 admin 仓推 keydir，post-update 钩子用**仓内容**覆盖
`~/.gitolite`，只活在本地态的 ACL 会被第一次开通静默抹掉。

**推论：任何"人手编辑 gitolite-admin 仓的 gitolite.conf"的方案都是错的**
——下次容器重启即被镜像里的种子覆盖，且不会报错。本体仓的 ACL 必须要么进种子
文件（= 进镜像 = 改 ACL 要发版），要么走一个种子明确不碰的扩展点。

**② `gbrain-admin` 服务身份持有 `RW+ gitolite-admin`。** 它能改任何 ACL。
本提案沿用它作为管理仓的自动写入身份
（人类管理员的 `admin` 引导钥保持"打破玻璃"用途）。

**③ 工作区按业务身份组合隔离。** `parseGitoliteInfo` 发现 `ws/<slug>/<wsid>`，`repoToSourceId` 映射为 `ws-<slug>-<wsid>`。`slug` 是 `user_id + cowork_id` 在 gbrain 的稳定登记值。发现工作区 source 时，`grantWorkspaceRead` 已会为同一组合下有效设备补读权。现有发现器、ACL 和自动授予逻辑都没有团队源分支。[同步器](../../../src/commands/gitolite-sync.ts) · [注册表](../../../src/core/provision-registry.ts)

应用容器包括 gbrain、Gitolite 与 sshd；PostgreSQL/pgvector 单独部署。桌面和云端直接向 gbrain 申请开通，由 gbrain 向 Substrate 核对 Cowork 资格。

---

## 1. 预期形态

### 1.1 命名空间

本体不是"一个特例仓"，是**团队命名空间**的第一个居民。前两行是已有命名空间，第三行是拟新增的受管团队仓。

| 命名空间 | 仓形态 | 写 | 读 | source id |
|---|---|---|---|---|
| `gitolite-admin` | 命名 | `admin`（人）+ `gbrain-admin`（服务） | 同写者 | 不同步 |
| `ws/<slug>/<wsid>` | wild，首推自建 | `CREATOR` | 创建者和 `@gbrain-ro` | `ws-<slug>-<wsid>` |
| `team/<name>` | **命名，禁 wild** | `@team-<name>-maint` | 维护者和 `@gbrain-ro` | `team-<name>` |

本体仓即 `team/ontology` → source `team-ontology`。第二个团队资产（比如
`team/glossary`）复用同一形状，不需要再设计一次。

**`team/*` 不能是 wild repo**。wild 需要 `C = @all`，等于任何成员先推先得
拿到 owner 权限；团队权威源必须由 conf 显式声明、由 compile 建空仓。

### 1.2 写权限：`RW`，不是 `RW+`

维护者拟授予 `RW`，保证提交历史可快进，和同步器的 `git pull --ff-only` 相容。服务只读钥负责拉取。命名仓由管理员通过 Gitolite 配置创建，维护者的常规权限限于向已有仓发布。

### 1.3 三层保证（不变量，逐层独立成立）

1. **MCP 写权限。** 设备绑定到 `cap-<slug>` 写源。团队词表的维护通过单独授权的 Git 路径完成。
2. **Git 写权限。** 维护者组单独声明。Gitolite 的 `keydir/<slug>@<device>.pub` 中 `@<device>` 是可区分、可吊销的钥名后缀，Git 主体为 `slug`。组里应填实际 Gitolite 主体；同一主体的其他有效设备也获得该组权限。若要求只让一把维护钥写入，应为它分配独立 Gitolite 主体并另行验收。
3. **MCP 读权限。** 拟由服务端维护 Cowork 与准许读取的团队 source 的显式映射，再对该 Cowork 的有效设备授权。没有匹配策略时维持私有读面。同一用户加入第二个 Cowork，仍需单独获得那个 Cowork 的授权。

### 1.4 团队源的引入顺序

先在 Gitolite 声明并初始化命名仓，再让同步器生成对应 source。管理员随后为指定 Cowork 登记准许读取的 source。开通与周期对账共享同一策略；撤销策略时删除相应的团队授权。若两个 Cowork 将维护各自的本体，它们需要各自唯一的仓路径和 source ID。下文 `team/ontology` 仅表示一个示例词表。

## 2. 当前缺口

| # | 缺口 | 位置 | 后果 |
|---|---|---|---|
| G1 | 种子 ACL 没有 `team/*` 块，且是静态文件 | `assets/gitolite-seed.conf` | 本体仓不存在；手工补会被重启覆盖（§0①） |
| G2 | 维护者组成员无处安放 | 同上 | 加人 = 改镜像发版 |
| G3 | 发现器只认工作区仓 | `parseGitoliteInfo`、`repoToSourceId` 及失踪仓扫描 | 团队命名仓需要独立映射 |
| G4 | HTTP 开通按组合发放个人权限 | `registerProvisionRoute` | 未来由服务端查 Cowork 策略，客户端请求体不能指定团队授权 |
| G5 | 重开通会重算设备读源并轮换 secret | `runProvisionCore` | 开通和对账需要一致的团队读权计算 |
| G6 | `grantWorkspaceRead` 只补同一 slug 的工作区授权 | `ProvisionRegistry` | 团队策略的增加和撤销需要独立对账 |
| G7 | 工作区抽取显式传 `includeFrontmatter: false` | `gitolite-sync` | 团队 pack 的关系字段须按源选择并实测 |
| G8 | 内置 pack 缺少 `capability-ontology` | `bundled.ts` 与 `bundled-assets.ts` | 团队实体类型和链接规则待接入 |

---

## 3. 逐条改造

### 3.1 ACL：种子文件 + 不被覆盖的扩展点（G1、G2）

种子 conf 加一行：

```
# team/* 命名空间:命名仓,由 conf 声明,compile 时建空仓。
# 具体仓块与维护者组放 local.d/ —— entrypoint 只覆盖 gitolite.conf 本身,
# 不碰 local.d,所以写进去的团队 ACL 能跨重启存活。
include "local.d/*.conf"
```

`conf/local.d/ontology.conf`（活在 gitolite-admin 仓里，不在镜像里）：

```
@team-ontology-maint = aa1234 bb5678

repo team/ontology
    RW  = @team-ontology-maint      # 禁 non-ff,见 §1.2
    R   = @gbrain-ro
```

实现时应在真实容器验收三种情形：无团队配置时入口仍能启动，添加维护者后 Gitolite 编译结果正确，重启或设备开通后受管仓的 ACL 仍可用。

第一阶段由持引导管理员钥的运维维护 `local.d/ontology.conf`，通过 gitolite-admin 的提交记录审计。后续如要改成服务端按角色生成配置，应指定唯一写入者，避免覆盖管理员刚修改的组成员。

### 3.2 发现器：`team/` 命名空间（G3）

`gitolite-sync.ts` 三处：

```ts
// parseGitoliteInfo: 追加一条 team 正则(同样跳过含 '[' 的 wild 模式行)
const teamRe = /\bteam\/([a-z0-9][a-z0-9-]*)\b/g;

// repoToSourceId: team/<n> → team-<n>,沿用 ≤32 字符预算,不合法返回 null
// vanished 扫描: n.startsWith('ws-') → /^(ws|team)-/
```

`registerSource` / `syncSource` / `extractStale` 可复用现有 source ID 接口；工作区读权补授必须继续限定为工作区命名空间。
新增测试钉住：`team/ontology` ↔ `team-ontology` 可逆；wild 模式行不被误匹配；
超预算名返回 `invalid_name` 而不是猜测截断。

### 3.3 团队读面变成服务端策略（G4、G5、G6）

策略以 `cowork_id` 定位，并列出该 Cowork 被准许读取的具体团队 source ID。共享后端上的两个 Cowork 可以拥有不同词表。策略存储和运维接口留待 P2 确定。

- **开通。** 已验证的 `user_id + cowork_id` 确定设备归属。`runProvisionCore` 计算个人能力源、已注册的个人工作区源与显式准许的团队源的并集；授权表中保存具体 ID。运维 CLI 若允许手工指定 source，也需要校验其适用范围。
- **增加或撤销。** 同一策略变化只重算受影响 Cowork 的有效设备。对账维持私有源和其他独立授权；写入前验证策略版本，避免覆盖同时发现的新工作区读权。更新范围时保留设备 secret。
- **失败。** 策略不可验证时拒发新的团队读权。撤销无法立即确认时应报告并重试，紧急停用可吊销设备。记录策略版本、对账结果和受影响的设备数。

### 3.4 本体的 schema pack（G8）

把 `capability-ontology` 加进 `BUNDLED_PACK_NAMES`、`bundled-assets.ts` 的编译资源映射和 `base/capability-ontology.yaml`，
本体仓根 `gbrain.yml` 写 `schema: capability-ontology`（tier-5 解析，服务端零配置，
与 `cowork-workspace` 同路径）。

代价说清楚：**本体的 typing 规则变更 = 一次镜像发版**。备选是"pack 随本体仓下发"
（同步后把仓内 `pack.yaml` 装到 `~/.gbrain/schema-packs/`），能让 pack 演进变成
一次 git push，但它把"谁能改 typing 规则"从发版权限降到了本体仓推送权限，且要
额外设计 manifest 校验失败时的保留策略。**先 bundle**；等本体真的在演进、发版
成为瓶颈时再做，那时需求形状也更清楚。

### 3.5 组合边（G7）

`includeFrontmatter` 按源的 active pack 决定（pack 声明了 `frontmatter_links`
就开）。这条已在本体设计文档 §8.2 接线 #5 里，**不可简单翻成 true**——那会让所有
同步仓开始抽 frontmatter 边。本文只重申一点：没有它，本体仓推上去也只有
by-mention 归属边，团队手写的 `requires`/`part_of` 一条都不落库，本体退化成词表。

---

## 4. 提案实施后的运维示例

当前部署操作请使用[部署手册](../../../deploy/docker/README.md)。以下流程用于验收未来团队功能：

1. 管理员在 gitolite-admin 中声明 `team/ontology`、可写主体与只读服务组。使用经过主机指纹校验的 SSH 连接；若部署公布端口 2222，仓库 URL 可以写成 `ssh://git@brain.example.org:2222/team/ontology`。
2. 维护者推送 `gbrain.yml` 和实体页面，确认团队 source 已被发现，推送与索引提交一致，示例 `requires` 关系已建边。
3. 单独为目标 Cowork 授权，并验证该范围内设备可读。再用同一用户在另一 Cowork 的令牌验证访问被拒。
4. 移除维护者的 Git 主体以撤销写权；撤销 Cowork 的团队源策略以撤销读权。审计分别查内容仓、gitolite-admin 记录和服务端的设备授权结果。

## 5. 验收

| 操作 | 预期结果 |
| --- | --- |
| 容器重启并再次开通设备 | 自定义团队 ACL 保留；原有工作区发布正常 |
| 维护者和普通设备分别向团队仓推送 | 仅维护者主体可快进推送；维护者也无法强推 |
| 分别使用同一主体的两把设备钥及另一个主体的钥匙 | Git 权限与定义的主体粒度一致，逐钥吊销可独立验证 |
| 对指定 Cowork 授予、再撤销团队读权 | 该 Cowork 设备的团队读取随策略生效或撤销；其他 Cowork 始终只见其获授权 source |
| 设备重开通，或后台单纯刷新其读授权 | 前者按设备规则轮换 secret；后者保留 secret |
| 用普通设备令牌向团队 source 写入 | MCP 写入被拒；个人 `cap-<slug>` 和工作区读写边界保持成立 |
| 向团队仓发布带 `requires` 的实体 | pack 类型正确，关系存在；私有工作区的抽取配置保持原有行为 |

## 6. 阶段化

| 阶段 | 内容 | 停在这里也成立 |
|---|---|---|
| **P0** | G8 pack bundled + G7 spike（一条 `requires:` 端到端落库） | 风险出清 |
| **P1** | G1/G2 种子 `include` + `local.d` + G3 发现器 | 本体可推可同步，先在隔离测试范围验证读取 |
| **P2** | G4/G5 策略化 + G6 轮尾收敛 | 引入路径闭环，终端零动作 |
| **P3** | 维护者组由注册表渲染（§3.1 备选） | 人类 admin 钥可离线 |

P1 之前不要动 P2：读面策略化的价值完全依赖"本体仓真的在同步"。
