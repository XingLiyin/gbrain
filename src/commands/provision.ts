/**
 * gbrain provision — 新成员一站式开通(cowork 集成 G4)。
 *
 *   gbrain provision <user-slug> --pubkey <file> [--team-sources a,b] [--json]
 *
 * 一个成员 = 三个体系里的同名身份(gitolite 用户 / OAuth client /
 * cap-<user> 与 ws-<user>-* source 命名空间)。本命令把三段手工收成一个
 * 幂等动作:
 *   ① 公钥 → gitolite-admin 仓 keydir/<user>.pub(commit + push;
 *      wild repos ACL 已覆盖,无需改 conf;吊销 = 删 pub 再提交)
 *   ② OAuth client(client_credentials,scopes read,write):写面钉死
 *      cap-<user>(唯一 MCP 写面);读面 = cap 源 + 本人 ws-<user>-* 源
 *      逐源枚举 + 授权团队源。顺手确保 cap-<user> source 存在
 *      (CapabilitySync 的 put_page 需要它)。
 *   ③ stdout 输出终端配置 JSON(host / slug / client 凭据 / 服务器
 *      host key,供 cowork 装机导入,known_hosts 预置无 TOFU 窗口)。
 *
 * 幂等语义:公钥覆盖写(换钥即重跑);client 已存在 → 不重建、不滚动
 * secret,只 rescope 刷新读面 —— 新 workspace 出现后重跑本命令即可把
 * 新源刷进读面(v1 逐源枚举;`ws-<user>-*` 前缀语义是 M5 后置项)。
 *
 * 服务器本地 CLI 专用(admin key 绝不进终端);不进 operations.ts、
 * 不暴露 MCP 面。
 *
 * 配置(env):
 *   GBRAIN_GITOLITE_HOST           默认 git@localhost(终端配置里的 host)
 *   GBRAIN_GITOLITE_ADMIN_URL      默认 <host>:gitolite-admin
 *   GBRAIN_GITOLITE_ADMIN_DIR      默认 ~/.gbrain/gitolite-admin(工作 clone)
 *   GBRAIN_GITOLITE_ADMIN_SSH_KEY  默认 ~/.ssh/gbrain-admin
 *   GBRAIN_SERVER_HOST_KEY         默认 /etc/ssh/ssh_host_ed25519_key.pub
 *   GBRAIN_PUBLIC_URL              终端配置里的 gbrain HTTP 地址(可选)
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import { addSource, SourceOpError } from '../core/sources-ops.ts';

/** 与 cowork 命名预算一致:user slug ≤6、无连字符,保证 ws-<u>-<w> 可逆切分。 */
const USER_SLUG_RE = /^[a-z0-9]{1,6}$/;
/** 单行 OpenSSH 公钥(类型 + base64,可带注释)。 */
const PUBKEY_RE = /^(ssh-(?:ed25519|rsa)|ecdsa-sha2-[a-z0-9-]+) [A-Za-z0-9+/=]+( \S+)?$/;

export interface ProvisionClientOps {
  /** client_name 查重;存在返回 client_id。 */
  findClientByName(name: string): Promise<string | null>;
  register(name: string, sourceId: string, federatedRead: string[]):
    Promise<{ clientId: string; clientSecret: string | null }>;
  /** 幂等重跑时刷新读面(不滚动 secret)。 */
  rescope(clientId: string, federatedRead: string[]): Promise<void>;
}

export interface ProvisionSourceOps {
  /** 枚举本人现存 ws-<slug>-* source id(v1 逐源授权)。 */
  listWsSources(slug: string): Promise<string[]>;
  /** 确保 cap-<slug> source 存在(pathless,幂等)。 */
  ensureCapSource(id: string): Promise<void>;
}

export interface ProvisionOpts {
  userSlug: string;
  pubkeyPath: string;
  /** gitolite-admin 的 clone URL(生产 `<host>:gitolite-admin`;测试本地裸仓路径)。 */
  adminUrl: string;
  /** gitolite-admin 的工作 clone 目录。 */
  workDir: string;
  /** 终端配置里的 git host 标签(如 `git@team-server`)。 */
  hostLabel: string;
  gbrainUrl?: string;
  /** 服务器 host 公钥文件;可读则进终端配置。 */
  hostKeyPath?: string;
  teamSources?: string[];
  gitEnv?: Record<string, string>;
}

