/**
 * gbrain provision — 新成员/新设备一站式开通(cowork 集成 G4 + M4 设备化)。
 *
 *   gbrain provision <user-slug> --pubkey <file> [--device <id>] [--team-sources a,b] [--json]
 *
 * 一个"成员×设备"= 三个体系里的同名身份(gitolite 用户一钥一设备 /
 * 每设备一个 OAuth client / cap-<user> 与 ws-<user>-* source 命名空间共享于
 * 该用户全部设备)。本命令把几段手工收成一个幂等动作:
 *   ① 公钥 → gitolite-admin 仓 keydir/<slug>@<device>.pub(commit + push;
 *      wild repos ACL 已覆盖,无需改 conf;吊销 = 删 pub 再提交)
 *   ② OAuth client(client_credentials,scopes read,write),client_name=
 *      `<slug>@<device>`:写面钉死 cap-<user>(唯一 MCP 写面);读面 = cap 源
 *      + 本人 ws-<user>-* 源逐源枚举 + 授权团队源。顺手确保 cap-<user>
 *      source 存在(CapabilitySync 的 put_page 需要它)。
 *   ③ stdout 输出终端配置 JSON(host / slug / client 凭据 / 服务器
 *      host key,供 cowork 装机导入,known_hosts 预置无 TOFU 窗口)。
 *
 * 幂等语义(设备维度,spec §1/§2):
 *   - 公钥覆盖写(换钥即重跑,以 keydir 文件内容为准);
 *   - 该设备首次开通(注册表未命中)→ 新建 client,federatedRead 直接生效;
 *   - 该设备重复开通(注册表命中,同 device_id 重跑,如重装/换机同名复用)
 *     → rescope 刷新读面 + **rotate 该 client secret**(client_id 不变,
 *     旧 secret 立即对新的 client_credentials 交换失效 —— 见
 *     oauth-provider.ts#rotateClientSecret)。异 device_id 视为独立设备,
 *     各自独立 client,互不影响。
 *   - 注册表写入永远排在外部副作用(keydir/client)成功之后 —— 副作用本身
 *     幂等,重入安全(spec §2)。
 *
 * 服务器本地 CLI 专用(admin key 绝不进终端);不进 operations.ts、
 * 不暴露 MCP 面。
 *
 * 配置(env):
 *   GBRAIN_GITOLITE_HOST           默认 git@localhost，服务端访问 Gitolite 的 SSH 地址
 *   GBRAIN_GITOLITE_PUBLIC_HOST    返回给终端的 SSH 地址，默认沿用 GBRAIN_GITOLITE_HOST
 *   GBRAIN_GITOLITE_PUBLIC_PORT    返回给终端的 SSH 端口，默认 2222
 *   GBRAIN_GITOLITE_ADMIN_URL      默认 <host>:gitolite-admin
 *   GBRAIN_GITOLITE_ADMIN_DIR      默认 ~/.gbrain/gitolite-admin(工作 clone)
 *   GBRAIN_GITOLITE_ADMIN_SSH_KEY  默认 ~/.ssh/gbrain-admin
 *   GBRAIN_SERVER_HOST_KEY         默认 /etc/ssh/ssh_host_ed25519_key.pub
 *   GBRAIN_PUBLIC_URL              终端配置里的 gbrain HTTP 地址(可选)
 */

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { sqlQueryForEngine } from '../core/sql-query.ts';
import { ProvisionRegistry } from '../core/provision-registry.ts';
import { bindCatalogMember, reconcileCatalog } from './catalog-access.ts';
import { catalogSources } from './catalog-sources.ts';
import { GBrainOAuthProvider } from '../core/oauth-provider.ts';
import type { BrainEngine } from '../core/engine.ts';
import { addSource, SourceOpError } from '../core/sources-ops.ts';

