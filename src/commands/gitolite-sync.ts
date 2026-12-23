/**
 * gbrain gitolite-sync — gitolite 仓发现与幂等收敛(cowork 集成 G3)。
 *
 * 服务端 provisioning 的命令化形态(deploy/docker/assets/pull-sync.sh 的
 * 正式版):经 `ssh git@<host> info` 走 gitolite ACL 正门发现本服务账号
 * 可读的 `ws/<user>/<wsid>` 仓,逐仓收敛 checkout / source 注册 / 增量
 * sync。挂 cron 即完成新用户/新 workspace 的零人工接入。
 *
 *   gbrain gitolite-sync [--json] [--dry-run]
 *
 * 行为要点:
 *   - 幂等:重复跑无副作用;HEAD 无变化不触发 sync。
 *   - fail-open:单仓失败只入报告,不阻塞其余仓;退出码 1 表示部分失败。
 *   - 消失仓(gitolite 侧不再可见)只报告不删除 —— source 与数据的删除
 *     留给运维显式执行。
 *   - 单飞:checkouts 目录下 mkdir 锁,防 cron 重叠;陈旧锁(>30min)自弃。
 *   - 纯本地可信通道(checkout + `sources add --path` + sync),不进
 *     operations.ts、不暴露 MCP 面。
 *
 * 配置(env,运维逃生口形态,与 spec §5.3 对齐):
 *   GBRAIN_GITOLITE_HOST       默认 git@localhost
 *   GBRAIN_GITOLITE_CHECKOUTS  默认 /srv/gbrain-checkouts
 *   GBRAIN_GITOLITE_SSH_KEY    默认 ~/.ssh/gbrain-svc
 */

import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, rmdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ProvisionRegistry } from '../core/provision-registry.ts';
import { catalogRepoSource, configuredGeneralSource, registerCatalogSource } from './catalog-sources.ts';
import { sqlQueryForEngine, type SqlQuery } from '../core/sql-query.ts';
import type { BrainEngine } from '../core/engine.ts';
import { cliOptsToProgressOptions, getCliOptions } from '../core/cli-options.ts';
import { createProgress } from '../core/progress.ts';
import { resolveGbrainYmlSchemaPack } from '../core/storage-config.ts';
import { addSource, SourceOpError } from '../core/sources-ops.ts';
import type { DeviceSweepReport, SkippedDevice, SweptDevice } from './device-sweep.ts';

// ── 纯解析(测试直接钉)─────────────────────────────────────────────────

/**
 * 从 `ssh <host> info` 输出提取工作区及按固定命名发现的可读能力仓。
 * 去重排序;wild repos 的模式行(`ws/CREATOR/[a-z0-9-]+`)因 CREATOR
 * 大写且含 `[`,天然不匹配小写字符集,直接被跳过。
 */
export function parseGitoliteInfo(raw: string, general?: string, netliveCatalogs = false): string[] {
  const found = new Set<string>();
  for (const line of raw.split('\n')) {
    if (line.includes('[')) continue; // wild repos 模式行
    const grant = /^\s*R(?:\s+[WC])*\s+(\S+)\s*$/.exec(line);
    if (grant && (grant[1] === "general" || netliveCatalogs) && catalogRepoSource(grant[1], general)) found.add(grant[1]);
    const re = /\bws\/([a-z0-9]+)\/([a-z0-9][a-z0-9-]*)\b/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) found.add(`ws/${m[1]}/${m[2]}`);
  }
  return [...found].sort();
}

/**
 * gitolite 路径 → source id 的确定性互换:`ws/<u>/<w>` ↔ `ws-<u>-<w>`。
 * user slug 无连字符(cowork 命名预算裁决),切分可逆。超 32 字符预算
 * 或形状不合法 → null(调用方记 invalid_name,不猜测截断)。
 */
