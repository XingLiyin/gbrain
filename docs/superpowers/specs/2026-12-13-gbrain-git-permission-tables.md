# GBrain Git 权限持久化表设计

> 仅用于后续实时鉴权阶段。当前[开通与 Clone](../../../deploy/docker/cowork-ssh.md)使用 Gitolite 管理仓，不新增表或迁移。

首次上线评审稿 · PostgreSQL · [关联设计与实施计划](./2026-12-13-gitolite-substrate-authorization.md)

**保留两张现有表，只新增 `git_ssh_keys`。** 一把业务公钥对应一行，个人钥和领域钥共用同一指纹主键。吊销或换钥时保留原行，共享仓路径直接使用 Substrate 领域 ID。首次上线从空库创建。

## 1. 三张表的职责

| 表 | 处理方式 | 一行代表什么 | 主键 |
|---|---|---|---|
| `provision_users` | 复用 | 一个人在一个 Cowork 中的个人仓身份 | `netcowork_user_id` |
| `provision_devices` | 调整 | 一台个人设备、可信来源和 OAuth 客户端 | `(user_id, device_id)` |
| `git_ssh_keys` | 新增 | 一把业务公钥的持有人、用途、绑定和状态 | `fingerprint` |

```mermaid
flowchart LR
    F[SSH 实际认证指纹] --> K[git_ssh_keys]
    K -->|个人钥的组合外键| D[provision_devices]
    D -->|user_id| U[provision_users]
    U -->|subject 和 coworkId| S[Substrate 实时查权]
    K -->|领域钥的 subject| S
    T["cowork/领域 ID"] -->|coworkId| S
```

实际公钥保存在 Gitolite 管理仓的 `keydir`。每个领域仓的静态候选组记录已开通的密钥主体，允许一把领域钥开通多个仓。Substrate 按请求判断当前业务资格。GBrain 不持久化管理员角色、授权结果、用户登录令牌或私钥。

以下字段除标注“可空”外均非空。时间统一为 `timestamptz`。现有个人表定义见 [src/schema.sql](../../../src/schema.sql)，下文描述首版目标结构。

## 2. provision_users · 个人仓身份

| 字段 | 类型与约束 | 含义 |
|---|---|---|
| `netcowork_user_id` | `text`，主键 | GBrain 内部关联 ID，供设备表引用 |
| `business_user_id` | `text`，可空 | Substrate 永久用户 ID，业务 SSH 必填 |
| `cowork_id` | `text`，可空 | 业务 SSH 所属领域，必须与永久用户 ID 同时存在 |
| `slug` | `text`，唯一 | Gitolite 个人主体及 `ws/<slug>/<wsid>` 路径段，登记后固定 |
| `username` | `text` | 展示或检索名称，不能用于授权 |
| `created_at` | `timestamptz`，默认当前时间 | 身份登记时间 |

唯一约束 `UNIQUE (business_user_id, cowork_id)`。同一人跨 Cowork 使用不同 slug。现有 CLI 可使用无业务绑定的记录。两项同时为空时，禁止访问受管业务仓。向 Substrate 发送 `business_user_id`，禁止将内部主键、工号或别名作为查权主体。

## 3. provision_devices · 个人设备

| 字段 | 类型与约束 | 含义 |
|---|---|---|
| `user_id` | `text`，外键 | 引用 `provision_users.netcowork_user_id` |
| `device_id` | `text` | 同一身份下的设备标识 |
| `client_id` | `text` | OAuth 客户端 ID，不保存 secret |
| `device_name` | `text`，可空 | 展示名称 |
| `channel` | `text` | `desktop`、`cloud` 或 `cli`，由可信入口确认。无业务资格的 CLI 不得访问受管仓 |
| `last_provisioned_at` | `timestamptz`，默认当前时间 | 最近开通时间 |
| `last_active_at` | `timestamptz`，可空 | OAuth 活动信号，供非活跃设备回收使用 |
| `retired_at` | `timestamptz`，可空 | 非空即停用设备，禁止其所有个人钥访问 |

主键为 `(user_id, device_id)`，保留现有客户端和活动设备索引。首版不在设备表保存 `pubkey_fp`、密钥状态或有效期。普通设备回收保留设备行和密钥记录，重新开通须重新验证身份及密钥。人工吊销不能靠清空 `retired_at` 恢复。

## 4. git_ssh_keys · 全部业务 SSH 密钥

| 字段 | 类型与约束 | 含义 |
|---|---|---|
| `fingerprint` | `text`，主键 | SSH 公钥二进制内容的 SHA256 指纹，格式为 `SHA256:<无填充 Base64>`，忽略公钥注释 |
| `subject` | `text` | Substrate 永久用户 ID。个人钥须与关联用户的 `business_user_id` 相同 |
| `key_type` | `text` | `personal` 或 `cowork`，登记后不可切换 |
| `git_user` | `text` | 个人钥使用所属 slug，领域钥使用每把钥独立的专用主体 `ckey-<随机 UUID>` |
| `user_id` | `text`，可空 | 个人设备所属的 GBrain 内部 ID，领域钥必须为空 |
| `device_id` | `text`，可空 | 个人设备 ID，领域钥必须为空 |
| `status` | `text`，默认 `pending` | `pending` 待激活、`active` 可用、`revoked` 已吊销、`rotated` 已换出 |
| `created_at` | `timestamptz`，默认当前时间 | 登记时间 |
| `expires_at` | `timestamptz`，可空 | 到期后拒绝，空值表示无固定到期时间 |
| `revoked_at` | `timestamptz`，可空 | 吊销或换出时间，终态必填 |

### 4.1 建表草案