/**
 * 与 cowork 命名预算一致:user slug ≤6、无连字符,保证 ws-<u>-<w> 可逆切分。
 * Exported: M4a `POST /api/provision`(src/commands/provision-endpoint.ts)在
 * 校验 body 前不需要它(slug 来自 registry.resolveSlug,已保证匹配),但两处
 * 共享同一命名预算的说明留在这一处,避免定义漂移。
 */
export const USER_SLUG_RE = /^[a-z0-9]{1,6}$/;
/**
 * 设备 id:小写字母数字+连字符,首字符字母数字,≤32 字符。既进文件名
 * (`keydir/<slug>@<device>.pub`)又进 client_name(`<slug>@<device>`),
 * 排除 `@`/`/`/空白等会破坏这两处约定的字符。
 * Exported: M4a HTTP 端点复用同一模式做 body 校验(400 早退,而不是让
 * runProvisionCore 的内部校验抛成 500)。
 */
export const DEVICE_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
/**
 * 单行 OpenSSH 公钥(类型 + base64,可带注释)。
 * Exported: 同上,M4a HTTP 端点复用。
 */
export const PUBKEY_RE = /^(ssh-(?:ed25519|rsa)|ecdsa-sha2-[a-z0-9-]+) [A-Za-z0-9+/=]+( \S+)?$/;

/**
 * `registerClientManual`'s `scopes` argument for every provisioned device
 * client (CLI + HTTP endpoint). MUST be space-separated — `parseScopeString`
 * (src/core/scope.ts) splits on `' '` only, NOT `,`. Both real production
 * wiring sites (this file's `runProvision` CLI entry, and serve-http.ts's
 * `POST /api/provision` route setup) import this constant instead of each
 * carrying their own literal — a single source of truth so the literal
 * can't silently drift back to a comma-joined string that
 * `assertAllowedScopes` (src/core/scope.ts) would reject as an unknown
 * scope on every real (non-test-stub) client registration.
 *
 * cowork M4 final-review-round-2 finding (found while writing C1's
 * real-fixture regression test in test/device-sweep-integration.test.ts):
 * both production call sites previously passed the literal `'read,write'`
 * (comma), which `assertAllowedScopes` throws on unconditionally —
 * `gbrain provision` CLI and `POST /api/provision` would 500/error on
 * EVERY real client registration. No test caught it because every
 * `ProvisionClientOps.register` stub in provision.test.ts /
 * provision-endpoint.test.ts fakes the client entirely, and no test invokes
 * `runProvision` (the real CLI entry) or spins up `runServeHttp`'s actual
 * inline wiring — see those test files' own top comments on why (real DB +
 * full HTTP server bring-up).
 */
export const PROVISION_CLIENT_SCOPES = 'read write';

/** 公钥内容的稳定指纹(SHA-256 hex),用于注册表 pubkey_fp 审计列。 */
function pubkeyFingerprint(pubkey: string): string {
  return createHash('sha256').update(pubkey).digest('hex');
}

export type ParsedRevokeTarget =
  | { ok: true; slug: string; deviceId: string }
  | { ok: false; error: string };

/**
 * cowork M4(Task 3 code-review Minor fix)—— `gbrain provision revoke
 * <slug>@<device>` 的目标解析,显式复用 `USER_SLUG_RE`/`DEVICE_ID_RE`(与
 * pubkey-provision 路径同一份校验,防定义漂移),而不是"切到第一个 @ 就
 * 收工"。拒绝三类误输入:缺 `@`、多个 `@`(如 `x@y@z`,静默按第一个切会
 * 把 `y@z` 当 device id 传下去,不是用户的本意)、slug/device 任一段不
 * 匹配命名预算(大写/连字符 slug、空 device id 等)。纯函数(不碰
 * DB/git),`runProvisionRevoke` 用它在任何副作用发生前早退。
 */