export function repoToSourceId(repo: string): string | null {
  const m = /^ws\/([a-z0-9]+)\/([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)$/.exec(repo);
  if (!m) return null;
  const id = `ws-${m[1]}-${m[2]}`;
  return id.length <= 32 ? id : null;
}

// ── 收敛核心(deps 注入,测试用本地裸仓)─────────────────────────────────

export interface GitoliteSyncDeps {
  /** 返回 `ssh <host> info` 的原始输出。 */
  discover(): Promise<string>;
  /** 仓路径 → git clone 可用的 URL(生产 `<host>:<repo>`;测试用本地路径)。 */
  cloneUrl(repo: string): string;
  /** git 子进程附加环境(生产设 GIT_SSH_COMMAND;测试留空)。 */
  gitEnv?: Record<string, string>;
  /** source 注册(幂等):已存在返回 'exists'。 */
  registerSource(id: string, dir: string, catalogRepo?: string): Promise<'added' | 'exists'>;
  /** 对已注册 source 触发一次增量 sync。 */
  syncSource(id: string): Promise<void>;
  indexedCommit?(id: string): Promise<string | null>;
  /**
   * cowork M4(Task 3):轮尾设备清扫钩子(spec §2)。未注入时跳过(测试/
   * 未接线场景),报告里的 swept_devices/skipped_devices 落空数组。钩子本身
   * fail-open——抛错不影响仓收敛结果或整体 ok。
   */
  sweepDevices?(): Promise<DeviceSweepReport>;
  /**
   * 轮尾派生索引:对本轮同步过内容的 source 抽链接/timeline。
   *
   * 没有这一步,收敛只做到「页面入库」——sync 自己都在提示
   * `run 'gbrain extract --stale'`,但 appliance 的常驻循环里没人跑,于是
   * links/timeline 表在生产里永远是空的(M0 联调 2026-08-06 实测)。
   * 未注入时跳过;fail-open——抛错不影响仓收敛结果或整体 ok。
   */
  extractStale?(sourceId: string): Promise<{ linksCreated: number; timelineCreated: number }>;
}

export interface RepoOutcome {
  repo: string;
  sourceId: string | null;
  action: 'cloned' | 'updated' | 'unchanged' | 'invalid_name' | 'failed';
  synced: boolean;
  error?: string;
}

export interface GitoliteSyncReport {
  repos: RepoOutcome[];
  /** checkout 在但 gitolite 侧已不可见的 source id(只报告不删除)。 */
  vanished: string[];
  /** cowork M4(Task 3):本轮清扫掉的陈旧设备(client+tokens+keydir pub 删,
   *  注册表 retired)。`deps.sweepDevices` 未注入或抛错时为空数组。 */
  swept_devices: SweptDevice[];
  /** cowork M4(Task 3 code review fix):快照后设备状态并发变化(重开通/
   *  已被吊销/行消失)导致本轮跳过清理——不算 error,只是"确认过、没清"。
   *  `deps.sweepDevices` 未注入或抛错时为空数组。 */
  skipped_devices: SkippedDevice[];
  /** 轮尾派生索引结果(按 source)。`deps.extractStale` 未注入时为空数组。 */
  extracted: Array<{ sourceId: string; links: number; timeline: number; error?: string }>;
  ok: boolean;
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

/**
 * 工作副本收敛到远端实际分支。
 *
 * gitolite 建 wild repo 时裸仓 HEAD 取 git 默认值(master),而 cowork 镜像仓
 * 推的是 main —— `git clone` 跟着远端 HEAD 走,于是得到空工作树 + 跟踪一个
 * 并不存在的 master,此后每次 `git pull --ff-only` 恒失败:
 *   "configuration specifies to merge with the ref 'refs/heads/master'
 *    from the remote, but no such ref was fetched."
 * 分支名不能写死:不同来源的仓可能是 main 也可能是 master。以远端实际存在的
 * 分支收敛(优先 main,其次 master,再回落首个远端分支)。
 * HEAD 已可解析(工作副本正常)则原样返回,不干预既有分支选择。
 */
function ensureCheckedOut(dir: string, gitEnv?: Record<string, string>): void {
  if (git(dir, ['rev-parse', '--verify', '-q', 'HEAD'], gitEnv).code === 0) return;
  const listed = git(
    dir, ['for-each-ref', '--format=%(refname:strip=3)', 'refs/remotes/origin'], gitEnv,
  );
  if (listed.code !== 0) return;
  const branches = listed.out.split('\n').map(s => s.trim()).filter(b => b && b !== 'HEAD');
  const target = branches.find(b => b === 'main')
    ?? branches.find(b => b === 'master')
    ?? branches[0];
  if (!target) return;   // 远端确为空仓 —— 有内容的下一轮再收敛
  git(dir, ['checkout', '-B', target, `origin/${target}`], gitEnv);
}

export async function runGitoliteSyncCore(
  opts: { checkoutsDir: string; dryRun?: boolean; general?: string; netliveCatalogs?: boolean },
  deps: GitoliteSyncDeps,
): Promise<GitoliteSyncReport> {
  const progress = createProgress(cliOptsToProgressOptions(getCliOptions()));

  progress.start('gitolite_sync.discover');
  const repos = parseGitoliteInfo(await deps.discover(), opts.general, opts.netliveCatalogs);
  progress.finish();

  mkdirSync(opts.checkoutsDir, { recursive: true });
  const outcomes: RepoOutcome[] = [];
  const liveIds = new Set<string>();

  progress.start('gitolite_sync.converge', repos.length);
  for (const repo of repos) {
    const catalog = catalogRepoSource(repo, opts.general);
    const id = catalog ?? repoToSourceId(repo);
    if (!id || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(id)) {
      outcomes.push({ repo, sourceId: null, action: 'invalid_name', synced: false });
      progress.tick();
      continue;
    }
    liveIds.add(id);
    const dir = join(opts.checkoutsDir, id);
    try {
      let action: RepoOutcome['action'];
      if (!existsSync(join(dir, '.git'))) {
        const c = git(null, ['clone', deps.cloneUrl(repo), dir], deps.gitEnv);
        if (c.code !== 0) throw new Error(`clone failed: ${c.err}`);
        ensureCheckedOut(dir, deps.gitEnv);
        action = 'cloned';
      } else {
        if (catalog && git(dir, ['remote', 'get-url', 'origin'], deps.gitEnv).out.trim() !== deps.cloneUrl(repo)) {
          throw new Error('Catalog checkout belongs to a different repository');
        }
        // 存量工作副本可能停在「克隆时远端 HEAD 指了不存在的分支」的坏状态,
        // 先 fetch 再收敛,否则 pull 永远修不好自己。
        if (git(dir, ['rev-parse', '--verify', '-q', 'HEAD'], deps.gitEnv).code !== 0) {
          git(dir, ['fetch', 'origin'], deps.gitEnv);
          ensureCheckedOut(dir, deps.gitEnv);
        }
        const before = git(dir, ['rev-parse', 'HEAD'], deps.gitEnv);
        const pull = git(dir, ['pull', '--ff-only'], deps.gitEnv);
        if (pull.code !== 0) throw new Error(`pull failed: ${pull.err}`);
        const after = git(dir, ['rev-parse', 'HEAD'], deps.gitEnv);
        action = before.out !== after.out ? 'updated' : 'unchanged';
      }
      // 注册幂等;checkout 在但 source 缺(如手工删过)也在这里收敛回来。
      const reg = await deps.registerSource(id, dir, catalog ? repo : undefined);
      let synced = false;
      const behind = deps.indexedCommit && !opts.dryRun && action === 'unchanged'
        && (await deps.indexedCommit(id)) !== git(dir, ['rev-parse', 'HEAD'], deps.gitEnv).out.trim();
      if (action !== 'unchanged' || reg === 'added' || behind) {
        if (!opts.dryRun) {
          await deps.syncSource(id);
          synced = true;
        }
      }
      outcomes.push({ repo, sourceId: id, action, synced });
    } catch (e) {
      outcomes.push({
        repo, sourceId: id, action: 'failed', synced: false,
        error: e instanceof Error ? e.message : String(e),
      });
    }
    progress.tick();
  }
  progress.finish();

  // 轮尾派生索引:只对本轮真同步过的 source 跑,增量水位(links_extracted_at)
  // 保证重复调用便宜。fail-open:单个 source 抽取失败只记进报告,不影响收敛。
  const extracted: Array<{ sourceId: string; links: number; timeline: number; error?: string }> = [];
  if (deps.extractStale && !opts.dryRun) {
    for (const o of outcomes) {
      if (!o.synced || !o.sourceId) continue;
      try {
        const r = await deps.extractStale(o.sourceId);
        extracted.push({ sourceId: o.sourceId, links: r.linksCreated, timeline: r.timelineCreated });
      } catch (e) {
        extracted.push({
          sourceId: o.sourceId, links: 0, timeline: 0,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }
  }

  let vanished: string[] = [];
  try {
    vanished = readdirSync(opts.checkoutsDir)
      .filter(n => (n.startsWith('ws-') || (n === opts.general || (opts.netliveCatalogs && /^team-[a-z0-9-]+$/.test(n)))) && !liveIds.has(n)
        && existsSync(join(opts.checkoutsDir, n, '.git')))
      .sort();
  } catch { /* checkouts 目录读取失败不致命 */ }

  // cowork M4(Task 3):轮尾设备清扫。fail-open 在两层——sweepStaleDevicesCore
  // 内部逐设备 try/catch(见 device-sweep.ts),这里再包一层:整个清扫钩子
  // 抛错也绝不拖垮已经收敛完的仓同步结果。
  let sweptDevices: SweptDevice[] = [];
  let skippedDevices: SkippedDevice[] = [];
  if (deps.sweepDevices) {
    try {
      const sweepReport = await deps.sweepDevices();
      sweptDevices = sweepReport.swept_devices;
      skippedDevices = sweepReport.skipped;
    } catch (e) {
      process.stderr.write(`[gitolite-sync] device sweep failed (non-fatal): ${e instanceof Error ? e.message : String(e)}\n`);
    }
  }

  return {
    repos: outcomes, vanished,
    swept_devices: sweptDevices, skipped_devices: skippedDevices,
    extracted,
    ok: outcomes.every(o => o.action !== 'failed'),
  };
}

// ── 单飞锁(mkdir 原子性;陈旧锁 >30min 自弃)────────────────────────────

const LOCK_STALE_MS = 30 * 60 * 1000;

function acquireLock(checkoutsDir: string): string | null {
  const lockDir = join(checkoutsDir, '.gitolite-sync.lock');
  mkdirSync(checkoutsDir, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(lockDir);
      return lockDir;
    } catch {
      try {
        const age = Date.now() - statSync(lockDir).mtimeMs;
        if (age > LOCK_STALE_MS) { rmdirSync(lockDir); continue; }
      } catch { /* 竞态:对方刚释放,下一轮重试 */ }
      return null;
    }
  }
  return null;
}

// ── CLI 入口(真实 deps 接线)────────────────────────────────────────────

export async function markVanishedCatalogsUnavailable(sql: SqlQuery, discovered: string[]): Promise<void> {
  // Bind JSON text first so postgres.js does not encode it again as a JSONB string.
  await sql`UPDATE sources SET config = config || jsonb_build_object('netlive_catalog_available', false)
    WHERE config->>'netlive_catalog_repo' LIKE 'cowork/%' AND config->>'netlive_catalog_available' = 'true'
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(${JSON.stringify(discovered)}::text::jsonb) AS repo
        WHERE repo = sources.config->>'netlive_catalog_repo')`;
}

export async function runGitoliteSync(engine: BrainEngine, args: string[]): Promise<void> {
  const json = args.includes('--json');
  const dryRun = args.includes('--dry-run');

  const host = process.env.GBRAIN_GITOLITE_HOST || 'git@localhost';
  const checkoutsDir = process.env.GBRAIN_GITOLITE_CHECKOUTS || '/srv/gbrain-checkouts';
  const sshKey = process.env.GBRAIN_GITOLITE_SSH_KEY || join(homedir(), '.ssh', 'gbrain-svc');
  // BatchMode:无 TTY 不询问;host key 由部署预置 known_hosts(无 TOFU)。
  const sshCmd = `ssh -i "${sshKey}" -o BatchMode=yes`;

  // cowork M4(Task 3):设备清扫用 admin key(与上面只读发现用的 svc key
  // 分开——清扫要往 gitolite-admin 仓写 keydir 删除),与 provision.ts 共享
  // 同一组 env 键约定,workDir 也复用同一份 admin 工作 clone。
  const staleDaysRaw = process.env.GBRAIN_DEVICE_STALE_DAYS;
  const staleDays = staleDaysRaw && Number.isFinite(Number(staleDaysRaw)) && Number(staleDaysRaw) > 0
    ? Number(staleDaysRaw) : 90;
  const adminKey = process.env.GBRAIN_GITOLITE_ADMIN_SSH_KEY || join(homedir(), '.ssh', 'gbrain-admin');
  const adminUrl = process.env.GBRAIN_GITOLITE_ADMIN_URL || `${host}:gitolite-admin`;
  const adminWorkDir = process.env.GBRAIN_GITOLITE_ADMIN_DIR || join(homedir(), '.gbrain', 'gitolite-admin');
  const adminGitEnv = { GIT_SSH_COMMAND: `ssh -i "${adminKey}" -o BatchMode=yes` };

  const lock = acquireLock(checkoutsDir);
  if (!lock) {
    process.stderr.write('[gitolite-sync] another run holds the lock; exiting.\n');
    process.exitCode = 0; // cron 重叠是正常情形,不算失败
    return;
  }

  try {
    const sql = sqlQueryForEngine(engine);
    const registry = new ProvisionRegistry({ sql });
    const general = configuredGeneralSource();
    const netliveCatalogs = !!process.env.NLC_SUBSTRATE_BASE_URL?.trim();
    const deps: GitoliteSyncDeps = {
      discover: async () => {
        const r = spawnSync('ssh', ['-i', sshKey, '-o', 'BatchMode=yes', host, 'info'],
          { encoding: 'utf-8' });
        if ((r.status ?? -1) !== 0) {
          throw new Error(`ssh ${host} info failed: ${(r.stderr ?? '').trim() || r.error}`);
        }
        return r.stdout ?? '';
      },
      cloneUrl: repo => `${host}:${repo}`,
      gitEnv: { GIT_SSH_COMMAND: sshCmd },
      registerSource: async (id, dir, catalogRepo) => {
        if (catalogRepo) return registerCatalogSource(engine, id, dir, catalogRepo, dryRun);
        let status: 'added' | 'exists' = 'added';
        try {
          await addSource(engine, { id, localPath: dir });
        } catch (e) {
          if (!(e instanceof SourceOpError && e.code === 'source_id_taken')) throw e;
          status = 'exists';
        }
        if (!dryRun) {
          // The DB extractor and remote graph readers resolve a pack without a checkout path.
          const packKey = `schema_pack.source.${id}`;
          if (lstatSync(join(dir, 'gbrain.yml'), { throwIfNoEntry: false })?.isFile()
              && resolveGbrainYmlSchemaPack(dir) === 'cowork-workspace' && !(await engine.getConfig(packKey))) {
            await engine.setConfig(packKey, 'cowork-workspace');
          }
          await registry.grantWorkspaceRead(id);
        }
        return status;
      },
      indexedCommit: async (id) => {
        const rows = await engine.executeRaw<{ last_commit: string | null }>(
          'SELECT last_commit FROM sources WHERE id = $1', [id]);
        return rows[0]?.last_commit ?? null;
      },
      syncSource: async (id) => {
        const rows = await engine.executeRaw<{
          id: string; name: string; local_path: string | null; config: unknown;
        }>(`SELECT id, name, local_path, config FROM sources WHERE id = $1`, [id]);
        const src = rows[0];
        if (!src?.local_path) throw new Error(`source ${id} missing local_path`);
        const { syncOneSource, resolveNoEmbed } = await import('./sync.ts');
        const { loadConfig } = await import('../core/config.ts');
        const { result, log } = await syncOneSource(engine, {
          id: src.id, name: src.name, local_path: src.local_path,
          config: (src.config ?? {}) as Record<string, unknown>,
        }, {
          dryRun: false, full: false,
          noPull: true, // 拉取已由本命令完成,sync 不重复 pull
          // 认 deferred-setup 哨兵 embedding_disabled(与 CLI `sync` 的
          // resolveNoEmbed 同源)。写死 false 会让「未配 embedding key 的
          // 部署」整条服务端同步链恒失败,且官方给的降级开关在这条唯一
          // 路径上失效 —— 本机 M0 联调实测暴露。
          noEmbed: resolveNoEmbed([], loadConfig()),
          skipFailed: false, retryFailed: false, concurrency: undefined,
        });
        if (!json) process.stderr.write(log + `status=${result.status}\n`);
      },
      extractStale: async (sourceId) => {
        const { extractStaleFromDB } = await import('./extract.ts');
        const r = await extractStaleFromDB(engine, {
          dryRun: false, jsonMode: json, includeFrontmatter: false,
          sourceIdFilter: sourceId, catchUp: false,
        });
        return { linksCreated: r.linksCreated, timelineCreated: r.timelineCreated };
      },
      sweepDevices: async () => {
        const { runDeviceSweepReal } = await import('./device-sweep.ts');
        return runDeviceSweepReal({
          // The HTTP provisioner updates its own clone concurrently.
          sql, staleDays, adminUrl, workDir: adminWorkDir + "-sweep", gitEnv: adminGitEnv,
        });
      },
    };

    const report = await runGitoliteSyncCore({ checkoutsDir, dryRun, general, netliveCatalogs }, deps);
    if (!dryRun && netliveCatalogs) {
      // Disappeared repositories retain their data, but are no longer candidates for new Netlive grants.
      const discovered = report.repos.filter(row => catalogRepoSource(row.repo, general)).map(row => row.repo);
      await markVanishedCatalogsUnavailable(sql, discovered);
    }

    if (json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      for (const o of report.repos) {
        const tail = o.action === 'failed' ? ` (${o.error})` : o.synced ? ' → synced' : '';
        console.log(`  ${o.action.padEnd(12)} ${o.repo}${tail}`);
      }
      for (const v of report.vanished) {
        console.log(`  vanished     ${v} (checkout kept; removal is an operator action)`);
      }
      for (const d of report.swept_devices) {
        console.log(`  swept        ${d.slug}@${d.deviceId} (client ${d.clientId}, idle ${d.ageDays}d) — client+tokens+key removed, registry retired`);
      }
      for (const s of report.skipped_devices) {
        console.log(`  skipped      ${s.slug}@${s.deviceId} — ${s.reason}`);
      }
      for (const e of report.extracted) {
        console.log(e.error
          ? `  extract      ${e.sourceId} — FAILED: ${e.error}`
          : `  extract      ${e.sourceId} — ${e.links} link(s), ${e.timeline} timeline`);
      }
      console.log(report.ok
        ? `gitolite-sync: ${report.repos.length} repo(s) converged.`
        : `gitolite-sync: FAILURES above (${report.repos.filter(o => o.action === 'failed').length}).`);
    }
    process.exitCode = report.ok ? 0 : 1;
  } finally {
    try { rmdirSync(lock); } catch { /* 已被陈旧回收也无妨 */ }
  }
}