以下 SQL 用于空库建表评审，依赖前两张表的主键。业务写入只向受控登记流程开放。鉴权程序只读。

```sql
CREATE TABLE IF NOT EXISTS git_ssh_keys (
    fingerprint text PRIMARY KEY CHECK (fingerprint ~ '^SHA256:[A-Za-z0-9+/]{43}$'),
    subject text NOT NULL CHECK (btrim(subject) <> ''),
    key_type text NOT NULL CHECK (key_type IN ('personal', 'cowork')),
    git_user text NOT NULL CHECK (btrim(git_user) <> ''),
    user_id text,
    device_id text,
    status text NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'active', 'revoked', 'rotated')),
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz,
    revoked_at timestamptz,
    FOREIGN KEY (user_id, device_id)
        REFERENCES provision_devices(user_id, device_id) ON DELETE RESTRICT,
    CHECK ((key_type = 'personal' AND user_id IS NOT NULL AND device_id IS NOT NULL)
        OR (key_type = 'cowork' AND user_id IS NULL AND device_id IS NULL)),
    CHECK ((status IN ('revoked', 'rotated')) = (revoked_at IS NOT NULL)),
    CHECK (expires_at IS NULL OR expires_at > created_at)
);

CREATE UNIQUE INDEX IF NOT EXISTS git_ssh_keys_personal_current
    ON git_ssh_keys (user_id, device_id)
    WHERE key_type = 'personal' AND status IN ('pending', 'active');
CREATE UNIQUE INDEX IF NOT EXISTS git_ssh_keys_cowork_principal
    ON git_ssh_keys (git_user) WHERE key_type = 'cowork';
CREATE INDEX IF NOT EXISTS git_ssh_keys_subject ON git_ssh_keys (subject);
```

### 4.2 写入约束

- 指纹主键覆盖两类密钥及所有终态，禁止原地换指纹、改持有人、改绑定或通过删除重建复活密钥。数据库业务角色禁止直接删除或任意更新，受控写入口只允许下述状态变化。服务专用钥另行按受控指纹清单匹配，禁止登记成业务密钥。
- 同一设备最多有一把待激活或生效的钥。同一 slug 可以有多台设备，因此仅对领域钥的 `git_user` 建唯一索引。领域专用主体使用保留前缀，不能与个人 slug 或服务主体重叠。
- 组合外键限制删除设备，保留终态行。跨表相等条件由登记事务和只读鉴权查询共同检查，不能只依赖外键。个人钥登记时锁定设备，先取得或预留 OAuth 客户端 ID 再插入设备和密钥行。
- 开通先写 `pending`，管理仓提交和公钥验证成功后按指纹及预期状态更新为 `active`。失败时仍不可访问。同一请求只允许对同一主体、绑定和密钥幂等重试。
- 吊销时将 `pending` 或 `active` 置为 `revoked` 并记录时间，提交后才清理公钥。换钥在同一事务中先把原钥置为 `rotated` 并记录时间，再插入新指纹的 `pending` 行。两种终态都禁止恢复，外部清理失败也不放行。按设备或领域钥串行处理管理仓操作，清理前核对文件实际指纹，避免误删新钥。

## 5. 两条实时鉴权路径

**共同条件。** 使用本次 SSH 认证指纹精确查一行，要求 `status = 'active'`、尚未过期，且 `git_user` 等于 Gitolite 认证主体。缺失、密钥用途不符、平台无响应或拒绝均终止。调用平台后复查密钥状态、有效期和绑定。

| 访问目标 | GBrain 与 Gitolite 本地检查 | 提交给 Substrate 的目标 | 平台必须确认 |
|---|---|---|---|
| `ws/<slug>/<wsid>` | 仅个人钥。按组合外键找到在用设备，再按内部 ID 查用户。核对主体、slug、渠道与路径，禁止跨领域访问 | `subject + coworkId` | 用户和领域有效，桌面具有成员资格，云端满足云端准入 |
| `cowork/<cowork_id>` | 仅领域钥。仓库须由运维显式声明，主体已在本仓候选组。路径中的领域 ID 必须精确匹配 | `subject + coworkId` | 账号与目标领域均有效，且该用户在该领域的配置角色明确为 `ADMIN` |

例如，领域 `network` 下的两个子团队共用 `cowork/network`。开通、仓库路径和鉴权均不使用子团队 `team_id`。领域 `VIEWER`、子团队管理员、普通成员和平台管理员均不能仅凭这些身份访问共享仓。领域角色从 `ADMIN` 降为 `VIEWER` 后，下次访问即拒绝，无需改表。当前平台的 `domainAdmin` 布尔值无法区分上述两类领域角色，须在[原接口的受限查询中返回精确领域角色](./2026-12-13-gitolite-substrate-authorization.md)。

## 6. 实施与验收

- [开通核心](../../../src/commands/provision.ts)、[HTTP 入口](../../../src/commands/provision-endpoint.ts)、[目录校验](../../../src/commands/serve-http-provision.ts) 和 [注册表](../../../src/core/provision-registry.ts) 共用规范指纹函数。读取当前公钥信息时通过设备组合键联查有效个人钥，并核对渠道、永久身份和 slug，不再读取设备表的摘要列。目录校验保持只读，不能触发重新开通或轮换 OAuth secret。
- [设备清理](../../../src/commands/device-sweep.ts) 分开处理普通回收和永久吊销。确认失效设备不会因缓存或重启获得访问，换出的指纹无法登记为领域钥。
- 空库验证组合外键、用途互斥、同设备并发登记、同 slug 不同设备、同人多把领域钥、重复指纹和终态限制。集成验证伪造主体、跨领域访问、无权领域、过期、角色撤销、推送中撤权及平台故障。