export function parseRevokeTarget(ref: string | undefined): ParsedRevokeTarget {
  if (!ref) {
    return { ok: false, error: 'missing <user-slug>@<device-id> argument' };
  }
  const parts = ref.split('@');
  if (parts.length !== 2) {
    return {
      ok: false,
      error: `"${ref}" must contain exactly one "@" separating <user-slug> and <device-id> (got ${parts.length - 1})`,
    };
  }
  const [slug, deviceId] = parts;
  if (!USER_SLUG_RE.test(slug)) {
    return { ok: false, error: `invalid user slug "${slug}": must match ${USER_SLUG_RE} (≤6 lowercase alphanumeric chars, no hyphen)` };
  }
  if (!DEVICE_ID_RE.test(deviceId)) {
    return { ok: false, error: `invalid device id "${deviceId}": must match ${DEVICE_ID_RE}` };
  }
  return { ok: true, slug, deviceId };
}

export interface ProvisionClientOps {
  bindMember?(slug: string, clientId: string): Promise<void>;
  register(name: string, sourceId: string, federatedRead: string[]):
    Promise<{ clientId: string; clientSecret: string | null }>;
  /** 幂等重跑时刷新读面(不滚动 secret)。 */
  rescope(clientId: string, federatedRead: string[]): Promise<void>;
  /** 同设备重跑:滚动该 client 的 secret(旧 secret 立即失效),client_id 不变。 */
  rotate(clientId: string): Promise<{ clientSecret: string }>;
}

export interface ProvisionSourceOps {
  /** 枚举本人现存 ws-<slug>-* source id(v1 逐源授权)。 */
  listWsSources(slug: string): Promise<string[]>;
  /** 确保 cap-<slug> source 存在(pathless,幂等)。 */
  ensureCapSource(id: string): Promise<void>;
}

export interface ProvisionRegistryOps {
  /** 只读探测:该 (slug, device) 是否已在注册表命中;命中返回其 client_id。 */
  getDevice(userSlug: string, deviceId: string): Promise<{ clientId: string } | null>;
  /** 外部副作用成功后落库(幂等收尾,spec §2 排序)。 */
  recordDevice(
    userSlug: string,
    deviceId: string,
    info: { clientId: string; pubkeyFp: string; deviceName?: string },
  ): Promise<void>;
}

/** The published SSH address can differ from the server's internal Gitolite route. */
export function publicGitEndpoint(internalHost: string, env: NodeJS.ProcessEnv = process.env) {
  const raw = env.GBRAIN_GITOLITE_PUBLIC_PORT ?? '2222';
  const port = Number(raw);
  if (!/^\d{1,5}$/.test(raw) || port < 1 || port > 65535) {
    throw new Error('GBRAIN_GITOLITE_PUBLIC_PORT must be an integer from 1 to 65535');
  }
  return { hostLabel: env.GBRAIN_GITOLITE_PUBLIC_HOST || internalHost, gitPort: port };
}

export interface ProvisionOpts {
  userSlug: string;
  pubkeyPath: string;
  /** 设备 id,缺省 `cli`(管理员/单机场景的默认设备名)。 */
  deviceId?: string;
  /** 设备展示名(可选,进注册表 device_name 列)。 */
  deviceName?: string;
  /** gitolite-admin 的 clone URL(生产 `<host>:gitolite-admin`;测试本地裸仓路径)。 */
  adminUrl: string;
  /** gitolite-admin 的工作 clone 目录。 */
  workDir: string;
  /** 终端配置里的 git host 标签(如 `git@team-server`)。 */
  hostLabel: string;
  gitPort: number;
  gbrainUrl?: string;
  /** 服务器 host 公钥文件;可读则进终端配置。 */
  hostKeyPath?: string;
  teamSources?: string[];
  gitEnv?: Record<string, string>;
}