export interface ProvisionReport {
  userSlug: string;
  pubkey: 'added' | 'updated' | 'unchanged';
  client: { clientId: string; clientSecret: string | null; created: boolean };
  federatedRead: string[];
  config: {
    host: string;
    user_slug: string;
    client_id: string;
    client_secret: string | null;
    gbrain_url: string | null;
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
): Promise<ProvisionReport> {
  const slug = opts.userSlug;
  if (!USER_SLUG_RE.test(slug)) {
    throw new Error(
      `invalid user slug "${slug}": must match ^[a-z0-9]{1,6}$ ` +
      `(≤6 chars, no hyphen — the ws-<user>-<wsid> naming budget)`,
    );
  }
  const pubkey = readFileSync(opts.pubkeyPath, 'utf-8').trim();
  if (!PUBKEY_RE.test(pubkey) || pubkey.includes('\n')) {
    throw new Error(`"${opts.pubkeyPath}" is not a single-line OpenSSH public key`);
  }

  // ① 公钥 → gitolite-admin keydir(clone/pull → 覆盖写 → commit + push)
  if (!existsSync(join(opts.workDir, '.git'))) {
    mkdirSync(dirname(opts.workDir), { recursive: true });
    must(git(null, ['clone', opts.adminUrl, opts.workDir], opts.gitEnv), 'gitolite-admin clone');
  } else {
    must(git(opts.workDir, ['pull', '--ff-only'], opts.gitEnv), 'gitolite-admin pull');
  }
  const keyRel = join('keydir', `${slug}.pub`);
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
      'commit', '-m', `provision: ${pubkeyOutcome} key for ${slug}`,
    ], opts.gitEnv), 'git commit');
    must(git(opts.workDir, ['push', 'origin', 'HEAD'], opts.gitEnv), 'git push');
  }

  // ② cap source + OAuth client(读面 = cap + 本人 ws-* 枚举 + 团队源)
  const capId = `cap-${slug}`;
  await sourceOps.ensureCapSource(capId);
  const wsSources = (await sourceOps.listWsSources(slug)).sort();
  const federatedRead = [capId, ...wsSources, ...(opts.teamSources ?? [])];

  const clientName = `cowork-${slug}`;
  const existingId = await clientOps.findClientByName(clientName);
  let client: ProvisionReport['client'];
  if (existingId) {
    await clientOps.rescope(existingId, federatedRead);
    client = { clientId: existingId, clientSecret: null, created: false };
  } else {
    const { clientId, clientSecret } = await clientOps.register(clientName, capId, federatedRead);
    client = { clientId, clientSecret, created: true };
  }

  // ③ 终端配置包
  let hostKey: string | null = null;
  if (opts.hostKeyPath && existsSync(opts.hostKeyPath)) {
    try { hostKey = readFileSync(opts.hostKeyPath, 'utf-8').trim(); } catch { /* 可选项 */ }
  }
  return {
    userSlug: slug,
    pubkey: pubkeyOutcome,
    client,
    federatedRead,
    config: {
      host: opts.hostLabel,
      user_slug: slug,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      gbrain_url: opts.gbrainUrl ?? null,
      server_host_key: hostKey,
    },
  };
}

// ── CLI 入口(真实 deps 接线)────────────────────────────────────────────

export async function runProvision(engine: BrainEngine, args: string[]): Promise<void> {
  const usage = 'Usage: gbrain provision <user-slug> --pubkey <file> [--team-sources a,b] [--json]';
  const positional = args.find(a => !a.startsWith('--'));
  const pubkeyIdx = args.indexOf('--pubkey');
  const teamIdx = args.indexOf('--team-sources');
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
    adminUrl: process.env.GBRAIN_GITOLITE_ADMIN_URL || `${host}:gitolite-admin`,
    workDir: process.env.GBRAIN_GITOLITE_ADMIN_DIR
      || join(homedir(), '.gbrain', 'gitolite-admin'),
    hostLabel: host,
    gbrainUrl: process.env.GBRAIN_PUBLIC_URL || undefined,
    hostKeyPath: process.env.GBRAIN_SERVER_HOST_KEY || '/etc/ssh/ssh_host_ed25519_key.pub',
    teamSources: teamIdx >= 0 && args[teamIdx + 1]
      ? args[teamIdx + 1].split(',').map(s => s.trim()).filter(Boolean)
      : undefined,
    gitEnv: { GIT_SSH_COMMAND: `ssh -i "${adminKey}" -o BatchMode=yes` },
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

  const { withConfiguredSql } = await import('./auth.ts');
  await withConfiguredSql(async (sql: any) => {
    const { GBrainOAuthProvider } = await import('../core/oauth-provider.ts');
    const provider = new GBrainOAuthProvider({ sql });
    const clientOps: ProvisionClientOps = {
      findClientByName: async (name) => {
        const rows = await sql`
          SELECT client_id FROM oauth_clients WHERE client_name = ${name} LIMIT 1`;
        return rows.length > 0 ? (rows[0].client_id as string) : null;
      },
      register: async (name, sourceId, federatedRead) => {
        const { clientId, clientSecret } = await provider.registerClientManual(
          name, ['client_credentials'], 'read,write', [], sourceId, federatedRead,
        );
        return { clientId, clientSecret: clientSecret ?? null };
      },
      rescope: async (clientId, federatedRead) => {
        await provider.rescopeClient(clientId, { federatedRead });
      },
    };

    const report = await runProvisionCore(opts, clientOps, sourceOps);

    if (json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`provision ${report.userSlug}: pubkey ${report.pubkey}, client ${report.client.created ? 'created' : 'rescoped (secret unchanged)'}\n`);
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
  });
}