export interface ProvisionReport {
  userSlug: string;
  deviceId: string;
  pubkey: 'added' | 'updated' | 'unchanged';
  client: { clientId: string; clientSecret: string | null; created: boolean };
  federatedRead: string[];
  config: {
    host: string;
    git_port: number;
    user_slug: string;
    device_id: string;
    client_id: string;
    client_secret: string | null;
    gbrain_url: string | null;
    /**
     * cowork M4 final-fix-wave C2 — the actual MCP endpoint (gbrain only
     * mounts its MCP surface at `POST <origin>/mcp`, serve-http.ts). Distinct
     * from `gbrain_url`, which stays the bare origin (also the OAuth issuer
     * URL / discovery metadata base — appending `/mcp` there would break
     * discovery). `null` when `gbrainUrl` itself is unset (no public URL
     * configured) — same "leave it to the operator" posture as `gbrain_url`.
     */
    mcp_url: string | null;
    server_host_key: string | null;
  };
}

function git(cwd: string | null, args: string[], extraEnv?: Record<string, string>) {
  const r = spawnSync('git', args, {
    cwd: cwd ?? undefined,
    encoding: 'utf-8',
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
  });
  return {
    code: r.status ?? -1,
    out: (r.stdout ?? '').trim(),
    err: (r.stderr ?? '').trim() || (r.error ? String(r.error) : ''),
  };
}

function must(r: { code: number; err: string }, what: string): void {
  if (r.code !== 0) throw new Error(`${what} failed: ${r.err}`);
}

export async function runProvisionCore(
  opts: ProvisionOpts,
  clientOps: ProvisionClientOps,
  sourceOps: ProvisionSourceOps,
  registryOps: ProvisionRegistryOps,
): Promise<ProvisionReport> {
  const slug = opts.userSlug;
  if (!USER_SLUG_RE.test(slug)) {
    throw new Error(
      `invalid user slug "${slug}": must match ^[a-z0-9]{1,6}$ ` +
      `(≤6 chars, no hyphen — the ws-<user>-<wsid> naming budget)`,
    );
  }
  const deviceId = opts.deviceId ?? 'cli';
  if (!DEVICE_ID_RE.test(deviceId)) {
    throw new Error(
      `invalid device id "${deviceId}": must match ^[a-z0-9][a-z0-9-]{0,31}$`,
    );
  }
  const pubkey = readFileSync(opts.pubkeyPath, 'utf-8').trim();
  if (!PUBKEY_RE.test(pubkey) || pubkey.includes('\n')) {
    throw new Error(`"${opts.pubkeyPath}" is not a single-line OpenSSH public key`);
  }

  // 注册表命中探测(只读,先于任何副作用) —— 决定"新设备"还是"设备重跑"。
  const existingDevice = await registryOps.getDevice(slug, deviceId);

  // ① 公钥 → gitolite-admin keydir(clone/pull → 覆盖写 → commit + push)
  if (!existsSync(join(opts.workDir, '.git'))) {
    mkdirSync(dirname(opts.workDir), { recursive: true });
    must(git(null, ['clone', opts.adminUrl, opts.workDir], opts.gitEnv), 'gitolite-admin clone');
  } else {
    must(git(opts.workDir, ['pull', '--ff-only'], opts.gitEnv), 'gitolite-admin pull');
  }
  const keyRel = join('keydir', `${slug}@${deviceId}.pub`);
  // OpenSSH must resolve a cowork key to exactly one Gitolite principal.
  const keyDir = join(opts.workDir, 'keydir');
  if (existsSync(keyDir)) {
    for (const name of readdirSync(keyDir)) {
      if (!/^[cg]key-[a-f0-9]{32}\.pub$/.test(name)) continue;
      const key = readFileSync(join(keyDir, name), 'utf8').trim().split(/\s+/)[1];
      if (key === pubkey.split(' ')[1]) {
        const scope = name.startsWith('gkey-') ? 'general' : 'cowork';
        throw new Error(scope + ' key cannot be used as a device key');
      }
    }
  }
  const keyAbs = join(opts.workDir, keyRel);
  const before = existsSync(keyAbs) ? readFileSync(keyAbs, 'utf-8').trim() : null;
  let pubkeyOutcome: ProvisionReport['pubkey'];
  if (before === pubkey) {
    pubkeyOutcome = 'unchanged';
  } else {
    pubkeyOutcome = before === null ? 'added' : 'updated';
    mkdirSync(dirname(keyAbs), { recursive: true });
    writeFileSync(keyAbs, pubkey + '\n');
    must(git(opts.workDir, ['add', keyRel], opts.gitEnv), 'git add');
    must(git(opts.workDir, [
      // -c 局部身份:不污染仓配置,容器内无全局 git 身份也能提交
      '-c', 'user.email=gbrain@localhost', '-c', 'user.name=gbrain-provision',
      'commit', '-m', `provision: ${pubkeyOutcome} key for ${slug}@${deviceId}`,
    ], opts.gitEnv), 'git commit');
    must(git(opts.workDir, ['push', 'origin', 'HEAD'], opts.gitEnv), 'git push');
  }

  // ② cap source(per-user,全设备共享)+ OAuth client(per-device)。
  // 读面 = cap 源 + 本人 ws-* 枚举 + 团队源 —— 与设备维度无关,每次重跑都
  // 重新计算,新 workspace 出现后任一设备重跑都能把新源刷进读面。
  const capId = `cap-${slug}`;
  await sourceOps.ensureCapSource(capId);
  const wsSources = (await sourceOps.listWsSources(slug)).sort();
  const federatedRead = [capId, ...wsSources, ...(opts.teamSources ?? [])];

  const clientName = `${slug}@${deviceId}`;
  let client: ProvisionReport['client'];
  if (existingDevice) {
    // 设备重跑(注册表命中):刷新读面 + rotate secret。client_id 不变,
    // 旧 secret 对新的 client_credentials 交换立即失效。
    if (opts.teamSources?.length) await clientOps.bindMember?.(slug, existingDevice.clientId);
    await clientOps.rescope(existingDevice.clientId, federatedRead);
    const { clientSecret } = await clientOps.rotate(existingDevice.clientId);
    client = { clientId: existingDevice.clientId, clientSecret, created: false };
  } else {
    const { clientId, clientSecret } = await clientOps.register(clientName, capId, federatedRead);
    if (opts.teamSources?.length) await clientOps.bindMember?.(slug, clientId);
    client = { clientId, clientSecret, created: true };
  }

  // ③ 副作用全部成功 —— 收尾落注册表(spec §2:注册表写永远排最后)。
  await registryOps.recordDevice(slug, deviceId, {
    clientId: client.clientId,
    pubkeyFp: pubkeyFingerprint(pubkey),
    deviceName: opts.deviceName,
  });

  // ④ 终端配置包
  let hostKey: string | null = null;
  if (opts.hostKeyPath && existsSync(opts.hostKeyPath)) {
    try { hostKey = readFileSync(opts.hostKeyPath, 'utf-8').trim(); } catch { /* 可选项 */ }
  }
  return {
    userSlug: slug,
    deviceId,
    pubkey: pubkeyOutcome,
    client,
    federatedRead,
    config: {
      host: opts.hostLabel,
      git_port: opts.gitPort,
      user_slug: slug,
      device_id: deviceId,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      gbrain_url: opts.gbrainUrl ?? null,
      mcp_url: opts.gbrainUrl ? `${opts.gbrainUrl.replace(/\/+$/, '')}/mcp` : null,
      server_host_key: hostKey,
    },
  };
}

// ── CLI 入口(真实 deps 接线)────────────────────────────────────────────

const PROVISION_USAGE = [
  'Usage:',
  '  gbrain provision <user-slug> --pubkey <file> [--device <id>] [--team-sources a,b] [--json]',
  '  gbrain provision list <user-slug> [--json]',
  '  gbrain provision catalog-reconcile <user-slug> [--revoke]',
  '  gbrain provision revoke <user-slug>@<device-id> [--json]',
  '',
  'revoke != ban. Revoke only clears ONE device\'s credentials (OAuth client +',
  'gitolite key) and marks it retired — the device can silently re-provision',
  'on its next login/doctor run (401 -> auto re-provision). To ban a person,',
  'disable their netcowork account: that is the ONLY front door for bans',
  '(it gates the introspection that gates provisioning itself).',
].join('\n');

export function provisionOperations(engine: BrainEngine, oauthProvider: GBrainOAuthProvider, provisionRegistry: ProvisionRegistry) {
  const clientOps: ProvisionClientOps = {
    bindMember: (slug, client) => bindCatalogMember(sqlQueryForEngine(engine), slug, client),
    register: async (name, sourceId, federatedRead) => {
      const { clientId, clientSecret } = await oauthProvider.registerClientManual(
        name, ['client_credentials'], PROVISION_CLIENT_SCOPES, [], sourceId, federatedRead,
      );
      return { clientId, clientSecret: clientSecret ?? null };
    },
    rescope: async (clientId, federatedRead) => {
      await oauthProvider.rescopeClient(clientId, { federatedRead });
    },
    rotate: async (clientId) => {
      const { clientSecret } = await oauthProvider.rotateClientSecret(clientId);
      return { clientSecret };
    },
  };
  const sourceOps: ProvisionSourceOps = {
    listWsSources: async (slug) => {
      const rows = await engine.executeRaw<{ id: string }>(
        `SELECT id FROM sources WHERE id LIKE $1`, [`ws-${slug}-%`],
      );
      return rows.map(r => r.id);
    },
    ensureCapSource: async (id) => {
      try {
        await addSource(engine, { id });
      } catch (e) {
        if (e instanceof SourceOpError && e.code === 'source_id_taken') return;
        throw e;
      }
    },
  };
  const registryOps: ProvisionRegistryOps = {
    getDevice: async (slug, deviceId) => {
      const device = await provisionRegistry.getActiveDeviceBySlug(slug, deviceId);
      return device ? { clientId: device.clientId } : null;
    },
    recordDevice: async (slug, deviceId, info) => {
      await provisionRegistry.upsertDeviceBySlug(slug, deviceId, info);
    },
  };

  return { clientOps, sourceOps, registryOps };
}

export async function runProvision(engine: BrainEngine, args: string[]): Promise<void> {
  if (args[0] === 'catalog-reconcile') {
    if (!/^[a-z0-9]{1,6}$/.test(args[1] ?? '') || args.length > 3 || (args[2] && args[2] !== '--revoke')) {
      throw new Error('Usage: gbrain provision catalog-reconcile <user-slug> [--revoke]');
    }
    const count = await engine.transaction(tx =>
      reconcileCatalog(sqlQueryForEngine(tx), catalogSources(), args[1], args[2] === '--revoke'));
    console.log('Catalog devices reconciled: ' + count);
    return;
  }
  if (args[0] === 'list') {
    await runProvisionList(engine, args.slice(1));
    return;
  }
  if (args[0] === 'revoke') {
    await runProvisionRevoke(engine, args.slice(1));
    return;
  }

  const usage = PROVISION_USAGE;
  const positional = args.find(a => !a.startsWith('--'));
  const pubkeyIdx = args.indexOf('--pubkey');
  const teamIdx = args.indexOf('--team-sources');
  const deviceIdx = args.indexOf('--device');
  const json = args.includes('--json');
  if (!positional || pubkeyIdx < 0 || !args[pubkeyIdx + 1]) {
    console.error(usage);
    process.exitCode = 1;
    return;
  }

  const host = process.env.GBRAIN_GITOLITE_HOST || 'git@localhost';
  const adminKey = process.env.GBRAIN_GITOLITE_ADMIN_SSH_KEY
    || join(homedir(), '.ssh', 'gbrain-admin');
  const opts: ProvisionOpts = {
    userSlug: positional,
    pubkeyPath: args[pubkeyIdx + 1],
    // CLI 缺省设备 id `cli`(管理员/单机场景);runProvisionCore 也会在
    // opts.deviceId 缺省时自行落到同一默认值,这里显式传递只是为了让
    // usage/JSON 报告更直观。
    deviceId: deviceIdx >= 0 && args[deviceIdx + 1] ? args[deviceIdx + 1] : 'cli',
    adminUrl: process.env.GBRAIN_GITOLITE_ADMIN_URL || `${host}:gitolite-admin`,
    workDir: process.env.GBRAIN_GITOLITE_ADMIN_DIR
      || join(homedir(), '.gbrain', 'gitolite-admin'),
    ...publicGitEndpoint(host),
    gbrainUrl: process.env.GBRAIN_PUBLIC_URL || undefined,
    hostKeyPath: process.env.GBRAIN_SERVER_HOST_KEY || '/etc/ssh/ssh_host_ed25519_key.pub',
    teamSources: teamIdx >= 0 && args[teamIdx + 1]
      ? args[teamIdx + 1].split(',').map(s => s.trim()).filter(Boolean)
      : undefined,
    gitEnv: { GIT_SSH_COMMAND: `ssh -i "${adminKey}" -o BatchMode=yes` },
  };

  const sql = sqlQueryForEngine(engine);
  const provider = new GBrainOAuthProvider({ sql, transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  const registry = new ProvisionRegistry({ sql });
  // CLI subjects occupy a separate namespace from Netlive's verified identities.
  await sql`
    INSERT INTO provision_users (netcowork_user_id, slug, username)
    VALUES (${`cli:${opts.userSlug}`}, ${opts.userSlug}, ${opts.userSlug})
    ON CONFLICT (netcowork_user_id) DO NOTHING
  `;

  const { clientOps, sourceOps, registryOps } = provisionOperations(engine, provider, registry);
  const report = await runProvisionCore(opts, clientOps, sourceOps, registryOps);

  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`provision ${report.userSlug}@${report.deviceId}: pubkey ${report.pubkey}, client ${report.client.created ? 'created' : 'rescoped + secret rotated'}\n`);
    console.log(`  federated reads: ${report.federatedRead.join(', ')}`);
    console.log('\nTerminal config (hand this to the user):\n');
    console.log(JSON.stringify(report.config, null, 2));
    if (report.client.clientSecret) {
      console.log('\nSave the client secret — it will not be shown again.');
    }
    if (!report.config.server_host_key) {
      console.log('\nWARNING: server host key not found — set GBRAIN_SERVER_HOST_KEY so terminals can pre-pin known_hosts.');
    }
  }
}

// ── `gbrain provision list <slug>` (cowork M4 Task 3) ───────────────────────

async function runProvisionList(engine: BrainEngine, args: string[]): Promise<void> {
  const usage = 'Usage: gbrain provision list <user-slug> [--json]';
  const slug = args.find(a => !a.startsWith('--'));
  const json = args.includes('--json');
  if (!slug) {
    console.error(usage);
    process.exitCode = 1;
    return;
  }

  const sql = sqlQueryForEngine(engine);
  const registry = new ProvisionRegistry({ sql });
  const devices = await registry.listDevices(slug);

  // 最近活跃口径与 sweep 一致(spec §2):该 client 最近 token 签发,
  // 无 token 记录则退回 last_provisioned_at。
  const rows = await Promise.all(devices.map(async (d) => {
    const issued = await sql`SELECT MAX(created_at) AS m FROM oauth_tokens WHERE client_id = ${d.clientId}`;
    const lastIssued = issued[0]?.m ? new Date(issued[0].m as string) : null;
    const lastActive = lastIssued ?? d.lastProvisionedAt;
    return {
      device_id: d.deviceId,
      client_id: d.clientId,
      device_name: d.deviceName,
      last_active: lastActive.toISOString(),
      retired: d.retiredAt !== null,
      retired_at: d.retiredAt ? d.retiredAt.toISOString() : null,
    };
  }));

  if (json) {
    console.log(JSON.stringify({ slug, devices: rows }, null, 2));
    return;
  }
  if (rows.length === 0) {
    console.log(`No devices provisioned for "${slug}".`);
    return;
  }
  console.log(`Devices for "${slug}":\n`);
  console.log('Device               Client                              Last active           Status');
  console.log('─'.repeat(100));
  for (const r of rows) {
    const status = r.retired ? `RETIRED (${(r.retired_at ?? '').slice(0, 19)})` : 'active';
    console.log(`${r.device_id.padEnd(20)} ${r.client_id.padEnd(35)} ${r.last_active.slice(0, 19).padEnd(20)}  ${status}`);
  }
  console.log('\nrevoke != ban — see `gbrain provision revoke --help` / M4 provisioning docs.');
  console.log('To ban a person, disable their netcowork account (the only front door for bans).');
}

// ── `gbrain provision revoke <slug>@<device>` (cowork M4 Task 3) ───────────

async function runProvisionRevoke(engine: BrainEngine, args: string[]): Promise<void> {
  const usage = [
    'Usage: gbrain provision revoke <user-slug>@<device-id> [--json]',
    '',
    'revoke != ban. This clears ONE device\'s OAuth client + gitolite key and',
    'marks it retired in the registry — the device can silently re-provision',
    'on its next login/doctor run (401 -> auto re-provision). This is NOT',
    'account suspension. To ban a person, disable their netcowork account',
    '(the only front door for bans — it gates the introspection that gates',
    'provisioning itself).',
  ].join('\n');

  const ref = args.find(a => !a.startsWith('--'));
  const json = args.includes('--json');
  const parsed = parseRevokeTarget(ref);
  if (!parsed.ok) {
    console.error(`${usage}\n\n${parsed.error}`);
    process.exitCode = 1;
    return;
  }
  const { slug, deviceId } = parsed;

  const host = process.env.GBRAIN_GITOLITE_HOST || 'git@localhost';
  const adminKey = process.env.GBRAIN_GITOLITE_ADMIN_SSH_KEY || join(homedir(), '.ssh', 'gbrain-admin');
  const adminUrl = process.env.GBRAIN_GITOLITE_ADMIN_URL || `${host}:gitolite-admin`;
  const workDir = process.env.GBRAIN_GITOLITE_ADMIN_DIR || join(homedir(), '.gbrain', 'gitolite-admin');
  const gitEnv = { GIT_SSH_COMMAND: `ssh -i "${adminKey}" -o BatchMode=yes` };

  try {
    const sql = sqlQueryForEngine(engine);
    const { ensureAdminRepoReady, buildRealDeviceCleanupDeps, revokeDeviceCore } = await import('./device-sweep.ts');
    const registry = new ProvisionRegistry({ sql });
    ensureAdminRepoReady(adminUrl, workDir, gitEnv);
    const cleanupDeps = buildRealDeviceCleanupDeps({ sql, workDir, gitEnv });

    const result = await revokeDeviceCore(
      { slug, deviceId },
      { getDevice: (s, d) => registry.getDeviceBySlug(s, d) },
      cleanupDeps,
    );

    if (json) {
      console.log(JSON.stringify({ slug, device_id: deviceId, client_id: result.clientId, revoked: true }, null, 2));
    } else {
      console.log(`Revoked ${slug}@${deviceId} (client ${result.clientId}): client+tokens deleted, keydir pub removed, registry marked retired.`);
      console.log('\nrevoke != ban — this device can silently re-provision on its next login/doctor run.');
      console.log('To ban a person, disable their netcowork account (the only front door for bans).');
    }
  } catch (e: any) {
    console.error('Error:', e.message);
    process.exitCode = 1;
  }
}
